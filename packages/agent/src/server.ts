import { Hono } from 'hono';
import { logger } from 'hono/logger';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AGENT_VERSION } from './version.js';
import { nodeRuntimeCheck } from './node-runtime.js';
import { CONTROL_API_URL, ENABLE_NODE_MANAGEMENT, NODE_MANAGER_SECRET, RESULT_SIGNING_SECRET, MAGNUS_EXECUTION_SUPERVISOR_ENABLED } from './env.js';
import { COMMAND_COMPLETION_REGISTRY, COMMAND_COMPLETION_REGISTRY_SHA256 } from './security/command-completion-registry.js';
import { nodeAuthMiddleware, nodeCredentialAccepted, peerAddress } from './middleware.js';
import { agentPrivileged } from './privileged.js';
import { tracingMiddleware } from './collectors/otel-middleware.js';
import { getHeartbeatStatus } from './agent.js';
import { ARDENT_AGENT_CAPABILITIES } from './ardent-capabilities.js';
import { controlApiFetch } from './tls.js';
import { childEnvironment } from './utils/child-env.js';
import { boundNodeIdentity } from './security/node-identity.js';
import { signsNodeEvidence, verifiesServerDecisions } from './security/evidence-signing.js';

import type { HealthCheck } from './types/index.js';

const execFileAsync = promisify(execFile);

function commandReconciliationEnabled(): boolean {
  const secret = process.env['COMMAND_RECONCILIATION_SECRET'] ?? '';
  return ENABLE_NODE_MANAGEMENT && secret.length >= 32
    && secret !== RESULT_SIGNING_SECRET && secret !== NODE_MANAGER_SECRET;
}

function secretFingerprint(value: string): string | null {
  if (!value) return null;
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

async function commandCheck(name: string, command: string, args: string[] = [],
  identity: { uid?: number; gid?: number; cwd?: string; env?: Record<string, string> } = {}): Promise<HealthCheck> {
  const started = performance.now();
  try {
    // Probes never inherit agent credentials, and run as `identity` when one is given.
    const { stdout } = await execFileAsync(command, args, { timeout: 2500, env: childEnvironment(identity.env),
      ...(identity.uid !== undefined && identity.gid !== undefined ? { uid: identity.uid, gid: identity.gid } : {}),
      ...(identity.cwd ? { cwd: identity.cwd } : {}) });
    return {
      name,
      status: 'pass',
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      message: stdout.trim().split('\n')[0] || 'ok',
    };
  } catch (err) {
    return {
      name,
      status: 'fail',
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/** The system agent runs as root while Hermes belongs to the configured user. */
export function hermesCliCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const owners = [env['HERMES_USER'], env['HERMES_OWNER']]
    .filter((owner): owner is string => typeof owner === 'string' && /^[a-z_][a-z0-9_-]*$/.test(owner));
  return [...new Set([...owners.map(owner => `/home/${owner}/.hermes/hermes-agent/venv/bin/hermes`), 'hermes'])];
}

/** Each candidate's share of the check; the acceptance probe allows the whole health check 5 seconds. */
const HERMES_CLI_CHECK_WAIT_MS = 2_000;

async function hermesCliCheck(): Promise<HealthCheck> {
  let last: HealthCheck | null = null;
  const deadline = Date.now() + HERMES_CLI_CHECK_WAIT_MS;
  const { hermesCliHealth } = await import('./executors/hermes-manager.js');
  for (const command of hermesCliCandidates()) {
    // Discovery's cached version probe (a slow `--version` gets 90 seconds in the background) or a
    // liveness answer; a Hermes CLI inside its owner's home runs as that owner, never as root.
    const started = performance.now();
    const health = await hermesCliHealth(command, Math.max(250, deadline - Date.now()));
    const result: HealthCheck = { name: 'hermes-cli', status: health.ok ? 'pass' : 'fail',
      latencyMs: Math.round((performance.now() - started) * 100) / 100, message: health.message };
    if (result.status === 'pass') return result;
    last = result;
  }
  return last ?? { name: 'hermes-cli', status: 'fail', latencyMs: 0, message: 'Hermes CLI is unavailable' };
}

/**
 * Create the Hono app with routes conditionally mounted based on feature flags.
 *
 * Route modules are loaded lazily via dynamic imports so that modules for
 * disabled features are never evaluated (avoids unnecessary side-effects and
 * reduces startup time when a feature flag is off).
 *
 * - ENABLE_NODE_MANAGEMENT=true → mounts fleet routes under /api/v1 (x-node-token auth)
 */
export async function createApp(): Promise<Hono> {
  const app = new Hono();

  app.use('*', logger());
  app.use('*', tracingMiddleware);

  // ── Ping (unauthenticated for connectivity checks) ──
  // Readiness for everyone; the version, the feature levels and the pinned key ids only for the
  // Control API (a request that authenticates like any management request). A peer on this host
  // also learns the version: the Control API on the same host looks for its own agent that way.
  app.get('/api/v1/ping', async (c) => {
    if (!(await nodeCredentialAccepted(c))) {
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peerAddress(c));
      return c.json({ success: true, data: { ok: true, authenticated: false,
        ...(local ? { version: AGENT_VERSION, features: { nodeManagement: ENABLE_NODE_MANAGEMENT } } : {}) } });
    }
    return c.json({
      success: true,
      data: {
        ok: true,
        version: AGENT_VERSION,
        features: {
          nodeManagement: ENABLE_NODE_MANAGEMENT,
          managedTerminal: ENABLE_NODE_MANAGEMENT && agentPrivileged() && MAGNUS_EXECUTION_SUPERVISOR_ENABLED && /^[a-z_][a-z0-9_-]{0,31}$/.test(process.env['MAGNUS_AGENT_MANAGED_TERMINAL_USER'] ?? '') ? 1 : 0,
          commandReceipts: ENABLE_NODE_MANAGEMENT ? 1 : 0,
          commandFencing: ENABLE_NODE_MANAGEMENT ? 1 : 0,
          managedMutations: ENABLE_NODE_MANAGEMENT ? 1 : 0,
          // POST /files/write checks the path (and MAGNUS_AGENT_FILE_ROOTS) before its optional backup and atomic
          // write (1), and applies the system-path rule to the verified, symlink-resolved destination (2).
          restrictedFileWrite: ENABLE_NODE_MANAGEMENT ? 2 : 0,
          securityResponse: ENABLE_NODE_MANAGEMENT && process.env["MAGNUS_SECURITY_RESPONSE_ENABLED"] === "true" ? 1 : 0,
          commandReconciliation: commandReconciliationEnabled() ? 1 : 0,
          // Ardent Studio bridge level (ARDENT_AGENT_CAPABILITIES), which the server gates on: 1 sessions,
          // task streams and streamed artifacts; 2 also missions, pause and resume, previews and development
          // history; 3 also HiveSkills skill-install; 4 the Ardent 3.2.0 runtime contracts; 5 the Ardent 3.4.0 operations.
          studio: ENABLE_NODE_MANAGEMENT ? ARDENT_AGENT_CAPABILITIES.studio : 0,
          commandCompletionRegistry: { version: COMMAND_COMPLETION_REGISTRY.version,
            sha256: COMMAND_COMPLETION_REGISTRY_SHA256, enabled: MAGNUS_EXECUTION_SUPERVISOR_ENABLED ? 1 : 0 },
          // 1 once this agent has its own node key and verifies requests signed by the listed server keys.
          nodeAuth: ENABLE_NODE_MANAGEMENT && boundNodeIdentity() ? 1 : 0,
          nodeAuthServerKeys: ENABLE_NODE_MANAGEMENT ? boundNodeIdentity()?.binding.serverKeys.map(key => key.keyId) ?? [] : [],
          // 1 when evidence carries a node-key signature, and when decisions signed by a pinned server key are accepted.
          nodeEvidence: ENABLE_NODE_MANAGEMENT && signsNodeEvidence() ? 1 : 0,
          serverAuthorizations: ENABLE_NODE_MANAGEMENT && verifiesServerDecisions() ? 1 : 0,
          // 3.0.0: a scheduler-source settlement signed by the server key (two-ADMIN approval) is accepted.
          schedulerSourceAuthorizations: ENABLE_NODE_MANAGEMENT && verifiesServerDecisions() ? 1 : 0,
        },
      },
    });
  });

  // ── Detailed health check (authenticated, standardized format) ──
  // `/api/v1/ping` is the intentionally minimal public readiness endpoint.
  app.get('/api/v1/health/check', nodeAuthMiddleware, async (c) => {
    const checks: HealthCheck[] = [];

    // Filesystem check — verify /tmp is writable
    const fsStart = performance.now();
    let fsOk = false;
    try {
      // A private directory: a predictable name in /tmp would let another account point a root write at any file.
      const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
      const directory = await mkdtemp('/tmp/.magnus-health-');
      try { await writeFile(`${directory}/probe`, 'ok', { flag: 'wx' }); fsOk = true; }
      finally { await rm(directory, { recursive: true, force: true }); }
    } catch {}
    const fsLatency = performance.now() - fsStart;
    checks.push({
      name: 'filesystem',
      status: fsOk ? 'pass' : 'fail',
      latencyMs: Math.round(fsLatency * 100) / 100,
      message: fsOk ? 'writable' : 'read-only or inaccessible',
    });

    checks.push(nodeRuntimeCheck());

    checks.push(await commandCheck('systemd', 'systemctl', ['--version']));
    if (process.env['MAGNUS_HERMES_EXPECTED']?.toLowerCase() === 'true') {
      checks.push(await hermesCliCheck());
    }

    const controlStart = performance.now();
    let controlOk = false;
    let controlMessage = '';
    try {
      // Same verified TLS trust (including CONTROL_API_CA_PATH) as heartbeats.
      const res = await controlApiFetch(`${CONTROL_API_URL.replace(/\/+$/, '')}/`, { signal: AbortSignal.timeout(2500), redirect: 'error' });
      controlOk = res.ok;
      controlMessage = `HTTP ${res.status}`;
      await res.body?.cancel().catch(() => {});
    } catch (err) {
      controlMessage = err instanceof Error ? err.message : String(err);
    }
    checks.push({
      name: 'control-api',
      status: controlOk ? 'pass' : 'fail',
      latencyMs: Math.round((performance.now() - controlStart) * 100) / 100,
      message: controlMessage,
    });

    const allPass = checks.every((ch) => ch.status === 'pass');
    const status = allPass ? 'healthy' : 'degraded';

    return c.json({
      success: true,
      data: {
        service: 'magnus-agent',
        status,
        version: AGENT_VERSION,
        uptime: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
        features: {
          nodeManagement: ENABLE_NODE_MANAGEMENT,
          managedTerminal: ENABLE_NODE_MANAGEMENT && agentPrivileged() && MAGNUS_EXECUTION_SUPERVISOR_ENABLED && /^[a-z_][a-z0-9_-]{0,31}$/.test(process.env['MAGNUS_AGENT_MANAGED_TERMINAL_USER'] ?? '') ? 1 : 0,
          commandReceipts: ENABLE_NODE_MANAGEMENT ? 1 : 0,
          commandFencing: ENABLE_NODE_MANAGEMENT ? 1 : 0,
          managedMutations: ENABLE_NODE_MANAGEMENT ? 1 : 0,
          // POST /files/write checks the path (and MAGNUS_AGENT_FILE_ROOTS) before its optional backup and atomic
          // write (1), and applies the system-path rule to the verified, symlink-resolved destination (2).
          restrictedFileWrite: ENABLE_NODE_MANAGEMENT ? 2 : 0,
          securityResponse: ENABLE_NODE_MANAGEMENT && process.env["MAGNUS_SECURITY_RESPONSE_ENABLED"] === "true" ? 1 : 0,
          commandReconciliation: commandReconciliationEnabled() ? 1 : 0,
          // Ardent Studio bridge level (ARDENT_AGENT_CAPABILITIES), which the server gates on: 1 sessions,
          // task streams and streamed artifacts; 2 also missions, pause and resume, previews and development
          // history; 3 also HiveSkills skill-install; 4 the Ardent 3.2.0 runtime contracts; 5 the Ardent 3.4.0 operations.
          studio: ENABLE_NODE_MANAGEMENT ? ARDENT_AGENT_CAPABILITIES.studio : 0,
        },
        heartbeat: getHeartbeatStatus(),
        fingerprints: {
          nodeManagerSecret: secretFingerprint(NODE_MANAGER_SECRET),
        },
        checks,
      },
    });
  });

  // ── Node-management routes (fleet agent) ──
  if (ENABLE_NODE_MANAGEMENT) {
    const [
      { healthRoutes },
      { commandRoutes },
      { managedMutationGuard, registerManagedHttp },
      { cronRoutes },
      { fileRoutes },
      { skillRoutes },
      { updateRoutes },
      { driftRoutes },
      { networkInfoRoutes },
      { profilingRoutes },
      { otelRoutes },
      { workspaceRoutes },
      { hermesRoutes },
      { codexRoutes },
      { ardentRoutes },
      { agentUpgradeRoutes },
    ] = await Promise.all([
      import('./collectors/health-routes.js'),
      import('./executors/command-executor.js'),
      import('./executors/managed-http.js'),
      import('./executors/cron-manager.js'),
      import('./executors/file-sync-executor.js'),
      import('./executors/skill-manager.js'),
      import('./updater/self-updater.js'),
      import('./collectors/drift-routes.js'),
      import('./collectors/network-info.js'),
      import('./collectors/profiling-routes.js'),
      import('./collectors/otel-routes.js'),
      import('./executors/workspace-manager.js'),
      import('./executors/hermes-manager.js'),
      import('./executors/codex-manager.js'),
      import('./executors/ardent-manager.js'),
      import('./upgrade/routes.js'),
    ]);
    const v1 = new Hono();
    v1.use('*', nodeAuthMiddleware);
    // Root-only features answer 403 AGENT_NOT_PRIVILEGED when MAGNUS_AGENT_PRIVILEGED=false.
    const { requirePrivileged } = await import('./privileged.js');
    for (const [path, feature] of [['/cron', 'cron'], ['/cron/*', 'cron'], ['/users', 'users'], ['/users/*', 'users'],
      ['/health/system-updates/*', 'system-updates'], ['/ardent/action', 'ardent-management']] as const)
      v1.use(path, requirePrivileged(feature));
    v1.use('*', managedMutationGuard);
    const { managedTerminalRoutes } = await import('./executors/managed-terminal.js');
    v1.route('/terminal', managedTerminalRoutes());
    const { storageEvidenceRoutes } = await import('./collectors/storage-evidence.js');
    v1.route('/storage-evidence', storageEvidenceRoutes);
    v1.route('/health', healthRoutes);
    v1.route('/commands', commandRoutes);
    const { securityResponseRoutes } = await import('./executors/security-response.js');
    v1.route('/security-response', securityResponseRoutes);
    v1.route('/embermend', (await import('./executors/embermend.js')).embermendRoutes);
    const { enrollmentDrainRoutes } = await import('./executors/enrollment-drain.js');
    v1.route('/commands', enrollmentDrainRoutes);
    v1.route('/cron', cronRoutes);
    v1.route('/files', fileRoutes);
    v1.route('/skills', skillRoutes);
    v1.route('/hiveskills', (await import('./executors/hiveskills-sync.js')).hiveSkillsRoutes);
    v1.route('/update', updateRoutes);
    v1.route('/drift', driftRoutes);
    v1.route('/network-info', networkInfoRoutes);
    v1.route('/profiling', profilingRoutes);
    v1.route('/traces', otelRoutes);
    v1.route('/workspace', workspaceRoutes);
    v1.route('/hermes', hermesRoutes);
    v1.route('/codex', codexRoutes);
    v1.route('/ardent', ardentRoutes);
    v1.route('/agent-upgrade', agentUpgradeRoutes);

    // User management (provision, password, listing)
    const { userRoutes } = await import('./routes/user-manager.js');
    v1.route('/users', userRoutes);

    app.route('/api/v1', v1);
    // v1's `*` middleware already authenticates this route; the explicit mount keeps it authenticated
    // however v1 is mounted, and nodeAuthMiddleware verifies one request once (its nonce is claimed once).
    app.use('/api/v1/commands/managed-http', nodeAuthMiddleware);
    registerManagedHttp(app);
  }
  return app;
}
