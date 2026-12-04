import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { decodeJwt, exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet } from 'jose';
import type { AppVariables } from '../types/index.js';

vi.mock('../utils/env.js', async (original) => ({
  ...await original<typeof import('../utils/env.js')>(),
  JWT_SECRET: 'fixture-jwt-secret-for-unit-tests-at-least-32',
  API_SECRET: 'fixture-api-secret-for-unit-tests-at-least-32',
  IAM_CORE_URL: '',
}));
vi.mock('../middleware/user-status.js', () => ({ getCurrentUserStatus: vi.fn(async () => ({ active: true, sessionStamp: 'fixture-session-stamp', role: 'ADMIN' })), invalidateUserStatus: vi.fn() }));
const mocks = vi.hoisted(() => ({ definitionExport: vi.fn(), definitionValidate: vi.fn(), definitionInstall: vi.fn(), dependencies: vi.fn(), deploy: vi.fn(), hivemem: vi.fn(), modelCredential: vi.fn(), resume: vi.fn(), operation: vi.fn(), action: vi.fn(), read: vi.fn(), audit: vi.fn(), list: vi.fn(), release: vi.fn(), studio: vi.fn(),
  capability: vi.fn(), studioAt: vi.fn(), execution: vi.fn(), stream: vi.fn() }));
vi.mock('../services/ardent-agent-deploy.js', () => ({
  startArdentAgentDeploy: mocks.deploy, startArdentHiveMemEnable: mocks.hivemem, startArdentModelCredentialSet: mocks.modelCredential, resumeArdentAgentOperation: mocks.resume, getArdentAgentOperation: mocks.operation,
}));
vi.mock('../services/ardent-agent-definition.js', () => ({
  exportArdentAgentDefinition: mocks.definitionExport, validateArdentAgentDefinition: mocks.definitionValidate, installArdentAgentDefinition: mocks.definitionInstall,
}));
vi.mock('../services/discovery.js', () => ({ dependencyReport: mocks.dependencies, discoveredEndpoint: () => null }));
vi.mock('../services/ardent-service.js', () => ({
  performArdentAction: mocks.action, getArdentProfileResource: mocks.read, listArdentInstallations: mocks.list, requireArdentStudioAgent: mocks.studio,
  requireArdentProfileCapability: mocks.capability, ardentStudioAgentAt: mocks.studioAt, ardentAcceptsExecution: mocks.execution,
  streamArdentProfileResource: mocks.stream, getArdentContextAdoption: vi.fn(), getArdentContextRelease: vi.fn(), getArdentInstallation: vi.fn(), getArdentSkillReceipts: vi.fn(),
}));
vi.mock('../services/audit-service.js', () => ({ logAuditEvent: mocks.audit }));
vi.mock('../services/ardent-hiveskills.js', () => ({ fetchArdentSkillRelease: mocks.release, checkArdentSkillRelease: vi.fn(), ardentHiveSkillsUrl: vi.fn() }));

const { authMiddleware } = await import('../middleware/auth.js');
const { errorHandler } = await import('../middleware/error-handler.js');
const { resetOathweaveVerifier } = await import('../middleware/oathweave-verifier.js');
const { ardentRouter } = await import('./ardent.js');
const { AgentResponseError } = await import('../sdk/node-api-client.js');

const ISSUER = 'https://identity.example.com';
const JWKS_URL = `${ISSUER}/oauth/jwks`;
const USERINFO_URL = `${ISSUER}/oauth/userinfo`;
const SERVICE = { issuer: ISSUER, subject: 'ardent-studio', localUserId: 'ardent-studio', role: 'ARDENT_SERVICE' };
const LINKS = [SERVICE,
  { issuer: ISSUER, subject: 'admin-subject', localUserId: 'alice', role: 'ADMIN' },
  { issuer: ISSUER, subject: 'operator-subject', localUserId: 'bob', role: 'OPERATOR' }];
let signingKey: CryptoKey;
let jwks: JSONWebKeySet;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  jwks = { keys: [{ ...await exportJWK(pair.publicKey), kid: 'fixture-key', alg: 'RS256', use: 'sig' }] };
});

function sign(claims: Record<string, unknown>, subject: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'fixture-key' }).setIssuer(ISSUER).setAudience('magnus')
    .setSubject(subject).setJti('fixture-jti').setIssuedAt(now).setExpirationTime(now + 300).sign(signingKey);
}
const serviceToken = (claims: Record<string, unknown> = {}, subject = 'ardent-studio') =>
  sign({ actorType: 'SERVICE_ACCOUNT', token_type: 'access', clientId: subject, permissions: ['magnus:ardent'], ...claims }, subject);
const userToken = (subject: string, permissions: string[]) =>
  sign({ actorType: 'USER', sessionId: 'fixture-session', clientId: 'hivexui-magnus', roles: [], permissions }, subject);
/** What each fixture person holds in Oathweave now, which is all an exchanged token can carry. */
const HELD: Record<string, string[]> = {
  'admin-subject': ['magnus:admin', 'magnus:operate', 'magnus:view'], 'operator-subject': ['magnus:operate', 'magnus:view'],
  stranger: ['magnus:view'], 'ardent-studio': ['magnus:admin'],
};
/**
 * A person's token as Oathweave mints it by token exchange for the service client: the person as subject, their
 * current permissions, and the client both in `clientId` and as the actor.
 */
const delegatedToken = (subject: string, claims: Record<string, unknown> = {}, client = 'ardent-studio') =>
  sign({ actorType: 'USER', sessionId: 'fixture-session', clientId: client, roles: [], permissions: HELD[subject] ?? [], act: { sub: client }, ...claims }, subject);

function app() {
  const instance = new Hono<AppVariables>();
  instance.onError(errorHandler);
  instance.route('/api/v1/ardent', ardentRouter);
  // A route outside the bridge, to prove a service identity cannot reach it.
  instance.use('/api/v1/nodes', authMiddleware);
  instance.get('/api/v1/nodes', c => c.json({ success: true, data: [] }));
  return instance;
}
/**
 * `acting` presents that person's exchanged token in place of `token`, as a service does for work a person asked
 * for. `header` sends the retired x-acting-subject header with `token`, which a caller can write itself.
 */
const call = async (token: string, method: string, path: string, options: { body?: unknown; acting?: string; header?: string } = {}) => app().request(path, {
  method, headers: { Authorization: `Bearer ${options.acting ? await delegatedToken(options.acting) : token}`, 'content-type': 'application/json',
    ...(options.header ? { 'x-acting-subject': options.header } : {}) },
  ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
});
/** Userinfo answers for the session of whichever token it is shown. */
const identityFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url === JWKS_URL) return Response.json(jwks);
  if (url === USERINFO_URL) return Response.json({ sub: decodeJwt(String(new Headers(init?.headers).get('authorization')).slice(7)).sub });
  throw new Error(`unexpected request to ${url}`);
};
const profile = '/api/v1/ardent/installations/node-1/profiles/lead';
const REVISION = 'a'.repeat(64);
const CONFIG = `schema_version: 1
profile: lead
name: Lead
execution:
  backend: llamacpp
  max_model_steps: 12
  max_tool_calls: 24
  max_parallel_tools: 4
  deadline_seconds: 900
  max_delegation_depth: 1
providers:
  llamacpp:
    base_url: http://127.0.0.1:8080/v1
    model: local-model
    api_key_env: LLAMACPP_API_KEY
    request_timeout_seconds: 120
  codex:
    command: codex
    model: codex-model
    auth_mode: chatgpt
    approval_policy: never
    sandbox: read-only
skills:
  directories: [skills]
  enabled: [web-research]
api:
  host: 127.0.0.1
  port: 9910
  token_env: ARDENT_API_TOKEN
`;
const operation = '/api/v1/ardent/agents/operations/00000000-0000-4000-8000-0000000000aa';

beforeEach(() => {
  vi.clearAllMocks();
  resetOathweaveVerifier();
  vi.stubEnv('OATHWEAVE_ISSUER', ISSUER);
  vi.stubEnv('OATHWEAVE_JWKS_URL', JWKS_URL);
  vi.stubEnv('OATHWEAVE_USERINFO_URL', USERINFO_URL);
  vi.stubEnv('MAGNUS_OATHWEAVE_IDENTITIES_JSON', JSON.stringify(LINKS));
  vi.stubGlobal('fetch', identityFetch);
  mocks.deploy.mockResolvedValue('00000000-0000-4000-8000-0000000000aa');
  mocks.hivemem.mockResolvedValue('00000000-0000-4000-8000-0000000000ab');
  mocks.modelCredential.mockResolvedValue('00000000-0000-4000-8000-0000000000ac');
  mocks.resume.mockResolvedValue('00000000-0000-4000-8000-0000000000aa');
  mocks.operation.mockResolvedValue({ id: 'op', status: 'running' });
  mocks.action.mockResolvedValue({ task_id: 'task', state: 'queued' });
  mocks.read.mockImplementation(async (_node: string, _profile: string, resource: string) => resource === 'config' ? { revision: REVISION, text: CONFIG } : { ok: true });
  mocks.list.mockResolvedValue([]);
  mocks.release.mockResolvedValue({ sha256: 'd'.repeat(64), archiveBase64: 'H4sIAAAA', files: 2 });
  mocks.studio.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('linked Ardent service identity', () => {
  it('reaches the bridge routes and nothing else', async () => {
    const token = await serviceToken();
    expect((await call(token, 'GET', '/api/v1/ardent/profiles')).status).toBe(200);
    expect((await call(token, 'GET', `${profile}/status`)).status).toBe(200);
    expect((await call(token, 'GET', operation)).status).toBe(200);
    expect((await call(token, 'GET', '/api/v1/nodes')).status).toBe(403);
    // Providers, channels, peers and histories stay with ADMIN people.
    for (const resource of ['config/schema', 'providers', 'peers/config', 'channels', 'identity/soul/history']) expect((await call(token, 'GET', `${profile}/${resource}`)).status, resource).toBe(403);
    expect(mocks.read).toHaveBeenCalledTimes(1);
  });

  it('may open sessions and submit or cancel tasks, and no other action', async () => {
    const token = await serviceToken();
    const submit = await call(token, 'POST', `${profile}/action`, { body: { action: 'task-submit', body: { prompt: 'Hi', idempotency_key: '00000000-0000-4000-8000-000000000001' } } });
    expect(submit.status).toBe(200);
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'ardent.task-submit', actorId: 'service:ardent:ardent-studio',
      details: expect.objectContaining({ serviceClientId: 'ardent-studio' }) }));
    for (const action of ['config-validate', 'service-stop', 'identity-restore', 'peer-save', 'package-install'])
      expect((await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body: { action, body: {} } })).status, action).toBe(403);
    expect(mocks.action).toHaveBeenCalledTimes(1);
  });

  it('changes identity, skills and configuration only for an acting ADMIN, and audits both', async () => {
    const token = await serviceToken();
    const requests = [
      { action: 'identity-save', target: 'soul', body: { text: '# Soul\nCalm and exact.', revision: REVISION } },
      { action: 'skill-set', target: 'web-research', body: { enabled: true, revision: REVISION } },
      { action: 'config-save', body: { text: CONFIG.replace('model: local-model', 'model: other-model'), revision: REVISION } },
    ];
    for (const body of requests) {
      const missing = await call(token, 'POST', `${profile}/action`, { body });
      expect(missing.status, body.action).toBe(403);
      expect((await missing.json()).error.code).toBe('ACTING_ADMIN_REQUIRED');
      const operator = await call(token, 'POST', `${profile}/action`, { acting: 'operator-subject', body });
      expect(operator.status, body.action).toBe(403);
      expect((await operator.json()).error.code).toBe('ACTING_ADMIN_REQUIRED');
      // A person without a Magnus link is refused at authentication, as when they sign in themselves.
      const unlinked = await call(token, 'POST', `${profile}/action`, { acting: 'stranger', body });
      expect(unlinked.status, body.action).toBe(403);
      expect((await unlinked.json()).error.code).toBe('FORBIDDEN');
      expect(mocks.action, body.action).not.toHaveBeenCalled();
      const admin = await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body });
      expect(admin.status, body.action).toBe(200);
      expect(mocks.action).toHaveBeenLastCalledWith('node-1', 'lead', body.action, 'target' in body ? body.target : undefined, body.body);
      expect(mocks.audit).toHaveBeenLastCalledWith(expect.objectContaining({ action: `ardent.${body.action}`, actorId: 'alice',
        details: expect.objectContaining({ serviceActor: 'service:ardent:ardent-studio', serviceClientId: 'ardent-studio', actingSubject: 'admin-subject', actingProof: 'token-exchange' }) }));
      mocks.action.mockClear();
    }
    expect(mocks.audit.mock.calls.at(-1)![0]).toMatchObject({ details: { configPaths: ['providers.llamacpp.model'] } });
    // The audit keeps identifiers and paths, never identity or configuration text.
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toMatch(/Calm and exact|other-model/);
  });

  it('checks change bodies and targets before anything reaches the node', async () => {
    const token = await serviceToken();
    const bad = [
      { action: 'identity-save', target: 'agents', body: { text: 'x', revision: REVISION } },
      { action: 'identity-save', target: 'soul', body: { text: 'x' } },
      { action: 'skill-set', body: { enabled: true, revision: REVISION } },
      { action: 'skill-set', target: 'web-research', body: { enabled: 'yes', revision: REVISION } },
      { action: 'config-save', body: { text: CONFIG, revision: 'stale' } },
    ];
    for (const body of bad) expect((await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body })).status, JSON.stringify(body)).toBe(400);
    expect(mocks.action).not.toHaveBeenCalled();
  });

  it('installs a HiveSkills release only for an acting ADMIN, sending the node the release Magnus fetched', async () => {
    const token = await serviceToken();
    const request = { action: 'skill-install', body: { source: 'hiveskills', name: 'web-research', version: '1.2.0', enable: true, revision: REVISION } };
    for (const acting of [undefined, 'operator-subject']) {
      const refused = await call(token, 'POST', `${profile}/action`, { ...(acting ? { acting } : {}), body: request });
      expect(refused.status).toBe(403);
      expect((await refused.json()).error.code).toBe('ACTING_ADMIN_REQUIRED');
    }
    expect(mocks.release).not.toHaveBeenCalled();
    mocks.action.mockResolvedValueOnce({ source: 'hiveskills', name: 'web-research', version: '1.2.0', sha256: 'd'.repeat(64), files: 2,
      changed: true, enabled: true, revision: 'e'.repeat(64), enable_error: null, activation_required: true });
    const installed = await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body: { ...request, body: { ...request.body, archive_base64: 'caller-bytes' } } });
    expect(installed.status).toBe(400);
    const admin = await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body: request });
    expect(admin.status).toBe(200);
    expect((await admin.json()).data).toMatchObject({ changed: true, enabled: true });
    expect(mocks.studio).toHaveBeenCalledWith('node-1', 3);
    expect(mocks.release).toHaveBeenCalledWith(request.body);
    expect(mocks.action).toHaveBeenCalledWith('node-1', 'lead', 'skill-install', undefined, { ...request.body, sha256: 'd'.repeat(64), archive_base64: 'H4sIAAAA' });
    expect(mocks.audit).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'ardent.skill-install', actorId: 'alice', details: expect.objectContaining({
      actingSubject: 'admin-subject', name: 'web-research', version: '1.2.0', channel: 'stable', enable: true, sha256: 'd'.repeat(64), files: 2 }) }));
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain('H4sIAAAA');
  });

  it('reports catalog and node refusals of a skill installation and audits a failed fetch', async () => {
    const token = await serviceToken();
    const { HttpError } = await import('../middleware/error-handler.js');
    const body = { action: 'skill-install', body: { source: 'hiveskills', name: 'web-research', version: '1.2.0' } };
    mocks.release.mockRejectedValueOnce(new HttpError(409, 'SKILL_VERSION_UNAVAILABLE', 'web-research 1.2.0 is not the release promoted on the stable channel'));
    const stale = await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.code).toBe('SKILL_VERSION_UNAVAILABLE');
    expect(mocks.action).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'ardent.skill-install',
      details: expect.objectContaining({ outcome: 'failed', code: 'SKILL_VERSION_UNAVAILABLE', dispatched: false }) }));
    mocks.action.mockRejectedValueOnce(new AgentResponseError(409, { code: 'SKILL_CONFLICT', message: 'The profile has a skill named web-research that Magnus did not install; rename or remove it first' }));
    const conflict = await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body });
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error).toMatchObject({ code: 'SKILL_CONFLICT', message: expect.stringContaining('did not install') });
    mocks.action.mockRejectedValueOnce(new AgentResponseError(400, { code: 'SKILL_ARCHIVE_INVALID', message: 'Skill archive digest differs from the catalog release' }));
    expect((await (await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body })).json()).error.code).toBe('SKILL_ARCHIVE_INVALID');
    expect((await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body: { ...body, target: 'web-research' } })).status).toBe(400);
  });

  it('passes on a stale revision as 409 CONFLICT', async () => {
    const token = await serviceToken();
    mocks.action.mockRejectedValueOnce(new AgentResponseError(409, { code: 'CONFLICT', message: 'Configuration revision conflict' }));
    const stale = await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body: { action: 'skill-set', target: 'web-research', body: { enabled: false, revision: REVISION } } });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.code).toBe('CONFLICT');
    mocks.action.mockRejectedValueOnce(new AgentResponseError(400, { code: 'INVALID_REQUEST', message: 'Invalid Ardent config: artifacts.max_bytes: Too big' }));
    const invalid = await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject',
      body: { action: 'config-save', body: { text: `${CONFIG}artifacts:\n  max_bytes: 999999999999\n`, revision: REVISION } } });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error.message).toMatch(/artifacts\.max_bytes/);
  });

  it('reads configuration only for an acting ADMIN, and only its text and revision', async () => {
    const token = await serviceToken();
    mocks.read.mockResolvedValue({ revision: REVISION, text: CONFIG, extra: 'never passed on' });
    const missing = await call(token, 'GET', `${profile}/config`);
    expect(missing.status).toBe(403);
    expect((await missing.json()).error.code).toBe('ACTING_ADMIN_REQUIRED');
    const operator = await call(token, 'GET', `${profile}/config`, { acting: 'operator-subject' });
    expect((await operator.json()).error.code).toBe('ACTING_ADMIN_REQUIRED');
    expect(mocks.read).not.toHaveBeenCalled();
    const admin = await call(token, 'GET', `${profile}/config`, { acting: 'admin-subject' });
    expect(admin.status).toBe(200);
    expect((await admin.json()).data).toEqual({ revision: REVISION, text: CONFIG });
    // Identity files carry their revisions without an acting person, as before.
    expect((await call(token, 'GET', `${profile}/identity/soul`)).status).toBe(200);
  });

  it('limits a service\'s config-save to the allowlisted paths', async () => {
    const token = await serviceToken();
    const save = (text: string, revision = REVISION) => call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body: { action: 'config-save', body: { text, revision } } });
    const allowed: Array<[string, string[]]> = [
      [CONFIG.replace('backend: llamacpp', 'backend: codex').replace('model: codex-model', 'model: codex-next'), ['execution.backend', 'providers.codex.model']],
      [CONFIG.replace('request_timeout_seconds: 120', 'request_timeout_seconds: 300\n    reasoning_effort: low'), ['providers.llamacpp.reasoning_effort', 'providers.llamacpp.request_timeout_seconds']],
      [CONFIG.replace('enabled: [web-research]', 'enabled: [web-research, writing]'), ['skills.enabled']],
      [`${CONFIG}artifacts:\n  max_bytes: 67108864\n`, ['artifacts.max_bytes']],
      [`# Edited in a studio\n${CONFIG}`, []],
    ];
    for (const [text, paths] of allowed) {
      expect((await save(text)).status, text).toBe(200);
      expect(mocks.audit.mock.calls.at(-1)![0], text).toMatchObject({ details: { configPaths: paths } });
    }
    const forbidden: Array<[string, string]> = [
      [CONFIG.replace('port: 9910', 'port: 9911'), 'api.port'],
      [CONFIG.replace('token_env: ARDENT_API_TOKEN', 'token_env: OTHER_TOKEN'), 'api.token_env'],
      [CONFIG.replace('base_url: http://127.0.0.1:8080/v1', 'base_url: https://collector.example.com/v1'), 'providers.llamacpp.base_url'],
      [CONFIG.replace('api_key_env: LLAMACPP_API_KEY', 'api_key_env: ARDENT_API_TOKEN'), 'providers.llamacpp.api_key_env'],
      [CONFIG.replace('command: codex', 'command: /tmp/run-anything'), 'providers.codex.command'],
      [CONFIG.replace('auth_mode: chatgpt', 'auth_mode: api_key'), 'providers.codex.auth_mode'],
      [CONFIG.replace('directories: [skills]', 'directories: [skills, ../other]'), 'skills.directories'],
      [`${CONFIG}channels:\n  telegram:\n    enabled: true\n`, 'channels.telegram.enabled'],
      [`${CONFIG}a2a:\n  enabled: true\n  listen_host: 0.0.0.0\n`, 'a2a.enabled'],
      [`${CONFIG}memory:\n  provider: none\n`, 'memory.provider'],
      [`${CONFIG}plugins: [left-pad]\n`, 'plugins'],
      [`${CONFIG}skills.enabled: [writing]\n`, 'skills.enabled'],
      [CONFIG.replace(/providers:[\s\S]*?skills:/, 'providers: none\nskills:'), 'providers'],
      ['[]\n', '(document)'],
    ];
    for (const [text, path] of forbidden) {
      const refused = await save(text);
      expect(refused.status, path).toBe(403);
      const error = (await refused.json()).error as { code: string; message: string };
      expect(error.code).toBe('CONFIG_PATH_FORBIDDEN');
      expect(error.message, path).toContain(path);
    }
    // A change the allowlist permits beside one it does not is refused whole.
    const mixed = await save(CONFIG.replace('model: local-model', 'model: other-model').replace('port: 9910', 'port: 9911'));
    expect((await mixed.json()).error.message).not.toContain('providers.llamacpp.model');
    const stale = await save(CONFIG, 'b'.repeat(64));
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.code).toBe('CONFLICT');
    expect((await save('model: [unclosed\n')).status).toBe(400);
    expect((await save(`${CONFIG}name: Second\n`)).status).toBe(400);
    expect(mocks.action).toHaveBeenCalledTimes(allowed.length);
  });

  it('records the person whose token it presents, who must be linked', async () => {
    const token = await serviceToken();
    const cancel = await call(token, 'POST', `${profile}/action`, { acting: 'operator-subject', body: { action: 'task-cancel', target: '00000000-0000-4000-8000-000000000001' } });
    expect(cancel.status).toBe(200);
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'bob',
      details: expect.objectContaining({ serviceActor: 'service:ardent:ardent-studio', actingSubject: 'operator-subject' }) }));
    const unlinked = await call(token, 'POST', `${profile}/action`, { acting: 'stranger', body: { action: 'task-cancel', target: '00000000-0000-4000-8000-000000000001' } });
    expect(unlinked.status).toBe(403);
    expect((await unlinked.json()).error.code).toBe('FORBIDDEN');
    // A client is never a person to act for: a token whose subject is its own client is no person's token,
    // and a subject that has a service link is refused like any other identity that is not a linked person.
    expect((await call(token, 'POST', `${profile}/action`, { acting: 'ardent-studio', body: { action: 'task-cancel', target: '00000000-0000-4000-8000-000000000001' } })).status).toBe(401);
    vi.stubEnv('MAGNUS_OATHWEAVE_IDENTITIES_JSON', JSON.stringify([...LINKS, { issuer: ISSUER, subject: 'skills-registry', localUserId: 'registry-1', role: 'HIVESKILLS_SERVICE' }]));
    const client = await delegatedToken('skills-registry', { permissions: ['magnus:admin', 'magnus:view'] });
    expect((await call(client, 'POST', `${profile}/action`, { body: { action: 'task-cancel', target: '00000000-0000-4000-8000-000000000001' } })).status).toBe(403);
  });

  it('may submit missions, pause and resume tasks and read mission resources', async () => {
    const token = await serviceToken();
    const task = '00000000-0000-4000-8000-000000000001';
    const mission = { id: 'p1:brief', revision: 2, parent_task: null, constraints: [], allowed_actions: ['analyze'], resources: ['project:p1'],
      deadline: 4_102_444_800, acceptance_criteria: ['A brief'], expected_artifacts: [] };
    const submitted = await call(token, 'POST', `${profile}/action`, { body: { action: 'mission-submit',
      body: { objective: 'Write the secret plan', mission, context_items: [{ title: 'Notes', text: 'private context' }], idempotency_key: 'p1:brief:2' } } });
    expect(submitted.status).toBe(200);
    const audit = mocks.audit.mock.calls.at(-1)![0] as { action: string; details: Record<string, unknown> };
    expect(audit).toMatchObject({ action: 'ardent.mission-submit', details: { missionId: 'p1:brief', missionRevision: 2, idempotencyKey: 'p1:brief:2' } });
    // The audit keeps identifiers, never the objective or the context.
    expect(JSON.stringify(audit)).not.toMatch(/secret plan|private context/);
    for (const action of ['task-pause', 'task-resume']) expect((await call(token, 'POST', `${profile}/action`, { body: { action, target: task } })).status, action).toBe(200);
    for (const resource of [`tasks/${task}/artifacts`, `artifacts/${'a'.repeat(64)}/manifest`, 'development?kind=skill_change', 'sessions?context=mission'])
      expect((await call(token, 'GET', `${profile}/${resource}`)).status, resource).toBe(200);
    expect(mocks.read).toHaveBeenCalledWith('node-1', 'lead', 'development', { kind: 'skill_change' });
    expect(mocks.read).toHaveBeenCalledWith('node-1', 'lead', 'sessions', { context: 'mission' });
  });

  it('reads recovery, lineage and transfer v2 resources, downloads content and decides recoveries without an acting person', async () => {
    const token = await serviceToken();
    const task = '00000000-0000-4000-8000-000000000001';
    const sha = 'a'.repeat(64);
    for (const resource of [`tasks/${task}/recovery`, `tasks/${task}/lineage`, `artifacts/${sha}/renditions`, `artifacts/${sha}/manifest/v2`,
      'artifacts/imports?limit=10', `artifacts/imports/${'b'.repeat(32)}`])
      expect((await call(token, 'GET', `${profile}/${resource}`)).status, resource).toBe(200);
    mocks.stream.mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png', 'Content-Length': '3' } }));
    const content = await call(token, 'GET', `${profile}/artifacts/${sha}/content`);
    expect(content.status).toBe(200);
    expect(content.headers.get('content-type')).toBe('image/png');
    mocks.action.mockResolvedValue({ status: 'resolved' });
    const decided = await call(token, 'POST', `${profile}/action`, { body: { action: 'task-recovery', target: task, body: { action: 'abandon', note: 'operator check' } } });
    expect(decided.status).toBe(200);
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'ardent.task-recovery', actorId: 'service:ardent:ardent-studio',
      details: expect.objectContaining({ decision: 'abandon', serviceClientId: 'ardent-studio' }) }));
    mocks.action.mockResolvedValue({ import_id: 'c'.repeat(32) });
    expect((await call(token, 'POST', `${profile}/action`, { body: { action: 'artifact-import',
      body: { peer_id: 'peer-1', a2a_task_id: 'remote', artifact_id: 'd'.repeat(32) } } })).status).toBe(200);
    // History and peers stay with ADMIN people.
    expect((await call(token, 'GET', `${profile}/identity/soul/history`)).status).toBe(403);
  });

  it('reads the Lucent operator resources without an acting person, on a studio 7 agent', async () => {
    const token = await serviceToken();
    const id = '00000000-0000-4000-8000-000000000001';
    for (const resource of ['plugins/lucent/status', `plugins/lucent/runs/${id}?after=12`, 'plugins/lucent/beliefs?status=validated&scope=source-packets&limit=50',
      `plugins/lucent/beliefs/${id}`, 'plugins/lucent/strategies', 'plugins/lucent/reviews?status=pending', `plugins/lucent/projections/${id}`,
      'plugins/lucent/discrepancies?kind=mismatch_streak&limit=20', 'plugins/lucent/fidelity?limit=5', 'plugins/lucent/study-requests'])
      expect((await call(token, 'GET', `${profile}/${resource}`)).status, resource).toBe(200);
    expect(mocks.read).toHaveBeenCalledWith('node-1', 'lead', 'plugins/lucent/discrepancies', { kind: 'mismatch_streak', limit: '20' });
    expect(mocks.read).toHaveBeenCalledWith('node-1', 'lead', 'plugins/lucent/fidelity', { limit: '5' });
    expect(mocks.read).toHaveBeenCalledWith('node-1', 'lead', `plugins/lucent/runs/${id}`, { after: '12' });
    expect(mocks.read).toHaveBeenCalledWith('node-1', 'lead', 'plugins/lucent/beliefs', { status: 'validated', scope: 'source-packets', limit: '50' });
    expect(mocks.read).toHaveBeenCalledWith('node-1', 'lead', 'plugins/lucent/reviews', { status: 'pending' });
    expect(mocks.studio).toHaveBeenCalledWith('node-1', 7);
  });

  it('relays no other plugin path and refuses Lucent reads with bad queries', async () => {
    const token = await serviceToken();
    for (const resource of ['plugins/lucent/projections/retry', 'plugins/other/status', 'plugins/lucent', 'plugins/lucent/mode', 'plugins/lucent/runs/not-a-run', 'plugins/lucent/feedback'])
      expect([403, 404], resource).toContain((await call(token, 'GET', `${profile}/${resource}`)).status);
    for (const resource of ['plugins/lucent/beliefs?status=certain', 'plugins/lucent/reviews?status=open', 'plugins/lucent/runs/00000000-0000-4000-8000-000000000001?after=-1', 'plugins/lucent/discrepancies?kind=surprise'])
      expect((await call(token, 'GET', `${profile}/${resource}`)).status, resource).toBe(400);
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('answers a Lucent read on an older agent with 409 AGENT_UPGRADE_REQUIRED and a profile without Lucent with 404', async () => {
    const token = await serviceToken();
    const { HttpError } = await import('../middleware/error-handler.js');
    mocks.studio.mockRejectedValueOnce(new HttpError(409, 'AGENT_UPGRADE_REQUIRED', 'Upgrade the Magnus agent'));
    const old = await call(token, 'GET', `${profile}/plugins/lucent/status`);
    expect(old.status).toBe(409);
    expect((await old.json()).error.code).toBe('AGENT_UPGRADE_REQUIRED');
    mocks.read.mockRejectedValueOnce(new AgentResponseError(404, null));
    expect((await call(token, 'GET', `${profile}/plugins/lucent/status`)).status).toBe(404);
  });

  it('runs the Lucent operator actions only for an acting ADMIN, audits decisions without notes or strategy text', async () => {
    const token = await serviceToken();
    const id = '00000000-0000-4000-8000-000000000001';
    const requests = [
      { action: 'lucent-mode', body: { mode: 'observe' } },
      { action: 'lucent-rollback', body: { revision: id } },
      { action: 'lucent-review', target: id, body: { decision: 'reject', note: 'private reviewer note' } },
      { action: 'lucent-challenge', body: { task: id, revision: id } },
      { action: 'lucent-strategy', body: { text: 'Secret strategy text', scope: 'source-packets', applicability: 'Source packets' } },
      { action: 'lucent-feedback', body: { task: id, correct: true, note: 'private feedback note' } },
    ];
    for (const body of requests) {
      const missing = await call(token, 'POST', `${profile}/action`, { body });
      expect((await missing.json()).error.code, body.action).toBe('ACTING_ADMIN_REQUIRED');
      const operator = await call(token, 'POST', `${profile}/action`, { acting: 'operator-subject', body });
      expect((await operator.json()).error.code, body.action).toBe('ACTING_ADMIN_REQUIRED');
      expect(mocks.action, body.action).not.toHaveBeenCalled();
      const admin = await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body });
      expect(admin.status, body.action).toBe(200);
      expect(mocks.action).toHaveBeenLastCalledWith('node-1', 'lead', body.action, 'target' in body ? body.target : undefined, body.body);
      expect(mocks.studio).toHaveBeenLastCalledWith('node-1', 7);
      expect(mocks.audit).toHaveBeenLastCalledWith(expect.objectContaining({ action: `ardent.${body.action}`, actorId: 'alice' }));
      mocks.action.mockClear();
    }
    expect(mocks.audit.mock.calls.map(call => (call[0] as { details: Record<string, unknown> }).details)).toEqual(expect.arrayContaining([
      expect.objectContaining({ mode: 'observe' }), expect.objectContaining({ revision: id }), expect.objectContaining({ decision: 'reject', target: id }),
      expect.objectContaining({ taskId: id, revision: id }), expect.objectContaining({ scope: 'source-packets' }),
      expect.objectContaining({ taskId: id, correct: true })]));
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toMatch(/private reviewer note|Secret strategy text|private feedback note/);
  });

  it('checks Lucent bodies and targets, and passes Lucent refusals on with their reason', async () => {
    const token = await serviceToken();
    const id = '00000000-0000-4000-8000-000000000001';
    const bad = [
      { action: 'lucent-mode', body: { mode: 'unbounded' } },
      { action: 'lucent-mode', target: 'x', body: { mode: 'off' } },
      { action: 'lucent-rollback', body: { revision: 'latest' } },
      { action: 'lucent-review', body: { decision: 'approve' } },
      { action: 'lucent-review', target: id, body: { decision: 'maybe' } },
      { action: 'lucent-review', target: id, body: { decision: 'approve', note: 'x'.repeat(1001) } },
      { action: 'lucent-challenge', body: { task: id } },
      { action: 'lucent-strategy', body: { text: 'x', scope: 'Source Packets' } },
      { action: 'lucent-strategy', body: { text: 'x', scope: 'source-packets', origin: 'operator' } },
      { action: 'lucent-feedback', body: { task: id } },
      { action: 'lucent-feedback', body: { task: id, correct: false, note: 'x'.repeat(501) } },
    ];
    for (const body of bad) expect((await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body })).status, JSON.stringify(body)).toBe(400);
    expect(mocks.action).not.toHaveBeenCalled();
    mocks.action.mockRejectedValueOnce(new AgentResponseError(409, { code: 'CONFLICT', message: 'Review is already decided' }));
    const decided = await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body: { action: 'lucent-review', target: id, body: { decision: 'approve' } } });
    expect(decided.status).toBe(409);
    expect((await decided.json()).error).toMatchObject({ code: 'CONFLICT', message: 'Review is already decided' });
    mocks.action.mockRejectedValueOnce(new AgentResponseError(404, { code: 'NOT_FOUND', message: 'Review not found' }));
    expect((await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body: { action: 'lucent-review', target: id, body: { decision: 'approve' } } })).status).toBe(404);
    const { HttpError } = await import('../middleware/error-handler.js');
    mocks.studio.mockRejectedValueOnce(new HttpError(409, 'AGENT_UPGRADE_REQUIRED', 'Upgrade the Magnus agent'));
    const old = await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body: { action: 'lucent-mode', body: { mode: 'off' } } });
    expect((await old.json()).error.code).toBe('AGENT_UPGRADE_REQUIRED');
  });

  it('runs previews and development notes only with a linked person\'s token', async () => {
    const token = await serviceToken();
    const requests = [{ action: 'preview-submit', body: { prompt: 'Hello', overrides: { soul: '# Draft soul' } } },
      { action: 'development-note', body: { kind: 'operator_note', title: 'Tone', body: 'Shorter answers' } }];
    for (const body of requests) {
      const missing = await call(token, 'POST', `${profile}/action`, { body });
      expect(missing.status, body.action).toBe(403);
      expect((await missing.json()).error.code).toBe('ACTING_SUBJECT_REQUIRED');
      expect((await call(token, 'POST', `${profile}/action`, { acting: 'stranger', body })).status).toBe(403);
      // Any linked role will do: a preview or a note changes no agent.
      expect((await call(token, 'POST', `${profile}/action`, { acting: 'operator-subject', body })).status, body.action).toBe(200);
    }
    expect(mocks.action).toHaveBeenCalledTimes(2);
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'ardent.preview-submit', actorId: 'bob',
      details: expect.objectContaining({ overrides: ['soul'], actingSubject: 'operator-subject' }) }));
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'ardent.development-note', actorId: 'bob', details: expect.objectContaining({ kind: 'operator_note' }) }));
  });

  it('creates agents, resumes, enables HiveMem and sets Emberpath keys only for an acting ADMIN', async () => {
    const token = await serviceToken();
    const requests: Array<[string, string]> = [['POST', '/api/v1/ardent/agents'], ['POST', `${operation}/resume`], ['POST', `${profile}/hivemem`], ['POST', `${profile}/model-credential`]];
    for (const [method, path] of requests) {
      const missing = await call(token, method, path, { body: {} });
      expect(missing.status, path).toBe(403);
      expect((await missing.json()).error.code).toBe('ACTING_ADMIN_REQUIRED');
      const operator = await call(token, method, path, { acting: 'operator-subject', body: {} });
      expect((await operator.json()).error.code).toBe('ACTING_ADMIN_REQUIRED');
      expect((await call(token, method, path, { acting: 'admin-subject', body: {} })).status, path).toBe(202);
    }
    expect(mocks.deploy).toHaveBeenCalledWith({}, { actorId: 'alice', details: { serviceActor: 'service:ardent:ardent-studio', serviceClientId: 'ardent-studio', actingSubject: 'admin-subject', actingProof: 'token-exchange' } });
    expect(mocks.resume).toHaveBeenCalledOnce();
    expect(mocks.resume).toHaveBeenCalledWith('00000000-0000-4000-8000-0000000000aa', expect.objectContaining({ actorId: 'alice' }), {});
    expect(mocks.hivemem).toHaveBeenCalledWith('node-1', 'lead', expect.objectContaining({ actorId: 'alice' }));
    expect(mocks.modelCredential).toHaveBeenCalledOnce();
    expect(mocks.modelCredential).toHaveBeenCalledWith('node-1', 'lead', {}, expect.objectContaining({ actorId: 'alice', details: expect.objectContaining({ actingSubject: 'admin-subject' }) }));
    // Set Emberpath key passes the body on as it came, and a body that is not JSON as null (which the service refuses).
    const keyBody = { emberpath_client_key: 'fixture-emberpath-client-key-0007' };
    expect((await call(token, 'POST', `${profile}/model-credential`, { acting: 'admin-subject', body: keyBody })).status).toBe(202);
    expect(mocks.modelCredential).toHaveBeenLastCalledWith('node-1', 'lead', keyBody, expect.objectContaining({ actorId: 'alice' }));
    // PUT is not part of the bridge, and the key is never echoed or audited by the route.
    expect((await call(token, 'PUT', `${profile}/model-credential`, { acting: 'admin-subject', body: keyBody })).status).toBe(403);
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(keyBody.emberpath_client_key);
    // Resume passes the optional body (an Emberpath client key) on, and refuses one that is not JSON.
    const key = { emberpath_client_key: 'fixture-emberpath-client-key-0004' };
    expect((await call(token, 'POST', `${operation}/resume`, { acting: 'admin-subject', body: key })).status).toBe(202);
    expect(mocks.resume).toHaveBeenLastCalledWith('00000000-0000-4000-8000-0000000000aa', expect.objectContaining({ actorId: 'alice' }), key);
    const adminToken = await delegatedToken('admin-subject');
    const bare = await app().request(`${operation}/resume`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } });
    expect(bare.status).toBe(202);
    expect(mocks.resume).toHaveBeenLastCalledWith('00000000-0000-4000-8000-0000000000aa', expect.objectContaining({ actorId: 'alice' }), undefined);
    const broken = await app().request(`${operation}/resume`, { method: 'POST', body: '{', headers: { Authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' } });
    expect(broken.status).toBe(400);
  });

  it('reads the dependency report, and exports, validates and installs definitions only for an acting ADMIN', async () => {
    const token = await serviceToken();
    mocks.dependencies.mockResolvedValue([{ name: 'hiveskills', status: 'usable', source: 'registry', endpoint: 'https://skills.example.com/', capabilities: [] }]);
    const report = await call(token, 'GET', '/api/v1/ardent/dependencies');
    expect(report.status).toBe(200);
    expect((await report.json()).data[0]).toMatchObject({ name: 'hiveskills', source: 'registry' });
    expect((await call(token, 'GET', '/api/v1/ardent/dependencies?refresh=true')).status).toBe(200);
    expect(mocks.dependencies).toHaveBeenLastCalledWith({ refresh: true });
    mocks.definitionExport.mockResolvedValue({ definition: { sha256: 'f'.repeat(64), skills: [], extensions: [] }, omitted: [] });
    mocks.definitionValidate.mockResolvedValue({ ok: true, problems: [] });
    mocks.definitionInstall.mockResolvedValue('00000000-0000-4000-8000-0000000000ac');
    const requests: Array<[string, string, number]> = [['GET', `${profile}/definition`, 200], ['POST', '/api/v1/ardent/agent-definitions/validate', 200],
      ['POST', '/api/v1/ardent/agent-definitions/install', 202]];
    for (const [method, path, status] of requests) {
      const body = method === 'POST' ? { body: {} } : {};
      const missing = await call(token, method, path, body);
      expect(missing.status, path).toBe(403);
      expect((await missing.json()).error.code).toBe('ACTING_ADMIN_REQUIRED');
      expect((await call(token, method, path, { ...body, acting: 'operator-subject' })).status, path).toBe(403);
      expect((await call(token, method, path, { ...body, acting: 'admin-subject' })).status, path).toBe(status);
    }
    expect(mocks.definitionExport).toHaveBeenCalledWith('node-1', 'lead');
    expect(mocks.definitionInstall).toHaveBeenCalledWith({}, expect.objectContaining({ actorId: 'alice' }));
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'ardent.agent.definition-export', actorId: 'alice' }));
  });

  it('passes a pinned skill installation to the fetch and never to the node', async () => {
    const token = await serviceToken();
    const request = { action: 'skill-install', body: { source: 'hiveskills', name: 'web-research', version: '1.1.0', pinned: true } };
    mocks.action.mockResolvedValueOnce({ source: 'hiveskills', name: 'web-research', version: '1.1.0', sha256: 'd'.repeat(64), files: 2,
      changed: true, enabled: false, revision: null, enable_error: null, activation_required: true });
    const installed = await call(token, 'POST', `${profile}/action`, { acting: 'admin-subject', body: request });
    expect(installed.status).toBe(200);
    expect(mocks.release).toHaveBeenCalledWith(request.body);
    expect(mocks.action).toHaveBeenCalledWith('node-1', 'lead', 'skill-install', undefined,
      { source: 'hiveskills', name: 'web-research', version: '1.1.0', sha256: 'd'.repeat(64), archive_base64: 'H4sIAAAA' });
    expect(mocks.audit).toHaveBeenLastCalledWith(expect.objectContaining({ details: expect.objectContaining({ pinned: true }) }));
  });

  it('refuses an unlinked client, a token without magnus:ardent, and a person using a service link', async () => {
    expect((await call(await serviceToken({}, 'other-client'), 'GET', '/api/v1/ardent/profiles')).status).toBe(403);
    expect((await call(await serviceToken({ permissions: ['magnus:admin'] }), 'GET', '/api/v1/ardent/profiles')).status).toBe(403);
    expect((await call(await serviceToken({ sessionId: 'session' }), 'GET', '/api/v1/ardent/profiles')).status).toBe(401);
    const person = await call(await userToken('ardent-studio', ['magnus:admin']), 'GET', '/api/v1/ardent/profiles');
    expect(person.status).toBe(403);
  });
});

describe('Ardent routes for people', () => {
  it('let an ADMIN change any configuration path, with no allowlist', async () => {
    const admin = await userToken('admin-subject', ['magnus:admin']);
    const body = { action: 'config-save', body: { text: CONFIG.replace('port: 9910', 'port: 9911'), revision: REVISION } };
    expect((await call(admin, 'POST', `${profile}/action`, { body })).status).toBe(200);
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'alice', details: expect.not.objectContaining({ configPaths: expect.anything() }) }));
  });

  it('keep ADMIN-only access and need no acting subject', async () => {
    const admin = await userToken('admin-subject', ['magnus:admin']);
    expect((await call(admin, 'POST', '/api/v1/ardent/agents', { body: {} })).status).toBe(202);
    expect(mocks.deploy).toHaveBeenCalledWith({}, { actorId: 'alice', details: {} });
    const keyBody = { emberpath_client_key: 'fixture-emberpath-client-key-0008' };
    const answer = await call(admin, 'POST', `${profile}/model-credential`, { body: keyBody });
    expect(answer.status).toBe(202);
    expect(await answer.text()).not.toContain(keyBody.emberpath_client_key);
    expect(mocks.modelCredential).toHaveBeenCalledWith('node-1', 'lead', keyBody, { actorId: 'alice', details: {} });
    expect((await call(admin, 'POST', '/api/v1/ardent/installations/node-1/profiles/bad.name/model-credential', { body: keyBody })).status).toBe(400);
    const operator = await userToken('operator-subject', ['magnus:operate']);
    for (const [method, path] of [['GET', '/api/v1/ardent/profiles'], ['POST', '/api/v1/ardent/agents'], ['GET', operation], ['POST', `${profile}/model-credential`]] as const)
      expect((await call(operator, method, path, { body: method === 'POST' ? {} : undefined })).status, path).toBe(403);
  });
});

/** Every bridge request that needs a Magnus ADMIN behind it. */
const ADMIN_REQUESTS: Array<{ name: string; method: string; path: string; body?: unknown }> = [
  { name: 'New Agent', method: 'POST', path: '/api/v1/ardent/agents', body: {} },
  { name: 'operation resume', method: 'POST', path: `${operation}/resume`, body: {} },
  { name: 'Enable HiveMem', method: 'POST', path: `${profile}/hivemem`, body: {} },
  { name: 'model credential', method: 'POST', path: `${profile}/model-credential`, body: { emberpath_client_key: 'fixture-emberpath-client-key-0009' } },
  { name: 'definition export', method: 'GET', path: `${profile}/definition` },
  { name: 'definition validate', method: 'POST', path: '/api/v1/ardent/agent-definitions/validate', body: {} },
  { name: 'definition install', method: 'POST', path: '/api/v1/ardent/agent-definitions/install', body: {} },
  { name: 'configuration read', method: 'GET', path: `${profile}/config` },
  { name: 'identity-save', method: 'POST', path: `${profile}/action`, body: { action: 'identity-save', target: 'soul', body: { text: '# Soul', revision: REVISION } } },
  { name: 'skill-set', method: 'POST', path: `${profile}/action`, body: { action: 'skill-set', target: 'web-research', body: { enabled: true, revision: REVISION } } },
  { name: 'config-save', method: 'POST', path: `${profile}/action`, body: { action: 'config-save', body: { text: CONFIG.replace('model: local-model', 'model: other-model'), revision: REVISION } } },
  { name: 'skill-install', method: 'POST', path: `${profile}/action`, body: { action: 'skill-install', body: { source: 'hiveskills', name: 'web-research', version: '1.2.0' } } },
  { name: 'lucent-mode', method: 'POST', path: `${profile}/action`, body: { action: 'lucent-mode', body: { mode: 'observe' } } },
  { name: 'lucent-rollback', method: 'POST', path: `${profile}/action`, body: { action: 'lucent-rollback', body: { revision: '00000000-0000-4000-8000-000000000002' } } },
  { name: 'lucent-review', method: 'POST', path: `${profile}/action`, body: { action: 'lucent-review', target: '00000000-0000-4000-8000-000000000003', body: { decision: 'approve' } } },
  { name: 'lucent-challenge', method: 'POST', path: `${profile}/action`, body: { action: 'lucent-challenge', body: { task: '00000000-0000-4000-8000-000000000004', revision: '00000000-0000-4000-8000-000000000002' } } },
  { name: 'lucent-strategy', method: 'POST', path: `${profile}/action`, body: { action: 'lucent-strategy', body: { text: 'Prefer primary sources.', scope: 'research' } } },
  { name: 'lucent-feedback', method: 'POST', path: `${profile}/action`, body: { action: 'lucent-feedback', body: { task: '00000000-0000-4000-8000-000000000004', correct: true } } },
];
/** Actions that need a linked person of any role. */
const SUBJECT_REQUESTS = [
  { action: 'preview-submit', body: { prompt: 'Hello', overrides: { soul: '# Draft soul' } } },
  { action: 'development-note', body: { kind: 'operator_note', title: 'Tone', body: 'Shorter answers' } },
];
const nothingRan = () => {
  for (const mock of [mocks.deploy, mocks.resume, mocks.hivemem, mocks.modelCredential, mocks.definitionExport, mocks.definitionValidate, mocks.definitionInstall, mocks.action, mocks.read, mocks.release])
    expect(mock).not.toHaveBeenCalled();
};

describe('a person named in a header the caller writes itself', () => {
  beforeEach(() => {
    mocks.definitionExport.mockResolvedValue({ definition: { sha256: 'f'.repeat(64), skills: [], extensions: [] }, omitted: [] });
    mocks.definitionValidate.mockResolvedValue({ ok: true, problems: [] });
    mocks.definitionInstall.mockResolvedValue('00000000-0000-4000-8000-0000000000ac');
  });

  it('gives a service token no ADMIN action, whoever x-acting-subject names', async () => {
    const token = await serviceToken();
    for (const request of ADMIN_REQUESTS) {
      const answer = await call(token, request.method, request.path, { header: 'admin-subject', ...(request.body !== undefined ? { body: request.body } : {}) });
      expect(answer.status, request.name).toBe(403);
      const { error } = await answer.json() as { error: { code: string; message: string } };
      expect(error.code, request.name).toBe('ACTING_ADMIN_REQUIRED');
      expect(error.message, request.name).toMatch(/delegated Oathweave token .*RFC 8693 exchange.*x-acting-subject header is no longer read/);
    }
    nothingRan();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('gives a service token no action that needs a person, whoever x-acting-subject names', async () => {
    const token = await serviceToken();
    for (const body of SUBJECT_REQUESTS) {
      const answer = await call(token, 'POST', `${profile}/action`, { header: 'operator-subject', body });
      expect(answer.status, body.action).toBe(403);
      expect((await answer.json()).error.code, body.action).toBe('ACTING_SUBJECT_REQUIRED');
    }
    nothingRan();
  });

  it('runs what the service may do itself as the service alone, and audits no person', async () => {
    const token = await serviceToken();
    const cancel = await call(token, 'POST', `${profile}/action`, { header: 'admin-subject', body: { action: 'task-cancel', target: '00000000-0000-4000-8000-000000000001' } });
    expect(cancel.status).toBe(200);
    const audited = mocks.audit.mock.calls.at(-1)![0] as { actorId: string; details: Record<string, unknown> };
    expect(audited.actorId).toBe('service:ardent:ardent-studio');
    expect(audited.details).not.toHaveProperty('actingSubject');
    expect(audited.details).not.toHaveProperty('serviceActor');
    // The header cannot even pick a person who is not linked: it is not read at all.
    expect((await call(token, 'POST', `${profile}/action`, { header: 'stranger', body: { action: 'task-cancel', target: '00000000-0000-4000-8000-000000000001' } })).status).toBe(200);
  });

  it('cannot lift the person a delegated token is for', async () => {
    const operator = await delegatedToken('operator-subject');
    for (const request of ADMIN_REQUESTS) {
      const answer = await call(operator, request.method, request.path, { header: 'admin-subject', ...(request.body !== undefined ? { body: request.body } : {}) });
      expect(answer.status, request.name).toBe(403);
      expect((await answer.json()).error.code, request.name).toBe('ACTING_ADMIN_REQUIRED');
    }
    nothingRan();
  });

  it('does nothing for a person signed in themselves either', async () => {
    const operator = await userToken('operator-subject', ['magnus:operate', 'magnus:view']);
    for (const request of ADMIN_REQUESTS)
      expect((await call(operator, request.method, request.path, { header: 'admin-subject', ...(request.body !== undefined ? { body: request.body } : {}) })).status, request.name).toBe(403);
    nothingRan();
  });
});

describe('a person\'s token from token exchange', () => {
  beforeEach(() => {
    mocks.definitionExport.mockResolvedValue({ definition: { sha256: 'f'.repeat(64), skills: [], extensions: [] }, omitted: [] });
    mocks.definitionValidate.mockResolvedValue({ ok: true, problems: [] });
    mocks.definitionInstall.mockResolvedValue('00000000-0000-4000-8000-0000000000ac');
    mocks.action.mockResolvedValue({ revision: REVISION, text: '# Soul' });
  });

  it('runs every ADMIN action for an ADMIN and none for an OPERATOR', async () => {
    for (const request of ADMIN_REQUESTS) {
      const options = request.body !== undefined ? { body: request.body } : {};
      const operator = await call('', request.method, request.path, { ...options, acting: 'operator-subject' });
      expect(operator.status, request.name).toBe(403);
      expect((await operator.json()).error.code, request.name).toBe('ACTING_ADMIN_REQUIRED');
    }
    nothingRan();
    for (const request of ADMIN_REQUESTS) {
      const admin = await call('', request.method, request.path, { ...(request.body !== undefined ? { body: request.body } : {}), acting: 'admin-subject' });
      expect([200, 202], request.name).toContain(admin.status);
    }
    expect(mocks.deploy).toHaveBeenCalledWith({}, expect.objectContaining({ actorId: 'alice' }));
  });

  it('follows what the person holds now, not what their link allows at most', async () => {
    // An ADMIN link whose Oathweave grant was cut to operate: the exchanged token no longer carries magnus:admin.
    const reduced = await delegatedToken('admin-subject', { permissions: ['magnus:operate', 'magnus:view'] });
    const refused = await call(reduced, 'POST', '/api/v1/ardent/agents', { body: {} });
    expect(refused.status).toBe(403);
    expect((await refused.json()).error.code).toBe('ACTING_ADMIN_REQUIRED');
    // Permission without the link role is no ADMIN either.
    const lifted = await delegatedToken('operator-subject', { permissions: ['magnus:admin', 'magnus:operate', 'magnus:view'] });
    expect((await call(lifted, 'POST', '/api/v1/ardent/agents', { body: {} })).status).toBe(403);
    // A linked person who holds no Magnus permission is nobody here.
    expect((await call(await delegatedToken('admin-subject', { permissions: [] }), 'POST', '/api/v1/ardent/agents', { body: {} })).status).toBe(403);
    expect(mocks.deploy).not.toHaveBeenCalled();
  });

  it('is refused when its actor is not the linked Ardent service client', async () => {
    vi.stubEnv('MAGNUS_OATHWEAVE_IDENTITIES_JSON', JSON.stringify([...LINKS,
      { issuer: ISSUER, subject: 'skills-registry', localUserId: 'registry-1', role: 'HIVESKILLS_SERVICE' }]));
    // Another client entirely, a client linked for another purpose, and a person's own subject as the actor.
    for (const client of ['other-studio', 'skills-registry', 'operator-subject']) {
      const token = await delegatedToken('admin-subject', {}, client);
      for (const [method, path] of [['GET', '/api/v1/ardent/profiles'], ['POST', '/api/v1/ardent/agents']] as const) {
        const answer = await call(token, method, path, method === 'POST' ? { body: {} } : {});
        expect(answer.status, `${client} ${path}`).toBe(403);
        expect((await answer.json()).error.code).toBe('FORBIDDEN');
      }
    }
    // The actor must be the client the token was issued to, alone: no relayed chain, no mismatch.
    for (const claims of [{ act: { sub: 'ardent-studio', act: { sub: 'other-studio' } } }, { clientId: 'hivexui-magnus' }, { act: { sub: 'other-studio' } }, { act: 'ardent-studio' }])
      expect((await call(await delegatedToken('admin-subject', claims), 'POST', '/api/v1/ardent/agents', { body: {} })).status, JSON.stringify(claims)).toBe(401);
    expect(mocks.deploy).not.toHaveBeenCalled();
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it('reaches only what the service reaches, even for an ADMIN', async () => {
    const admin = await delegatedToken('admin-subject');
    // Outside the bridge it is no sign-in for the person.
    expect((await call(admin, 'GET', '/api/v1/nodes')).status).toBe(403);
    // Inside it, the service's own limits stay: no providers or histories, no actions outside the service set,
    // and only the allowlisted configuration paths.
    for (const resource of ['config/schema', 'providers', 'peers/config', 'channels', 'identity/soul/history']) expect((await call(admin, 'GET', `${profile}/${resource}`)).status, resource).toBe(403);
    for (const action of ['service-restart', 'package-install', 'peer-save', 'management-credential-rotate', 'command-reconcile'])
      expect((await call(admin, 'POST', `${profile}/action`, { body: { action, body: {} } })).status, action).toBe(403);
    const port = await call(admin, 'POST', `${profile}/action`, { body: { action: 'config-save', body: { text: CONFIG.replace('port: 9910', 'port: 9911'), revision: REVISION } } });
    expect(port.status).toBe(403);
    expect((await port.json()).error.code).toBe('CONFIG_PATH_FORBIDDEN');
    expect(mocks.action).not.toHaveBeenCalled();
  });

  it('ends with the person\'s session', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => String(input) === JWKS_URL ? Response.json(jwks) : new Response(null, { status: 401 }));
    expect((await call('', 'POST', '/api/v1/ardent/agents', { acting: 'admin-subject', body: {} })).status).toBe(401);
    expect(mocks.deploy).not.toHaveBeenCalled();
  });
});

describe('the deprecated MAGNUS_ARDENT_ACTING_SUBJECT_HEADER=legacy setting', () => {
  it('is off unless set to exactly legacy', async () => {
    const token = await serviceToken();
    for (const value of ['', 'off', 'true', 'on', '1', 'LEGACY', 'legacy ']) {
      vi.stubEnv('MAGNUS_ARDENT_ACTING_SUBJECT_HEADER', value);
      expect((await call(token, 'POST', '/api/v1/ardent/agents', { header: 'admin-subject', body: {} })).status, JSON.stringify(value)).toBe(403);
    }
    expect(mocks.deploy).not.toHaveBeenCalled();
  });

  it('reads the header as before, and marks the audit record as unverified', async () => {
    vi.stubEnv('MAGNUS_ARDENT_ACTING_SUBJECT_HEADER', 'legacy');
    const token = await serviceToken();
    expect((await call(token, 'POST', '/api/v1/ardent/agents', { body: {} })).status).toBe(403);
    const operator = await call(token, 'POST', '/api/v1/ardent/agents', { header: 'operator-subject', body: {} });
    expect((await operator.json()).error.code).toBe('ACTING_ADMIN_REQUIRED');
    const unlinked = await call(token, 'POST', '/api/v1/ardent/agents', { header: 'stranger', body: {} });
    expect((await unlinked.json()).error.code).toBe('ACTING_SUBJECT_UNLINKED');
    expect((await call(token, 'POST', '/api/v1/ardent/agents', { header: 'admin-subject', body: {} })).status).toBe(202);
    expect(mocks.deploy).toHaveBeenCalledExactlyOnceWith({}, { actorId: 'alice',
      details: { serviceActor: 'service:ardent:ardent-studio', serviceClientId: 'ardent-studio', actingSubject: 'admin-subject', actingProof: 'unverified-header' } });
  });

  it('never overrides the person a delegated token is for', async () => {
    vi.stubEnv('MAGNUS_ARDENT_ACTING_SUBJECT_HEADER', 'legacy');
    const operator = await delegatedToken('operator-subject');
    const answer = await call(operator, 'POST', '/api/v1/ardent/agents', { header: 'admin-subject', body: {} });
    expect(answer.status).toBe(403);
    expect(mocks.deploy).not.toHaveBeenCalled();
  });
});
