import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';

const sessions = vi.hoisted(() => ({ live: new Set<string>() }));
vi.mock('../../runtime-local-sessions.mjs', () => ({
  verifyLocalSession: async (session: { sessionId?: string }) => sessions.live.has(session.sessionId ?? ''),
}));

process.env['SESSION_SECRET'] ??= 'test-only-session-secret-0123456789abcdef';
const isolation = await import('../../runtime-embed-isolation.mjs');
const { HERMES_FRAME_SANDBOX } = await import('@/components/orchestra/hermes-dashboard-frame');
const nextConfig = (await import('../../next.config')).default;

const SESSION_ID = '00000000-0000-4000-8000-000000000001';
const session = { username: 'admin', sessionId: SESSION_ID, exp: Math.floor(Date.now() / 1000) + 3600 };

describe('embedded dashboard frame grants', () => {
  beforeEach(() => { sessions.live.clear(); sessions.live.add(SESSION_ID); });

  it('round-trips a grant scoped to one dashboard and installation', async () => {
    const grant = await isolation.mintFrameGrant({ app: 'hermes', installationId: 'install-a', session });
    await expect(isolation.verifyFrameGrant(grant, 'hermes')).resolves.toMatchObject({
      app: 'hermes', username: 'admin', sessionId: SESSION_ID, installationId: 'install-a', expired: false, sessionExpiresAt: session.exp,
    });
    // The removed router admin proxy is no embedded dashboard any more: nothing is minted or accepted for it.
    await expect(isolation.verifyFrameGrant(grant, 'router' as never)).resolves.toBeNull();
    await expect(isolation.mintFrameGrant({ app: 'router' as never, session })).rejects.toThrow(/Unknown embedded dashboard/);
    expect(Object.keys(isolation.EMBEDDED_DASHBOARDS)).toEqual(['hermes']);
  });

  it('lives minutes, not as long as the console session', async () => {
    const grant = await isolation.mintFrameGrant({ app: 'hermes', installationId: 'install-a', session });
    const verified = await isolation.verifyFrameGrant(grant, 'hermes');
    const lifetime = verified!.expiresAt - Math.floor(Date.now() / 1000);
    expect(lifetime).toBeLessThanOrEqual(isolation.FRAME_GRANT_TTL_SECONDS);
    expect(isolation.FRAME_GRANT_TTL_SECONDS).toBeLessThanOrEqual(15 * 60);
    // Never past the session itself.
    const short = await isolation.mintFrameGrant({ app: 'hermes', session: { ...session, exp: Math.floor(Date.now() / 1000) + 30 } });
    expect((await isolation.verifyFrameGrant(short, 'hermes'))!.expiresAt).toBe(Math.floor(Date.now() / 1000) + 30);
  });

  it('dies with the console session that minted it', async () => {
    const grant = await isolation.mintFrameGrant({ app: 'hermes', installationId: 'install-a', session });
    sessions.live.clear();
    await expect(isolation.verifyFrameGrant(grant, 'hermes')).resolves.toBeNull();
  });

  it('expires with the console session and refuses tampering or a session cookie', async () => {
    const expired = await isolation.mintFrameGrant({ app: 'hermes', installationId: 'install-a', session: { ...session, exp: Math.floor(Date.now() / 1000) - 5 } });
    await expect(isolation.verifyFrameGrant(expired, 'hermes')).resolves.toBeNull();
    // An expired session is not revived even where an expired grant is otherwise accepted.
    await expect(isolation.verifyFrameGrant(expired, 'hermes', { allowExpired: true })).resolves.toBeNull();
    const grant = await isolation.mintFrameGrant({ app: 'hermes', installationId: 'install-a', session });
    await expect(isolation.verifyFrameGrant(`${grant}x`, 'hermes')).resolves.toBeNull();
    // A console session token, signed with the session secret itself, is not a grant.
    const cookie = await new SignJWT({ app: 'hermes', u: 'admin', sid: SESSION_ID, ins: 'install-a' })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('magnus-dashboard').setAudience('magnus-embedded-dashboard').setExpirationTime('1h')
      .sign(new TextEncoder().encode(process.env['SESSION_SECRET']!));
    await expect(isolation.verifyFrameGrant(cookie, 'hermes')).resolves.toBeNull();
  });

  it('is never minted for a named (Hive) session', async () => {
    await expect(isolation.mintFrameGrant({ app: 'hermes', session: { ...session, provider: 'hive' } })).rejects.toThrow();
    await expect(isolation.mintFrameGrant({ app: 'hermes', session: { username: 'admin', exp: session.exp } })).rejects.toThrow();
  });
});

describe('expired frame grants', () => {
  beforeEach(() => { sessions.live.clear(); sessions.live.add(SESSION_ID); vi.useRealTimers(); });

  async function expiredGrant() {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() - (isolation.FRAME_GRANT_TTL_SECONDS + 60) * 1000);
    const grant = await isolation.mintFrameGrant({ app: 'hermes', installationId: 'install-a', session });
    vi.useRealTimers();
    return grant;
  }
  const decide = (grant: string, method: string, upstreamPath: string, headers: Record<string, string> = {}) =>
    isolation.frameGrantDecision({ grant, app: 'hermes', method, headers: new Headers(headers), upstreamPath });

  it('refuses API calls and sockets, serves static build files, and re-mints only navigations', async () => {
    const grant = await expiredGrant();
    await expect(isolation.verifyFrameGrant(grant, 'hermes')).resolves.toBeNull();
    expect((await decide(grant, 'GET', '/api/status')).action).toBe('refuse');
    expect((await decide(grant, 'POST', '/api/status', { 'sec-fetch-mode': 'navigate' })).action).toBe('refuse');
    expect((await decide(grant, 'GET', '/assets/index-abc.js')).action).toBe('allow');
    // Traversal in any spelling never counts as a static file (the path as decided is the path as
    // forwarded, so each of these reaches only the API rule and is refused).
    for (const path of ['/assets/../api/status', '/assets/%2e%2e/api/status', '/assets/%252e%252e/api/status',
      '/assets/..%2fapi/status', '/assets/%2E%2e/api/status', '/assets/%5c..%5capi', '/assets/a\\b.js',
      '/assets/./x.js', '/assets//x.js', '/assets/%2fapi.js']) {
      expect((await decide(grant, 'GET', path)).action, path).toBe('refuse');
    }
    expect((await decide(grant, 'GET', '/dashboard-plugins/kanban/index.js')).action).toBe('allow');
    expect((await decide(grant, 'GET', '/dashboard-plugins/kanban/api/items')).action).toBe('refuse');
    expect((await decide(grant, 'GET', '/sessions', { 'sec-fetch-mode': 'navigate' })).action).toBe('remint');
    // Not once the console session is gone.
    sessions.live.clear();
    expect((await decide(grant, 'GET', '/assets/index-abc.js')).action).toBe('refuse');
    expect((await decide(grant, 'GET', '/sessions', { 'sec-fetch-mode': 'navigate' })).action).toBe('refuse');
  });
});

describe('upstream paths', () => {
  it('encodes decoded segments so no parser can turn them into a traversal', () => {
    expect(isolation.frameUpstreamPath(['assets', 'index.js'])).toBe('/assets/index.js');
    expect(isolation.frameUpstreamPath([])).toBe('/');
    expect(isolation.frameUpstreamPath(['api', 'sessions', 'a b'])).toBe('/api/sessions/a%20b');
    // `%252e%252e` arrives decoded once as `%2e%2e` and goes on as a literal name, never as `..`.
    expect(isolation.frameUpstreamPath(['assets', '%2e%2e', 'api'])).toBe('/assets/%252e%252e/api');
    expect(new URL(`https://router.example.com/base${isolation.frameUpstreamPath(['assets', '%2e%2e', 'api'])}`).pathname)
      .toBe('/base/assets/%252e%252e/api');
    for (const segments of [['assets', '..', 'api'], ['assets', '.', 'x'], ['assets', '../api'], ['assets', '..\\api'],
      ['assets', 'a\0b'], ['assets', '', 'x']]) {
      expect(isolation.frameUpstreamPath(segments), JSON.stringify(segments)).toBeNull();
    }
  });
});

describe('server-side dashboard state', () => {
  it('keeps tokens per console session and forgets them on sign-out', () => {
    const exp = Math.floor(Date.now() / 1000) + 600;
    isolation.frameSessionState({ sessionId: 'session-a', username: 'admin', sessionExpiresAt: exp }).hermesTokens.set('install-a', 'token-a');
    isolation.frameSessionState({ sessionId: 'session-b', username: 'admin', sessionExpiresAt: exp }).hermesTokens.set('install-b', 'b');
    expect(isolation.peekFrameSessionState('session-b')?.hermesTokens.has('install-a')).toBe(false);
    isolation.clearFrameSessionState('session-a');
    expect(isolation.peekFrameSessionState('session-a')).toBeNull();
    expect(isolation.peekFrameSessionState('session-b')?.hermesTokens.get('install-b')).toBe('b');
    isolation.resetFrameState();
    expect(isolation.peekFrameSessionState('session-b')).toBeNull();
  });

  it('signs one user out of every session without touching another user', () => {
    const exp = Math.floor(Date.now() / 1000) + 600;
    isolation.frameSessionState({ sessionId: 'alice-1', username: 'alice', sessionExpiresAt: exp });
    isolation.frameSessionState({ sessionId: 'alice-2', username: 'alice', sessionExpiresAt: exp });
    isolation.frameSessionState({ sessionId: 'bob-1', username: 'bob', sessionExpiresAt: exp }).hermesTokens.set('install-a', 'b');
    isolation.clearFrameUserState('alice');
    expect(isolation.peekFrameSessionState('alice-1')).toBeNull();
    expect(isolation.peekFrameSessionState('alice-2')).toBeNull();
    expect(isolation.peekFrameSessionState('bob-1')?.hermesTokens.get('install-a')).toBe('b');
    isolation.resetFrameState();
  });

  it('swaps only the placeholder token for the real one', () => {
    expect(isolation.swapFrameToken(`token=${isolation.FRAME_TOKEN_PLACEHOLDER}&x=1`, 'real')).toBe('token=real&x=1');
    expect(isolation.swapFrameToken('?token=other', 'real')).toBe('token=other');
    expect(isolation.swapFrameToken(`token=${isolation.FRAME_TOKEN_PLACEHOLDER}`, undefined)).toBe(`token=${isolation.FRAME_TOKEN_PLACEHOLDER}`);
  });
});

describe('embedded dashboard paths and headers', () => {
  it('splits a frame path into the grant and the upstream path', () => {
    expect(isolation.parseFramePath('/api/hermes/dashboard/_frame/abc.def/api/ws')).toEqual({
      app: 'hermes', base: '/api/hermes/dashboard', grant: 'abc.def',
      frameBase: '/api/hermes/dashboard/_frame/abc.def', upstreamPath: '/api/ws',
    });
    expect(isolation.parseFramePath('/api/hive-router/dashboard/_frame/g')).toBeNull();
    expect(isolation.parseFramePath('/api/hermes/dashboard/api/ws')).toBeNull();
    expect(isolation.parseFramePath('/api/proxy/_frame/abc/nodes')).toBeNull();
    expect(isolation.splitFrameSegments(['_frame', 'g', 'api', 'x'])).toEqual({ grant: 'g', rest: ['api', 'x'] });
    expect(isolation.splitFrameSegments(['api', 'x'])).toBeNull();
  });

  it('drops a repeated frame base, which only the first grant authorizes', () => {
    // The page's base path plus the proxy's own rewrite of a root-relative literal.
    expect(isolation.parseFramePath('/api/hermes/dashboard/_frame/g1/api/hermes/dashboard/_frame/g0/api/status')).toMatchObject({
      grant: 'g1', frameBase: '/api/hermes/dashboard/_frame/g1', upstreamPath: '/api/status',
    });
    expect(isolation.parseFramePath('/api/hermes/dashboard/_frame/g/api/hermes/dashboard/_frame/a/api/hermes/dashboard/_frame/b/ws')?.upstreamPath).toBe('/ws');
    expect(isolation.parseFramePath('/api/hermes/dashboard/_frame/g/api/hermes/dashboard/_frame/a')?.upstreamPath).toBe('/');
    // Anything else under the upstream path is left as it is.
    expect(isolation.parseFramePath('/api/hermes/dashboard/_frame/g/api/hermes/dashboard/_frame//x')?.upstreamPath).toBe('/api/hermes/dashboard/_frame//x');
    expect(isolation.parseFramePath('/api/hermes/dashboard/_frame/g/x/api/hermes/dashboard/_frame/a/y')?.upstreamPath).toBe('/x/api/hermes/dashboard/_frame/a/y');
    expect(isolation.parseFramePath('/api/hermes/dashboard/_frame/g/api/hermes/dashboard/api')?.upstreamPath).toBe('/api/hermes/dashboard/api');
    expect(isolation.splitFrameSegments(['_frame', 'g1', 'api', 'hermes', 'dashboard', '_frame', 'g0', 'api', 'status']))
      .toEqual({ grant: 'g1', rest: ['api', 'status'] });
    expect(isolation.splitFrameSegments(['_frame', 'g', 'api', 'hermes', 'dashboard', '_frame', 'a', 'api', 'hermes', 'dashboard', '_frame', 'b']))
      .toEqual({ grant: 'g', rest: [] });
    expect(isolation.splitFrameSegments(['_frame', 'g', 'api', 'hermes', 'dashboard', '_frame'])).toEqual({ grant: 'g', rest: ['api', 'hermes', 'dashboard', '_frame'] });
    expect(isolation.splitFrameSegments(['_frame', 'g', 'api', 'hermes', 'dashboard', '_frame', '', 'x'])).toEqual({ grant: 'g', rest: ['api', 'hermes', 'dashboard', '_frame', '', 'x'] });
    expect(isolation.splitFrameSegments(['_frame', 'g', 'x', 'api', 'hermes', 'dashboard', '_frame', 'a'])).toEqual({ grant: 'g', rest: ['x', 'api', 'hermes', 'dashboard', '_frame', 'a'] });
  });

  it('lets only the console itself or the operator open a dashboard', () => {
    const headers = (values: Record<string, string>) => new Headers(values);
    expect(isolation.frameEntryAllowed(headers({ 'sec-fetch-site': 'same-origin' }))).toBe(true);
    expect(isolation.frameEntryAllowed(headers({ 'sec-fetch-site': 'none' }))).toBe(true);
    expect(isolation.frameEntryAllowed(headers({}))).toBe(true);
    // A sandboxed dashboard navigating to another installation's entry URL is cross-site.
    expect(isolation.frameEntryAllowed(headers({ 'sec-fetch-site': 'cross-site' }))).toBe(false);
    expect(isolation.frameEntryAllowed(headers({ 'sec-fetch-site': 'same-site' }))).toBe(false);
    expect(isolation.frameEntryAllowed(headers({ origin: 'null' }))).toBe(false);
  });

  it('sandboxes every response without allow-same-origin and sets no cookies', () => {
    const headers = new Headers({ 'set-cookie': 'magnus_session=x' });
    isolation.applyFrameHeaders(headers, 'null');
    const policy = headers.get('content-security-policy') ?? '';
    expect(policy).toMatch(/^sandbox allow-scripts /);
    expect(policy).not.toContain('allow-same-origin');
    expect(policy).not.toContain('allow-top-navigation');
    expect(policy).not.toContain('allow-popups-to-escape-sandbox');
    expect(policy).toContain("frame-ancestors 'self'");
    expect(policy).toContain("connect-src 'self'");
    expect(headers.get('set-cookie')).toBeNull();
    expect(headers.get('referrer-policy')).toBe('no-referrer');
    expect(headers.get('access-control-allow-origin')).toBe('null');
    expect(headers.get('access-control-allow-credentials')).toBe('true');
    // Only an opaque origin gets CORS: a real foreign origin is never allowed.
    const foreign = isolation.applyFrameHeaders(new Headers(), 'https://evil.example.com');
    expect(foreign.get('access-control-allow-origin')).toBeNull();
  });

  it('keeps the console frame, the Next.js headers and the route policy in step', async () => {
    expect(HERMES_FRAME_SANDBOX).toBe(isolation.EMBED_IFRAME_SANDBOX);
    expect(HERMES_FRAME_SANDBOX).not.toContain('allow-same-origin');
    const rules = await nextConfig.headers!();
    expect(rules.some((entry) => entry.source.includes('hive-router'))).toBe(false);
    for (const source of ['/api/hermes/dashboard', '/api/hermes/dashboard/:path+']) {
      const rule = rules.find((entry) => entry.source === source)!;
      expect(rule.headers.find((header) => header.key === 'Content-Security-Policy')?.value, source).toBe(isolation.EMBED_CONTENT_SECURITY_POLICY);
      expect(rule.headers.find((header) => header.key === 'Referrer-Policy')?.value, source).toBe('no-referrer');
    }
  });

  it('answers a preflight with only well-formed header names', () => {
    const ok = isolation.framePreflightHeaders(new Headers({ origin: 'null', 'access-control-request-headers': 'content-type, x-hermes-session-token' }));
    expect(ok.get('access-control-allow-headers')).toBe('content-type, x-hermes-session-token');
    expect(ok.get('access-control-allow-origin')).toBe('null');
    const bad = isolation.framePreflightHeaders(new Headers({ origin: 'null', 'access-control-request-headers': 'x-a, x b;c' }));
    expect(bad.get('access-control-allow-headers')).toBeNull();
  });

  it('ships a compatibility script that parses', () => {
    const open = '<script>', close = '</script>';
    expect(isolation.FRAME_COMPAT_SCRIPT.startsWith(open) && isolation.FRAME_COMPAT_SCRIPT.endsWith(close)).toBe(true);
    const body = isolation.FRAME_COMPAT_SCRIPT.slice(open.length, -close.length);
    expect(() => new Function(body)).not.toThrow();
    expect(body).toContain('magnus-frame-refresh');
    const page = isolation.FRAME_RECONNECT_PAGE;
    const reconnect = page.slice(page.indexOf(open) + open.length, page.indexOf(close));
    expect(() => new Function(reconnect)).not.toThrow();
    expect(reconnect).toContain('magnus-frame-refused');
  });

  it('puts the storage stand-in before the page scripts', () => {
    const html = isolation.injectFrameCompat('<!doctype html><html><head><meta charset="utf-8"><script src="/a.js"></script></head></html>');
    expect(html.indexOf(isolation.FRAME_COMPAT_SCRIPT)).toBeLessThan(html.indexOf('/a.js'));
    expect(html.startsWith('<!doctype html><html><head>')).toBe(true);
    expect(isolation.injectFrameCompat('<p>x</p>').startsWith(isolation.FRAME_COMPAT_SCRIPT)).toBe(true);
  });
});

/** Run the compatibility script in a minimal browser-like global at `path`, framed or in its own tab. */
function runCompat(path: string, { framed = true } = {}) {
  const open = '<script>', close = '</script>';
  const body = isolation.FRAME_COMPAT_SCRIPT.slice(open.length, -close.length);
  const listeners: Record<string, ((event: unknown) => void)[]> = {};
  const posted: unknown[] = [];
  const replaced: string[] = [];
  const fetched: string[] = [];
  const parent = { postMessage: (message: unknown) => posted.push(message) };
  const location = {
    href: `https://magnus.example.com${path}`,
    get pathname() { return new URL(this.href).pathname; },
    reload: vi.fn(),
  };
  const history = {
    state: null,
    replaceState: (_state: unknown, _title: string, url: string) => { replaced.push(url); location.href = new URL(url, location.href).href; },
    pushState: (_state: unknown, _title: string, url: string) => { location.href = new URL(url, location.href).href; },
  };
  class FakeXhr { open() {} addEventListener() {} }
  const global: Record<string, unknown> = {
    location, history, parent: framed ? parent : undefined, name: '',
    localStorage: { length: 0 }, sessionStorage: { length: 0 },
    document: { cookie: '', addEventListener: () => {} },
    addEventListener: (type: string, listener: (event: unknown) => void) => { (listeners[type] ??= []).push(listener); },
    dispatchEvent: () => true,
    fetch: (input: string) => { fetched.push(input); return Promise.resolve({ status: 200 }); },
    XMLHttpRequest: FakeXhr, Request: class {}, URL, Event: class { constructor(public type: string) {} },
    atob: (text: string) => Buffer.from(text, 'base64').toString('binary'),
    setInterval: () => 0,
  };
  global['window'] = global;
  if (!framed) global['parent'] = global;
  runInNewContext(body, global);
  const message = (grant: string) => {
    for (const listener of listeners['message'] ?? []) listener({ source: parent, data: { type: 'magnus-frame-grant', grant } });
  };
  return { global, location, replaced, fetched, posted, message };
}

describe('embedded dashboard base path', () => {
  const frame = (grant: string) => `/api/hermes/dashboard/_frame/${grant}`;

  it('gives the dashboard its frame base and ignores the empty base the dashboard injects', () => {
    const page = runCompat(`${frame('g0')}/sessions`);
    // Hermes's own bootstrap script runs after the compatibility script.
    runInNewContext('window.__HERMES_BASE_PATH__ = "";', page.global);
    expect(page.global['__HERMES_BASE_PATH__']).toBe(frame('g0'));
    // The page's history therefore stays under the grant, so a reload reaches the proxy.
    (page.global['history'] as { pushState(s: unknown, t: string, u: string): void }).pushState(null, '', `${page.global['__HERMES_BASE_PATH__']}/chat`);
    expect(page.location.pathname).toBe(`${frame('g0')}/chat`);
    expect(isolation.parseFramePath(page.location.pathname)).toMatchObject({ grant: 'g0', upstreamPath: '/chat' });
  });

  it('keeps the address on the router base once read, and still sends requests with the renewed grant', async () => {
    const page = runCompat(`${frame('g0')}/sessions`);
    expect(page.global['__HERMES_BASE_PATH__']).toBe(frame('g0'));
    page.message('g1');
    // The address must keep matching the router's basename: no rewrite to the new grant.
    expect(page.replaced).toEqual([]);
    expect(page.global['__HERMES_BASE_PATH__']).toBe(frame('g0'));
    await (page.global['fetch'] as (url: string) => Promise<unknown>)(`${frame('g0')}/api/status`);
    expect(page.fetched).toEqual([`${frame('g1')}/api/status`]);
  });

  it('moves the address onto a renewed grant for pages that never read the base, and fixes the base at its first read', () => {
    const page = runCompat(`${frame('g0')}/`);
    page.message('g1');
    expect(page.replaced).toEqual([`https://magnus.example.com${frame('g1')}/`]);
    // Read after the move: the base matches the address the router starts from.
    expect(page.global['__HERMES_BASE_PATH__']).toBe(frame('g1'));
    page.message('g2');
    expect(page.replaced).toHaveLength(1);
    expect(page.global['__HERMES_BASE_PATH__']).toBe(frame('g1'));
  });

  it('sets the base in a dashboard opened in its own tab too, and nowhere outside a frame path', () => {
    expect(runCompat(`${frame('g0')}/sessions`, { framed: false }).global['__HERMES_BASE_PATH__']).toBe(frame('g0'));
    expect(runCompat('/sessions').global['__HERMES_BASE_PATH__']).toBeUndefined();
  });
});
