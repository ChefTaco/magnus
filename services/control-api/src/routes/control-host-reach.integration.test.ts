import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../queue/workers.js', () => ({ enqueueCommand: vi.fn(async () => undefined) }));
vi.mock('../middleware/rate-limit.js', () => ({
  rateLimitMiddleware: () => async (_c: unknown, next: () => Promise<void>) => next(),
  ardentRateLimitMiddleware: () => async (_c: unknown, next: () => Promise<void>) => next(),
  mountConsoleRateLimits: () => undefined,
  rateLimitClientAddress: () => '192.0.2.200',
  getRateLimitHealth: () => ({ status: 'pass', message: 'not limited in this suite', lastErrorAt: null }),
}));

const ROLES = ['VIEWER', 'OPERATOR', 'ADMIN'] as const;
type Role = (typeof ROLES)[number];
type Caller = Role | 'PLUGIN';
const CONTROL_ADDRESS = '192.0.2.77';
const OTHER_ADDRESS = '192.0.2.78';
const PLUGIN_TOKEN = 'fixture-plugin-operator-token-for-control-host-test';
const REFUSED = 'CONTROL_HOST_ADMIN_ONLY';

/**
 * Every console route that reaches a node, called against the node that is the control host:
 * a caller below ADMIN is refused (or, on a fleet-wide scan, the control host is left out), no
 * request leaves for that host's agent, and an administrator is not stopped by this rule.
 */
describe.skipIf(!process.env['TEST_DATABASE_URL'])('routes that reach the control host node', () => {
  const prefix = `ctl-host-${randomUUID().slice(0, 13)}`;
  const control = `${prefix}-control`;
  const other = `${prefix}-other`;
  let home: string;
  let db: ReturnType<typeof import('../db/index.js')['getDb']>;
  let app: typeof import('../server.js')['app'];
  let tokens: Record<Caller, string>;
  let cronId: string;
  let roleId: string;
  let fileId: string;
  /** Requests that left for an agent, with the role they ran for: `ROLE METHOD host/route`. Work a request leaves behind keeps its role. */
  const sent: string[] = [];
  const sentBy = (role: Role, address: string) => sent.filter((entry) => entry.startsWith(`${role} `) && entry.includes(` ${address}/`))
    .map((entry) => entry.slice(role.length + 1));
  let ownedBy: (role: Role) => Promise<{ commands: number; crons: number }>;

  async function call(caller: Caller, method: string, path: string, body?: unknown) {
    const response = await app.request(`/api/v1${path}`, {
      method,
      headers: { Authorization: `Bearer ${tokens[caller]}`, 'x-idempotency-key': randomUUID(), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* a non-JSON body stays in text */ }
    return { status: response.status, text, code: (json?.error?.code ?? json?.error ?? '') as string };
  }

  beforeAll(async () => {
    const url = process.env['TEST_DATABASE_URL']!;
    if (!new URL(url).pathname.startsWith('/magnus_ideas')) throw new Error('Disposable magnus_ideas database required');
    process.env['DATABASE_URL'] = url;
    home = mkdtempSync(join(tmpdir(), 'magnus-control-host-'));
    vi.stubEnv('MAGNUS_HOME', home);
    vi.stubEnv('JWT_SECRET', 'fixture-control-host-jwt-secret-at-least-32');
    vi.stubEnv('API_SECRET', 'fixture-control-host-api-secret-at-least-32');
    vi.stubEnv('AUDIT_HMAC_SECRET', 'fixture-control-host-audit-at-least-32');
    vi.stubEnv('CREDENTIAL_ROTATION_KEY', 'fixture-control-host-rotation-at-least-32');
    vi.stubEnv('NODE_MANAGER_SECRET', 'fixture-control-host-node-manager-at-least-32');
    vi.stubEnv('WEBHOOK_ENCRYPTION_KEY', 'fixture-control-host-webhook-key-at-least-32');
    // Agents here hold no node key: the shared secret authenticates, as compat mode allows.
    vi.stubEnv('NODE_AUTH_MODE', 'compat');
    vi.stubEnv('CONTROL_HOST_NODE_ENABLED', 'false');
    vi.stubEnv('MAGNUS_PLUGIN_API_ENABLED', 'true');
    vi.stubEnv('MAGNUS_PLUGIN_OPERATOR_TOKEN_SHA256', createHash('sha256').update(PLUGIN_TOKEN).digest('hex'));
    vi.stubEnv('MAGNUS_PLUGIN_READ_TOKEN_DIGESTS_JSON', JSON.stringify({ reader: createHash('sha256').update('fixture-plugin-read-token').digest('hex') }));
    // No agent listens in this suite: every request to one is recorded and refused.
    const { currentCaller } = await import('../services/caller-context.js');
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = input instanceof Request ? input : null;
      const target = new URL(request ? request.url : String(input));
      if (target.hostname !== CONTROL_ADDRESS && target.hostname !== OTHER_ADDRESS) return realFetch(input, init);
      sent.push(`${currentCaller()?.role ?? 'SERVER'} ${(request?.method ?? init?.method ?? 'GET').toUpperCase()} ${target.hostname}${target.pathname.replace('/api/v1', '')}`);
      return new Response(JSON.stringify({ success: false, error: { code: 'FIXTURE_NO_AGENT', message: 'no agent in this suite' } }),
        { status: 400, headers: { 'content-type': 'application/json' } });
    });

    db = (await import('../db/index.js')).getDb();
    app = (await import('../server.js')).app;
    const { signUserToken } = await import('../middleware/auth.js');
    const { passwordSessionStamp } = await import('../middleware/user-status.js');
    tokens = { PLUGIN: PLUGIN_TOKEN } as typeof tokens;
    for (const role of ROLES) {
      const id = `${prefix}-${role}`;
      await db.user.create({ data: { id, email: `${id}@example.com`, name: role, role, password: 'fixture-password-hash' } });
      tokens[role] = await signUserToken({ userId: id, email: `${id}@example.com`, role, sessionStamp: passwordSessionStamp('fixture-password-hash') });
    }
    const now = new Date();
    const node = (id: string, ipAddress: string, metadata: object) => ({ id, name: id, hostname: `${id}.example.com`, ipAddress, os: 'linux', arch: 'x64',
      token: `node-${randomUUID()}`, status: 'ONLINE' as const, lastHeartbeatAt: now, tags: '[]', metadata: JSON.stringify(metadata) });
    await db.node.create({ data: node(control, CONTROL_ADDRESS, { managedControlHost: true, rack: 'a1' }) });
    await db.node.create({ data: node(other, OTHER_ADDRESS, {}) });
    cronId = (await db.cronJob.create({ data: { nodeId: control, name: `${prefix}-job`, schedule: '0 3 * * *', command: '/usr/bin/true', createdBy: `${prefix}-ADMIN` } })).id;
    roleId = (await db.role.create({ data: { name: `${prefix}-role` } })).id;
    fileId = (await db.libraryFile.create({ data: { name: `${prefix}-file`, fileName: 'fixture.json', mimeType: 'application/json',
      content: JSON.stringify({ name: 'fixture' }), createdBy: `${prefix}-ADMIN` } })).id;
    (await import('../services/control-host-reach.js')).invalidateControlHostNodes();
    ownedBy = async (role) => ({
      commands: await db.remoteCommand.count({ where: { nodeId: { in: [control, other] }, createdBy: `${prefix}-${role}` } }),
      crons: await db.cronJob.count({ where: { nodeId: control, createdBy: `${prefix}-${role}` } }),
    });
  }, 60_000);

  afterAll(async () => {
    if (db) {
      await db.remoteCommand.deleteMany({ where: { nodeId: { in: [control, other] } } });
      await db.cronJob.deleteMany({ where: { nodeId: { in: [control, other] } } });
      await db.node.deleteMany({ where: { OR: [{ id: { in: [control, other] } }, { name: { startsWith: prefix } }] } });
      await db.role.deleteMany({ where: { name: { startsWith: prefix } } });
      await db.libraryFile.deleteMany({ where: { name: { startsWith: prefix } } });
      await db.user.deleteMany({ where: { id: { startsWith: prefix } } });
      await (await import('../db/index.js')).disconnectDb();
    }
    if (home) rmSync(home, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  beforeEach(() => { sent.length = 0; });

  /** Routes that name their target: refused whole for a caller below ADMIN. */
  const TARGETED: Array<[what: string, method: string, path: () => string, body?: () => unknown]> = [
    ['read a file', 'GET', () => `/files/read?nodeId=${control}&filePath=${encodeURIComponent('/srv/app/config.yml')}`],
    ['write a file', 'POST', () => '/files/update', () => ({ nodeIds: [control], filePath: '/srv/app/config.yml', content: 'x' })],
    ['write a file to several nodes, the control host among them', 'POST', () => '/files/update', () => ({ nodeIds: [other, control], filePath: '/srv/app/config.yml', content: 'x' })],
    ['run a command', 'POST', () => '/commands', () => ({ nodeIds: [control], command: '/usr/bin/id', args: [] })],
    ['run a command on several nodes, the control host among them', 'POST', () => '/commands', () => ({ nodeIds: [other, control], command: '/usr/bin/id', args: [] })],
    ['run a quick command', 'POST', () => `/quick-command/${control}/exec`, () => ({ command: '/usr/bin/uptime', args: [], timeoutSeconds: 60 })],
    ['create a cron job', 'POST', () => '/cron', () => ({ nodeId: control, name: `${prefix}-new`, schedule: '0 4 * * *', command: '/usr/bin/true' })],
    ['change a cron job', 'PATCH', () => `/cron/${cronId}`, () => ({ schedule: '0 5 * * *' })],
    ['delete a cron job', 'DELETE', () => `/cron/${cronId}`],
    ['assign a role', 'POST', () => `/roles/${roleId}/assign`, () => ({ nodeIds: [control], defer: true })],
    ['apply a role', 'POST', () => `/roles/${roleId}/apply`, () => ({ nodeIds: [control] })],
    ['remove a role', 'POST', () => `/roles/${roleId}/unassign`, () => ({ nodeIds: [control] })],
    ['start a rollout', 'POST', () => '/rollouts', () => ({ type: 'command', strategy: 'all_at_once', nodeIds: [other, control], metadata: { command: '/usr/bin/id' } })],
    ['push a skill', 'POST', () => '/skills/push', () => ({ nodeIds: [control], skillName: `${prefix}-skill` })],
    ['deploy library content', 'POST', () => '/library/deploy', () => ({ fileId, nodeIds: [control] })],
    ['turn on system updates', 'POST', () => `/nodes/${control}/system-updates/enable`],
    ['create a Linux user', 'POST', () => `/nodes/${control}/provision-user`, () => ({ username: 'deploy', password: 'fixture-user-password' })],
    ['change a Linux user\'s password', 'POST', () => `/nodes/${control}/change-password`, () => ({ username: 'deploy', password: 'fixture-user-password' })],
    ['scan for drift', 'POST', () => '/drift/scan', () => ({ nodeId: control, checks: [{ type: 'file', name: '/etc/hosts', expected: 'x' }] })],
    ['profile processes', 'GET', () => `/profiling/${control}`],
    ['change the node record', 'PATCH', () => `/nodes/${control}`, () => ({ tags: ['x'], metadata: { rack: 'b2' } })],
    // The same address again: for an administrator nothing changes, so the later cases still find the node.
    ['re-address the node', 'POST', () => `/nodes/${control}/repair-address`, () => ({ ipAddress: CONTROL_ADDRESS, resolveDns: false })],
    ['register a second record at this host\'s own address', 'POST', () => '/nodes/register', () => ({ name: `${prefix}-alias`, hostname: `${prefix}-alias.example.com`, ipAddress: '127.0.0.1' })],
  ];

  describe.each(TARGETED)('%s', (_what, method, path, body) => {
    it('is refused for an OPERATOR, and nothing leaves for the control host', async () => {
      const before = await ownedBy('OPERATOR');
      const response = await call('OPERATOR', method, path(), body?.());
      expect([response.status, response.code], response.text).toEqual([403, REFUSED]);
      expect(sent.filter((entry) => entry.startsWith('OPERATOR '))).toEqual([]);
      // Nothing was stored for later either, not even for the other targets of the same request.
      expect(await ownedBy('OPERATOR')).toEqual(before);
    });

    it('is not stopped by this rule for an ADMIN', async () => {
      const response = await call('ADMIN', method, path(), body?.());
      expect(response.code, response.text).not.toBe(REFUSED);
      expect(response.status).not.toBe(401);
    });
  });

  it('refuses the plugin operator credential on the control host even for a reviewed command, and holds it to reviewed commands elsewhere', async () => {
    const reviewed = { command: '/usr/bin/uptime', args: [], timeoutSeconds: 60 };
    const queuedByPlugin = () => db.remoteCommand.count({ where: { nodeId: { in: [control, other] }, createdBy: 'service:magnus-plugin-operator' } });

    // The credential is mapped to OPERATOR: on the control host the reviewed command is refused too.
    const onControl = await call('PLUGIN', 'POST', '/commands', { nodeIds: [control], ...reviewed });
    expect([onControl.status, onControl.code], onControl.text).toEqual([403, REFUSED]);
    const withControl = await call('PLUGIN', 'POST', '/commands', { nodeIds: [other, control], ...reviewed });
    expect([withControl.status, withControl.code], withControl.text).toEqual([403, REFUSED]);
    // A command outside the reviewed list is refused as such on any node.
    for (const nodeId of [control, other]) {
      const unreviewed = await call('PLUGIN', 'POST', '/commands', { nodeIds: [nodeId], command: '/usr/bin/id', args: [], timeoutSeconds: 60 });
      expect([unreviewed.status, unreviewed.code], unreviewed.text).toEqual([403, 'COMMAND_NOT_REVIEWED']);
    }
    expect(await queuedByPlugin()).toBe(0);

    // On another node the reviewed command is queued.
    const onOther = await call('PLUGIN', 'POST', '/commands', { nodeIds: [other], ...reviewed });
    expect(onOther.status, onOther.text).toBe(201);
    expect(await db.remoteCommand.findMany({ where: { createdBy: 'service:magnus-plugin-operator', nodeId: { in: [control, other] } }, select: { nodeId: true, command: true } }))
      .toEqual([{ nodeId: other, command: '/usr/bin/uptime' }]);
  });

  /** Fleet-wide routes: they go on for the other nodes and leave the control host out. */
  describe.each([
    ['list skills on every node', 'POST', '/scan/skills', '/skills'],
    ['list cron jobs on every node', 'POST', '/scan/cron', '/cron/all-users'],
    ['list Linux users on every node', 'GET', '/nodes/scan-users', '/users'],
    ['profile every node', 'GET', '/profiling', '/profiling'],
  ])('%s', (_what, method, path, agentRoute) => {
    it('skips the control host for an OPERATOR and still asks the other node', async () => {
      const response = await call('OPERATOR', method, path);
      expect(response.code, response.text).not.toBe(REFUSED);
      expect(sentBy('OPERATOR', CONTROL_ADDRESS)).toEqual([]);
      expect(sentBy('OPERATOR', OTHER_ADDRESS)).toContain(`GET ${OTHER_ADDRESS}${agentRoute}`);
    }, 30_000);

    it('asks the control host too for an ADMIN', async () => {
      await call('ADMIN', method, path);
      expect(sentBy('ADMIN', CONTROL_ADDRESS)).toContain(`GET ${CONTROL_ADDRESS}${agentRoute}`);
    }, 30_000);
  });

  /** Status reads stay open to every role that may call the route. */
  it.each([
    ['VIEWER', 'GET', () => `/nodes/${control}/software`, '/health/software'],
    ['OPERATOR', 'GET', () => `/nodes/${control}/software`, '/health/software'],
    ['OPERATOR', 'GET', () => `/ops/storage-evidence/${control}?mount=${encodeURIComponent('/')}`, '/storage-evidence'],
  ] as Array<[Caller, string, () => string, string]>)('%s may still read status: %s %s', async (caller, method, path, agentRoute) => {
    const response = await call(caller, method, path());
    expect(response.code, response.text).not.toBe(REFUSED);
    expect(sentBy(caller as Role, CONTROL_ADDRESS)).toContain(`GET ${CONTROL_ADDRESS}${agentRoute}`);
  }, 30_000);

  it('applies to no other node', async () => {
    const response = await call('OPERATOR', 'GET', `/files/read?nodeId=${other}&filePath=${encodeURIComponent('/srv/app/config.yml')}`);
    expect(response.code, response.text).not.toBe(REFUSED);
    expect(sentBy('OPERATOR', OTHER_ADDRESS)).toContain(`GET ${OTHER_ADDRESS}/files/read`);
    const queued = await call('OPERATOR', 'POST', '/commands', { nodeIds: [other], command: '/usr/bin/id', args: [] });
    expect(queued.status, queued.text).toBe(201);
    expect((await ownedBy('OPERATOR')).commands).toBe(1);
  });

  it('keeps the marker of the server\'s own host whatever a client sends as metadata', async () => {
    const dropped = await call('ADMIN', 'PATCH', `/nodes/${control}`, { metadata: { rack: 'c3' } });
    expect(dropped.status, dropped.text).toBe(200);
    expect(JSON.parse((await db.node.findUniqueOrThrow({ where: { id: control } })).metadata ?? '{}')).toEqual({ rack: 'c3', managedControlHost: true });
    const claimed = await call('OPERATOR', 'PATCH', `/nodes/${other}`, { metadata: { managedControlHost: true, rack: 'd4' } });
    expect(claimed.status, claimed.text).toBe(200);
    expect(JSON.parse((await db.node.findUniqueOrThrow({ where: { id: other } })).metadata ?? '{}')).toEqual({ rack: 'd4' });
    const registered = await call('OPERATOR', 'POST', '/nodes/register', { name: `${prefix}-new`, hostname: `${prefix}-new.example.com`, ipAddress: '198.51.100.9',
      metadata: { managedControlHost: true } });
    expect(registered.status, registered.text).toBe(201);
    expect(JSON.parse((await db.node.findUniqueOrThrow({ where: { name: `${prefix}-new` } })).metadata ?? '{}')).toEqual({});
  });

  it('refuses at dispatch a command an OPERATOR stored for the control host earlier', async () => {
    const { assertQueuedCommandReach } = await import('../services/control-host-reach.js');
    const stored = { nodeId: control, createdBy: `${prefix}-OPERATOR`, approvedBy: null };
    await expect(assertQueuedCommandReach(stored)).rejects.toThrow(/Only an administrator may run commands there/);
    await expect(assertQueuedCommandReach({ ...stored, approvedBy: `${prefix}-ADMIN` })).resolves.toBeUndefined();
    await expect(assertQueuedCommandReach({ ...stored, createdBy: `${prefix}-ADMIN` })).resolves.toBeUndefined();
    await expect(assertQueuedCommandReach({ ...stored, nodeId: other })).resolves.toBeUndefined();
  });
});
