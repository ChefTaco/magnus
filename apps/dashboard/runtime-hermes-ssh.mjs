/**
 * Forwarded channels to a Hermes node for the dashboard proxy (the HTTP route and the WebSocket
 * bridge), on pooled SSH connections (`runtime-ssh-pool.mjs`).
 *
 * The caller resolves the approved target (Control API binding: address and pinned host keys) and
 * reserves the managed SSH work for every request, as before; this module only carries the
 * transport. Each new connection verifies the host key against the target's pins.
 */
import { Client as SSHClient } from 'ssh2';
import { createSshHostVerifier } from './runtime-host-key.mjs';
import { recordHermesSecurityEvent } from './runtime-hermes-security-events.mjs';
import { resolveDashboardSshCredentials } from './runtime-dashboard-credentials.mjs';
import { hermesSshPool, openPooledChannel, sshBindingKey } from './runtime-ssh-pool.mjs';

/** Pool key of one installation on one node. */
export function hermesPoolKey(installation) {
  return `${installation.id}:${installation.nodeId}`;
}

/**
 * Close the pooled connections of an installation whose binding was refused or revoked.
 * @param {{ id: string, nodeId: string }} installation
 * @param {string} reason
 */
export function closeHermesConnections(installation, reason) {
  hermesSshPool().close(hermesPoolKey(installation), reason);
}

/**
 * Open and verify one SSH connection as the dedicated proxy account.
 * @param {{ installation: any, address: string, credentials: ReturnType<typeof resolveDashboardSshCredentials>,
 *   hostKeySha256: string[], transport: 'http' | 'websocket', correlationId: string, Client?: typeof SSHClient }} input
 */
export function connectHermesSsh({ installation, address, credentials, hostKeySha256, transport, correlationId, Client = SSHClient }) {
  return new Promise((resolvePromise, reject) => {
    const conn = new Client();
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try { conn.end(); } catch {}
      reject(error);
    };
    const timeout = setTimeout(() => fail(new Error(`Timed out connecting to ${installation.hostname} over SSH`)), 15_000);
    conn.on('ready', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolvePromise(conn);
    });
    conn.on('error', fail);
    try {
      conn.connect({
        host: address,
        port: installation.sshPort || 22,
        username: credentials.username,
        ...(credentials.privateKey ? { privateKey: credentials.privateKey } : { password: credentials.password ?? '' }),
        readyTimeout: 12_000,
        // A pooled connection that dies quietly is noticed and dropped instead of handed out.
        keepaliveInterval: 15_000,
        keepaliveCountMax: 3,
        hostVerifier: createSshHostVerifier(`${installation.id}:${installation.nodeId}`, {
          expectedFingerprints: hostKeySha256,
          onMismatch: ({ observedFingerprint }) => recordHermesSecurityEvent({
            type: 'host_key_mismatch',
            correlationId,
            installationId: installation.id,
            nodeId: installation.nodeId,
            hostname: installation.hostname,
            reason: `observed_${observedFingerprint}`,
            transport,
          }),
        }),
      });
    } catch (error) {
      fail(error);
    }
  });
}

/**
 * A `forwardOut` channel to `target` on the node, as a socket-like stream for an HTTP request or a
 * WebSocket. `release` returns its slot (also done when the channel closes).
 * @param {{ installation: any, approved: { address: string, authorization: { hostKeySha256: string[] } },
 *   target: { address: string, port: number }, transport: 'http' | 'websocket', correlationId: string,
 *   pool?: ReturnType<typeof hermesSshPool>, connect?: typeof connectHermesSsh }} input
 */
export async function openHermesChannel({ installation, approved, target, transport, correlationId, pool = hermesSshPool(), connect = connectHermesSsh }) {
  const credentials = resolveDashboardSshCredentials();
  const hostKeySha256 = approved.authorization.hostKeySha256;
  const binding = sshBindingKey({
    installationId: installation.id,
    nodeId: installation.nodeId,
    address: approved.address,
    port: installation.sshPort || 22,
    username: credentials.username,
    credential: credentials.privateKey ?? credentials.password ?? '',
    hostKeySha256,
  });
  const key = hermesPoolKey(installation);
  return openPooledChannel({
    acquire: () => pool.acquire(key, binding, () => connect({ installation, address: approved.address, credentials, hostKeySha256, transport, correlationId })),
    forward: (client) => new Promise((resolvePromise, reject) => {
      client.forwardOut('127.0.0.1', 0, target.address, target.port, (err, stream) => {
        if (err) {
          reject(err);
          return;
        }
        stream.setNoDelay ??= () => stream;
        stream.setKeepAlive ??= () => stream;
        stream.setTimeout ??= () => stream;
        resolvePromise(stream);
      });
    }),
  });
}
