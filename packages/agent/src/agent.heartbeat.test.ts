/**
 * The real heartbeat loop and the real pin maintenance against a simulated Control API: an agent
 * that missed a server-key promotion finds out from its own refused heartbeat, reads the keys
 * again and is accepted, with no request arriving at the agent at all.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as wire from './security/node-request-auth.js';

const dir = mkdtempSync(join(tmpdir(), 'agent-heartbeat-'));
vi.stubEnv('AGENT_INSTALL_DIR', dir);
vi.stubEnv('NODE_MANAGER_SECRET', '');
vi.stubEnv('CONTROL_API_URL', 'https://magnus.example.com:4000');
vi.stubEnv('HOST_FQDN', 'node-a.example.com');

type Seen = { path: string; status: number };
const peer = vi.hoisted(() => ({ seen: [] as Array<{ path: string; status: number }>, respond: null as null | ((request: Request) => Response | Promise<Response>) }));
vi.mock('./tls.js', async original => ({ ...await original<object>(),
  controlApiFetch: async (input: Request | string, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const response = await peer.respond!(request);
    peer.seen.push({ path: new URL(request.url).pathname, status: response.status });
    return response;
  } }));
// What a heartbeat carries besides its credentials is not under test.
vi.mock('./collectors/health-collector.js', () => ({ collectSystemHealth: async () => ({}) }));
vi.mock('./executors/hermes-manager.js', () => ({ collectHermesState: async () => ({ status: 'not_installed' }), onHermesVersionProbeSettled: () => () => undefined }));
vi.mock('./executors/command-executor.js', () => ({ commandLedger: { enrollmentMarker: async () => ({ marker: null, state: 'none' }) } }));
vi.mock('./upgrade/preflight.js', () => ({ heartbeatDrift: () => ({}) }));
vi.mock('./upgrade/self-upgrade.js', async original => ({ ...await original<object>(), selfUpgradeStatus: () => ({}), trialOf: () => null }));

const identity = await import('./security/node-identity.js');
const client = await import('./node-auth.js');
const enrollment = await import('./node-enrollment.js');
const agent = await import('./agent.js');
const { resetInstallOwnershipState } = await import('./install-trust.js');
const { logger } = await import('./utils/logger.js');
for (const level of ['info', 'warn', 'error', 'debug'] as const) vi.spyOn(logger, level).mockImplementation(() => undefined);

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'x-magnus-server-time': String(Date.now()) } });
const heartbeats = (): Seen[] => peer.seen.filter(entry => entry.path === '/api/v1/heartbeat');
async function until(condition: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end;) { if (condition()) return true; await new Promise(resolve => setTimeout(resolve, 10)); }
  return condition();
}

describe('the heartbeat loop', () => {
  const oldServer = wire.generateSigningKey();
  const newServer = wire.generateSigningKey();
  let node: ReturnType<typeof wire.generateSigningKey>;
  /** The Control API signs with `active` and accepts only requests signed for that key's audience. */
  function controlApi(active: typeof oldServer) {
    return async (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      if (path === '/api/v1/node-enrollment/server-key') return json(200, { success: true, data: { keys: [{ keyId: active.keyId, publicKey: active.publicKey, status: 'active' }] } });
      const headers = wire.readNodeAuthHeaders(name => request.headers.get(name) ?? undefined);
      const body = await request.text();
      const verified = headers && headers !== 'MALFORMED' && wire.verifyNodeRequest({ headers, publicKey: node.publicKey, expectedNodeId: 'node-a',
        audiences: [wire.serverAudience(active.keyId)], method: 'POST', pathWithQuery: path, body }).ok;
      return verified ? json(200, { success: true, data: { accepted: true, nodeAuth: { supported: true, mode: 'enforce', method: 'signature', serverKeyIds: [active.keyId] } } })
        : json(401, { success: false, error: { code: 'NODE_SIGNATURE_INVALID', message: 'The node signature does not verify' } });
    };
  }

  beforeEach(() => {
    rmSync(join(dir, 'identity'), { recursive: true, force: true });
    identity.resetNodeIdentityCache(); client.resetNodeAuthClientState(); enrollment.resetNodeEnrollmentState();
    peer.seen = [];
    node = wire.generateSigningKey();
    identity.replaceNodeIdentity(node.privateKeyPem, { version: 1, nodeId: 'node-a', keyId: node.keyId,
      serverKeys: [{ keyId: oldServer.keyId, publicKey: oldServer.publicKey }], origin: 'enrollment-token', boundAt: new Date().toISOString() });
    identity.resetNodeIdentityCache();
  });
  afterEach(() => { agent.stopHeartbeatLoop(); });
  afterAll(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

  it('an agent that missed a promotion recovers from its own refused heartbeat: it reads the keys again and is accepted about a second later', async () => {
    // Running since before the rotation: it pins the old key, and its start-up read of the keys is long past.
    peer.respond = controlApi(oldServer);
    enrollment.startNodeIdentityMaintenance();
    expect(await until(() => peer.seen.length === 1, 2000)).toBe(true);
    enrollment.resetNodeEnrollmentState();
    peer.seen = [];
    // The server staged, promoted and retired while the agent could not hear of it.
    peer.respond = controlApi(newServer);
    const started = Date.now();
    agent.startHeartbeatLoop();
    expect(await until(() => heartbeats().some(entry => entry.status === 200), 5000)).toBe(true);
    expect(Date.now() - started).toBeLessThan(4000);
    // Its own exchange, in order: the heartbeat signed for the retired key is refused, that refusal
    // makes it read the keys, and the next heartbeat is signed for the key it pinned then.
    expect(peer.seen).toEqual([
      { path: '/api/v1/heartbeat', status: 401 },
      { path: '/api/v1/node-enrollment/server-key', status: 200 },
      { path: '/api/v1/heartbeat', status: 200 },
    ]);
    identity.resetNodeIdentityCache();
    const binding = identity.boundNodeIdentity()!.binding;
    expect(binding.serverKeys.map(key => key.keyId)).toEqual([newServer.keyId]);
    expect(binding.retiredServerKeys?.map(key => key.keyId)).toEqual([oldServer.keyId]);
    expect(agent.getHeartbeatStatus()).toMatchObject({ consecutiveFailures: 0, lastError: null });
  });

  it('says in its heartbeat that it took its install directory for root, once it has', async () => {
    const bodies: Array<{ selfUpgrade?: { installOwnership?: unknown } }> = [];
    peer.respond = async request => { bodies.push(JSON.parse(await request.text()) as { selfUpgrade?: { installOwnership?: unknown } }); return json(200, { success: true, data: { accepted: true } }); };
    agent.startHeartbeatLoop();
    expect(await until(() => bodies.length === 1, 2000)).toBe(true);
    expect(bodies[0]!.selfUpgrade?.installOwnership).toBeUndefined();
    agent.stopHeartbeatLoop();
    mkdirSync(join(dir, '.magnus'), { recursive: true });
    writeFileSync(join(dir, '.magnus/install-ownership.json'), JSON.stringify({ version: 1, takenAt: '2026-12-03T10:00:00.000Z', agentVersion: '4.5.0', previousOwners: [1000], changed: 6241, copied: 0, skipped: 0 }));
    resetInstallOwnershipState();
    agent.startHeartbeatLoop();
    expect(await until(() => bodies.length === 2, 2000)).toBe(true);
    expect(bodies[1]!.selfUpgrade?.installOwnership).toEqual({ takenAt: '2026-12-03T10:00:00.000Z', previousOwners: [1000], changed: 6241 });
    rmSync(join(dir, '.magnus'), { recursive: true, force: true });
    resetInstallOwnershipState();
  });

  it('reads the keys at most once a minute when it keeps being refused, and then waits out its backoff', async () => {
    // The node's own key is not accepted (revoked, say): no key the server publishes will change that.
    peer.respond = async request => new URL(request.url).pathname === '/api/v1/node-enrollment/server-key'
      ? json(200, { success: true, data: { keys: [{ keyId: oldServer.keyId, publicKey: oldServer.publicKey, status: 'active' }] } })
      : json(401, { success: false, error: { code: 'NODE_CREDENTIAL_REVOKED' } });
    enrollment.startNodeIdentityMaintenance();
    agent.startHeartbeatLoop();
    expect(await until(() => heartbeats().length === 1, 2000)).toBe(true);
    // The start-up read counted; the refusal a moment later asks for none, and nothing is retried early.
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect(peer.seen.filter(entry => entry.path.endsWith('/server-key'))).toHaveLength(1);
    expect(heartbeats()).toHaveLength(1);
    expect(agent.getHeartbeatStatus().consecutiveFailures).toBe(1);
  });

  it('sends a failed heartbeat again soon when asked, and leaves an accepted one on its schedule', async () => {
    let accept = false;
    peer.respond = async () => accept ? json(200, { success: true, data: { accepted: true } }) : json(503, {});
    agent.startHeartbeatLoop();
    expect(await until(() => heartbeats().length === 1, 2000)).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(heartbeats()).toHaveLength(1);
    accept = true;
    agent.retryHeartbeatSoon();
    expect(await until(() => heartbeats().length === 2, agent.PIN_CHANGE_RETRY_MS + 1500)).toBe(true);
    expect(await until(() => agent.getHeartbeatStatus().consecutiveFailures === 0, 1000)).toBe(true);
    agent.retryHeartbeatSoon();
    await new Promise(resolve => setTimeout(resolve, agent.PIN_CHANGE_RETRY_MS + 500));
    expect(heartbeats()).toHaveLength(2);
  });
});
