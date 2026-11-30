#!/usr/bin/env node
/**
 * server-tls.mjs — HTTPS wrapper for the Next.js standalone server.
 *
 * Monkey-patches http.createServer so that when the Next.js standalone
 * server.js calls it, an HTTPS server is created instead. Certificates are
 * read from TLS_CERT_PATH / TLS_KEY_PATH. Without a certificate the process
 * refuses to start unless MAGNUS_UI_ALLOW_HTTP=true, in which case it serves
 * plain HTTP and prints a warning (local development or behind a TLS proxy).
 *
 * MAGNUS_UI_DATA_DIR, when set, becomes the working directory for runtime
 * state (.magnus/, terminal-audit/) instead of the installed package.
 */
import https from 'node:https';
import { beginManagedSshWork, observeManagedSshEnd } from './runtime-resource-participant.mjs';
import http from 'node:http';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { Client as SSHClient } from 'ssh2';
import { WebSocket, WebSocketServer } from 'ws';
import { createSshHostVerifier } from './runtime-host-key.mjs';
import {
  chooseHermesInstallation,
  cookieHeaderAllowed,
  controlApiResponseLimit,
  controlApiTlsOptions,
  createBoundedMessageQueue,
  createWebSocketBackpressureController,
  HERMES_WEBSOCKET_MAX_MESSAGE_BYTES,
  hermesWebsocketPathAllowed,
  normalizeHermesInstallations,
  resolveApprovedHermesSshTarget,
  resolveHermesDashboardForwardTarget,
  websocketOriginAllowed,
} from './runtime-hermes-security.mjs';
import { readDashboardEnvironment, validateDashboardEnvironment } from './runtime-environment.mjs';
import { parseTrustedProxies, resolveClientAddress } from './runtime-client-address.mjs';
import { recordHermesSecurityEvent } from './runtime-hermes-security-events.mjs';
import { resolveSessionSecret } from './runtime-session-secret.mjs';
import { dashboardCredentialDiagnostics, resolveDashboardSshCredentials } from './runtime-dashboard-credentials.mjs';
import { hermesEnabled } from './runtime-integrations.mjs';
import {
  controlNodeStateFile,
  describeReencryption,
  LegacyControlNodeCredentialsError,
  reencryptLegacyControlNodeCredentials,
  verifyControlNodeCredentials,
} from './runtime-control-node-credentials.mjs';
import { guardFrameworkUpgradeListener, parseRequestTarget, rejectUpgrade } from './runtime-upgrade.mjs';
import {
  FRAME_SESSION_RECHECK_MS,
  frameSessionAlive,
  parseFramePath,
  peekFrameSessionState,
  swapFrameToken,
  verifyFrameGrant,
} from './runtime-embed-isolation.mjs';
import { installGracefulShutdown } from './runtime-shutdown.mjs';

// Before anything else registers a stop handler: a requested stop exits 0, not 143.
const shutdown = installGracefulShutdown();

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

function configuredPath(name, fallback) {
  const value = process.env[name]?.trim();
  if (value) return value;
  return existsSync(fallback) ? fallback : undefined;
}

const certPath = configuredPath('TLS_CERT_PATH', resolve(__dirname, '../../certs/server.crt'));
const keyPath = configuredPath('TLS_KEY_PATH', resolve(__dirname, '../../certs/server.key'));
const allowHttp = String(process.env['MAGNUS_UI_ALLOW_HTTP'] ?? '').trim().toLowerCase() === 'true';

let tlsOptions = null;
if (certPath && keyPath) {
  tlsOptions = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
} else if (certPath || keyPath) {
  console.error('magnus-ui: TLS_CERT_PATH and TLS_KEY_PATH must be configured together.');
  process.exit(1);
} else if (!allowHttp) {
  console.error('magnus-ui: no TLS certificate configured. Set TLS_CERT_PATH and TLS_KEY_PATH, '
    + 'or set MAGNUS_UI_ALLOW_HTTP=true to serve plain HTTP (local development or behind a TLS-terminating proxy only).');
  process.exit(1);
} else {
  console.warn('magnus-ui: WARNING: serving plain HTTP because MAGNUS_UI_ALLOW_HTTP=true and no TLS certificate is configured. '
    + 'Session cookies are marked Secure, so browsers only keep them on https:// or http://localhost.');
}

const HERMES_PROXY_BASE = '/api/hermes/dashboard';
// Fail fast without a session secret: frame grants are derived from it.
resolveSessionSecret();
validateDashboardEnvironment(process.env);
const credentialState = dashboardCredentialDiagnostics();
if (credentialState.warning) console.error(credentialState.warning);
const controlApiBase = readDashboardEnvironment('CONTROL_API_URL');
const controlApiTls = controlApiTlsOptions();
const maxControlApiBytes = controlApiResponseLimit();
const websocketAllowedOrigins = process.env['HERMES_WEBSOCKET_ALLOWED_ORIGINS']
  ?? readDashboardEnvironment('DASHBOARD_PUBLIC_ORIGIN')
  ?? '';

function httpsJson(url, headers) {
  return new Promise((resolvePromise, reject) => {
    const req = httpsRequest(url, { method: 'GET', headers, ...controlApiTls, timeout: 10_000 }, (res) => {
      if ((res.statusCode ?? 500) >= 300 && (res.statusCode ?? 500) < 400) {
        res.resume();
        reject(new Error('Credentialed Control API redirects are forbidden'));
        return;
      }
      const chunks = [];
      let receivedBytes = 0;
      const declaredBytes = Number(res.headers['content-length'] ?? 0);
      if (declaredBytes > maxControlApiBytes) {
        req.destroy(new Error('Control API response exceeded configured size limit'));
        return;
      }
      res.on('data', (chunk) => {
        receivedBytes += chunk.length;
        if (receivedBytes > maxControlApiBytes) {
          req.destroy(new Error('Control API response exceeded configured size limit'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8');
        if ((res.statusCode ?? 500) >= 400) {
          reject(new Error(`Control API returned ${res.statusCode}: ${text.slice(0, 300)}`));
          return;
        }
        try { resolvePromise(JSON.parse(text)); }
        catch (err) { reject(err); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Control API request timed out')));
    req.on('error', reject);
    req.end();
  });
}

async function fetchHermesInstallations() {
  const res = await httpsJson(`${controlApiBase}/api/v1/hermes/installations`, {
    'content-type': 'application/json',
    'x-api-secret': process.env['API_SECRET'] ?? '',
  });
  return normalizeHermesInstallations(res?.data);
}

/** The installation a verified frame grant names, from the live inventory. */
async function resolveHermesInstallation(installationId) {
  return chooseHermesInstallation(await fetchHermesInstallations(), installationId, null, null);
}

/**
 * The Hermes frame (`/api/hermes/dashboard/_frame/<grant>/...`) an upgrade targets, or null.
 * The sandboxed dashboard's sockets are authorized by its frame grant, never by console cookies.
 */
function hermesFrameFor(req) {
  const frame = parseFramePath(parseRequestTarget(req)?.pathname ?? '');
  return frame?.app === 'hermes' ? frame : null;
}

function resolveSshCredentials() {
  return resolveDashboardSshCredentials();
}

function connectSsh(installation, address, authorization, correlationId) {
  const creds = resolveSshCredentials();
  return new Promise((resolvePromise, reject) => {
    const conn = new SSHClient();
    const timeout = setTimeout(() => {
      conn.end();
      reject(new Error(`Timed out connecting to ${installation.hostname} over SSH`));
    }, 15_000);
    conn.on('ready', () => {
      clearTimeout(timeout);
      resolvePromise(conn);
    });
    conn.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    conn.connect({
      host: address,
      port: installation.sshPort || 22,
      username: creds.username,
      ...(creds.privateKey ? { privateKey: creds.privateKey } : { password: creds.password }),
      readyTimeout: 12_000,
      hostVerifier: createSshHostVerifier(`${installation.id}:${installation.nodeId}`, {
        expectedFingerprints: authorization.hostKeySha256,
        onMismatch: ({ observedFingerprint }) => recordHermesSecurityEvent({
          type: 'host_key_mismatch',
          correlationId,
          installationId: installation.id,
          nodeId: installation.nodeId,
          hostname: installation.hostname,
          reason: `observed_${observedFingerprint}`,
          transport: 'websocket',
        }),
      }),
    });
  });
}

function openHermesDashboardTunnel(conn, target) {
  return new Promise((resolvePromise, reject) => {
    conn.forwardOut('127.0.0.1', 0, target.address, target.port, (err, stream) => {
      if (err) {
        reject(err);
        return;
      }
      stream.setNoDelay ??= () => stream;
      stream.setKeepAlive ??= () => stream;
      stream.setTimeout ??= () => stream;
      resolvePromise(stream);
    });
  });
}

function websocketPathFor(req) {
  const url = parseRequestTarget(req) ?? new URL('https://localhost/');
  const frame = hermesFrameFor(req);
  const upstreamPath = frame
    ? frame.upstreamPath
    : url.pathname.startsWith(HERMES_PROXY_BASE)
      ? url.pathname.slice(HERMES_PROXY_BASE.length) || '/'
      : url.pathname;
  url.searchParams.delete('installationId');
  url.searchParams.delete('nodeId');
  return `${upstreamPath}${url.search}`;
}

const hermesWss = new WebSocketServer({ noServer: true, maxPayload: HERMES_WEBSOCKET_MAX_MESSAGE_BYTES });
/** Close functions of the open Hermes WebSocket bridges; the framework's drain does not own them. */
const openHermesBridges = new Set();
shutdown.addCloser(() => {
  for (const close of [...openHermesBridges]) close(1001, 'Console shutting down');
  hermesWss.close();
});

function isHermesWebSocketUpgrade(req) {
  const pathname = parseRequestTarget(req)?.pathname ?? '';
  if (!pathname.startsWith(`${HERMES_PROXY_BASE}/`)) return false;
  return hermesWebsocketPathAllowed(websocketPathFor(req).split('?')[0]);
}

function isHermesUpgradeTarget(target) {
  return target.pathname.startsWith(`${HERMES_PROXY_BASE}/`);
}

function isHermesUpgradeNamespace(req) {
  const target = parseRequestTarget(req);
  return target ? isHermesUpgradeTarget(target) : false;
}

function attachHermesWebSocketBridge(server) {
  server.on('upgrade', (req, socket, head) => {
    // Registered before the framework listener, which skips unparsable targets: answer them here.
    if (!parseRequestTarget(req)) {
      rejectUpgrade(socket, 400);
      return;
    }
    if (!isHermesUpgradeNamespace(req)) return;
    if (!hermesEnabled() || shutdown.stopping()) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    void (async () => {
      const correlationId = randomUUID();
      const startedAt = Date.now();
      const path = websocketPathFor(req).split('?')[0];
      if (!isHermesWebSocketUpgrade(req)) {
        console.warn(`[hermes-ws:${correlationId}] rejected unknown endpoint ${path}`);
        recordHermesSecurityEvent({ type: 'rejected_endpoint', correlationId, path });
        socket.write(`HTTP/1.1 404 Not Found\r\nConnection: close\r\nX-Correlation-Id: ${correlationId}\r\n\r\n`);
        socket.destroy();
        return;
      }
      if (!cookieHeaderAllowed(req.headers.cookie)) {
        console.warn(`[hermes-ws:${correlationId}] rejected oversized Cookie header`);
        recordHermesSecurityEvent({ type: 'invalid_session', correlationId, path, reason: 'oversized_cookie' });
        socket.write('HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const frame = hermesFrameFor(req);
      if (!frame) {
        console.warn(`[hermes-ws:${correlationId}] rejected upgrade without a frame grant`);
        recordHermesSecurityEvent({ type: 'invalid_session', correlationId, path, reason: 'frame_grant_required' });
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      // The sandboxed dashboard has an opaque origin, so its sockets send `Origin: null`.
      if (req.headers.origin !== 'null' && !websocketOriginAllowed(req.headers.origin, websocketAllowedOrigins)) {
        console.warn(`[hermes-ws:${correlationId}] rejected Origin ${req.headers.origin ?? '<missing>'}`);
        recordHermesSecurityEvent({ type: 'rejected_origin', correlationId, path, origin: req.headers.origin ?? null });
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const grant = await verifyFrameGrant(frame.grant, 'hermes');
      if (!grant?.installationId) {
        console.warn(`[hermes-ws:${correlationId}] rejected invalid frame grant`);
        recordHermesSecurityEvent({ type: 'invalid_session', correlationId, path, reason: 'verification_failed' });
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      let installation;
      let ssh;
      let tunnel;
      let work;
      try {
        const selection = await resolveHermesInstallation(grant.installationId);
        if (!selection.installation) {
          const status = selection.error === 'installation_required' ? '400 Bad Request' : '404 Not Found';
          socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: application/json\r\n\r\n{"error":"${selection.error}"}`);
          socket.destroy();
          return;
        }
        installation = selection.installation;
        let approvedTarget;
        let dashboardTarget;
        try {
          approvedTarget = await resolveApprovedHermesSshTarget(installation);
          dashboardTarget = resolveHermesDashboardForwardTarget(installation, approvedTarget);
        } catch (err) {
          console.warn(`[hermes-ws:${correlationId}] blocked destination ${installation.hostname}`, err);
          recordHermesSecurityEvent({ type: 'blocked_destination', correlationId, installationId: installation.id, nodeId: installation.nodeId, hostname: installation.hostname, reason: err instanceof Error ? err.message : 'destination_denied' });
          socket.write(`HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: application/json\r\nX-Correlation-Id: ${correlationId}\r\n\r\n{"error":"destination_denied","correlationId":"${correlationId}"}`);
          socket.destroy();
          return;
        }
        work = await beginManagedSshWork(installation.hostname, 'hermes-ws');
        if (socket.destroyed) { observeManagedSshEnd(work, 'not-started'); return; }
        ssh = await connectSsh(installation, approvedTarget.address, approvedTarget.authorization, correlationId);
        ssh.once('close', () => observeManagedSshEnd(work));
        ssh.once('error', () => observeManagedSshEnd(work));
        tunnel = await openHermesDashboardTunnel(ssh, dashboardTarget);
      } catch (err) {
        if (work) observeManagedSshEnd(work);
        console.error(`[hermes-ws:${correlationId}] proxy connection failed`, err);
        recordHermesSecurityEvent({ type: 'connection_failed', correlationId, hostname: installation?.hostname ?? null });
        socket.write(`HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Type: application/json\r\nX-Correlation-Id: ${correlationId}\r\n\r\n{"error":"hermes_proxy_unavailable","correlationId":"${correlationId}"}`);
        socket.destroy();
        try { ssh?.end(); } catch {}
        return;
      }

      if (shutdown.stopping()) {
        observeManagedSshEnd(work);
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        socket.destroy();
        try { ssh?.end(); } catch {}
        return;
      }

      hermesWss.handleUpgrade(req, socket, head, (client) => {
        recordHermesSecurityEvent({ type: 'connection_started', correlationId, hostname: installation.hostname, path });
        // The page sends a placeholder token; the real one is this console session's copy.
        const [upstreamPathname, upstreamSearch = ''] = websocketPathFor(req).split('?');
        const upstreamQuery = swapFrameToken(upstreamSearch, peekFrameSessionState(grant.sessionId)?.hermesTokens.get(installation.id));
        const upstream = new WebSocket(
          `ws://127.0.0.1:${installation.dashboardPort || 9119}${upstreamPathname}${upstreamQuery ? `?${upstreamQuery}` : ''}`,
          {
            createConnection: () => tunnel,
            headers: {
              host: `127.0.0.1:${installation.dashboardPort || 9119}`,
            },
            maxPayload: HERMES_WEBSOCKET_MAX_MESSAGE_BYTES,
          },
        );
        const pending = createBoundedMessageQueue();
        const toUpstream = createWebSocketBackpressureController();
        const toClient = createWebSocketBackpressureController();
        let upstreamDrainTimer;
        let clientDrainTimer;

        let closed = false;
        let sessionCheck;
        const closeBoth = (code = 1000, reason = 'Proxy connection closed') => {
          clearInterval(sessionCheck);
          openHermesBridges.delete(closeBoth);
          if (!closed) {
            closed = true;
            observeManagedSshEnd(work);
            const upstreamPressure = toUpstream.snapshot();
            const clientPressure = toClient.snapshot();
            recordHermesSecurityEvent({
              type: 'connection_closed', correlationId, installationId: installation.id, nodeId: installation.nodeId,
              hostname: installation.hostname, path, durationMs: Date.now() - startedAt,
              backpressureDurationMs: upstreamPressure.durationMs + clientPressure.durationMs,
              peakBufferedBytes: Math.max(upstreamPressure.peakBytes, clientPressure.peakBytes),
            });
          }
          clearTimeout(upstreamDrainTimer);
          clearTimeout(clientDrainTimer);
          try { if (client.readyState <= 1) client.close(code, reason); } catch {}
          try { if (upstream.readyState <= 1) upstream.close(code, reason); } catch {}
          try { ssh?.end(); } catch {}
        };

        openHermesBridges.add(closeBoth);

        // The grant authorizes the upgrade; an open socket (a PTY) lives only as long as the console
        // session behind it: sign-out, revocation and credential changes close it within one check.
        let sessionStoreFailures = 0;
        sessionCheck = setInterval(() => {
          frameSessionAlive(grant).then((alive) => {
            sessionStoreFailures = 0;
            if (!alive) {
              recordHermesSecurityEvent({ type: 'invalid_session', correlationId, path, reason: 'console_session_ended' });
              closeBoth(1008, 'Console session ended');
            }
          }, () => {
            sessionStoreFailures += 1;
            if (sessionStoreFailures >= 2) closeBoth(1011, 'Console session unverifiable');
          });
        }, FRAME_SESSION_RECHECK_MS);
        sessionCheck.unref?.();

        const drain = (controller, destination, direction) => {
          if (closed || destination.readyState !== WebSocket.OPEN) return;
          const result = controller.drain(
            (data, isBinary) => destination.send(data, { binary: isBinary }),
            () => destination.bufferedAmount,
          );
          if (result.close) {
            recordHermesSecurityEvent({
              type: 'backpressure', correlationId, installationId: installation.id, nodeId: installation.nodeId,
              hostname: installation.hostname, path, direction,
              backpressureDurationMs: result.durationMs, peakBufferedBytes: result.peakBytes,
            });
            closeBoth(1013, 'Sustained proxy backpressure');
            return;
          }
          if (result.pending) {
            const timer = setTimeout(() => drain(controller, destination, direction), 25);
            if (direction === 'client_to_upstream') upstreamDrainTimer = timer;
            else clientDrainTimer = timer;
          }
        };

        const enqueue = (controller, destination, direction, data, isBinary) => {
          if (!controller.push(data, isBinary)) {
            const pressure = controller.snapshot();
            recordHermesSecurityEvent({
              type: 'backpressure', correlationId, installationId: installation.id, nodeId: installation.nodeId,
              hostname: installation.hostname, path, direction, queuedBytes: pressure.queuedBytes,
              backpressureDurationMs: pressure.durationMs, peakBufferedBytes: pressure.peakBytes,
              reason: 'bounded_direction_queue_exceeded',
            });
            closeBoth(1013, 'Proxy backpressure queue exceeded');
            return;
          }
          drain(controller, destination, direction);
        };

        client.on('message', (data, isBinary) => {
          if (upstream.readyState === WebSocket.OPEN) {
            enqueue(toUpstream, upstream, 'client_to_upstream', data, isBinary);
          } else if (!pending.push(data, isBinary)) {
            recordHermesSecurityEvent({ type: 'queue_pressure', correlationId, hostname: installation.hostname, path, queuedBytes: pending.bytes });
            closeBoth(1009, 'Upstream connection queue exceeded');
          }
        });
        upstream.on('open', () => pending.flush((data, isBinary) => enqueue(toUpstream, upstream, 'client_to_upstream', data, isBinary)));
        upstream.on('message', (data, isBinary) => {
          if (client.readyState === WebSocket.OPEN) enqueue(toClient, client, 'upstream_to_client', data, isBinary);
        });
        client.on('close', closeBoth);
        client.on('error', (err) => {
          console.error(`[hermes-ws:${correlationId}] client socket failed`, err);
          closeBoth();
        });
        upstream.on('close', closeBoth);
        upstream.on('error', (err) => {
          console.error(`[hermes-ws:${correlationId}] upstream socket failed`, err);
          closeBoth();
        });
      });
    })();
  });
}

// Reverse proxies whose X-Forwarded-For is believed (DASHBOARD_TRUSTED_PROXIES); fail fast on a typo.
const trustedProxies = parseTrustedProxies(process.env.DASHBOARD_TRUSTED_PROXIES);
if (trustedProxies.errors.length) throw new Error(trustedProxies.errors.join('; '));

// Patch http.createServer — Next.js standalone calls this to start listening
const _orig = http.createServer.bind(http);
http.createServer = (optOrHandler, maybeHandler) => {
  const handler = typeof optOrHandler === 'function' ? optOrHandler : maybeHandler;
  const normalizedHandler = (req, res) => {
    // This is the trusted edge for the standalone dashboard. Discard any
    // caller-provided forwarding chain and rebuild it from the peer socket,
    // or from a listed trusted proxy's X-Forwarded-For.
    const address = resolveClientAddress(req.socket?.remoteAddress, req.headers['x-forwarded-for'], trustedProxies.list);
    delete req.headers['forwarded'];
    delete req.headers['x-forwarded-for'];
    delete req.headers['x-real-ip'];
    delete req.headers['x-magnus-edge-normalized'];
    req.headers['x-forwarded-for'] = address;
    req.headers['x-real-ip'] = address;
    req.headers['x-magnus-edge-normalized'] = '1';
    return handler(req, res);
  };
  const server = tlsOptions ? https.createServer(tlsOptions, normalizedHandler) : _orig(normalizedHandler);
  attachHermesWebSocketBridge(server);
  // Next registers its own upgrade listener after createServer() returns. Let
  // that listener handle framework WebSockets, but keep it away from Hermes
  // paths so it cannot destroy the socket while the SSH bridge is connecting,
  // and close any upgrade it leaves unclaimed.
  const originalOn = server.on;
  server.on = function on(event, listener) {
    if (event !== 'upgrade') return originalOn.call(this, event, listener);
    return originalOn.call(this, event, guardFrameworkUpgradeListener(listener, isHermesUpgradeTarget));
  };
  return server;
};

// Boot the Next.js standalone server (CJS)
const require = createRequire(import.meta.url);
const nextServer = existsSync(resolve(__dirname, 'server.js'))
  ? './server.js'
  : './apps/dashboard/server.js';
const dataDir = process.env['MAGNUS_UI_DATA_DIR']?.trim();

// Refuse to start while control-node credentials remain under the legacy JWT_SECRET-derived key,
// which Magnus 4 no longer reads, and encrypt any unencrypted ones before a request can read them.
try {
  const stateRoot = dataDir ? resolve(dataDir) : dirname(resolve(__dirname, nextServer));
  const message = describeReencryption(reencryptLegacyControlNodeCredentials(controlNodeStateFile(stateRoot)));
  if (message) console.log(`magnus-ui: ${message}`);
} catch (error) {
  if (error instanceof LegacyControlNodeCredentialsError) {
    console.error(`magnus-ui: refusing to start: ${error.message}. See UPGRADING.md (4.0.0).`);
    process.exit(1);
  }
  console.error(`magnus-ui: control-node credentials were not encrypted: ${error instanceof Error ? error.message : String(error)}. `
    + 'Run `magnus-ui credentials --check` for what remains.');
}
try {
  const stateFile = controlNodeStateFile(dataDir ? resolve(dataDir) : dirname(resolve(__dirname, nextServer)));
  const verification = verifyControlNodeCredentials(stateFile);
  if (verification.present && !verification.ok) {
    console.error(`magnus-ui: ${verification.problems.length} stored control-node credential problem(s): not every credential decrypts `
      + 'under CONTROL_NODE_CREDENTIAL_KEY. Run `magnus-ui credentials --check` for the list.');
  }
} catch (error) {
  console.error(`magnus-ui: control-node credentials could not be verified: ${error instanceof Error ? error.message : String(error)}. `
    + 'Run `magnus-ui credentials --check`.');
}

if (dataDir) {
  // server.js changes into its own directory; keep mutable state in the data
  // directory instead. Next.js resolves its build output from `dir`, not cwd.
  const absoluteDataDir = resolve(dataDir);
  mkdirSync(absoluteDataDir, { recursive: true, mode: 0o700 });
  process.chdir(absoluteDataDir);
  const chdir = process.chdir;
  process.chdir = () => {};
  try {
    require(nextServer);
  } finally {
    process.chdir = chdir;
  }
} else {
  require(nextServer);
}
