import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const SESSION_ID = '00000000-0000-4000-8000-000000000002';
const mocks = vi.hoisted(() => ({ ssh: vi.fn(), live: true }));
vi.mock('@/lib/auth', () => ({
  COOKIE_NAME: 'magnus_session',
  verifySessionToken: async (token: string) => token === 'signed'
    ? { username: 'admin', sessionId: '00000000-0000-4000-8000-000000000002', exp: Math.floor(Date.now() / 1000) + 3600, iat: 0 }
    : null,
}));
vi.mock('@/lib/orchestra-fetch', () => ({
  orchestraFetch: async () => ({ success: true, data: [
    { id: 'install-a', nodeId: 'node-a', hostname: 'node-1.example.com', dashboardPort: 9119, dashboardStatus: 'running', status: 'running' },
    { id: 'install-b', nodeId: 'node-b', hostname: 'node-2.example.com', dashboardPort: 9119, dashboardStatus: 'running', status: 'running' },
  ] }),
}));
vi.mock('@/lib/hermes-ssh-proxy', () => ({
  requestHermesDashboardOverSsh: mocks.ssh,
  HermesResponseTooLarge: class HermesResponseTooLarge extends Error {},
}));
vi.mock('../../../../../../runtime-integrations.mjs', () => ({ hermesEnabled: () => true }));
vi.mock('../../../../../../runtime-local-sessions.mjs', () => ({
  verifyLocalSession: async (session: { sessionId?: string }) => mocks.live && session.sessionId === SESSION_ID,
}));

process.env['SESSION_SECRET'] ??= 'test-only-session-secret-0123456789abcdef';
const { GET, POST, OPTIONS } = await import('./route');
const { mintFrameGrant, clearFrameSessionState, resetFrameState, FRAME_GRANT_TTL_SECONDS, FRAME_TOKEN_PLACEHOLDER } = await import('../../../../../../runtime-embed-isolation.mjs');

const context = (path: string[] = []) => ({ params: Promise.resolve({ path }) });
const base = 'https://magnus.example.com/api/hermes/dashboard';
const session = { username: 'admin', sessionId: SESSION_ID, exp: Math.floor(Date.now() / 1000) + 3600 };
const html = '<!doctype html><html><head><script>window.__HERMES_SESSION_TOKEN__="fixture-hermes-token";</script>'
  + '<script type="module" src="/assets/index.js"></script></head><body><a href="/sessions">x</a></body></html>';

function upstream(body: string, contentType: string) {
  return { status: 200, statusText: 'OK', headers: { 'content-type': contentType, 'set-cookie': 'upstream=1' }, body: Buffer.from(body) };
}


/** A well-formed grant another console signed: right shape and claims, wrong key. */
async function foreignGrant(): Promise<string> {
  const { SignJWT } = await import('jose');
  return new SignJWT({ app: 'hermes', u: 'admin', sid: 'foreign-session', sexp: Math.floor(Date.now() / 1000) + 600, ins: 'install-a' })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('magnus-dashboard').setAudience('magnus-embedded-dashboard')
    .setIssuedAt().setExpirationTime('5m').sign(new TextEncoder().encode('fixture-another-console-secret-0123456789'));
}

describe('Hermes dashboard proxy isolation', () => {
  beforeEach(() => { mocks.ssh.mockReset(); mocks.live = true; resetFrameState(); vi.useRealTimers(); });

  async function expiredGrant(installationId = 'install-a') {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() - (FRAME_GRANT_TTL_SECONDS + 60) * 1000);
    const grant = await mintFrameGrant({ app: 'hermes', installationId, session });
    vi.useRealTimers();
    return grant;
  }

  it('turns a console-session entry into a grant-carrying frame URL and clears the legacy cookies', async () => {
    const req = new NextRequest(`${base}?installationId=install-a&frame=1`, {
      headers: {
        cookie: 'magnus_session=signed; magnus_hermes_dashboard_session_token=old; magnus_hermes_dashboard_installation_id=install-a',
        'sec-fetch-site': 'same-origin',
      },
    });
    const response = await GET(req, context());
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get('location')!);
    expect(location.pathname).toMatch(/^\/api\/hermes\/dashboard\/_frame\/[\w-]+\.[\w-]+\.[\w-]+\/?$/);
    expect(location.search).toBe('?frame=1');
    expect(response.headers.getSetCookie().join('\n')).toMatch(/magnus_hermes_dashboard_session_token=;.*Max-Age=0/);
    expect(mocks.ssh).not.toHaveBeenCalled();
  });

  it('refuses entry without a console session, or from a sandboxed (cross-site) page', async () => {
    expect((await GET(new NextRequest(`${base}?installationId=install-a`), context())).status).toBe(401);
    const crossSite = new NextRequest(`${base}?installationId=install-b`, { headers: { cookie: 'magnus_session=signed', 'sec-fetch-site': 'cross-site' } });
    expect((await GET(crossSite, context())).status).toBe(403);
    const opaque = new NextRequest(`${base}?installationId=install-b`, { headers: { cookie: 'magnus_session=signed', origin: 'null' } });
    expect((await GET(opaque, context())).status).toBe(403);
  });

  it('serves frame pages sandboxed, from the grant alone, with no console cookies either way', async () => {
    const grant = await mintFrameGrant({ app: 'hermes', installationId: 'install-a', session });
    mocks.ssh.mockResolvedValue(upstream(html, 'text/html; charset=utf-8'));
    // No console cookie at all, and an installationId that names another installation.
    const req = new NextRequest(`${base}/_frame/${grant}/?installationId=install-b`, { headers: { origin: 'null' } });
    const response = await GET(req, context(['_frame', grant]));
    expect(response.status).toBe(200);
    expect(mocks.ssh.mock.calls[0]![0].installation.id).toBe('install-a');
    expect(mocks.ssh.mock.calls[0]![0].search).toBe('');
    const policy = response.headers.get('content-security-policy') ?? '';
    expect(policy).toMatch(/^sandbox /);
    expect(policy).not.toContain('allow-same-origin');
    expect(response.headers.get('access-control-allow-origin')).toBe('null');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.getSetCookie()).toEqual([]);
    const text = await response.text();
    expect(text).toContain(`src="/api/hermes/dashboard/_frame/${grant}/assets/index.js"`);
    expect(text).toContain(`href="/api/hermes/dashboard/_frame/${grant}/sessions"`);
    expect(text.indexOf('localStorage')).toBeLessThan(text.indexOf('__HERMES_SESSION_TOKEN__'));
    // The real dashboard token never reaches the sandboxed page.
    expect(text).not.toContain('fixture-hermes-token');
    expect(text).toContain(`window.__HERMES_SESSION_TOKEN__="${FRAME_TOKEN_PLACEHOLDER}"`);
  });

  it('answers the console frame with a fresh grant as JSON', async () => {
    const response = await GET(new NextRequest(`${base}?installationId=install-a&mint=json`, {
      headers: { cookie: 'magnus_session=signed', 'sec-fetch-site': 'same-origin' },
    }), context());
    expect(response.status).toBe(200);
    const body = await response.json() as { grant: string; frameUrl: string };
    expect(body.frameUrl).toBe(`/api/hermes/dashboard/_frame/${body.grant}/`);
  });

  it('re-mints an expired grant on a reload that carries the same console session', async () => {
    const grant = await expiredGrant();
    const reload = (cookie?: string) => GET(new NextRequest(`${base}/_frame/${grant}/sessions?x=1`, {
      headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site', ...(cookie ? { cookie } : {}) },
    }), context(['_frame', grant, 'sessions']));
    const response = await reload('magnus_session=signed');
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get('location')!);
    expect(location.pathname).toMatch(/^\/api\/hermes\/dashboard\/_frame\/[\w.-]+\/sessions$/);
    expect(location.pathname).not.toContain(grant);
    expect(location.search).toBe('?x=1');
    // Without the console cookie (a replayed URL from a log or history), nothing.
    expect((await reload()).status).toBe(401);
    // Inside the console frame (no cookie on its own reloads) the page asks the frame to renew.
    const framed = await GET(new NextRequest(`${base}/_frame/${grant}/sessions`, {
      headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' },
    }), context(['_frame', grant, 'sessions']));
    expect(framed.status).toBe(401);
    expect(framed.headers.get('content-security-policy')).toMatch(/^sandbox /);
    expect(await framed.text()).toContain('magnus-frame-refresh');
    expect(mocks.ssh).not.toHaveBeenCalled();
  });

  it('never lets an expired grant reach the dashboard API through an encoded traversal', async () => {
    const grant = await expiredGrant();
    mocks.ssh.mockResolvedValue(upstream('x', 'application/javascript'));
    const get = (segments: string[]) => GET(new NextRequest(`${base}/_frame/${grant}/x`), context(['_frame', grant, ...segments]));
    for (const segments of [['assets', '%2e%2e', 'api', 'status'], ['assets', '%2E%2e', 'api', 'status']]) {
      expect((await get(segments)).status).toBe(401);
    }
    for (const segments of [['assets', '..', 'api', 'status'], ['assets', '../api', 'status'], ['assets', '..\\api']]) {
      expect((await get(segments)).status).toBe(400);
    }
    expect(mocks.ssh).not.toHaveBeenCalled();
    expect((await get(['assets', 'index.js'])).status).toBe(200);
    expect(mocks.ssh.mock.calls[0]![0].upstreamPath).toBe('/assets/index.js');
  });

  it('forwards a URL that repeats the frame base under the first grant only', async () => {
    const grant = await mintFrameGrant({ app: 'hermes', installationId: 'install-a', session });
    const older = await expiredGrant();
    mocks.ssh.mockResolvedValue(upstream('{"ok":true}', 'application/json'));
    const doubled = ['api', 'hermes', 'dashboard', '_frame', older, 'api', 'status'];
    const response = await GET(new NextRequest(`${base}/_frame/${grant}/${doubled.join('/')}`, { headers: { origin: 'null' } }), context(['_frame', grant, ...doubled]));
    expect(response.status).toBe(200);
    expect(mocks.ssh.mock.calls[0]![0].upstreamPath).toBe('/api/status');
    // The repeated grant carries no authority: an expired first grant is still refused.
    const refused = await GET(new NextRequest(`${base}/_frame/${older}/api/hermes/dashboard/_frame/${grant}/api/status`),
      context(['_frame', older, 'api', 'hermes', 'dashboard', '_frame', grant, 'api', 'status']));
    expect(refused.status).toBe(401);
    expect(mocks.ssh).toHaveBeenCalledTimes(1);
  });

  it('points Vite\'s preload helper at the frame base, and only that helper', async () => {
    const grant = await mintFrameGrant({ app: 'hermes', installationId: 'install-a', session });
    const frameBase = `/api/hermes/dashboard/_frame/${grant}`;
    // An unrelated helper of the same shape elsewhere in a chunk (a route path builder).
    const unrelated = 'Ln();const toPath=function(e){return"/"+e};';
    const bundles = {
      // Minified, template-literal quotes (current Vite and Rolldown output).
      backtick: 'var Yt=`modulepreload`,Xt=function(e){return`/`+e},Zt={},Qt=function(e,t,n){let r=Promise.resolve();return r};',
      // Minified, older Vite: the relation comes from a feature check.
      double: 'const Kn=function(){const e=typeof document<"u"&&document.createElement("link").relList;'
        + 'return e&&e.supports&&e.supports("modulepreload")?"modulepreload":"preload"}(),Jn=function(e){return"/"+e},Qn={};',
      // Unminified.
      single: "const scriptRel = 'modulepreload';\nconst assetsURL = function(dep) { return '/'+dep };\nconst seen = {};",
    };
    const expected = {
      backtick: `Xt=function(e){return\`${frameBase}/\`+e}`,
      double: `Jn=function(e){return"${frameBase}/"+e}`,
      single: `assetsURL = function(dep) { return '${frameBase}/'+dep }`,
    };
    const fetchChunk = async (body: string) => {
      mocks.ssh.mockResolvedValueOnce(upstream(body, 'text/javascript; charset=utf-8'));
      const response = await GET(new NextRequest(`${base}/_frame/${grant}/assets/vendor.js`), context(['_frame', grant, 'assets', 'vendor.js']));
      expect(response.status).toBe(200);
      return response.text();
    };
    for (const [variant, bundle] of Object.entries(bundles) as [keyof typeof bundles, string][]) {
      const once = await fetchChunk(`${bundle}\n${unrelated}`);
      expect(once, variant).toContain(expected[variant]);
      expect(once, variant).toContain(unrelated);
      // Proxying already-rewritten text changes nothing: no second prefix.
      const twice = await fetchChunk(once);
      expect(twice, variant).toBe(once);
      expect(twice.split('/_frame/').length - 1, variant).toBe(1);
    }
    // Without the modulepreload relation in front of it, the same shape is left alone.
    expect(await fetchChunk(unrelated)).toBe(unrelated);
  });

  it('refuses an expired grant for API calls', async () => {
    const grant = await expiredGrant();
    const response = await POST(new NextRequest(`${base}/_frame/${grant}/api/status`, {
      method: 'POST', body: '{}', headers: { origin: 'null', cookie: 'magnus_session=signed' },
    }), context(['_frame', grant, 'api', 'status']));
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'frame_grant_expired' });
    expect(mocks.ssh).not.toHaveBeenCalled();
  });

  it('keeps the dashboard token per console session and forgets it on sign-out', async () => {
    const grant = await mintFrameGrant({ app: 'hermes', installationId: 'install-a', session });
    mocks.ssh.mockResolvedValueOnce(upstream(html, 'text/html'));
    await GET(new NextRequest(`${base}/_frame/${grant}/`), context(['_frame', grant]));
    clearFrameSessionState(SESSION_ID);
    mocks.ssh.mockResolvedValueOnce(upstream('{}', 'application/json'));
    await GET(new NextRequest(`${base}/_frame/${grant}/api/status?token=${FRAME_TOKEN_PLACEHOLDER}`), context(['_frame', grant, 'api', 'status']));
    const call = mocks.ssh.mock.calls[1]![0];
    expect(call.headers.authorization).toBeUndefined();
    expect(call.search).toBe(`token=${FRAME_TOKEN_PLACEHOLDER}`);
  });

  it('authorizes later frame API calls with the dashboard token it kept server-side', async () => {
    const grant = await mintFrameGrant({ app: 'hermes', installationId: 'install-a', session });
    mocks.ssh.mockResolvedValueOnce(upstream(html, 'text/html'));
    await GET(new NextRequest(`${base}/_frame/${grant}/`), context(['_frame', grant]));
    mocks.ssh.mockResolvedValueOnce(upstream('{"ok":true}', 'application/json'));
    const response = await POST(new NextRequest(`${base}/_frame/${grant}/api/status`, {
      method: 'POST', body: '{}', headers: { origin: 'null', cookie: 'magnus_session=signed', 'content-type': 'application/json' },
    }), context(['_frame', grant, 'api', 'status']));
    expect(response.status).toBe(200);
    const call = mocks.ssh.mock.calls[1]![0];
    expect(call.upstreamPath).toBe('/api/status');
    expect(call.headers.authorization).toBe('Bearer fixture-hermes-token');
    expect(call.headers.cookie).toBeUndefined();
    // A download link or socket carries the placeholder; upstream gets the real token.
    mocks.ssh.mockResolvedValueOnce(upstream('x', 'application/octet-stream'));
    await GET(new NextRequest(`${base}/_frame/${grant}/api/files/download?token=${FRAME_TOKEN_PLACEHOLDER}&path=a`), context(['_frame', grant, 'api', 'files', 'download']));
    expect(mocks.ssh.mock.calls[2]![0].search).toBe('token=fixture-hermes-token&path=a');
  });

  it('refuses a missing, foreign or revoked grant without reaching the node', async () => {
    for (const grant of ['not-a-grant', await foreignGrant()]) {
      const response = await GET(new NextRequest(`${base}/_frame/${grant}/api/status`, { headers: { cookie: 'magnus_session=signed' } }), context(['_frame', grant, 'api', 'status']));
      expect(response.status).toBe(401);
    }
    const grant = await mintFrameGrant({ app: 'hermes', installationId: 'install-a', session });
    mocks.live = false;
    expect((await GET(new NextRequest(`${base}/_frame/${grant}/`), context(['_frame', grant]))).status).toBe(401);
    expect(mocks.ssh).not.toHaveBeenCalled();
  });

  it('answers the sandboxed page preflight', async () => {
    const response = await OPTIONS(new NextRequest(`${base}/_frame/g/api/status`, {
      method: 'OPTIONS', headers: { origin: 'null', 'access-control-request-headers': 'x-hermes-session-token' },
    }), context(['_frame', 'g', 'api', 'status']));
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('null');
    expect(response.headers.get('access-control-allow-headers')).toBe('x-hermes-session-token');
  });
});

describe('Hermes dashboard proxy limits', () => {
  beforeEach(() => { mocks.ssh.mockReset(); mocks.live = true; resetFrameState(); vi.unstubAllEnvs(); });

  it('refuses a request body over the proxy limit without reaching the node', async () => {
    vi.stubEnv('DASHBOARD_PROXY_BODY_LIMIT_BYTES', '8');
    const grant = await mintFrameGrant({ app: 'hermes', installationId: 'install-a', session });
    const body = '{"too":"large"}';
    const declared = await POST(new NextRequest(`${base}/_frame/${grant}/api/x`, { method: 'POST', body, headers: { 'content-type': 'application/json' } }),
      context(['_frame', grant, 'api', 'x']));
    expect(declared.status).toBe(413);
    // Chunked: no Content-Length, the limit holds while reading.
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(body)); controller.close(); } });
    const chunked = await POST(new NextRequest(`${base}/_frame/${grant}/api/x`, { method: 'POST', body: stream, duplex: 'half' } as never),
      context(['_frame', grant, 'api', 'x']));
    expect(chunked.status).toBe(413);
    expect(mocks.ssh).not.toHaveBeenCalled();
    // A body within the limit is forwarded.
    vi.stubEnv('DASHBOARD_PROXY_BODY_LIMIT_BYTES', '1024');
    mocks.ssh.mockResolvedValueOnce(upstream('{}', 'application/json'));
    expect((await POST(new NextRequest(`${base}/_frame/${grant}/api/x`, { method: 'POST', body }), context(['_frame', grant, 'api', 'x']))).status).toBe(200);
    expect(mocks.ssh.mock.calls[0]![0].body).toBe(body);
  });

  it('answers 502 when the dashboard response exceeds the proxy limit', async () => {
    const { HermesResponseTooLarge } = await import('@/lib/hermes-ssh-proxy');
    mocks.ssh.mockRejectedValueOnce(new HermesResponseTooLarge());
    const grant = await mintFrameGrant({ app: 'hermes', installationId: 'install-a', session });
    const response = await GET(new NextRequest(`${base}/_frame/${grant}/big`), context(['_frame', grant, 'big']));
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: 'hermes_response_too_large' });
  });
});
