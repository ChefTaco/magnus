import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  nodes: [] as Array<{ id: string; name: string; hostname: string; ipAddress: string; metadata: string | null }>,
  users: [] as Array<{ id: string; email: string; role: string }>,
  nodeReads: 0,
}));
vi.mock('../db/index.js', () => ({ getDb: () => ({
  node: { findMany: async () => { db.nodeReads += 1; return db.nodes; } },
  user: { findFirst: async ({ where }: { where: { OR: Array<{ id?: string; email?: string }> } }) =>
    db.users.find((user) => where.OR.some((clause) => clause.id === user.id || clause.email === user.email)) ?? null },
}) }));
vi.mock('../config/rehearsal.js', () => ({ assertLiveExecution: () => undefined }));
vi.mock('./node-auth-config.js', () => ({ nodeAuthMode: () => 'compat' }));
vi.mock('./node-server-key.js', () => ({ serverSigningKey: () => { throw new Error('no key in this test'); } }));
vi.mock('./node-legacy-use.js', () => ({ recordLegacyUse: () => undefined }));
vi.mock('../utils/env.js', async (original) => ({ ...await original<object>(), getNodeManagerSecret: () => 'fixture-node-secret' }));

const reach = await import('./control-host-reach.js');
const { runAsServer, runWithCaller } = await import('./caller-context.js');
const { agentAuthHeaders, agentFetch, unsignedAgentAuthHeaders } = await import('./node-agent-auth.js');

const CONTROL = 'node-control';
const OTHER = 'node-other';
const admin = { userId: 'user-admin', role: 'ADMIN' as const };
const operator = { userId: 'user-operator', role: 'OPERATOR' as const };
const viewer = { userId: 'user-viewer', role: 'VIEWER' as const };
const service = { userId: 'service:magnus-plugin-operator', role: 'OPERATOR' as const };
const url = (path: string, node = '192.0.2.77') => `https://${node}:4100/api/v1${path}`;
const refusal = { status: 403, code: 'CONTROL_HOST_ADMIN_ONLY' };
const local = { addresses: new Set(['127.0.0.1', '::1', '0.0.0.0', '::', '192.0.2.77']), names: new Set(['localhost', 'magnus.example.com']),
  nodeName: 'magnus', configured: new Set(['listed.example.com', 'node-listed']) };
const record = (overrides: Partial<{ id: string; name: string; hostname: string; ipAddress: string; metadata: string | null }> = {}) =>
  ({ id: 'node-x', name: 'worker', hostname: 'worker.example.com', ipAddress: '192.0.2.10', metadata: '{}', ...overrides });

beforeEach(() => {
  reach.setControlHostNodesForTest([CONTROL]);
  db.nodes = []; db.users = []; db.nodeReads = 0;
  vi.unstubAllEnvs();
});

describe('which inventory record is the control host', () => {
  it.each([
    ['the record the server marked as its own host', record({ metadata: '{"managedControlHost":true,"other":1}' })],
    ['a record at a loopback address', record({ ipAddress: '127.0.0.1' })],
    ['a record at another loopback address', record({ ipAddress: '127.8.9.10' })],
    ['a record at the unspecified address, which dials this host', record({ ipAddress: '0.0.0.0' })],
    ['a record at one of this host\'s interface addresses', record({ ipAddress: '192.0.2.77' })],
    ['a record at bracketed IPv6 loopback', record({ ipAddress: '[::1]' })],
    ['a record dialed by this host\'s own name', record({ ipAddress: 'MAGNUS.example.com' })],
    ['a record with this host\'s host name', record({ hostname: 'magnus.example.com' })],
    ['a record under the control host\'s node name', record({ name: 'Magnus' })],
    ['a record the operator listed by host name', record({ hostname: 'listed.example.com' })],
    ['a record the operator listed by id', record({ id: 'node-listed' })],
  ])('%s', (_label, node) => {
    expect(reach.isControlHostRecord(node, local)).toBe(true);
  });

  it.each([
    ['an ordinary node', record()],
    ['a node whose metadata only mentions the marker', record({ metadata: '{"managedControlHost":"true"}' })],
    ['a node with unreadable metadata', record({ metadata: '{not json' })],
    ['a node whose name contains the control host\'s', record({ name: 'magnus-2', hostname: 'magnus-2.example.com' })],
  ])('not %s', (_label, node) => {
    expect(reach.isControlHostRecord(node, local)).toBe(false);
  });

  it('reads the operator\'s list from MAGNUS_CONTROL_HOST_NODES', () => {
    vi.stubEnv('MAGNUS_CONTROL_HOST_NODES', ' Host-A.example.com , node-7 ');
    expect([...reach.localHostIdentity().configured]).toEqual(['host-a.example.com', 'node-7']);
    expect(reach.localHostIdentity().addresses.has('127.0.0.1')).toBe(true);
  });

  it('reads the inventory for a caller below ADMIN only, and keeps the answer for a while', async () => {
    reach.setControlHostNodesForTest(null);
    db.nodes = [record({ id: 'node-marked', metadata: '{"managedControlHost":true}' }), record({ id: 'node-plain' })];
    await runWithCaller(admin, () => reach.prepareNodeReach());
    await reach.prepareNodeReach();
    expect(db.nodeReads).toBe(0);
    await runWithCaller(operator, () => reach.prepareNodeReach());
    await runWithCaller(viewer, () => reach.prepareNodeReach());
    expect(db.nodeReads).toBe(1);
    expect(reach.isControlHostNode('node-marked')).toBe(true);
    expect(reach.isControlHostNode('node-plain')).toBe(false);
    reach.invalidateControlHostNodes();
    await runWithCaller(operator, () => reach.prepareNodeReach());
    expect(db.nodeReads).toBe(2);
  });
});

/** Every agent route the server calls (sdk/node-api-client.ts and the direct fetches), and who may call it on the control host. */
const AGENT_ROUTES: Array<[method: string, path: string, body: string | undefined, open: boolean]> = [
  ['GET', '/ping', undefined, true],
  ['GET', '/health/collect', undefined, true],
  ['GET', '/health/software', undefined, true],
  ['GET', '/hermes/state?hermesHome=x', undefined, true],
  ['GET', '/codex/state', undefined, true],
  ['GET', '/ardent/state', undefined, true],
  ['GET', '/storage-evidence?mount=%2F', undefined, true],
  ['GET', '/network-info', undefined, true],
  ['GET', '/commands/receipts/cmd-1', undefined, true],
  ['GET', '/commands/receipts/cmd-1/trace?nonce=n', undefined, true],
  ['GET', '/agent-upgrade/preflight', undefined, true],
  ['GET', '/commands/managed-http', undefined, true],
  ['GET', '/ardent/profiles/writer/api/status', undefined, true],
  ['GET', '/ardent/profiles/writer/context', undefined, true],
  ['GET', '/ardent/profiles/writer/skill-receipts', undefined, true],
  ['POST', '/commands/managed-http', JSON.stringify({ method: 'POST', path: '/ardent/action', body: '{}' }), true],
  ['GET', '/files/read?path=%2Fopt%2Fmagnus%2F.env', undefined, false],
  ['GET', '/cron', undefined, false],
  ['GET', '/cron/all-users', undefined, false],
  ['GET', '/skills', undefined, false],
  ['GET', '/users', undefined, false],
  ['GET', '/profiling', undefined, false],
  ['GET', '/profiling/heap', undefined, false],
  ['GET', '/embermend/capabilities', undefined, false],
  ['GET', '/embermend/results/op-1', undefined, false],
  ['GET', '/hiveskills/targets/writer', undefined, false],
  ['GET', '/codex/device-auth/session-1', undefined, false],
  ['GET', '/ardent/profiles/../../files/read', undefined, false],
  ['POST', '/commands/execute', '{"command":"id"}', false],
  ['POST', '/commands/receipts/cmd-1/reconcile', '{}', false],
  ['POST', '/commands/enrollment-drain', '{}', false],
  ['POST', '/cron/enrollment-stage', '{}', false],
  ['POST', '/cron/enrollment-drain', '{}', false],
  ['POST', '/cron/source-reconciliation', '{}', false],
  ['POST', '/drift/scan', '{"checks":[]}', false],
  ['POST', '/terminal/session', '{}', false],
  ['POST', '/files/write', '{}', false],
  ['POST', '/users/provision', '{}', false],
  ['POST', '/ardent/action', '{}', false],
  ...['/files/write', '/cron/sync', '/cron/managed-sync', '/cron/managed-activate', '/cron/managed-revoke', '/skills/install', '/health/system-updates/enable',
    '/hermes/install', '/hermes/configure', '/hermes/update', '/hermes/uninstall', '/codex/update', '/codex/logout', '/codex/device-auth',
    '/embermend/action', '/hiveskills/sync', '/security-response', '/agent-upgrade', '/users/provision', '/users/password']
    .map((path): [string, string, string, boolean] => ['POST', '/commands/managed-http', JSON.stringify({ method: 'POST', path }), false]),
  ['POST', '/commands/managed-http', JSON.stringify({ method: 'DELETE', path: '/skills/backup' }), false],
  ['POST', '/commands/managed-http', JSON.stringify({ method: 'PATCH', path: '/cron/nightly' }), false],
  ['POST', '/commands/managed-http', JSON.stringify({ method: 'DELETE', path: '/ardent/action' }), false],
  ['POST', '/commands/managed-http', JSON.stringify({ method: 'POST', path: '/ardent/action/../files/write' }), false],
  ['POST', '/commands/managed-http', 'not json', false],
  ['POST', '/commands/managed-http', undefined, false],
];

describe('a request to the control host\'s agent, where it is signed', () => {
  const sign = (caller: Parameters<typeof runWithCaller>[0] | null, node: string, method: string, path: string, body?: string) => {
    const build = () => agentAuthHeaders({ nodeId: node }, method, url(path), body ?? '');
    return caller ? runWithCaller(caller, build) : build();
  };

  it.each(AGENT_ROUTES)('%s %s %s: open to a caller below ADMIN = %s', (method, path, body, open) => {
    for (const caller of [operator, viewer, service]) {
      if (open) expect(sign(caller, CONTROL, method, path, body)).toHaveProperty('x-node-token');
      else expect(() => sign(caller, CONTROL, method, path, body)).toThrow(expect.objectContaining(refusal));
    }
    // An administrator, the server's own work, and any other node are never refused here.
    expect(sign(admin, CONTROL, method, path, body)).toHaveProperty('x-node-token');
    expect(sign(null, CONTROL, method, path, body)).toHaveProperty('x-node-token');
    expect(sign(operator, OTHER, method, path, body)).toHaveProperty('x-node-token');
  });

  it('covers the unsigned path and fetch as well', async () => {
    expect(() => runWithCaller(operator, () => unsignedAgentAuthHeaders({ nodeId: CONTROL }, 'POST', url('/commands/managed-http'), 'old agent')))
      .toThrow(expect.objectContaining(refusal));
    expect(runWithCaller(admin, () => unsignedAgentAuthHeaders({ nodeId: CONTROL }, 'POST', url('/commands/managed-http'), 'old agent')))
      .toHaveProperty('x-node-token');
    const fetched = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetched);
    await expect(runWithCaller(operator, () => agentFetch({ nodeId: CONTROL }, url('/terminal/session'), { method: 'POST', body: '{}' })))
      .rejects.toMatchObject(refusal);
    expect(fetched).not.toHaveBeenCalled();
    await runWithCaller(operator, () => agentFetch({ nodeId: CONTROL }, url('/network-info')));
    await runWithCaller(admin, () => agentFetch({ nodeId: CONTROL }, url('/terminal/session'), { method: 'POST', body: '{}' }));
    expect(fetched).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  it('judges work a signed approval dispatches as the server\'s own, not by the relay that delivered it', async () => {
    const relay = { userId: 'service:magnus-plugin-read:approvals', role: 'VIEWER' as const };
    await runWithCaller(relay, async () => {
      await expect(reach.assertNodeOperationReach(CONTROL, 'run a rollout')).rejects.toMatchObject(refusal);
      await expect(runAsServer(async () => { await reach.assertNodeOperationReach(CONTROL, 'run a rollout'); await reach.assertNodeCommandReach(CONTROL); }))
        .resolves.toBeUndefined();
      // Leaving the caller is scoped: the rest of the request still runs for the relay.
      await expect(reach.assertNodeCommandReach(CONTROL)).rejects.toMatchObject(refusal);
    });
  });

  it('keeps the caller through awaited and detached work started by the request', async () => {
    let detached: Promise<unknown> = Promise.resolve();
    await runWithCaller(operator, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      detached = (async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return agentAuthHeaders({ nodeId: CONTROL }, 'POST', url('/commands/execute'), '{}'); })();
    });
    await expect(detached).rejects.toMatchObject(refusal);
  });
});

describe('work stored or queued for the control host', () => {
  it.each([
    ['a queued command', () => reach.assertNodeCommandReach(CONTROL)],
    ['stored work such as a schedule, a role or a rollout', () => reach.assertNodeOperationReach(CONTROL, 'manage cron')],
    ['a change to its inventory record', () => reach.assertNodeRecordReach(CONTROL)],
    ['a managed mutation before it is admitted', () => reach.assertManagedMutationReach(CONTROL, 'POST', '/files/write')],
  ])('refuses %s from a caller below ADMIN, and nobody else', async (_label, attempt) => {
    for (const caller of [operator, viewer, service]) await expect(runWithCaller(caller, attempt)).rejects.toMatchObject(refusal);
    await expect(runWithCaller(admin, attempt)).resolves.toBeUndefined();
    await expect(attempt()).resolves.toBeUndefined();
  });

  it('leaves other nodes and the Ardent action route alone', async () => {
    await expect(runWithCaller(operator, () => reach.assertNodeCommandReach(OTHER))).resolves.toBeUndefined();
    await expect(runWithCaller(operator, () => reach.assertManagedMutationReach(CONTROL, 'POST', '/ardent/action'))).resolves.toBeUndefined();
  });

  it('keeps a caller below ADMIN from pointing a record at this host', () => {
    expect(() => runWithCaller(operator, () => reach.assertNodeAddressReach('127.0.0.1'))).toThrow(expect.objectContaining(refusal));
    expect(() => runWithCaller(operator, () => reach.assertNodeAddressReach('localhost'))).toThrow(expect.objectContaining(refusal));
    expect(() => runWithCaller(operator, () => reach.assertNodeAddressReach('198.51.100.9'))).not.toThrow();
    expect(() => runWithCaller(admin, () => reach.assertNodeAddressReach('127.0.0.1'))).not.toThrow();
  });

  it('checks the recorded author again when the worker dispatches a queued command', async () => {
    db.nodes = [record({ id: CONTROL, metadata: '{"managedControlHost":true}' }), record({ id: OTHER })];
    db.users = [{ id: 'user-operator', email: 'operator@example.com', role: 'OPERATOR' }, { id: 'user-admin', email: 'admin@example.com', role: 'ADMIN' }];
    reach.invalidateControlHostNodes();
    const dispatch = (createdBy: string, approvedBy: string | null = null, nodeId = CONTROL) => reach.assertQueuedCommandReach({ nodeId, createdBy, approvedBy });
    await expect(dispatch('user-operator')).rejects.toThrow(/Only an administrator may run commands there/);
    await expect(dispatch('operator@example.com')).rejects.toThrow(/control host/);
    await expect(dispatch('service:magnus-plugin-operator')).rejects.toThrow(/control host/);
    await expect(dispatch('user-operator', 'user-operator')).rejects.toThrow(/control host/);
    await expect(dispatch('user-operator', 'admin@example.com')).resolves.toBeUndefined();
    await expect(dispatch('user-admin')).resolves.toBeUndefined();
    await expect(dispatch('system')).resolves.toBeUndefined();
    await expect(dispatch('service:embermend:primary')).resolves.toBeUndefined();
    await expect(dispatch('user-operator', null, OTHER)).resolves.toBeUndefined();
  });

  it('keeps the server\'s marker out of client-supplied metadata', () => {
    expect(reach.withoutServerOwnedMetadata({ managedControlHost: true, rack: 'a1' })).toEqual({ rack: 'a1' });
    expect(reach.withoutServerOwnedMetadata({ managedControlHost: false })).toEqual({});
    expect(reach.withoutServerOwnedMetadata(undefined)).toBeUndefined();
    expect(reach.isMarkedControlHost('{"managedControlHost":true}')).toBe(true);
    expect(reach.isMarkedControlHost('{"managedControlHost":1}')).toBe(false);
  });
});

describe('the two places every operation on a node passes', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'generated' ? [] : sources(path);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$|-test-fixture\.ts$/.test(entry.name) ? [path] : [];
  });
  const files = sources(root).map((path) => ({ name: relative(root, path), text: readFileSync(path, 'utf8') }));

  it('every writer of a command record asks whether the caller may reach the node', () => {
    const writers = files.filter((file) => /remoteCommand\.create\(/.test(file.text)).map((file) => file.name).sort();
    /** Writers that record work no caller chose: named here with the reason. */
    const NO_CALLER = new Map([
      // The node's own scheduler admits an occurrence of a schedule; installing the schedule is the guarded step (routes/cron.ts).
      ['services/managed-cron.ts', /assertNodeOperationReach\(/],
      // Admission of a managed mutation; the SDK asks first (assertManagedMutationReach, assertNodeCommandReach).
      ['services/command-resource-leases.ts', /assertManagedMutationReach\(|assertNodeCommandReach\(/],
    ]);
    expect(writers).toEqual(['routes/commands.ts', 'services/command-resource-leases.ts', 'services/managed-cron.ts', 'services/queued-command.ts',
      'services/role-service.ts', 'services/rollout-service.ts']);
    for (const name of writers) {
      const text = files.find((file) => file.name === name)!.text;
      if (NO_CALLER.has(name)) continue;
      expect(text, name).toMatch(/await assertNodeCommandReach\(/);
    }
    expect(files.find((file) => file.name === 'routes/cron.ts')!.text).toMatch(NO_CALLER.get('services/managed-cron.ts')!);
    expect(files.find((file) => file.name === 'sdk/node-api-client.ts')!.text.match(NO_CALLER.get('services/command-resource-leases.ts')!)).not.toBeNull();
    expect(files.find((file) => file.name === 'queue/workers.ts')!.text).toMatch(/await assertQueuedCommandReach\(commandRecord\)/);
  });

  it('only the signing module builds the credentials of a request to an agent', () => {
    // types/ only declares the header's shape.
    const setsHeader = files.filter((file) => !file.name.startsWith('types/') && /['"]x-node-token['"]\s*:/.test(file.text)).map((file) => file.name).sort();
    expect(setsHeader).toEqual(['services/node-agent-auth.ts']);
    const signs = files.filter((file) => /\bsignNodeRequest\(/.test(file.text) && !file.name.startsWith('security/')).map((file) => file.name).sort();
    expect(signs).toEqual(['services/node-agent-auth.ts']);
    const signing = files.find((file) => file.name === 'services/node-agent-auth.ts')!.text;
    expect(signing.match(/assertAgentRequestReach\(/g)).toHaveLength(2);
  });
});
