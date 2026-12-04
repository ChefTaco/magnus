import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { runOathweaveConformance } from '@hivemagnus/hive-common/oathweave/conformance';
import {
  createOathweaveServiceVerifier, createOathweaveVerifier, hasOathweavePermission, isOathweaveEndpoint, isServiceLink, parseOathweaveLinks, uniqueOathweaveLink,
} from '../dist/index.js';

const ISSUER = 'https://identity.example.com';
const options = { issuer: ISSUER, jwksUrl: `${ISSUER}/jwks`, userinfoUrl: `${ISSUER}/userinfo`, audience: 'magnus' };
const { publicKey, privateKey } = await generateKeyPair('RS256');
const keys = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'k', alg: 'RS256' }] });
const fetchUser = async () => Response.json({ sub: 'alice-subject' });
const verifier = (overrides = {}) => createOathweaveVerifier(options, { keys, fetch: fetchUser, ...overrides });
/** Every refusal is an OathweaveError with a stable reason. */
const refused = (reason) => (error) => error?.name === 'OathweaveError' && error.reason === reason;

function mint(claims = {}, { issuedAt = Math.floor(Date.now() / 1000), lifetime = 600 } = {}) {
  const payload = { actorType: 'USER', sessionId: 'session', clientId: 'hivexui-magnus', roles: [], permissions: [], ...claims };
  for (const [key, value] of Object.entries(payload)) if (value === undefined) delete payload[key];
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256', kid: 'k' }).setIssuer(ISSUER).setAudience('magnus').setSubject('alice-subject')
    .setJti('jti').setIssuedAt(issuedAt).setExpirationTime(issuedAt + lifetime).sign(privateKey);
}

test('exposes a usable auth_time', async () => {
  const value = Math.floor(Date.now() / 1000) - 30;
  assert.equal((await verifier()(await mint({ auth_time: value }))).authTime, value);
});

for (const value of ['1700000000', 0, -1, 1.5, null, true]) {
  test(`treats auth_time ${JSON.stringify(value)} as unknown`, async () => {
    assert.equal((await verifier()(await mint({ auth_time: value }))).authTime, undefined);
  });
}

test('an absent auth_time is unknown', async () => {
  assert.equal((await verifier()(await mint())).authTime, undefined);
});

test('rejects a service actor', async () => {
  await assert.rejects(verifier()(await mint({ actorType: 'SERVICE_ACCOUNT' })), refused('invalid_claims'));
});

// The skew tests pin the verifier's clock: a token minted against the wall clock could flip
// once a second boundary passed between minting and verifying.
const pinnedClock = (seconds) => ({ now: () => seconds * 1000 });

test('allows no clock skew: a token expired one second ago is refused', async () => {
  const now = Math.floor(Date.now() / 1000);
  await assert.rejects(verifier(pinnedClock(now))(await mint({}, { issuedAt: now - 601, lifetime: 600 })), refused('expired'));
});

test('allows no clock skew: a token issued one second ahead is refused', async () => {
  const now = Math.floor(Date.now() / 1000);
  await assert.rejects(verifier(pinnedClock(now))(await mint({}, { issuedAt: now + 1, lifetime: 600 })), refused('not_yet_valid'));
});

test('allows no clock skew: a token issued exactly now and expiring a second later is accepted', async () => {
  const now = Math.floor(Date.now() / 1000);
  assert.equal((await verifier(pinnedClock(now))(await mint({}, { issuedAt: now, lifetime: 1 }))).subject, 'alice-subject');
});

test('refuses a token living longer than fifteen minutes', async () => {
  await assert.rejects(verifier()(await mint({}, { lifetime: 901 })), refused('invalid_lifetime'));
});

test('requires the roles claim', async () => {
  await assert.rejects(verifier()(await mint({ roles: undefined })), refused('invalid_claims'));
  await assert.rejects(verifier()(await mint({ roles: 'ADMIN' })), refused('invalid_claims'));
});

test('takes the client from clientId only', async () => {
  await assert.rejects(verifier()(await mint({ clientId: undefined, client_id: 'hivexui-magnus' })), refused('invalid_claims'));
});

test('returns the identity Magnus maps through its links', async () => {
  const identity = await verifier({ fetch: async () => Response.json({ sub: 'alice-subject', name: 'Alice' }) })(
    await mint({ roles: ['OPERATOR'], permissions: ['magnus:view'] }));
  assert.equal(identity.subject, 'alice-subject');
  assert.equal(identity.issuer, ISSUER);
  assert.equal(identity.sessionId, 'session');
  assert.equal(identity.displayName, 'Alice');
  assert.deepEqual(identity.roles, ['OPERATOR']);
  assert.deepEqual(identity.permissions, ['magnus:view']);
});

test('shares one session check per token for ten seconds', async () => {
  let calls = 0;
  let clock = Date.now();
  const check = verifier({ fetch: async () => { calls += 1; return fetchUser(); }, now: () => clock });
  const token = await mint();
  await check(token);
  await check(token);
  assert.equal(calls, 1);
  clock += 10_000;
  await check(token);
  assert.equal(calls, 2);
});

test('a revoked session fails verification', async () => {
  const revoked = createOathweaveVerifier(options, { keys, fetch: async () => new Response('', { status: 401 }) });
  await assert.rejects(revoked(await mint()), refused('session_inactive'));
});

test('a userinfo answer for another subject fails verification', async () => {
  const other = createOathweaveVerifier(options, { keys, fetch: async () => Response.json({ sub: 'mallory-subject' }) });
  await assert.rejects(other(await mint()), refused('subject_mismatch'));
});

test('refuses plain HTTP identity endpoints', () => {
  assert.throws(() => createOathweaveVerifier({ ...options, jwksUrl: 'http://identity.example.com/jwks' }), /verified HTTPS/);
  assert.throws(() => createOathweaveServiceVerifier({ ...options, issuer: 'http://identity.example.com' }), /verified HTTPS/);
  assert.equal(isOathweaveEndpoint('https://user:secret@identity.example.com'), false);
  assert.equal(isOathweaveEndpoint('https://identity.example.com/#fragment'), false);
  assert.equal(isOathweaveEndpoint('https://identity.example.com/jwks'), true);
});

test('permissions match exactly, without wildcards', () => {
  assert.equal(hasOathweavePermission({ permissions: ['magnus:terminal'] }, 'magnus:terminal'), true);
  assert.equal(hasOathweavePermission({ permissions: ['magnus:*', '*'] }, 'magnus:terminal'), false);
});

test('a duplicate identity link grants nothing', () => {
  const link = { issuer: ISSUER, subject: 's', localUserId: 'alice', role: 'ADMIN' };
  assert.equal(uniqueOathweaveLink(parseOathweaveLinks(JSON.stringify([link])), ISSUER, 's')?.role, 'ADMIN');
  assert.equal(uniqueOathweaveLink(parseOathweaveLinks(JSON.stringify([link, link])), ISSUER, 's'), undefined);
  assert.equal(uniqueOathweaveLink([link], ISSUER, 'other'), undefined);
});

test('a link may not name a system actor', () => {
  assert.throws(() => parseOathweaveLinks(JSON.stringify([{ issuer: ISSUER, subject: 's', localUserId: 'system', role: 'ADMIN' }])));
  assert.throws(() => parseOathweaveLinks(JSON.stringify([{ issuer: ISSUER, subject: 's', localUserId: 'service:x', role: 'ADMIN' }])));
});

test('service link roles name machine clients only', () => {
  const service = { issuer: ISSUER, subject: 'hiveskills-executor', localUserId: 'fixture-registry', role: 'HIVESKILLS_SERVICE' };
  assert.equal(parseOathweaveLinks(JSON.stringify([service]))[0].role, 'HIVESKILLS_SERVICE');
  assert.equal(isServiceLink(service), true);
  assert.equal(isServiceLink({ role: 'ARDENT_SERVICE' }), true);
  for (const role of ['ADMIN', 'OPERATOR', 'VIEWER']) assert.equal(isServiceLink({ role }), false);
});

test('links keep their four-field contract and a free-form local actor label', () => {
  const link = { issuer: ISSUER, subject: 's', localUserId: 'Alice Example+ops', role: 'VIEWER' };
  assert.equal(parseOathweaveLinks(JSON.stringify([link]))[0].localUserId, 'Alice Example+ops');
  assert.throws(() => parseOathweaveLinks(JSON.stringify([{ ...link, permissions: ['magnus:view'] }])));
  assert.throws(() => parseOathweaveLinks(JSON.stringify([{ ...link, role: 'OWNER' }])));
  assert.throws(() => parseOathweaveLinks(JSON.stringify([{ ...link, role: undefined }])));
});

function mintService(claims = {}, subject = 'ardent-studio') {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ actorType: 'SERVICE_ACCOUNT', token_type: 'access', clientId: subject, permissions: ['magnus:ardent'], ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k' }).setIssuer(ISSUER).setAudience('magnus').setSubject(subject)
    .setJti('service-jti').setIssuedAt(now).setExpirationTime(now + 300).sign(privateKey);
}
const serviceVerifier = () => createOathweaveServiceVerifier({ issuer: ISSUER, jwksUrl: `${ISSUER}/jwks`, audience: 'magnus' }, { keys });

test('accepts a client-credentials token for its own client', async () => {
  const identity = await serviceVerifier()(await mintService());
  assert.equal(identity.clientId, 'ardent-studio');
  assert.deepEqual(identity.permissions, ['magnus:ardent']);
});

for (const [name, claims] of [
  ['a person', { actorType: 'USER' }],
  ['a session', { sessionId: 'session' }],
  ['another client', { clientId: 'other-client' }],
  ['a refresh token', { token_type: 'refresh' }],
  ['no permissions', { permissions: 'magnus:ardent' }],
]) {
  test(`rejects a service token with ${name}`, async () => {
    await assert.rejects(serviceVerifier()(await mintService(claims)), (error) => error?.name === 'OathweaveError' && error.status === 401);
  });
}

test('the person verifier still refuses service tokens, and a service link role parses', async () => {
  await assert.rejects(verifier()(await mintService({ roles: [] })), refused('wrong_principal_kind'));
  const link = { issuer: ISSUER, subject: 'ardent-studio', localUserId: 'ardent-studio', role: 'ARDENT_SERVICE' };
  assert.equal(parseOathweaveLinks(JSON.stringify([link]))[0].role, 'ARDENT_SERVICE');
});

test('a service token needs no roles claim', async () => {
  assert.equal((await serviceVerifier()(await mintService())).tokenId, 'service-jti');
});

// A token Oathweave minted by token exchange: the person as subject, the exchanging client in `act` and `clientId`.
const mintDelegated = (claims = {}) => mint({ clientId: 'ardent-studio', act: { sub: 'ardent-studio' }, permissions: ['magnus:admin'], ...claims });

test('refuses a delegated token unless the call asks for one', async () => {
  const token = await mintDelegated();
  await assert.rejects(verifier()(token), refused('wrong_principal_kind'));
  await assert.rejects(verifier()(token, {}), refused('wrong_principal_kind'));
  await assert.rejects(verifier()(token, { delegated: false }), refused('wrong_principal_kind'));
});

test('returns the acting client of a delegated token, and none for a sign-in token', async () => {
  const identity = await verifier()(await mintDelegated(), { delegated: true });
  assert.equal(identity.subject, 'alice-subject');
  assert.deepEqual(identity.actor, { clientId: 'ardent-studio' });
  assert.deepEqual(identity.permissions, ['magnus:admin']);
  assert.equal((await verifier()(await mint(), { delegated: true })).actor, undefined);
  assert.equal((await verifier()(await mint())).actor, undefined);
});

for (const [name, act] of [
  ['an actor that is not the client the token was issued to', { sub: 'other-client' }],
  ['a relayed actor chain', { sub: 'ardent-studio', act: { sub: 'relay' } }],
  ['an extra actor field', { sub: 'ardent-studio', client_id: 'ardent-studio' }],
  ['an actor without a subject', {}],
  ['an empty actor subject', { sub: '' }],
  ['a text actor', 'ardent-studio'],
  ['a list of actors', [{ sub: 'ardent-studio' }]],
  ['a null actor', null],
]) {
  test(`refuses a delegated token with ${name}`, async () => {
    await assert.rejects(verifier()(await mintDelegated({ act }), { delegated: true }), refused('invalid_claims'));
    await assert.rejects(verifier()(await mintDelegated({ act })), (error) => error?.name === 'OathweaveError' && error.status === 401);
  });
}

test('a delegated token still dies with the person\'s session', async () => {
  const revoked = verifier({ fetch: async () => new Response(null, { status: 401 }) });
  await assert.rejects(revoked(await mintDelegated(), { delegated: true }), refused('session_inactive'));
});

test('a service token that claims an actor is refused', async () => {
  await assert.rejects(serviceVerifier()(await mintService({ act: { sub: 'ardent-studio' } })), refused('invalid_claims'));
});

// The key set as a deployment gets it: fetched from `jwksUrl`. These leave the `keys` override out,
// so the answer of the identity endpoint goes through the verifier's own transport.
const publicJwks = { keys: [{ ...await exportJWK(publicKey), kid: 'k', alg: 'RS256' }] };
const identityEndpoint = (jwksAnswer) => {
  const calls = { jwks: 0, userinfo: 0 };
  const fetch = async (input) => {
    if (String(input) === options.jwksUrl) { calls.jwks += 1; return jwksAnswer(); }
    calls.userinfo += 1;
    return Response.json({ sub: 'alice-subject' });
  };
  return { calls, fetch };
};
const KEY_SET_LIMIT = 256 * 1024;

test('verifies against a key set fetched from the identity endpoint', async () => {
  const endpoint = identityEndpoint(() => Response.json(publicJwks));
  assert.equal((await createOathweaveVerifier(options, { fetch: endpoint.fetch })(await mint())).subject, 'alice-subject');
  assert.equal((await createOathweaveServiceVerifier(options, { fetch: endpoint.fetch })(await mintService())).clientId, 'ardent-studio');
  assert.equal(endpoint.calls.jwks, 2);
  // A key set just under the bound, with members a verifier ignores, is still read.
  const padded = identityEndpoint(() => Response.json({ ...publicJwks, note: 'x'.repeat(KEY_SET_LIMIT - 2048) }));
  assert.equal((await createOathweaveVerifier(options, { fetch: padded.fetch })(await mint())).subject, 'alice-subject');
});

test('refuses a key set answer over 256 KiB as unavailable keys, for people and for services', async () => {
  // The right keys are in it, so only the size decides.
  const oversized = () => Response.json({ ...publicJwks, note: 'x'.repeat(KEY_SET_LIMIT + 1) });
  const person = identityEndpoint(oversized);
  await assert.rejects(createOathweaveVerifier(options, { fetch: person.fetch })(await mint()),
    (error) => refused('jwks_unavailable')(error) && error.status === 503);
  // The session is never asked about: nothing was verified.
  assert.equal(person.calls.userinfo, 0);
  const service = identityEndpoint(oversized);
  await assert.rejects(createOathweaveServiceVerifier(options, { fetch: service.fetch })(await mintService()),
    (error) => refused('jwks_unavailable')(error) && error.status === 503);
});

test('stops reading a key set answer that never ends', async () => {
  let sent = 0;
  const chunk = new TextEncoder().encode(' '.repeat(64 * 1024));
  // "Never" is 8 MiB here, so a reader without a bound fails this test instead of hanging it.
  const endless = () => new Response(new ReadableStream({
    pull(controller) {
      if (sent >= 8 * 1024 * 1024) { controller.close(); return; }
      sent += chunk.byteLength; controller.enqueue(chunk);
    },
  }, { highWaterMark: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
  const endpoint = identityEndpoint(endless);
  await assert.rejects(createOathweaveVerifier(options, { fetch: endpoint.fetch })(await mint()), refused('jwks_unavailable'));
  assert.ok(sent <= KEY_SET_LIMIT + 2 * chunk.byteLength, `read ${sent} bytes of an endless answer`);
});

for (const [name, answer] of [
  ['text that is not JSON', () => new Response('<html>Bad gateway</html>', { status: 200 })],
  ['an empty object', () => Response.json({})],
  ['an array', () => Response.json([publicJwks.keys[0]])],
  ['keys that are not a list', () => Response.json({ keys: 'k' })],
  ['keys that are not objects', () => Response.json({ keys: ['k', 1, null] })],
  ['an error status', () => Response.json(publicJwks, { status: 500 })],
]) {
  test(`refuses a key set answer that is ${name} as unavailable keys`, async () => {
    const endpoint = identityEndpoint(answer);
    await assert.rejects(createOathweaveVerifier(options, { fetch: endpoint.fetch })(await mint()),
      (error) => refused('jwks_unavailable')(error) && error.status === 503);
    assert.equal(endpoint.calls.userinfo, 0);
  });
}

test('meets the Oathweave conformance vectors', async () => {
  const verify = (token, ctx) => {
    const settings = { issuer: ctx.issuer, jwksUrl: ctx.jwksUrl, userinfoUrl: ctx.userinfoUrl, audience: ctx.audience };
    const overrides = { fetch: ctx.fetch, now: () => ctx.nowMs };
    return ctx.principal === 'service'
      ? createOathweaveServiceVerifier(settings, overrides)(token)
      : createOathweaveVerifier(settings, overrides)(token);
  };
  const strict = await runOathweaveConformance(verify, {
    strictReasons: true,
    only: ['valid-user', 'valid-service', 'expired', 'not-yet-valid', 'wrong-audience', 'wrong-issuer', 'bad-signature', 'unknown-kid',
      'alg-none', 'hs256-confusion', 'lifetime-too-long', 'user-without-session', 'unconfigured-native-issuer', 'malformed-actor'],
  });
  assert.equal(strict.passed, 14);
  // Magnus accepts a delegated token only when its actor is exactly the client it was issued to
  // (actorOf above). The suite's delegated vector carries a two-link actor chain, so it is refused.
  const chain = await runOathweaveConformance(verify, { only: ['valid-delegated-user'], throwOnFailure: false });
  assert.equal(chain.results[0].actual, 'reject');
  // Magnus configures no native issuer, so a native-issuer token is refused for its issuer before
  // its lifetime is looked at, and the valid native-issuer vector is (correctly) refused too.
  const native = await runOathweaveConformance(verify, { only: ['native-service-lifetime-too-long'] });
  assert.equal(native.passed, 1);
  const unconfigured = await runOathweaveConformance(verify, { only: ['valid-native-service'], throwOnFailure: false });
  assert.equal(unconfigured.results[0].actual, 'reject');
});
