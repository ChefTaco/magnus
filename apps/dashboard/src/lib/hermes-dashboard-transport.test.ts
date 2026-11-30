import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createBoundedMessageQueue, createWebSocketBackpressureController, resolveHermesDashboardForwardTarget } from '../../runtime-hermes-security.mjs';
import { FRAME_TOKEN_PLACEHOLDER, resetFrameState, frameSessionState, peekFrameSessionState, swapFrameToken } from '../../runtime-embed-isolation.mjs';
const fixture = vi.hoisted(() => ({ begin: vi.fn(), finish: vi.fn(), approved: vi.fn(), clients: [] as any[], requests: [] as any[],
  responseHeaders: {} as Record<string, string>, chunks: null as Buffer[] | null, destroyed: [] as unknown[] }));
vi.mock('../../runtime-resource-participant.mjs', async original => ({ ...(await original<any>()), beginManagedSshWork: fixture.begin }));
vi.mock('../../runtime-dashboard-credentials.mjs', () => ({ resolveDashboardSshCredentials: () => ({ username: 'fixture', password: 'fixture' }) }));
vi.mock('../../runtime-host-key.mjs', () => ({ createSshHostVerifier: () => () => true }));
vi.mock('../../runtime-hermes-security-events.mjs', () => ({ recordHermesSecurityEvent: vi.fn() }));
vi.mock('../../runtime-hermes-security.mjs', async original => ({ ...(await original<any>()), resolveApprovedHermesSshTarget: fixture.approved }));
vi.mock('ssh2', () => ({ Client: class extends EventEmitter {
  connect = vi.fn(() => { queueMicrotask(() => this.emit('ready')); return this; });
  end = vi.fn(() => this.emit('close'));
  stream = new EventEmitter();
  forwardOut = vi.fn((_src: string, _srcPort: number, _host: string, _port: number, cb: Function) => cb(null, this.stream));
  constructor() { super(); fixture.clients.push(this); }
} }));
vi.mock('node:http', () => ({ request: (options: any, callback: Function) => {
  fixture.requests.push(options);
  const response = Object.assign(new EventEmitter(), { statusCode: 200, statusMessage: 'OK', headers: fixture.responseHeaders });
  return Object.assign(new EventEmitter(), {
    end: () => { callback(response); queueMicrotask(() => { for (const chunk of fixture.chunks ?? [Buffer.from('fixture')]) response.emit('data', chunk); response.emit('end'); }); },
    write: vi.fn(), destroy: vi.fn((error?: unknown) => { fixture.destroyed.push(error); }),
  });
} }));
import { HermesResponseTooLarge, MAX_HERMES_RESPONSE_BYTES, requestHermesDashboardOverSsh } from './hermes-ssh-proxy';
import { hermesSshPool } from '../../runtime-ssh-pool.mjs';
import { HERMES_WEBSOCKET_MAX_MESSAGE_BYTES } from '../../runtime-hermes-security.mjs';
import { parseRequestTarget, rejectUpgrade } from '../../runtime-upgrade.mjs';
const installation = { id: 'installation-fixture', nodeId: 'node-fixture', hostname: 'node-1.example.com', sshPort: 22, dashboardHost: '192.0.2.69', dashboardPort: 9119 };
const approved = { address: '192.0.2.69', authorization: { installationId: installation.id, nodeId: installation.nodeId, addresses: ['192.0.2.69'], hostKeySha256: ['SHA256:fixture'] } };
beforeEach(() => { hermesSshPool().closeAll(); fixture.clients.length = 0; fixture.requests.length = 0; fixture.responseHeaders = {}; fixture.chunks = null; fixture.destroyed.length = 0; fixture.begin.mockReset().mockResolvedValue({ workId: 'fixture', finish: fixture.finish }); fixture.finish.mockReset().mockResolvedValue({ state: 'unknown' }); fixture.approved.mockReset().mockResolvedValue(approved); });
const tick = () => new Promise(resolve => setImmediate(resolve));

// Load exact production bridge functions without evaluating server bootstrap
// (which reads production certs and opens listeners). All bridge control flow,
// resolver invocation, admission ordering and forwardOut calls remain native.
class FakeSocket extends EventEmitter {
  static OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  close = vi.fn((code?: number) => { this.readyState = 3; this.emit('close', code); });
  send = vi.fn();
  constructor(public url = '') { super(); }
}
type FixtureOptions = { frame?: boolean; grant?: boolean; origin?: string; open?: boolean; alive?: () => Promise<boolean>; path?: string; stopping?: () => string | null };
function websocketFixture(selected: typeof installation, enabled = true, options: FixtureOptions = {}) {
  const path = new URL('../../server-tls.mjs', import.meta.url);
  const text = readFileSync(path, 'utf8');
  const ast = ts.createSourceFile(path.pathname, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const names = ['connectHermesTunnel', 'attachHermesWebSocketBridge'];
  const source = ast.statements.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? '')).map(node => node.getText(ast)).join('\n');
  if (source.length < 100) throw Error('production bridge functions missing');
  const stream = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const ssh = Object.assign(new EventEmitter(), { forwardOut: vi.fn((_a, _b, _host, _port, cb) => cb(null, stream)), end: vi.fn() });
  const release = vi.fn();
  const client = new FakeSocket();
  const upstreams: FakeSocket[] = [];
  const upgraded = vi.fn((_req, _socket, _head, done: (client: FakeSocket) => void) => { if (options.open) done(client); });
  const openHermesBridges = new Set<(code?: number, reason?: string) => void>();
  // The pooled channel (runtime-hermes-ssh.mjs): a forwardOut on a verified connection.
  const connect = vi.fn(async (input: { target: { address: string; port: number } }) => {
    const opened = await new Promise((done) => ssh.forwardOut('127.0.0.1', 0, input.target.address, input.target.port, (_e: unknown, s: unknown) => done(s)));
    return { stream: opened, release };
  });
  const closeConnections = vi.fn();
  const bindings = {
    parseRequestTarget, rejectUpgrade,
    randomUUID: () => 'fixture', websocketPathFor: () => options.path ?? '/ws', isHermesUpgradeNamespace: () => true, isHermesWebSocketUpgrade: () => true,
    cookieHeaderAllowed: () => true, websocketOriginAllowed: (origin: string | undefined) => origin === 'https://fixture', websocketAllowedOrigins: 'https://fixture',
    hermesFrameFor: () => (options.frame ?? true) ? { app: 'hermes', grant: 'fixture-grant', upstreamPath: '/ws' } : null,
    verifyFrameGrant: async (grant: string) => (options.grant ?? true) && grant === 'fixture-grant'
      ? { app: 'hermes', installationId: selected.id, username: 'admin', sessionId: 'session-fixture' } : null,
    frameSessionAlive: options.alive ?? (async () => true), FRAME_SESSION_RECHECK_MS: 5, peekFrameSessionState, swapFrameToken,
    createBoundedMessageQueue, createWebSocketBackpressureController, HERMES_WEBSOCKET_MAX_MESSAGE_BYTES,
    WebSocket: class extends FakeSocket { options: unknown; constructor(url: string, options?: unknown) { super(url); this.options = options; upstreams.push(this); } },
    setInterval, clearInterval,
    recordHermesSecurityEvent: vi.fn(), resolveHermesInstallation: async () => ({ installation: selected }),
    resolveApprovedHermesSshTarget: fixture.approved, resolveHermesDashboardForwardTarget,
    beginManagedSshWork: fixture.begin, observeManagedSshEnd: vi.fn(), openHermesChannel: connect, closeHermesConnections: closeConnections,
    hermesWss: { handleUpgrade: upgraded }, hermesEnabled: () => enabled, console: { warn: vi.fn(), error: vi.fn() },
    shutdown: { stopping: options.stopping ?? (() => null) }, openHermesBridges,
  };
  const attach = new Function(...Object.keys(bindings), `${source}\nreturn attachHermesWebSocketBridge;`)(...Object.values(bindings));
  const server = new EventEmitter(); attach(server);
  const socket = { destroyed: false, write: vi.fn(), destroy: vi.fn() };
  server.emit('upgrade', { headers: { origin: options.origin ?? 'null' }, url: '/api/hermes/dashboard/_frame/fixture-grant/ws' }, socket, Buffer.alloc(0));
  return { ssh, stream, socket, connect, upgraded, client, upstreams, openHermesBridges, release, closeConnections };
}
describe('actual Hermes HTTP/WebSocket forwarding selection', () => {
  it('WebSocket bridge refuses upgrades while the Hermes integration is disabled', async () => {
    const ws = websocketFixture(installation, false); await tick();
    expect(ws.socket.write).toHaveBeenCalledWith(expect.stringContaining('503 Service Unavailable'));
    expect(ws.connect).not.toHaveBeenCalled();
    expect(fixture.begin).not.toHaveBeenCalled();
  });
  it('WebSocket bridge needs a valid frame grant, never a console cookie', async () => {
    for (const options of [{ frame: false }, { grant: false }]) {
      const ws = websocketFixture(installation, true, options); await tick();
      expect(ws.socket.write).toHaveBeenCalledWith(expect.stringContaining('401 Unauthorized'));
      expect(ws.connect).not.toHaveBeenCalled();
      expect(ws.upgraded).not.toHaveBeenCalled();
    }
  });
  it('WebSocket bridge accepts the sandboxed page (Origin: null) and configured origins only', async () => {
    const foreign = websocketFixture(installation, true, { origin: 'https://evil.example.com' }); await tick();
    expect(foreign.socket.write).toHaveBeenCalledWith(expect.stringContaining('403 Forbidden'));
    expect(foreign.connect).not.toHaveBeenCalled();
    const configured = websocketFixture(installation, true, { origin: 'https://fixture' }); await tick();
    expect(configured.upgraded).toHaveBeenCalledOnce();
  });
  it('WebSocket bridge closes an open socket once its console session ends', async () => {
    let alive = true;
    const ws = websocketFixture(installation, true, { open: true, alive: async () => alive });
    await vi.waitFor(() => expect(ws.upgraded).toHaveBeenCalledOnce());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(ws.client.close).not.toHaveBeenCalled();
    alive = false;
    await vi.waitFor(() => expect(ws.client.close).toHaveBeenCalledWith(1008, 'Console session ended'));
    expect(ws.upstreams[0]!.close).toHaveBeenCalled();
  });
  it('WebSocket bridge registers open bridges for shutdown and refuses new ones while stopping', async () => {
    const ws = websocketFixture(installation, true, { open: true });
    await vi.waitFor(() => expect(ws.upgraded).toHaveBeenCalledOnce());
    expect(ws.openHermesBridges.size).toBe(1);
    // What the shutdown closer does with each open bridge.
    for (const close of [...ws.openHermesBridges]) close(1001, 'Console shutting down');
    expect(ws.client.close).toHaveBeenCalledWith(1001, 'Console shutting down');
    expect(ws.upstreams[0]!.close).toHaveBeenCalled();
    // The bridge's channel is closed and its pooled slot returned; the shared connection stays.
    expect(ws.stream.destroy).toHaveBeenCalled();
    expect(ws.release).toHaveBeenCalled();
    expect(ws.ssh.end).not.toHaveBeenCalled();
    expect(ws.openHermesBridges.size).toBe(0);

    const late = websocketFixture(installation, true, { open: true, stopping: () => 'SIGTERM' }); await tick();
    expect(late.socket.write).toHaveBeenCalledWith(expect.stringContaining('503 Service Unavailable'));
    expect(late.connect).not.toHaveBeenCalled();
    expect(late.upgraded).not.toHaveBeenCalled();
  });
  it('WebSocket bridge closes the socket when the session cannot be verified twice running', async () => {
    const ws = websocketFixture(installation, true, { open: true, alive: async () => { throw new Error('store down'); } });
    await vi.waitFor(() => expect(ws.client.close).toHaveBeenCalledWith(1011, 'Console session unverifiable'));
  });
  it('WebSocket bridge sends the real dashboard token upstream, never the placeholder', async () => {
    resetFrameState();
    frameSessionState({ sessionId: 'session-fixture', username: 'admin', sessionExpiresAt: Math.floor(Date.now() / 1000) + 600 }).hermesTokens.set(installation.id, 'real-token');
    const ws = websocketFixture(installation, true, { open: true, path: `/api/pty?token=${FRAME_TOKEN_PLACEHOLDER}&cols=80` });
    await vi.waitFor(() => expect(ws.upstreams).toHaveLength(1));
    expect(ws.upstreams[0]!.url).toBe('ws://127.0.0.1:9119/api/pty?token=real-token&cols=80');
    // Every relayed message is bounded on the upstream socket too.
    expect((ws.upstreams[0] as unknown as { options: { maxPayload: number } }).options.maxPayload).toBe(HERMES_WEBSOCKET_MAX_MESSAGE_BYTES);
    ws.client.close(1000);
    resetFrameState();
  });
  it('HTTP forwards to approved observed private listener after durable admission', async () => {
    const response = await requestHermesDashboardOverSsh({ installation: installation as any, req: { headers: new Headers(), nextUrl: { protocol: 'https:' }, method: 'GET' } as any, upstreamPath: '/', search: '' });
    expect(response.status).toBe(200);
    expect(fixture.begin).toHaveBeenCalledWith('node-1.example.com', 'hermes-http');
    expect(fixture.clients[0].forwardOut).toHaveBeenCalledWith('127.0.0.1', 0, '192.0.2.69', 9119, expect.any(Function));
    expect(fixture.requests[0].createConnection()).toBe(fixture.clients[0].stream);
  });
  it('HTTP rejects foreign inventory before reserving or opening SSH', async () => {
    await expect(requestHermesDashboardOverSsh({ installation: { ...installation, dashboardHost: 'other.example' } as any, req: {} as any, upstreamPath: '/', search: '' })).rejects.toThrow('destination denied');
    expect(fixture.begin).not.toHaveBeenCalled(); expect(fixture.clients).toHaveLength(0);
  });
  it('WebSocket bridge forwards actual tunnel to same approved observed listener', async () => {
    const ws = websocketFixture(installation); await tick();
    expect(fixture.begin).toHaveBeenCalledWith('node-1.example.com', 'hermes-ws');
    expect(ws.connect).toHaveBeenCalledWith({ installation, approved, target: { address: '192.0.2.69', port: 9119 }, transport: 'websocket', correlationId: 'fixture' });
    expect(ws.ssh.forwardOut).toHaveBeenCalledWith('127.0.0.1', 0, '192.0.2.69', 9119, expect.any(Function));
    expect(ws.upgraded).toHaveBeenCalledOnce();
  });
  it('refused SSH work admission closes the pooled connections and opens nothing', async () => {
    fixture.begin.mockRejectedValue(new Error('admission refused: draining'));
    const ws = websocketFixture(installation); await tick(); await tick();
    expect(ws.closeConnections).toHaveBeenCalledWith(expect.objectContaining({ id: installation.id }), 'admission_refused');
    expect(ws.connect).not.toHaveBeenCalled();
    expect(ws.socket.write).toHaveBeenCalledWith(expect.stringContaining('502 Bad Gateway'));
    // The HTTP path: an idle pooled connection is closed too.
    fixture.begin.mockResolvedValue({ workId: 'fixture', finish: fixture.finish });
    const req = { headers: new Headers(), nextUrl: { protocol: 'https:' }, method: 'GET' } as any;
    await requestHermesDashboardOverSsh({ installation: installation as any, req, upstreamPath: '/', search: '' });
    expect(Object.keys(hermesSshPool().stats())).toHaveLength(1);
    fixture.begin.mockRejectedValue(new Error('admission refused: draining'));
    await expect(requestHermesDashboardOverSsh({ installation: installation as any, req, upstreamPath: '/', search: '' })).rejects.toThrow('admission refused');
    expect(hermesSshPool().stats()).toEqual({});
    expect(fixture.clients[0].end).toHaveBeenCalled();
  });
  it('HTTP requests share one pooled SSH connection and settle their work per request', async () => {
    const req = { headers: new Headers(), nextUrl: { protocol: 'https:' }, method: 'GET' } as any;
    for (let i = 0; i < 3; i += 1) await requestHermesDashboardOverSsh({ installation: installation as any, req, upstreamPath: '/', search: '' });
    expect(fixture.clients).toHaveLength(1);
    expect(fixture.clients[0].forwardOut).toHaveBeenCalledTimes(3);
    expect(fixture.begin).toHaveBeenCalledTimes(3);
    expect(fixture.finish).toHaveBeenCalledTimes(3);
  });
  it('WebSocket rejects foreign inventory before reservation/connect/upgrade', async () => {
    const ws = websocketFixture({ ...installation, dashboardHost: '192.0.2.70' }); await tick();
    expect(fixture.begin).not.toHaveBeenCalled(); expect(ws.connect).not.toHaveBeenCalled(); expect(ws.upgraded).not.toHaveBeenCalled();
    expect(ws.socket.write).toHaveBeenCalledWith(expect.stringContaining('403 Forbidden'));
    // A refused binding closes that installation's pooled connections.
    expect(ws.closeConnections).toHaveBeenCalledWith(expect.objectContaining({ id: installation.id }), 'destination_denied');
  });
});

describe('Hermes proxy size limits', () => {
  const dashboard = () => requestHermesDashboardOverSsh({ installation: installation as never, req: { method: 'GET', headers: new Headers(), nextUrl: { protocol: 'https:' } } as never, upstreamPath: '/', search: '' });

  it('refuses a response that declares more than the limit before reading it', async () => {
    fixture.responseHeaders = { 'content-length': String(MAX_HERMES_RESPONSE_BYTES + 1) };
    await expect(dashboard()).rejects.toBeInstanceOf(HermesResponseTooLarge);
    expect(fixture.destroyed[0]).toBeInstanceOf(HermesResponseTooLarge);
  });

  it('stops reading a response that grows past the limit', async () => {
    const chunk = Buffer.alloc(4 * 1024 * 1024);
    fixture.chunks = [chunk, chunk, chunk, chunk, chunk];
    await expect(dashboard()).rejects.toBeInstanceOf(HermesResponseTooLarge);
    expect(fixture.destroyed).toHaveLength(1);
  });

  it('returns a response within the limit', async () => {
    fixture.chunks = [Buffer.from('within')];
    await expect(dashboard()).resolves.toMatchObject({ status: 200, body: Buffer.from('within') });
  });

  it('bounds every relayed WebSocket message in both directions', () => {
    const source = readFileSync(new URL('../../server-tls.mjs', import.meta.url), 'utf8');
    expect(HERMES_WEBSOCKET_MAX_MESSAGE_BYTES).toBe(16 * 1024 * 1024);
    expect(source).toContain('new WebSocketServer({ noServer: true, maxPayload: HERMES_WEBSOCKET_MAX_MESSAGE_BYTES })');
    expect(source).toMatch(/new WebSocket\([\s\S]{0,400}maxPayload: HERMES_WEBSOCKET_MAX_MESSAGE_BYTES/);
  });
});
