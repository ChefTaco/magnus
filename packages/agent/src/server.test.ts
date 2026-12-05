/**
 * Tests for the unified agent server — feature flag routing + auth.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ARDENT_STUDIO_CAPABILITY } from '@hivemagnus/magnus-contracts';
import { ARDENT_AGENT_CAPABILITIES } from './ardent-capabilities.js';

// Mock env module with node management enabled.
vi.mock('./env.js', () => ({
  ENABLE_NODE_MANAGEMENT: true,
  NODE_MANAGER_SECRET: 'test-node-secret',
  NODE_MANAGER_SECRET_PREVIOUS: 'test-node-secret-previous',
  RESULT_SIGNING_SECRET: 'test-result-signing-key-at-least-32-characters',
  CONTROL_API_URL: 'https://localhost:4000',
  HOST_FQDN: 'test-host',
  MAGNUS_EXECUTION_SUPERVISOR_ENABLED: true,
  validateSecrets: vi.fn(),
}));
vi.mock('./tls.js', async original => ({
  ...await original<object>(),
  controlApiFetch: vi.fn(async () => new Response('fixture healthy')),
}));

// Mock heavy node-management route modules to keep tests fast
vi.mock('./collectors/health-routes.js', () => {
  const { Hono } = require('hono');
  const r = new Hono();
  r.get('/', (c: any) => c.json({ status: 'ok' }));
  return { healthRoutes: r };
});
vi.mock('./executors/command-executor.js', () => {
  const { Hono } = require('hono');
  return { commandRoutes: new Hono() };
});
vi.mock('./executors/cron-manager.js', () => {
  const { Hono } = require('hono');
  return { cronRoutes: new Hono() };
});
vi.mock('./executors/file-sync-executor.js', () => {
  const { Hono } = require('hono');
  return { fileRoutes: new Hono() };
});
vi.mock('./executors/skill-manager.js', () => {
  const { Hono } = require('hono');
  return { skillRoutes: new Hono() };
});
vi.mock('./updater/self-updater.js', () => {
  const { Hono } = require('hono');
  return { updateRoutes: new Hono() };
});
vi.mock('./executors/hermes-manager.js', () => {
  const { Hono } = require('hono');
  return { hermesRoutes: new Hono(), hermesCliHealth: vi.fn() };
});
import { hermesCliHealth } from './executors/hermes-manager.js';
import { createApp, hermesCliCandidates } from './server.js';
import { controlApiFetch } from './tls.js';
import type { Hono } from 'hono';
import type { HealthCheck } from './types/index.js';

describe('server', () => {
  let app: Hono;

  beforeEach(async () => {
    vi.stubEnv('COMMAND_RECONCILIATION_SECRET', '');
    vi.stubEnv('MAGNUS_HERMES_EXPECTED', undefined);
    vi.mocked(hermesCliHealth).mockReset().mockResolvedValue({ ok: true, message: 'Hermes Agent v0.0.0-fixture' });
    app = await createApp();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('probes the configured user-owned Hermes CLI before the system path', () => {
    expect(hermesCliCandidates({ HERMES_USER: 'operator', HERMES_OWNER: 'operator' }))
      .toEqual(['/home/operator/.hermes/hermes-agent/venv/bin/hermes', 'hermes']);
    expect(hermesCliCandidates({ HERMES_USER: '../../tmp/rogue', HERMES_OWNER: 'deploy' }))
      .toEqual(['/home/deploy/.hermes/hermes-agent/venv/bin/hermes', 'hermes']);
  });

  // ── Ping (always available; the detail only for the Control API) ──

  /** The ping a Control API makes: with the credential every management request carries. */
  const ping = () => app.request('/api/v1/ping', { headers: { 'x-node-token': 'test-node-secret' } });

  it('GET /api/v1/ping tells a caller without a credential only that the agent answers', async () => {
    const res = await app.request('/api/v1/ping');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: { ok: true, authenticated: false } });
    // A wrong credential gets the same answer, not the detail.
    const wrong = await app.request('/api/v1/ping', { headers: { 'x-node-token': 'wrong-secret' } });
    expect(await wrong.json()).toEqual({ success: true, data: { ok: true, authenticated: false } });
  });

  it('GET /api/v1/ping tells a peer on this host the version too, and never the feature levels or key ids', async () => {
    for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      const res = await app.request('/api/v1/ping', {}, { incoming: { socket: { remoteAddress } } });
      expect(await res.json()).toEqual({ success: true, data: { ok: true, authenticated: false, version: expect.any(String), features: { nodeManagement: true } } });
    }
    const remote = await app.request('/api/v1/ping', {}, { incoming: { socket: { remoteAddress: '192.0.2.10' } } });
    expect(await remote.json()).toEqual({ success: true, data: { ok: true, authenticated: false } });
  });

  it('GET /api/v1/ping returns features', async () => {
    const res = await ping();
    expect(res.status).toBe(200);

    const body = (await res.json()) as Record<string, any>;
    expect(body.success).toBe(true);
    expect(body.data.features.nodeManagement).toBe(true);
    expect(body.data).not.toHaveProperty('heartbeat');
    expect(body.data).not.toHaveProperty('fingerprints');
    expect(body.data.features.commandReconciliation).toBe(0);
    expect(body.data.features.restrictedFileWrite).toBe(2);
    expect(body.data.features.commandCompletionRegistry).toEqual({ version: 1,
      sha256: '9a3c624e02974750c5f96821afdc8a5753413d643f91be3d0f197f39abe7ce47', enabled: 1 });
  });

  it('GET /api/v1/ping reports the Studio level the Ardent bridge implements, which the server gates skill-install, the runtime contracts, the Ardent 3.4.0 operations, model key delivery and the Lucent operator routes on', async () => {
    const body = (await (await ping()).json()) as Record<string, any>;
    expect(body.data.features.studio).toBe(ARDENT_AGENT_CAPABILITIES.studio);
    expect(body.data.features.studio).toBe(ARDENT_STUDIO_CAPABILITY.lucent);
  });

  it('advertises reconciliation only with a configured independent key', async () => {
    for (const secret of ['', 'short', 'test-node-secret', 'test-result-signing-key-at-least-32-characters']) {
      vi.stubEnv('COMMAND_RECONCILIATION_SECRET', secret);
      expect((await (await ping()).json()).data.features.commandReconciliation).toBe(0);
    }
    vi.stubEnv('COMMAND_RECONCILIATION_SECRET', 'independent-test-reconciliation-key-at-least-32-characters');
    expect((await (await ping()).json()).data.features.commandReconciliation).toBe(1);
  });

  // ── Node-management auth (x-node-token) ──

  it('returns 401 for node-management routes without token', async () => {
    const res = await app.request('/api/v1/health');
    expect(res.status).toBe(401);
  });

  it('returns 401 for the detailed health check without a node token', async () => {
    const res = await app.request('/api/v1/health/check');
    expect(res.status).toBe(401);
  });

  async function detailedHealth() {
    const response = await app.request('/api/v1/health/check', { headers: { 'x-node-token': 'test-node-secret' } });
    expect(response.status).toBe(200);
    return (await response.json() as { data: { status: string; checks: HealthCheck[] } }).data;
  }

  it.each([undefined, 'false'])('skips Hermes health with MAGNUS_HERMES_EXPECTED=%s even when an owner is configured', async (value) => {
    vi.stubEnv('MAGNUS_HERMES_EXPECTED', value);
    vi.stubEnv('HERMES_USER', 'operator');
    vi.mocked(hermesCliHealth).mockResolvedValue({ ok: false, message: 'Hermes CLI not found' });

    const health = await detailedHealth();
    expect(hermesCliHealth).not.toHaveBeenCalled();
    expect(health.checks.some(check => check.name === 'hermes-cli')).toBe(false);
    expect(health.status).toBe('healthy');
  });

  it.each([
    { ok: false, message: 'Hermes CLI not found', status: 'degraded', check: 'fail' },
    { ok: true, message: 'Hermes Agent v0.0.0-fixture', status: 'healthy', check: 'pass' },
  ])('reports $status when Hermes is expected and its CLI returns $check', async ({ ok, message, status, check }) => {
    vi.stubEnv('MAGNUS_HERMES_EXPECTED', 'true');
    vi.mocked(hermesCliHealth).mockResolvedValue({ ok, message });

    const health = await detailedHealth();
    expect(hermesCliHealth).toHaveBeenCalled();
    expect(health.checks).toContainEqual(expect.objectContaining({ name: 'hermes-cli', status: check, message }));
    expect(health.status).toBe(status);
  });

  it('still degrades health when a core check fails on a node that does not expect Hermes', async () => {
    vi.mocked(controlApiFetch).mockResolvedValueOnce(new Response(null, { status: 503 }));

    const health = await detailedHealth();
    expect(health.checks).toContainEqual(expect.objectContaining({ name: 'control-api', status: 'fail' }));
    expect(health.status).toBe('degraded');
  });

  it.each([
    ['24.22.2', 'fail'], ['26.13.0', 'fail'], ['24.22.3', 'pass'], ['26.13.1', 'pass'],
  ])('reports the packaged Node security minimum in detailed health for %s', async (version, status) => {
    const processVersion = Object.getOwnPropertyDescriptor(process, 'version')!;
    const nodeVersion = Object.getOwnPropertyDescriptor(process.versions, 'node')!;
    try {
      Object.defineProperty(process, 'version', { ...processVersion, value: `v${version}` });
      Object.defineProperty(process.versions, 'node', { ...nodeVersion, value: version });
      const response = await app.request('/api/v1/health/check', { headers: { 'x-node-token': 'test-node-secret' } });
      expect(response.status).toBe(200);
      const body = await response.json() as { data: { checks: Array<{ name: string; status: string }> } };
      expect(body.data.checks.find(check => check.name === 'node-version')?.status).toBe(status);
    } finally {
      Object.defineProperty(process, 'version', processVersion);
      Object.defineProperty(process.versions, 'node', nodeVersion);
    }
  });

  it('keeps retained mutation inventory behind node authentication', async () => {
    const res = await app.request('/api/v1/commands/mutation-inventory');
    expect(res.status).toBe(401);
  });

  it('returns 401 for node-management routes with wrong token', async () => {
    const res = await app.request('/api/v1/health', {
      headers: { 'x-node-token': 'wrong-secret' },
    });
    expect(res.status).toBe(401);
  });

  it('returns 200 for node-management routes with correct token', async () => {
    const res = await app.request('/api/v1/health', {
      headers: { 'x-node-token': 'test-node-secret' },
    });
    expect(res.status).toBe(200);
  });

  it('accepts the bounded previous secret during a rotation grace window', async () => {
    const res = await app.request('/api/v1/health', {
      headers: { 'x-node-token': 'test-node-secret-previous' },
    });
    expect(res.status).toBe(200);
  });

  it('does not mount retired IAM routes', async () => {
    const res = await app.request('/api/iam/health');
    expect(res.status).toBe(404);
  });
});

describe('privileged mode route gating', () => {
  const headers = { 'x-node-token': 'test-node-secret' };
  afterEach(() => { vi.unstubAllEnvs(); });

  it('answers 403 AGENT_NOT_PRIVILEGED for root-only routes when unprivileged', async () => {
    vi.stubEnv('MAGNUS_AGENT_PRIVILEGED', 'false');
    const app = await createApp();
    for (const [method, path] of [['GET', '/api/v1/cron'], ['POST', '/api/v1/cron/sync'], ['GET', '/api/v1/users'],
      ['POST', '/api/v1/users/provision'], ['POST', '/api/v1/health/system-updates/enable'], ['POST', '/api/v1/ardent/action']] as const) {
      const res = await app.request(path, { method, headers });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect((await res.json()).error).toMatchObject({ code: 'AGENT_NOT_PRIVILEGED' });
    }
    // Unprivileged-safe routes stay available.
    expect((await app.request('/api/v1/health', { headers })).status).toBe(200);
  });

  it('does not gate those routes in privileged mode', async () => {
    vi.stubEnv('MAGNUS_AGENT_PRIVILEGED', 'true');
    const app = await createApp();
    expect((await app.request('/api/v1/cron', { headers })).status).not.toBe(403);
    expect((await app.request('/api/v1/health/system-updates/enable', { method: 'POST', headers })).status).not.toBe(403);
  });
});
