/** Starts the agent listener and background loops. Imported by the CLI `start` command. */
import { config } from 'dotenv';
import { resolve } from 'path';
import { readFileSync, existsSync } from 'node:fs';
import { createServer, type Server as HttpsServer } from 'node:https';

import { logger } from './utils/logger.js';
import { resolveListenerSecurity } from './listener-security.js';
import { registerOwnListener } from './upgrade/self-probe.js';

// TLS is verified per connection. Private Control API CAs are provided through
// CONTROL_API_CA_PATH; arbitrary downloads use the operating system trust store.
// (It only affects the legacy node:https module, not the undici-based fetch in Node 22.)

// Determine install directory: AGENT_INSTALL_DIR env (set by systemd), else cwd
const installDir = process.env['AGENT_INSTALL_DIR'] ?? process.cwd();

// Load root .env before any other imports read process.env
// dotenv default: does NOT override existing env vars (e.g. from systemd EnvironmentFile)
config({ path: resolve(installDir, '.env'), quiet: true });

// A privileged agent runs as root from this directory. Where an installer left it to another account, the
// agent takes it for root here, once, before anything else is loaded from it; when it cannot, the
// configuration check below stops the start and names the fix.
{
  const { agentPrivileged, isRoot } = await import('./privileged.js');
  if (agentPrivileged() && isRoot()) {
    const { prepareInstallDirectory } = await import('./install-trust.js');
    const { AGENT_VERSION } = await import('./version.js');
    const ownership = prepareInstallDirectory(installDir, { agentVersion: AGENT_VERSION });
    if (ownership.state === 'taken') {
      logger.warn(`INSTALL DIRECTORY TAKEN FOR ROOT: ${ownership.before.root} held ${ownership.before.treeProblems} entries that belonged to `
        + `${ownership.record.previousOwners.length ? `uid ${ownership.record.previousOwners.join(', ')}` : 'root but'} or were writable by group or others. `
        + `This agent runs as root from that directory, so it made ${ownership.record.changed} entries root's and removed group and other write access`
        + `${ownership.record.copied ? ` (${ownership.record.copied} files were replaced by fresh copies, so nothing opened or linked earlier can still change them)` : ''}. Nothing outside the directory was changed. `
        + 'From now on that account needs sudo to change or read the agent\'s files; if it may have been misused before, review the installed versions. '
        + 'Recorded in .magnus/install-ownership.json and reported to the Control API.');
    }
    if (ownership.state === 'ok' || ownership.state === 'taken') for (const note of ownership.notes) logger.warn(note);
    if (ownership.state === 'refused') {
      logger.error(`The install directory is not root's alone and this agent did not take it over: ${ownership.reason}`);
    }
  }
}

// Validate required secrets before starting anything
const { validateSecrets, ENABLE_NODE_MANAGEMENT, ENABLE_AGENT_DISCOVERY } = await import('./env.js');
validateSecrets();
export {};

// Before the listener accepts anything: what the Control API signed before the last stop stays refused.
const { closeRequestFloor, startRequestFloor } = await import('./security/request-floor.js');
const floorProblem = startRequestFloor();
if (floorProblem) logger.warn(floorProblem);
process.on('exit', closeRequestFloor);

const { serve } = await import('@hono/node-server');
const { createApp } = await import('./server.js');
const app = await createApp();

const port = Number(process.env['NODE_MANAGER_PORT'] ?? 4100);

// ── Log enabled features ──
const features: string[] = [];
if (ENABLE_NODE_MANAGEMENT) features.push('node-management');
if (ENABLE_AGENT_DISCOVERY) features.push('authenticated-discovery');
logger.info(`Enabled features: ${features.join(', ')}`);

// ── TLS setup ──
const certPath = process.env['TLS_CERT_PATH']
  ? resolve(installDir, process.env['TLS_CERT_PATH'])
  : undefined;
const keyPath = process.env['TLS_KEY_PATH']
  ? resolve(installDir, process.env['TLS_KEY_PATH'])
  : undefined;

const listener = resolveListenerSecurity({
  nodeEnv: process.env['NODE_ENV'] ?? 'development',
  allowInsecureHttp: (process.env['ALLOW_INSECURE_HTTP'] ?? 'false').toLowerCase() === 'true',
  ...(process.env['NODE_MANAGER_BIND_HOST'] === undefined ? {} : { bindHost: process.env['NODE_MANAGER_BIND_HOST'] }),
  ...(certPath === undefined ? {} : { certPath }),
  ...(keyPath === undefined ? {} : { keyPath }),
  pathExists: existsSync,
});

let tlsServer: HttpsServer | null = null;
if (listener.useTls) {
  tlsServer = serve(
    {
      fetch: app.fetch,
      port,
      hostname: listener.hostname,
      createServer,
      serverOptions: {
        key: readFileSync(keyPath!),
        cert: readFileSync(certPath!),
      },
    },
    (info) => {
      registerOwnListener({ protocol: 'https:', hostname: listener.hostname, port: info.port, certPath: certPath! });
      logger.info(`Magnus Agent listening on https://${listener.hostname}:${info.port}`);
    },
  ) as HttpsServer;
} else {
  serve({ fetch: app.fetch, port, hostname: listener.hostname }, (info) => {
    registerOwnListener({ protocol: 'http:', hostname: listener.hostname, port: info.port });
    logger.info(`Magnus Agent listening on http://${listener.hostname}:${info.port} (development opt-in)`);
  });
}

// ── Node-management features ──
if (ENABLE_NODE_MANAGEMENT) {
  const { startHeartbeatLoop } = await import('./agent.js');
  const { startLogCollector, ENABLE_LOG_FORWARDING } = await import('./collectors/log-collector.js');
  const { startOtlpExporter } = await import('./collectors/otel-collector.js');
  startHeartbeatLoop();
  const { startNodeIdentityMaintenance } = await import('./node-enrollment.js');
  startNodeIdentityMaintenance();
  const { agentPrivileged } = await import('./privileged.js');
  if (agentPrivileged()) {
    const { startCredentialRenewal } = await import('./credential-renewal.js');
    startCredentialRenewal((cert, key) => tlsServer?.setSecureContext({ cert, key }));
  } else {
    logger.info('Unprivileged mode (MAGNUS_AGENT_PRIVILEGED=false): cron, users, system updates, Ardent management and credential renewal are disabled');
  }
  if (ENABLE_AGENT_DISCOVERY) {
    const { startDiscoveryListener } = await import('./discovery.js');
    startDiscoveryListener();
  }
  startOtlpExporter();
  if (ENABLE_LOG_FORWARDING) {
    const { HOST_FQDN } = await import('./env.js');
    startLogCollector(HOST_FQDN);
  }
}

// ── Graceful shutdown ──
async function shutdown() {
  logger.info('Shutting down agent...');
  const { stopManagedTerminals } = await import('./executors/managed-terminal.js');
  await stopManagedTerminals();

  // Drain running commands (30s timeout)
  const { drainRunningCommands } = await import('./executors/command-executor.js');
  await drainRunningCommands(30_000);

  if (ENABLE_NODE_MANAGEMENT) {
    const { stopCredentialRenewal } = await import('./credential-renewal.js');
    stopCredentialRenewal();
    const { stopHeartbeatLoop } = await import('./agent.js');
    const { stopLogCollector } = await import('./collectors/log-collector.js');
    const { stopOtlpExporter } = await import('./collectors/otel-collector.js');
    stopHeartbeatLoop();
    if (ENABLE_AGENT_DISCOVERY) {
      const { stopDiscoveryListener } = await import('./discovery.js');
      stopDiscoveryListener();
    }
    await stopLogCollector();
    await stopOtlpExporter();
  }

  logger.info('Shutdown complete');
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
