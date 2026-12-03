import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet } from 'jose';
import type { AppVariables } from '../types/index.js';

/** Each bucket's request times, oldest first, as the sorted set holds them. */
const buckets = vi.hoisted(() => new Map<string, number[]>());
const redisState = vi.hoisted(() => ({ down: false, replyError: false }));

/** The sorted-set commands HiveCommon's sliding window queues, run in order on `buckets`. */
vi.mock('ioredis', () => ({
  Redis: class {
    connect = async () => undefined;
    pipeline() {
      const queued: Array<() => unknown> = [];
      const chain = {
        zremrangebyscore: (key: string, _min: string, max: number) => {
          queued.push(() => { const kept = (buckets.get(key) ?? []).filter((at) => at > max); buckets.set(key, kept); return 0; });
          return chain;
        },
        zadd: (key: string, at: number) => { queued.push(() => { buckets.set(key, [...(buckets.get(key) ?? []), at]); return 1; }); return chain; },
        zremrangebyrank: (key: string, start: number, stop: number) => {
          queued.push(() => {
            const entries = buckets.get(key) ?? [];
            const end = stop < 0 ? entries.length + stop : stop;
            buckets.set(key, entries.filter((_, index) => index < start || index > end));
            return 0;
          });
          return chain;
        },
        zcard: (key: string) => { queued.push(() => (buckets.get(key) ?? []).length); return chain; },
        pexpire: () => { queued.push(() => 1); return chain; },
        zrange: (key: string, start: string, stop: string) => {
          queued.push(() => {
            const entries = buckets.get(key) ?? [];
            const from = Number(start) < 0 ? entries.length + Number(start) : Number(start);
            const to = Number(stop) < 0 ? entries.length + Number(stop) : Number(stop);
            return entries.slice(from, to + 1).flatMap((at) => [`${at}-member`, String(at)]);
          });
          return chain;
        },
        exec: async () => {
          if (redisState.down) throw new Error('connect ECONNREFUSED');
          if (redisState.replyError) return queued.map(() => [new Error('OOM command not allowed'), null]);
          return queued.map((command) => [null, command()]);
        },
      };
      return chain;
    }
  },
}));
vi.mock('../routes/metrics.js', () => ({ incMetric: vi.fn() }));

const { ARDENT_RATE_LIMITS, ardentRateLimitMiddleware, CONSOLE_RATE_LIMITS, getRateLimitHealth, mountConsoleRateLimits, rateLimitMiddleware } = await import('./rate-limit.js');
const { loadEnv } = await import('../config/env.js');
const { resetOathweaveVerifier } = await import('./oathweave-verifier.js');

const ISSUER = 'https://identity.example.com';
const JWKS_URL = `${ISSUER}/oauth/jwks`;
const USERINFO_URL = `${ISSUER}/oauth/userinfo`;
const MAX = 20;

let signingKey: CryptoKey;
let foreignKey: CryptoKey;
let jwks: JSONWebKeySet;
let revoked: Set<string>;
let userinfoCalls: number;

beforeAll(async () => {
  const signing = await generateKeyPair('RS256');
  foreignKey = (await generateKeyPair('RS256')).privateKey;
  signingKey = signing.privateKey;
  jwks = { keys: [{ ...await exportJWK(signing.publicKey), kid: 'fixture-key', alg: 'RS256', use: 'sig' }] };
});

function mint(subject: string, key: CryptoKey = signingKey, sessionId = 'fixture-session'): Promise<string> {
  return new SignJWT({ actorType: 'USER', sessionId, clientId: 'hivexui-magnus', roles: [], permissions: ['magnus:view'] })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture-key' })
    .setIssuer(ISSUER).setAudience('magnus').setSubject(subject).setJti(`jti-${subject}-${sessionId}`)
    .setIssuedAt().setExpirationTime('10m').sign(key);
}

const limited = new Hono<AppVariables>();
limited.use('/hermes/*', rateLimitMiddleware({ windowMs: 60_000, max: MAX, keyPrefix: 'rl:hermes' }));
limited.get('/hermes/ping', (c) => c.text('ok'));
limited.use('/ardent/*', rateLimitMiddleware({ windowMs: 60_000, max: MAX, serviceMax: MAX * 3, keyPrefix: 'rl:ardent' }));
limited.get('/ardent/ping', (c) => c.text('ok'));

function mintService(clientId: string): Promise<string> {
  return new SignJWT({ actorType: 'SERVICE_ACCOUNT', token_type: 'access', clientId, permissions: ['magnus:ardent'] })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture-key' })
    .setIssuer(ISSUER).setAudience('magnus').setSubject(clientId).setJti(`jti-${clientId}`)
    .setIssuedAt().setExpirationTime('10m').sign(signingKey);
}

/** The ingress: every browser arrives from the same socket peer. */
const INGRESS = { incoming: { socket: { remoteAddress: '192.0.2.10', remotePort: 44321, remoteFamily: 'IPv4' } } };

function call(token?: string, headers: Record<string, string> = {}, env: unknown = INGRESS) {
  return limited.request('/hermes/ping', {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  }, env as object);
}

async function exhaust(token?: string): Promise<void> {
  for (let attempt = 0; attempt < MAX; attempt += 1) expect((await call(token)).status).toBe(200);
}

beforeEach(() => {
  buckets.clear();
  redisState.down = false;
  redisState.replyError = false;
  revoked = new Set();
  userinfoCalls = 0;
  resetOathweaveVerifier();
  vi.stubEnv('OATHWEAVE_ISSUER', ISSUER);
  vi.stubEnv('OATHWEAVE_JWKS_URL', JWKS_URL);
  vi.stubEnv('OATHWEAVE_USERINFO_URL', USERINFO_URL);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === JWKS_URL) return Response.json(jwks);
    if (url === USERINFO_URL) {
      userinfoCalls += 1;
      const token = new Headers(init?.headers).get('Authorization')!.slice(7);
      if (revoked.has(token)) return new Response(null, { status: 401 });
      const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { sub: string };
      return Response.json({ sub: payload.sub });
    }
    throw new Error(`unexpected request to ${url}`);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('rate-limit identity behind a shared ingress', () => {
  it('gives each verified subject its own bucket on one peer address', async () => {
    const alice = await mint('alice-subject');
    const bob = await mint('bob-subject');
    await exhaust(alice);
    const limitedResponse = await call(alice);
    expect(limitedResponse.status).toBe(429);
    expect(limitedResponse.headers.get('Retry-After')).toBe('60');
    expect((await call(bob)).status).toBe(200);
    expect((await call()).status).toBe(200);
  });

  it('keeps one subject in one bucket across sessions and new tokens', async () => {
    await exhaust(await mint('alice-subject', signingKey, 'session-one'));
    expect((await call(await mint('alice-subject', signingKey, 'session-two'))).status).toBe(429);
  });

  it('does not let a forged token claim a bucket: rotating subjects share the peer bucket', async () => {
    for (let attempt = 0; attempt < MAX; attempt += 1) {
      expect((await call(await mint(`forged-${attempt}`, foreignKey))).status).toBe(200);
    }
    expect((await call(await mint('forged-final', foreignKey))).status).toBe(429);
    expect((await call()).status).toBe(429);
    expect((await call(await mint('alice-subject'))).status).toBe(200);
    expect(userinfoCalls).toBe(1);
  });

  it('keeps a revoked token on the peer bucket', async () => {
    const token = await mint('revoked-subject');
    revoked.add(token);
    await call(token);
    expect([...buckets.keys()]).toEqual([expect.stringMatching(/rl:hermes:.*192\.0\.2\.10$/)]);
  });

  it('never uses a forwarded header while a socket peer exists', async () => {
    await exhaust();
    const rotated = await call(undefined, { 'x-forwarded-for': '198.51.100.7', 'x-real-ip': '198.51.100.8' });
    expect(rotated.status).toBe(429);
    const authenticatedRotation = await mint('alice-subject');
    await call(authenticatedRotation, { 'x-forwarded-for': '198.51.100.7' });
    await call(authenticatedRotation, { 'x-forwarded-for': '198.51.100.9' });
    expect([...buckets.keys()].filter((key) => key.includes('198.51.100'))).toEqual([]);
  });

  it('does not store the raw subject in the key', async () => {
    await call(await mint('alice-subject'));
    expect([...buckets.keys()]).toEqual([expect.stringMatching(/^.*rl:hermes:subject:[a-f0-9]{64}$/)]);
  });

  it('keys everything on the peer when Oathweave is off', async () => {
    vi.stubEnv('OATHWEAVE_ISSUER', '');
    vi.stubEnv('OATHWEAVE_JWKS_URL', '');
    vi.stubEnv('OATHWEAVE_USERINFO_URL', '');
    await call(await mint('alice-subject'));
    expect([...buckets.keys()]).toEqual([expect.stringMatching(/rl:hermes:.*192\.0\.2\.10$/)]);
    expect(userinfoCalls).toBe(0);
  });

  it('leaves opaque service credentials on the peer bucket without any identity traffic', async () => {
    await call('opaque-service-credential');
    expect([...buckets.keys()]).toEqual([expect.stringMatching(/rl:hermes:.*192\.0\.2\.10$/)]);
    expect(userinfoCalls).toBe(0);
  });

  it('gives a verified service identity its own, larger budget', async () => {
    const service = await mintService('ardent-studio');
    const ping = (token: string) => limited.request('/ardent/ping', { headers: { Authorization: `Bearer ${token}` } }, INGRESS as object);
    for (let attempt = 0; attempt < MAX * 3; attempt += 1) expect((await ping(service)).status).toBe(200);
    expect((await ping(service)).status).toBe(429);
    expect([...buckets.keys()]).toEqual([expect.stringMatching(/^.*rl:ardent:subject:service:[a-f0-9]{64}$/)]);
    expect(userinfoCalls).toBe(0);
  });
});

describe('Retry-After', () => {
  afterEach(() => vi.restoreAllMocks());

  it('names when a slot frees, counting refused requests, instead of always the whole window', async () => {
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    // MAX requests spread over 40 seconds, then one more at 45 s is refused.
    for (let attempt = 0; attempt < MAX; attempt += 1) {
      clock = 1_000_000 + attempt * 2_000;
      expect((await call()).status).toBe(200);
    }
    clock = 1_045_000;
    const refused = await call();
    expect(refused.status).toBe(429);
    // The bucket holds MAX + 1 entries; the second oldest (at 1 002 000) leaves at 1 062 000.
    expect(refused.headers.get('Retry-After')).toBe('17');
    // A client that waits that long gets through.
    clock = 1_062_001;
    expect((await call()).status).toBe(200);
  });

  it('keeps a client that ignores it waiting: refused requests stay in the window', async () => {
    let clock = 2_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    await exhaust();
    // Asking every two seconds instead of waiting: after the first burst has left, the refusals
    // themselves still fill the window.
    for (let attempt = 1; attempt <= 40; attempt += 1) {
      clock = 2_000_000 + attempt * 2_000;
      expect((await call()).status).toBe(429);
    }
  });
});

describe('the Ardent bridge budgets', () => {
  const ardent = new Hono<AppVariables>();
  ardent.use('/ardent/*', ardentRateLimitMiddleware());
  ardent.get('/ardent/profiles', (c) => c.text('ok'));
  ardent.post('/ardent/installations/node-1/profiles/writer/action', (c) => c.text('ok'));
  const read = (token: string) => ardent.request('/ardent/profiles', { headers: { Authorization: `Bearer ${token}` } }, INGRESS as object);
  const act = (token: string) => ardent.request('/ardent/installations/node-1/profiles/writer/action', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }, INGRESS as object);

  it('lets a person read far more than they may change, in separate buckets', async () => {
    const alice = await mint('alice-subject');
    expect(ARDENT_RATE_LIMITS.read.max).toBeGreaterThanOrEqual(ARDENT_RATE_LIMITS.action.max * 10);
    for (let attempt = 0; attempt < ARDENT_RATE_LIMITS.read.max; attempt += 1) expect((await read(alice)).status).toBe(200);
    expect((await read(alice)).status).toBe(429);
    // Reading up to the limit leaves every action available.
    for (let attempt = 0; attempt < ARDENT_RATE_LIMITS.action.max; attempt += 1) expect((await act(alice)).status).toBe(200);
    const refused = await act(alice);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('Retry-After')).toBeTruthy();
    expect([...buckets.keys()].sort()).toEqual([expect.stringMatching(/rl:ardent-read:subject:[a-f0-9]{64}$/), expect.stringMatching(/rl:ardent:subject:[a-f0-9]{64}$/)].sort());
  });

  it('gives a linked service identity larger read and action budgets', async () => {
    const service = await mintService('ardent-studio');
    for (let attempt = 0; attempt < ARDENT_RATE_LIMITS.action.serviceMax; attempt += 1) expect((await act(service)).status).toBe(200);
    expect((await act(service)).status).toBe(429);
    for (let attempt = 0; attempt < ARDENT_RATE_LIMITS.action.serviceMax + 1; attempt += 1) expect((await read(service)).status).toBe(200);
    expect(ARDENT_RATE_LIMITS.read.serviceMax).toBeGreaterThan(ARDENT_RATE_LIMITS.action.serviceMax);
  });
});

describe('the assistant, file, cron, skill and log ceilings', () => {
  const api = new Hono<AppVariables>();
  const v1 = new Hono<AppVariables>();
  mountConsoleRateLimits(v1);
  for (const path of ['/assistant/unread', '/files/read', '/cron', '/cron/managed-occurrences/admit', '/skills', '/logs/query', '/logs/ingest', '/nodes'])
    v1.all(path, (c) => c.text('ok'));
  v1.all('/cron/:id', (c) => c.text('ok'));
  api.route('/api/v1', v1);
  const call = (method: string, path: string, address = '192.0.2.10') => api.request(`/api/v1${path}`, { method }, { incoming: { socket: { remoteAddress: address, remotePort: 44321, remoteFamily: 'IPv4' } } } as object);
  const until429 = async (method: string, path: string, limit: number) => {
    for (let attempt = 0; attempt < limit; attempt += 1) expect((await call(method, path)).status, `${method} ${path} #${attempt}`).toBe(200);
    return (await call(method, path)).status;
  };

  it('covers each area with a read and a change budget far above page traffic', () => {
    expect(CONSOLE_RATE_LIMITS.map((area) => area.path)).toEqual(['/assistant/*', '/files/*', '/cron/*', '/skills/*', '/logs/*']);
    for (const area of CONSOLE_RATE_LIMITS) {
      expect(area.read, area.path).toBeGreaterThanOrEqual(240);
      expect(area.change, area.path).toBeGreaterThanOrEqual(120);
    }
  });

  it('refuses a client that loops, per area, and keeps reads and changes apart', async () => {
    expect(await until429('GET', '/files/read', 240)).toBe(429);
    // The file reads are used up; file writes, and reads elsewhere, are untouched.
    expect((await call('POST', '/files/read')).status).toBe(200);
    expect((await call('GET', '/skills')).status).toBe(200);
    expect((await call('GET', '/files/read', '192.0.2.11')).status).toBe(200);
    expect(await until429('POST', '/assistant/unread', 120)).toBe(429);
    expect((await call('GET', '/assistant/unread')).status).toBe(200);
  });

  it('counts the log query as a read and gives agents a wide budget for batches', async () => {
    expect(await until429('POST', '/logs/query', 300)).toBe(429);
    expect(await until429('POST', '/logs/ingest', 600)).toBe(429);
  });

  it('puts no ceiling on an agent settling its cron occurrences, or on routes outside the list', async () => {
    for (let attempt = 0; attempt < 700; attempt += 1) expect((await call('POST', '/cron/managed-occurrences/admit')).status).toBe(200);
    for (let attempt = 0; attempt < 700; attempt += 1) expect((await call('GET', '/nodes')).status).toBe(200);
    expect(await until429('PATCH', '/cron/job-1', 120)).toBe(429);
  });
});

describe('trusted proxies (MAGNUS_TRUSTED_PROXIES)', () => {
  const PROXY = { incoming: { socket: { remoteAddress: '10.0.0.5', remotePort: 44321, remoteFamily: 'IPv4' } } };

  it('reads X-Forwarded-For only from a configured proxy, from the right', async () => {
    vi.stubEnv('MAGNUS_TRUSTED_PROXIES', '10.0.0.0/8');
    await call(undefined, { 'x-forwarded-for': '203.0.113.50' }, PROXY);
    // A client-written prefix left of the address the proxy appended changes nothing.
    await call(undefined, { 'x-forwarded-for': '198.51.100.1, 203.0.113.50' }, PROXY);
    // The ingress peer itself is not a trusted proxy: its header is ignored.
    await call(undefined, { 'x-forwarded-for': '203.0.113.51' });
    expect([...buckets.keys()].map((key) => key.split(':').at(-1)).sort()).toEqual(['192.0.2.10', '203.0.113.50']);
    expect(buckets.get([...buckets.keys()].find((key) => key.endsWith('203.0.113.50'))!)).toHaveLength(2);
  });

  it('gives clients behind the proxy separate budgets, and charges the proxy when it sends no header', async () => {
    vi.stubEnv('MAGNUS_TRUSTED_PROXIES', 'private');
    for (let attempt = 0; attempt < MAX; attempt += 1) expect((await call(undefined, { 'x-forwarded-for': '203.0.113.60' }, PROXY)).status).toBe(200);
    expect((await call(undefined, { 'x-forwarded-for': '203.0.113.60' }, PROXY)).status).toBe(429);
    expect((await call(undefined, { 'x-forwarded-for': '203.0.113.61' }, PROXY)).status).toBe(200);
    await call(undefined, {}, PROXY);
    expect([...buckets.keys()].some((key) => key.endsWith(':10.0.0.5'))).toBe(true);
  });

  it('keys every IPv6 address separately, in canonical form', async () => {
    const v6 = (address: string) => ({ incoming: { socket: { remoteAddress: address, remotePort: 44321, remoteFamily: 'IPv6' } } });
    await call(undefined, {}, v6('2001:db8:1:2::10'));
    await call(undefined, {}, v6('2001:DB8:1:2:0::11'));
    expect([...buckets.keys()].sort()).toEqual([expect.stringMatching(/rl:hermes:2001:db8:1:2::10$/), expect.stringMatching(/rl:hermes:2001:db8:1:2::11$/)]);
  });

  it('is refused at startup when an entry is not an address or range', () => {
    expect(() => loadEnv({ MAGNUS_TRUSTED_PROXIES: '10.0.0.0/8, proxy.example.com' })).toThrow(/proxy\.example\.com/);
  });
});

describe('when Redis is unavailable', () => {
  it('limits ordinary routes per process with the same budget and reports the failure', async () => {
    redisState.down = true;
    for (let attempt = 0; attempt < MAX; attempt += 1) expect((await call()).status).toBe(200);
    const refused = await call();
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: 'RATE_LIMITED', message: 'Too many requests. Please try again later.' });
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    expect(getRateLimitHealth()).toMatchObject({ status: 'warn' });
  });

  it('treats an error reply as unavailable, never as allowed', async () => {
    redisState.replyError = true;
    // Another peer than the test above, whose fallback bucket this process still holds.
    const peer = { incoming: { socket: { remoteAddress: '192.0.2.20', remotePort: 44321, remoteFamily: 'IPv4' } } };
    for (let attempt = 0; attempt < MAX; attempt += 1) expect((await call(undefined, {}, peer)).status).toBe(200);
    expect((await call(undefined, {}, peer)).status).toBe(429);
    expect(buckets.size).toBe(0);
    expect(getRateLimitHealth()).toMatchObject({ status: 'warn', message: 'Redis unavailable for rate limiting' });
  });

  it('answers 503 on a fail-closed route, for a connection failure and for an error reply', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const strict = new Hono<AppVariables>();
    strict.use('/agent/*', rateLimitMiddleware({ windowMs: 60_000, max: MAX, keyPrefix: 'rl:agent', failClosed: true }));
    strict.get('/agent/ping', (c) => c.text('ok'));
    for (const failure of ['down', 'replyError'] as const) {
      redisState.down = failure === 'down';
      redisState.replyError = failure === 'replyError';
      const response = await strict.request('/agent/ping', {}, INGRESS as object);
      expect(response.status, failure).toBe(503);
      expect(await response.json()).toEqual({ error: 'RATE_LIMIT_UNAVAILABLE', message: 'Rate limiter is unavailable for this sensitive endpoint.' });
    }
  });
});

describe('the Redis window', () => {
  it('keeps at most max + 1 entries per key, so a flood of refusals cannot grow it', async () => {
    await exhaust();
    for (let attempt = 0; attempt < MAX * 5; attempt += 1) expect((await call()).status).toBe(429);
    expect([...buckets.values()].map((entries) => entries.length)).toEqual([MAX + 1]);
  });
});
