import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { errorHandler } from '../middleware/error-handler.js';

const pluginToken = 'fixture-plugin-operator-token-0123456789abcdef';
const state = vi.hoisted(() => ({ created: [] as Array<Record<string, unknown>>, audits: [] as Array<Record<string, unknown>> }));
vi.mock('../db/index.js', () => ({ getDb: () => ({
  node: { findMany: async () => [{ id: 'node-1', name: 'node-1', status: 'ONLINE', lastHeartbeatAt: new Date() }] },
  remoteCommand: { create: async ({ data }: { data: Record<string, unknown> }) => { state.created.push(data); return { id: `command-${state.created.length}`, ...data }; } },
}) }));
vi.mock('../queue/workers.js', () => ({ enqueueCommand: vi.fn(async () => undefined) }));
vi.mock('../utils/idempotency.js', () => ({ claimIdempotency: async () => ({ release: async () => undefined }) }));
vi.mock('../services/event-bus.js', () => ({ eventBus: { publish: async () => undefined }, EventChannels: { COMMAND_STATUS: 'command-status' } }));
vi.mock('../services/audit-service.js', async original => ({ ...await original<object>(),
  logAuditEvent: async (event: Record<string, unknown>) => { state.audits.push(event); } }));
vi.mock('../middleware/user-status.js', () => ({
  getCurrentUserStatus: async (userId: string) => ({ active: true, role: userId.split('-').pop()!.toUpperCase() }),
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

  it.each(['operator', 'admin'])('leaves a signed-in %s unrestricted', async role => {
    const token = await signUserToken({ userId: `fixture-${role}`, username: 'fixture', role: role.toUpperCase() as 'ADMIN' | 'OPERATOR' });
    const response = await dispatch(token, { command: '/usr/bin/journalctl', args: ['-u', 'magnus-agent', '-n', '50'], timeoutSeconds: 120 });
    expect(response.status).toBe(201);
    expect(state.created).toEqual([expect.objectContaining({ command: '/usr/bin/journalctl', createdBy: `fixture-${role}` })]);
  });
});
