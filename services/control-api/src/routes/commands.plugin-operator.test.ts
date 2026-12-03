import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { errorHandler } from '../middleware/error-handler.js';

const pluginToken = 'fixture-plugin-operator-token-0123456789abcdef';
const state = vi.hoisted(() => ({ created: [] as Array<Record<string, unknown>>, audits: [] as Array<Record<string, unknown>> }));
vi.mock('../db/index.js', () => ({ getDb: () => ({
  // Two nodes: an ordinary one, and the record the server keeps for its own host. The same rows
  // answer the route's target lookup and the inventory read that tells which node is the control host.
  node: { findMany: async (query: { where?: { id?: { in?: string[] } } } = {}) => [
    { id: 'node-1', name: 'node-1', hostname: 'node-1.example.com', ipAddress: '192.0.2.10', metadata: '{}', status: 'ONLINE', lastHeartbeatAt: new Date() },
    { id: 'node-control', name: 'node-control', hostname: 'node-control.example.com', ipAddress: '192.0.2.77', metadata: '{"managedControlHost":true}', status: 'ONLINE', lastHeartbeatAt: new Date() },
  ].filter(node => !query.where?.id?.in || query.where.id.in.includes(node.id)) },
  remoteCommand: { create: async ({ data }: { data: Record<string, unknown> }) => { state.created.push(data); return { id: `command-${state.created.length}`, ...data }; } },
}) }));
vi.mock('../queue/workers.js', () => ({ enqueueCommand: vi.fn(async () => undefined) }));
vi.mock('../utils/idempotency.js', () => ({ claimIdempotency: async () => ({ release: async () => undefined }) }));
vi.mock('../services/event-bus.js', () => ({ eventBus: { publish: async () => undefined }, EventChannels: { COMMAND_STATUS: 'command-status' } }));
vi.mock('../services/audit-service.js', async original => ({ ...await original<object>(),
  logAuditEvent: async (event: Record<string, unknown>) => { state.audits.push(event); } }));
vi.mock('../middleware/user-status.js', () => ({
  getCurrentUserStatus: async (userId: string) => ({ active: true, sessionStamp: 'fixture-session-stamp', role: userId.split('-').pop()!.toUpperCase() }),
  invalidateUserStatus: () => undefined,
}));
vi.mock('../utils/env.js', async original => ({ ...await original<object>(),
  JWT_SECRET: 'plugin-route-jwt-fixture-at-least-32-characters',
  API_SECRET: 'plugin-route-api-fixture-at-least-32-characters',
  MAGNUS_PLUGIN_API_ENABLED: true,
  MAGNUS_PLUGIN_OPERATOR_TOKEN_SHA256: createHash('sha256').update('fixture-plugin-operator-token-0123456789abcdef').digest('hex') }));
const { commandsRouter } = await import('./commands.js');
const { signUserToken } = await import('../middleware/auth.js');
const app = new Hono().onError(errorHandler).route('/api/v1/commands', commandsRouter);

let key = 0;
const dispatch = (token: string, body: Record<string, unknown>) => app.request('/api/v1/commands', { method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-idempotency-key': `fixture-${++key}` },
  body: JSON.stringify({ nodeIds: ['node-1'], ...body }) });

beforeEach(() => { state.created.length = 0; state.audits.length = 0; });

describe('command dispatch with the plugin operator credential', () => {
  it.each([
    { command: '/bin/sh', args: ['-c', 'id'], timeoutSeconds: 60, riskLevel: 'low' },
    { command: 'sudo', args: ['reboot'], timeoutSeconds: 60, riskLevel: 'low' },
    { command: '/usr/bin/uptime', args: ['--pretty'], timeoutSeconds: 60, riskLevel: 'low' },
    { command: '/usr/bin/uptime', args: [], timeoutSeconds: 61, riskLevel: 'low' },
    { command: '/usr/bin/uptime', args: [], riskLevel: 'low' },
    { command: '/usr/bin/uptime', args: [], timeoutSeconds: 60, workingDirectory: '/tmp' },
    { command: '/usr/bin/uptime', args: [], timeoutSeconds: 60, environment: { LD_PRELOAD: '/tmp/fixture.so' } },
    { command: '/usr/bin/systemctl', args: ['restart', 'magnus-agent'], timeoutSeconds: 15 },
    { command: '/usr/bin/systemctl', args: ['status', 'magnus-agent', '--no-pager'], timeoutSeconds: 60 },
    { command: '/usr/bin/uptime', args: [], timeoutSeconds: 60, dryRun: true, workingDirectory: '/tmp' },
  ])('refuses a command outside the reviewed list and queues nothing: %o', async body => {
    const response = await dispatch(pluginToken, body);
    expect(response.status).toBe(403);
    const error = (await response.json() as { error: { code: string; message: string } }).error;
    expect(error.code).toBe('COMMAND_NOT_REVIEWED');
    expect(error.message).toContain('approval flow');
    expect(error.message).toContain('"/usr/bin/uptime" with timeoutSeconds 60');
    expect(state.created).toHaveLength(0);
    expect(state.audits).toEqual([expect.objectContaining({ action: 'command.dispatch_refused', actorId: 'service:magnus-plugin-operator' })]);
  });

  it('queues the reviewed diagnostics, in the registry spelling', async () => {
    const uptime = await dispatch(pluginToken, { command: '/usr/bin/uptime', args: [], timeoutSeconds: 60, riskLevel: 'low' });
    expect(uptime.status).toBe(201);
    const status = await dispatch(pluginToken, { command: 'systemctl', args: ['status', 'magnus-agent', '--no-pager'], timeoutSeconds: 15 });
    expect(status.status).toBe(201);
    expect(state.created.map(row => [row['command'], row['args'], row['timeoutSeconds'], row['createdBy']])).toEqual([
      ['/usr/bin/uptime', '[]', 60, 'service:magnus-plugin-operator'],
      ['/usr/bin/systemctl', JSON.stringify(['status', 'magnus-agent', '--no-pager']), 15, 'service:magnus-plugin-operator'],
    ]);
    expect(state.audits.map(event => event['action'])).toEqual(['command.dispatch', 'command.dispatch']);
  });

  it('is refused on the control host node even for a reviewed command, and limited to reviewed commands on other nodes', async () => {
    const reviewed = { command: '/usr/bin/uptime', args: [], timeoutSeconds: 60, riskLevel: 'low' };
    const code = async (response: Response) => [response.status, (await response.json() as { error?: { code?: string } }).error?.code];

    // The control host: the credential is mapped to OPERATOR, so the reviewed command is refused too.
    expect(await code(await dispatch(pluginToken, { ...reviewed, nodeIds: ['node-control'] }))).toEqual([403, 'CONTROL_HOST_ADMIN_ONLY']);
    // Named among other targets, it stops the whole request: nothing is queued for the other node either.
    expect(await code(await dispatch(pluginToken, { ...reviewed, nodeIds: ['node-1', 'node-control'] }))).toEqual([403, 'CONTROL_HOST_ADMIN_ONLY']);
    // A command outside the list is refused as such, wherever it is aimed.
    expect(await code(await dispatch(pluginToken, { command: '/usr/bin/id', args: [], timeoutSeconds: 60, nodeIds: ['node-control'] }))).toEqual([403, 'COMMAND_NOT_REVIEWED']);
    expect(await code(await dispatch(pluginToken, { command: '/usr/bin/id', args: [], timeoutSeconds: 60, nodeIds: ['node-1'] }))).toEqual([403, 'COMMAND_NOT_REVIEWED']);
    expect(state.created).toHaveLength(0);

    // Any other node: the reviewed command runs.
    expect((await dispatch(pluginToken, { ...reviewed, nodeIds: ['node-1'] })).status).toBe(201);
    expect(state.created.map(row => [row['nodeId'], row['command'], row['createdBy']])).toEqual([['node-1', '/usr/bin/uptime', 'service:magnus-plugin-operator']]);

    // An administrator is held by neither rule.
    const admin = await signUserToken({ sessionStamp: 'fixture-session-stamp', userId: 'fixture-admin', username: 'fixture', role: 'ADMIN' });
    expect((await dispatch(admin, { command: '/usr/bin/id', args: [], timeoutSeconds: 60, nodeIds: ['node-control'] })).status).toBe(201);
    // A signed-in operator keeps free choice of command, but not on the control host.
    const operator = await signUserToken({ sessionStamp: 'fixture-session-stamp', userId: 'fixture-operator', username: 'fixture', role: 'OPERATOR' });
    expect(await code(await dispatch(operator, { command: '/usr/bin/id', args: [], timeoutSeconds: 60, nodeIds: ['node-control'] }))).toEqual([403, 'CONTROL_HOST_ADMIN_ONLY']);
  });

  it.each(['operator', 'admin'])('leaves a signed-in %s unrestricted', async role => {
    const token = await signUserToken({ sessionStamp: 'fixture-session-stamp', userId: `fixture-${role}`, username: 'fixture', role: role.toUpperCase() as 'ADMIN' | 'OPERATOR' });
    const response = await dispatch(token, { command: '/usr/bin/journalctl', args: ['-u', 'magnus-agent', '-n', '50'], timeoutSeconds: 120 });
    expect(response.status).toBe(201);
    expect(state.created).toEqual([expect.objectContaining({ command: '/usr/bin/journalctl', createdBy: `fixture-${role}` })]);
  });
});
