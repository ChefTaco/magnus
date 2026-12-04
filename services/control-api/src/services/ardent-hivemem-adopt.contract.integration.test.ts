import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ardentHiveMemCapabilities, ardentHiveMemCredentialRequest, ardentHiveMemOperator, HiveMemEnrollmentError, requestArdentHiveMemCredential,
  type ArdentHiveMemPlan, type ArdentHiveMemSettings } from './ardent-hivemem.js';

// Run with the real HiveMem package or a built checkout that has operator assignment:
//   HIVEMEM_CONTRACT_ROOT=/opt/test/hivemem-server npm run test:integration --workspace services/control-api -- src/services/ardent-hivemem-adopt.contract.integration.test.ts
// The real HTTP handler and store decide; nothing of HiveMem is imitated here. No database is used.
const enabled = Boolean(process.env['HIVEMEM_CONTRACT_ROOT']);
const secret = 'synthetic-hivemem-adoption-key-'.repeat(3);
const HOUR = 3_600_000;
const SCOPES = ['memories:read', 'memories:write', 'sessions:read', 'sessions:write'];
type Store = { actorCredentials(owner: unknown, id: string, body: unknown, key: string): Record<string, unknown> };
type Native = { InMemoryHiveMemStore: new () => Store;
  createHiveMemHandler(options: { store: Store; jwtSecret: string }): (req: unknown, res: unknown) => void;
  signToken(secret: string, claims: Record<string, unknown>): string };

describe.skipIf(!enabled)('renewing an adopted identity against native HiveMem', () => {
  let native: Native;
  let server: Server;
  let store: Store;
  let settings: ArdentHiveMemSettings;
  let adminToken: string;
  const admin = { agentId: 'fixture-owner', scopes: ['admin:all'], rawClaims: { role: 'admin' } };
  let operation = 0;
  const operationId = () => (++operation).toString(16).padStart(64, '0');

  /** An agent an administrator enrolled long ago, in the workspace `default`: not one of Magnus's. */
  function enrollByAdmin(agentId: string, scopes: string[]): string {
    return store.actorCredentials(admin, operationId(), { action: 'enroll', agent_id: agentId, display_name: agentId, description: 'Enrolled by an administrator',
      scopes, workspace_id: 'default', expires_at: new Date(Date.now() + 100 * HOUR).toISOString() }, secret).token as string;
  }
  const renewalPlan = (agentId: string): ArdentHiveMemPlan => {
    const plan: ArdentHiveMemPlan = { key: `renew-v2:fixture:${operationId()}`, action: 'renew', agentId, displayName: 'Ardent scribe on node-1',
      workspaceId: 'default', expiresAt: new Date(Date.now() + 700 * HOUR).toISOString(), graceSeconds: 86_400 };
    plan.request = ardentHiveMemCredentialRequest(plan);
    return plan;
  };
  const asAdmin = (path: string, body?: unknown) => fetch(new URL(path, settings.apiUrl), { method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as Record<string, unknown>;

  beforeAll(async () => {
    const root = resolve(process.env['HIVEMEM_CONTRACT_ROOT']!, 'dist/src');
    const modules = await Promise.all(['store', 'server', 'auth'].map(name => import(/* @vite-ignore */ pathToFileURL(resolve(root, `${name}.js`)).href)));
    native = Object.assign({}, ...modules) as Native;
    store = new native.InMemoryHiveMemStore();
    server = createServer((req, res) => native.createHiveMemHandler({ store, jwtSecret: secret })(req, res)).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test listener');
    const origin = `http://127.0.0.1:${address.port}/`;
    const exp = Math.floor(Date.now() / 1000) + 7 * 86_400;
    adminToken = native.signToken(secret, { sub: admin.agentId, role: 'admin', scope: 'admin:all', exp });
    // Magnus's own HiveMem identity: it may run agent credential operations and holds what it grants agents. Not an administrator.
    const magnusToken = native.signToken(secret, { sub: 'magnus-fleet', role: 'agent', scope: ['admin:agents', 'workspaces:write', ...SCOPES].join(' '), exp });
    settings = { apiUrl: origin, agentUrl: origin, auth: { kind: 'token', token: magnusToken }, workspaceId: 'ardent-agents', hours: 720 };
  });
  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise<void>(done => server ? server.close(() => done()) : done());
  });

  it('advertises assignment, names Magnus\'s operator, refuses a renewal before the assignment and renews the same identity after it', async () => {
    const original = enrollByAdmin('ardent_scribe', SCOPES);
    expect(await ardentHiveMemCapabilities(settings)).toEqual({ renewal: true, assignment: true });
    const operator = await ardentHiveMemOperator(settings);
    // The issuer of the credential, a colon and the local ID: a HiveMem-signed token has the issuer `hivemem`.
    expect(operator).toBe('hivemem:magnus-fleet');

    // Magnus never ran a credential operation for this agent: HiveMem refuses, and nothing is issued.
    const refused = await requestArdentHiveMemCredential(settings, renewalPlan('ardent_scribe')).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(HiveMemEnrollmentError);
    expect((refused as HiveMemEnrollmentError).status).toBe(403);

    // The request `magnus-server ardent hivemem adopt` prints, sent by a HiveMem administrator.
    const assigned = await asAdmin(`v1/actor-credentials/${operationId()}`, { action: 'assign', agent_id: 'ardent_scribe', operator, workspace_id: 'default' });
    expect(assigned.status, await assigned.clone().text()).toBeLessThan(300);

    const renewed = await requestArdentHiveMemCredential(settings, renewalPlan('ardent_scribe'));
    expect(renewed.agentId).toBe('ardent_scribe');
    expect(Date.parse(renewed.expiresAt!)).toBeGreaterThan(Date.now() + 600 * HOUR);
    // The same agent in the same workspace, with the permissions it had: only the deadline moved.
    const before = claimsOf(original);
    const after = claimsOf(renewed.token);
    expect(after).toMatchObject({ sub: 'ardent_scribe', role: 'agent', workspace_ids: ['default'] });
    expect(String(after['scope']).split(' ').sort()).toEqual([...SCOPES].sort());
    expect([after['sub'], after['workspace_ids'], after['scope']]).toEqual([before['sub'], before['workspace_ids'], before['scope']]);
    expect(Number(after['exp'])).toBeGreaterThan(Number(before['exp']));
    // The credential the profile still holds keeps working through the grace period.
    for (const token of [original, renewed.token]) {
      const me = await fetch(new URL('v1/auth/me', settings.apiUrl), { headers: { authorization: `Bearer ${token}` } });
      expect(me.status).toBe(200);
      expect(await me.json()).toMatchObject({ agent_id: 'ardent_scribe' });
    }
    // Magnus touched no workspace of its own for it.
    const workspaces = await asAdmin('v1/workspaces');
    expect(JSON.stringify(await workspaces.json())).not.toContain('ardent-agents');
  });

  it('cannot bring back a credential from an abandoned renewal request, and renews the same identity with a new one after a reissue', async () => {
    const original = enrollByAdmin('ardent_keeper', SCOPES);
    const operator = await ardentHiveMemOperator(settings);
    expect((await asAdmin(`v1/actor-credentials/${operationId()}`, { action: 'assign', agent_id: 'ardent_keeper', operator, workspace_id: 'default' })).status).toBeLessThan(300);
    // Whether HiveMem still accepts a credential (it answers a superseded one with a refusal, not with 200).
    const works = async (token: string) => (await fetch(new URL('v1/auth/me', settings.apiUrl), { headers: { authorization: `Bearer ${token}` } })).status === 200;

    // A renewal HiveMem performed, but whose credential never reached the profile: the request Magnus later abandons.
    const abandoned = renewalPlan('ardent_keeper');
    const undelivered = await requestArdentHiveMemCredential(settings, abandoned);
    // An administrator reissues the agent's credential by hand (a rotation), and that one is delivered.
    const reissued = store.actorCredentials(admin, operationId(), { action: 'rotate', agent_id: 'ardent_keeper', display_name: 'ardent_keeper',
      description: 'Reissued by an administrator', scopes: SCOPES, workspace_id: 'default', expires_at: new Date(Date.now() + 90 * HOUR).toISOString() }, secret).token as string;
    expect(await works(reissued)).toBe(true);
    // The reissue ended everything before it, the undelivered credential included.
    expect(await works(undelivered.token)).toBe(false);
    expect(await works(original)).toBe(false);

    // Sending the abandoned request again mints nothing: HiveMem answers that the request is gone (the answer
    // that puts a record on hold in Magnus), and the reissued credential is untouched.
    const replayed = await requestArdentHiveMemCredential(settings, abandoned).then(() => null, (error: unknown) => error);
    expect(replayed).toBeInstanceOf(HiveMemEnrollmentError);
    expect((replayed as HiveMemEnrollmentError).status).toBe(410);
    expect(await works(undelivered.token)).toBe(false);
    expect(await works(reissued)).toBe(true);

    // What recovery leads to: a new request for the same agent in the same workspace.
    const renewed = await requestArdentHiveMemCredential(settings, renewalPlan('ardent_keeper'));
    expect(renewed.operationId).not.toBe(undelivered.operationId);
    expect(claimsOf(renewed.token)).toMatchObject({ sub: 'ardent_keeper', workspace_ids: ['default'] });
    expect(await works(renewed.token)).toBe(true);
    // The reissued credential the profile holds keeps working through the grace period; the abandoned one stays dead.
    expect(await works(reissued)).toBe(true);
    expect(await works(undelivered.token)).toBe(false);
  });

  it('is refused a renewal that would add a permission the adopted agent does not hold', async () => {
    enrollByAdmin('ardent_reader', ['memories:read']);
    const assigned = await asAdmin(`v1/actor-credentials/${operationId()}`, { action: 'assign', agent_id: 'ardent_reader', operator: await ardentHiveMemOperator(settings), workspace_id: 'default' });
    expect(assigned.status).toBeLessThan(300);
    // Magnus asks for its four permissions; HiveMem keeps the agent to what it holds.
    const refused = await requestArdentHiveMemCredential(settings, renewalPlan('ardent_reader')).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(HiveMemEnrollmentError);
    expect((refused as HiveMemEnrollmentError).status).toBe(403);
    expect((refused as HiveMemEnrollmentError).detail).toMatch(/permission/i);
  });
});
