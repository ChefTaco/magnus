import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = { id: string; nodeId: string; profile: string; agentId: string; workspaceId: string; issuedAt: Date; expiresAt: Date;
  lastRenewedAt: Date | null; lastAttemptAt: Date | null; nextAttemptAt: Date; failures: number; lastError: string | null;
  renewals: number; leaseUntil: Date | null; leaseToken: string | null; pendingJson: string | null; recoveryRequired: boolean; updatedAt: Date };
type Node = { id: string; name: string; hostname: string };
const store = vi.hoisted(() => ({ rows: new Map<string, Row>(), nodes: [] as Node[],
  audit: [] as Array<{ action: string; actorId: string; targetId: string; details?: Record<string, unknown> }>,
  notifications: [] as Array<{ severity: string; title: string; message: string }> }));
const matches = (row: Row, where: Record<string, unknown>): boolean => Object.entries(where).every(([key, value]) => {
  if (key === 'OR') return (value as Record<string, unknown>[]).some(option => matches(row, option));
  if (key === 'nodeId_profile') return row.nodeId === (value as Row).nodeId && row.profile === (value as Row).profile;
  const actual = row[key as keyof Row];
  if (value instanceof Date) return actual instanceof Date && actual.getTime() === value.getTime();
  if (value && typeof value === 'object') return Object.entries(value).every(([op, bound]) => {
    if (!(actual instanceof Date) || !(bound instanceof Date)) return false;
    return op === 'lte' ? actual <= bound : op === 'lt' ? actual < bound : op === 'gt' ? actual > bound : false;
  });
  return actual === value;
});
const find = (where: Record<string, unknown>) => [...store.rows.values()].find(row => matches(row, where));
vi.mock('../db/index.js', () => ({ getDb: () => ({
  node: { findMany: async ({ where }: { where: { OR: Array<Partial<Node>> } }) =>
    store.nodes.filter(node => where.OR.some(option => Object.entries(option).every(([key, value]) => node[key as keyof Node] === value))) },
  ardentHiveMemCredential: {
    createMany: async ({ data }: { data: Row }) => {
      if (find({ nodeId: data.nodeId, profile: data.profile })) return { count: 0 };
      const row = { ...data, id: `cred-${store.rows.size + 1}`, lastAttemptAt: null, lastRenewedAt: null, renewals: 0, updatedAt: new Date() };
      store.rows.set(row.id, row); return { count: 1 };
    },
    findUnique: async ({ where }: { where: Record<string, unknown> }) => { const row = find(where); return row ? { ...row } : null; },
    findFirst: async ({ where }: { where: Record<string, unknown> }) => { const row = find(where); return row ? { ...row } : null; },
    findMany: async ({ where = {} }: { where?: Record<string, unknown> } = {}) => [...store.rows.values()].filter(row => matches(row, where)).map(row => ({ ...row })),
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
      const row = find(where);
      if (!row) return { count: 0 };
      Object.assign(row, data, { updatedAt: new Date(row.updatedAt.getTime() + 1) });
      return { count: 1 };
    },
    deleteMany: async () => ({ count: 0 }),
  },
  ardentAgentOperation: { findFirst: async () => null, findMany: async () => [] },
}) }));
vi.mock('./audit-service.js', () => ({ logAuditEvent: async (event: typeof store.audit[number]) => { store.audit.push(event); } }));
vi.mock('./notification-service.js', () => ({ createNotification: async (input: typeof store.notifications[number]) => { store.notifications.push(input); return 'n1'; } }));

const { adoptArdentHiveMemIdentity, ardentHiveMemOperatorHint, ardentHiveMemOperatorOfMagnus, ArdentHiveMemAdoptRefused } = await import('./ardent-hivemem-adopt.js');
const renewal = await import('./ardent-hivemem-renewal.js');
const { HiveMemEnrollmentError } = await import('./ardent-hivemem.js');

// Three dot-separated parts, as a HiveMem agent token has; not a real token.
const TOKEN = ['fixture-header', 'fixture-payload', 'fixture-signature'].join('.');
const HOUR = 3_600_000;
const START = new Date('2026-12-03T12:00:00.000Z');
const settings = { apiUrl: 'https://memory.example.com/', agentUrl: 'https://memory.example.com/', workspaceId: 'ardent-agents', hours: 720,
  auth: { kind: 'oathweave' as const, tokenUrl: 'https://identity.example.com/api/v1/oauth/token', clientId: 'magnus-hivemem',
    clientSecret: 'fixture-client-secret-that-is-long-enough', scope: 'hivemem:admin:agents' } };
const IDENTITY = { agentId: 'ardent_scribe', workspaceId: 'default' };
const EXPIRES = new Date(START.getTime() + 600 * HOUR).toISOString();
const OPERATOR = 'https://identity.example.com:magnus-fleet';

let now: Date;
let memory: Record<string, unknown> | Error;
let profiles: string[];
let reachable: boolean;
let capabilities: { renewal: boolean; assignment: boolean } | Error;
let operator: string | null | Error;
const capabilityReads = vi.fn();
const credential = vi.fn();
let actions: Array<{ action: string; body?: unknown }>;
let restore: () => void;

const installation = async (nodeId: string) => ({ nodeId, nodeName: 'node-1', hostname: 'node-1.example.com', reachable, installed: true, version: '3.9.0',
  owner: 'operator', checkedAt: now.toISOString(), error: reachable ? null : 'connect ECONNREFUSED',
  profiles: profiles.map(id => ({ id, name: id, backend: 'llamacpp', apiPort: 9910, running: true, a2aEnabled: false, channels: {}, error: null })) });
const read = async <T,>(_nodeId: string, _profile: string, resource: string): Promise<T> => {
  expect(resource).toBe('memory/status');
  if (memory instanceof Error) throw memory;
  return memory as T;
};
const adopt = (overrides: Record<string, unknown> = {}) => adoptArdentHiveMemIdentity(
  { node: 'node-1', profile: 'scribe', ...IDENTITY, expiresAt: EXPIRES, ...overrides } as Parameters<typeof adoptArdentHiveMemIdentity>[0],
  { settings: () => settings, installation: installation as never, read, now: () => now,
    operator: async () => { if (operator instanceof Error) throw operator; return operator; },
    capabilities: async () => { capabilityReads(); if (capabilities instanceof Error) throw capabilities; return capabilities; } });
const refusal = async (attempt: Promise<unknown>) => {
  const error = await attempt.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(ArdentHiveMemAdoptRefused);
  return error as InstanceType<typeof ArdentHiveMemAdoptRefused>;
};

beforeEach(() => {
  store.rows.clear();
  store.audit.length = 0;
  store.notifications.length = 0;
  store.nodes = [{ id: 'node-id-1', name: 'node-1', hostname: 'node-1.example.com' }, { id: 'node-id-2', name: 'node-2', hostname: 'node-2.example.com' }];
  now = START;
  memory = { status: 'ready', agent_id: 'ardent_scribe', workspace_id: 'default', retrieval: 'lexical', storage: 'postgres', reason: null };
  profiles = ['scribe', 'lead'];
  reachable = true;
  capabilities = { renewal: true, assignment: true };
  operator = OPERATOR;
  capabilityReads.mockReset();
  actions = [];
  credential.mockReset();
  credential.mockImplementation(async (_settings: unknown, plan: { agentId: string; expiresAt: string }) =>
    ({ token: TOKEN, agentId: plan.agentId, expiresAt: plan.expiresAt, operationId: 'e'.repeat(64) }));
  restore = renewal.setArdentHiveMemRenewalDeps({
    settings: () => settings, supportsRenewal: async () => true, credential, installation: installation as never,
    read: async <T,>() => ({ status: 'ready' }) as T,
    action: async (_nodeId, _profile, action, _target, body) => { actions.push({ action, body }); return {}; },
    delay: async () => undefined, now: () => now,
  });
});
afterEach(() => restore());

describe('adopting a profile\'s existing HiveMem identity for renewal', () => {
  it('records the identity the profile uses, due at half its remaining life, and audits it without any token', async () => {
    const result = await adopt();
    expect(result).toMatchObject({ outcome: 'adopted', node: { id: 'node-id-1', name: 'node-1' }, profile: 'scribe', ...IDENTITY,
      issuedAt: START.toISOString(), expiresAt: EXPIRES, nextRenewalAt: new Date(START.getTime() + 300 * HOUR).toISOString(), operatorId: OPERATOR });
    expect([...store.rows.values()]).toEqual([expect.objectContaining({ nodeId: 'node-id-1', profile: 'scribe', ...IDENTITY,
      issuedAt: START, expiresAt: new Date(EXPIRES), nextAttemptAt: new Date(START.getTime() + 300 * HOUR), failures: 0, lastError: null, renewals: 0,
      pendingJson: null, recoveryRequired: false })]);
    expect(store.audit).toEqual([{ action: 'ardent.hivemem.adopt', actorId: 'system:magnus-server-cli', actorType: 'system', targetType: 'ardent-profile',
      targetId: 'node-id-1:scribe', details: { nodeId: 'node-id-1', nodeName: 'node-1', profile: 'scribe', ...IDENTITY, issuedAt: START.toISOString(),
        expiresAt: EXPIRES, nextRenewalAt: new Date(START.getTime() + 300 * HOUR).toISOString() } }]);
    expect(JSON.stringify([result, store.audit])).not.toContain(settings.auth.clientSecret);
    // Nothing was issued or sent to the node.
    expect(credential).not.toHaveBeenCalled();
    expect(actions).toEqual([]);
  });

  it('finds the node by name, host name or id, and takes the issue time when it is known', async () => {
    const issuedAt = new Date(START.getTime() - 100 * HOUR).toISOString();
    const result = await adopt({ node: 'node-1.example.com', issuedAt });
    // Issued 100 hours ago and valid 600 more: half of 700 hours after the issue time.
    expect(result).toMatchObject({ outcome: 'adopted', issuedAt, nextRenewalAt: new Date(START.getTime() + 250 * HOUR).toISOString() });
    store.rows.clear();
    expect((await adopt({ node: 'node-id-1' })).node.name).toBe('node-1');
  });

  it('records nothing on a dry run, after the same checks', async () => {
    const result = await adopt({ dryRun: true });
    expect(result).toMatchObject({ outcome: 'dry-run', ...IDENTITY, nextRenewalAt: new Date(START.getTime() + 300 * HOUR).toISOString(), operatorId: OPERATOR });
    expect(capabilityReads).toHaveBeenCalledTimes(1);
    expect(store.rows.size).toBe(0);
    expect(store.audit).toEqual([]);
    memory = { status: 'degraded', agent_id: 'ardent_scribe', workspace_id: 'default', reason: 'HiveMem answered 401' };
    expect((await refusal(adopt({ dryRun: true }))).code).toBe('MEMORY_NOT_READY');
  });

  it.each([
    ['another agent', { agent_id: 'ardent_other' }, 'ardent_other in workspace default'],
    ['another workspace', { workspace_id: 'ardent-agents' }, 'ardent_scribe in workspace ardent-agents'],
    ['no identity at all', { agent_id: undefined, workspace_id: undefined }, 'undefined'],
  ])('refuses a profile that uses %s', async (_name, reported, text) => {
    memory = { ...(memory as Record<string, unknown>), ...reported };
    const error = await refusal(adopt());
    expect(error.code).toBe('IDENTITY_MISMATCH');
    expect(error.message).toContain(text);
    expect(error.message).toContain('not ardent_scribe in default');
    expect(store.rows.size).toBe(0);
    expect(capabilityReads).not.toHaveBeenCalled();
  });

  it('refuses a profile whose HiveMem is not ready, with the reason the profile gives', async () => {
    memory = { status: 'degraded', agent_id: 'ardent_scribe', workspace_id: 'default', reason: 'HiveMem answered 401: token expired' };
    const error = await refusal(adopt());
    expect(error).toMatchObject({ code: 'MEMORY_NOT_READY', message: 'Profile scribe on node-1 reports HiveMem degraded: HiveMem answered 401: token expired' });
    memory = new Error(`agent answered 502 for ${TOKEN}`);
    const unread = await refusal(adopt());
    expect(unread.code).toBe('MEMORY_STATUS_UNAVAILABLE');
    expect(unread.message).not.toContain(TOKEN);
    expect(store.rows.size).toBe(0);
  });

  it('refuses a profile, a node or an Ardent that is not there', async () => {
    expect(await refusal(adopt({ profile: 'missing' }))).toMatchObject({ code: 'PROFILE_NOT_FOUND', message: 'Ardent on node-1 has no profile missing (it has: scribe, lead)' });
    expect((await refusal(adopt({ node: 'node-9' }))).code).toBe('NODE_NOT_FOUND');
    store.nodes.push({ id: 'node-1', name: 'another', hostname: 'another.example.com' });
    expect((await refusal(adopt())).code).toBe('NODE_AMBIGUOUS');
    store.nodes.pop();
    reachable = false;
    expect(await refusal(adopt())).toMatchObject({ code: 'NODE_UNREACHABLE', message: 'Node node-1 is unreachable: connect ECONNREFUSED' });
    expect(store.rows.size).toBe(0);
  });

  it('leaves a record for another identity alone, and changes nothing when the same identity is adopted again', async () => {
    await adopt();
    const first = { ...[...store.rows.values()][0]! };
    now = new Date(START.getTime() + 10 * HOUR);
    const again = await adopt({ expiresAt: new Date(START.getTime() + 700 * HOUR).toISOString() });
    expect(again).toMatchObject({ outcome: 'already-adopted', issuedAt: START.toISOString(), expiresAt: EXPIRES, nextRenewalAt: new Date(START.getTime() + 300 * HOUR).toISOString() });
    expect([...store.rows.values()]).toEqual([first]);
    expect(store.audit).toHaveLength(1);

    // The profile was pointed at another identity since: the existing record wins.
    memory = { status: 'ready', agent_id: 'ardent_scribe_2', workspace_id: 'default', reason: null };
    const error = await refusal(adopt({ agentId: 'ardent_scribe_2' }));
    expect(error).toMatchObject({ code: 'ALREADY_TRACKED_AS_ANOTHER_IDENTITY',
      message: 'Magnus already renews profile scribe on node-1 as HiveMem agent ardent_scribe in workspace default' });
    expect([...store.rows.values()]).toEqual([first]);
  });

  it('refuses an identity Magnus already renews for another profile', async () => {
    await adopt();
    store.rows.forEach(row => { row.nodeId = 'node-id-2'; row.profile = 'writer'; });
    const error = await refusal(adopt());
    expect(error).toMatchObject({ code: 'IDENTITY_TRACKED_FOR_ANOTHER_PROFILE' });
    expect(store.rows.size).toBe(1);
  });

  it.each([
    ['assignment', { renewal: true, assignment: false }, 'HIVEMEM_ASSIGNMENT_UNSUPPORTED', /actor_credential_assignment/],
    ['renewal', { renewal: false, assignment: true }, 'HIVEMEM_RENEWAL_UNSUPPORTED', /actor_credential_renewal/],
  ])('refuses a HiveMem that does not advertise %s, and says what to do', async (_name, advertised, code, capability) => {
    capabilities = advertised;
    const error = await refusal(adopt());
    expect(error.code).toBe(code);
    expect(error.message).toMatch(capability);
    expect(error.remedy).toMatch(/Upgrade HiveMem/);
    expect(store.rows.size).toBe(0);
    expect(store.audit).toEqual([]);
  });

  it('refuses when HiveMem cannot be asked, or Magnus has no HiveMem settings', async () => {
    capabilities = new HiveMemEnrollmentError(503, `HiveMem capabilities answered HTTP 503 ${TOKEN}`);
    const down = await refusal(adopt());
    expect(down.code).toBe('HIVEMEM_UNAVAILABLE');
    expect(down.message).not.toContain(TOKEN);
    const unconfigured = await refusal(adoptArdentHiveMemIdentity({ node: 'node-1', profile: 'scribe', ...IDENTITY, expiresAt: EXPIRES },
      { settings: () => null, installation: installation as never, read, now: () => now, operator: async () => OPERATOR }));
    expect(unconfigured.code).toBe('HIVEMEM_NOT_CONFIGURED');
    expect(store.rows.size).toBe(0);
  });

  it.each([
    ['a deadline in the past', { expiresAt: '2026-12-03T11:59:59Z' }, /in the past/],
    ['a deadline beyond 720 hours', { expiresAt: new Date(START.getTime() + 721 * HOUR).toISOString() }, /at most 720 hours/],
    ['a date without a time', { expiresAt: '2026-12-30' }, /ISO 8601 time with a zone/],
    ['a time without a zone', { expiresAt: '2026-12-30T00:00:00' }, /ISO 8601 time with a zone/],
    ['an issue time in the future', { issuedAt: new Date(START.getTime() + HOUR).toISOString() }, /in the future/],
    ['an issue time after the deadline', { issuedAt: new Date(START.getTime() - 800 * HOUR).toISOString() }, /at most 720 hours/],
    ['an agent id HiveMem would not have', { agentId: 'Ardent Scribe' }, /--agent/],
    ['a workspace id HiveMem would not have', { workspaceId: 'Default!' }, /--workspace/],
    ['a profile id Ardent would not have', { profile: '../scribe' }, /PROFILE/],
  ])('refuses %s before reading anything', async (_name, input, text) => {
    const error = await refusal(adopt(input));
    expect(error.code).toBe('INVALID_INPUT');
    expect(error.message).toMatch(text);
    expect(capabilityReads).not.toHaveBeenCalled();
  });

  it('adopts all the same when HiveMem does not say, or cannot be asked, which operator Magnus is', async () => {
    operator = null;
    expect(await adopt()).toMatchObject({ outcome: 'adopted', operatorId: null, operator: expect.stringContaining('Oathweave client magnus-hivemem') });
    operator = new HiveMemEnrollmentError(503, 'HiveMem auth/me answered HTTP 503');
    expect(await adopt()).toMatchObject({ outcome: 'already-adopted', operatorId: null });
    expect(store.rows.size).toBe(1);
  });

  it('reads Magnus\'s own operator string for the administrator, or says why it cannot', async () => {
    expect(await ardentHiveMemOperatorOfMagnus({ settings: () => settings, operator: async () => OPERATOR })).toBe(OPERATOR);
    expect(await refusal(ardentHiveMemOperatorOfMagnus({ settings: () => null, operator: async () => OPERATOR }))).toMatchObject({ code: 'HIVEMEM_NOT_CONFIGURED' });
    const older = await refusal(ardentHiveMemOperatorOfMagnus({ settings: () => settings, operator: async () => null }));
    expect(older).toMatchObject({ code: 'HIVEMEM_ASSIGNMENT_UNSUPPORTED' });
    expect(older.remedy).toContain('Oathweave client magnus-hivemem');
    const down = await refusal(ardentHiveMemOperatorOfMagnus({ settings: () => settings,
      operator: async () => { throw new HiveMemEnrollmentError(401, `HiveMem auth/me answered HTTP 401 ${TOKEN}`); } }));
    expect(down.code).toBe('HIVEMEM_UNAVAILABLE');
    expect(down.message).not.toContain(TOKEN);
  });

  it('says how Magnus signs in to HiveMem, never with a secret', () => {
    const hint = ardentHiveMemOperatorHint(settings);
    expect(hint).toContain('Oathweave client magnus-hivemem');
    expect(hint).toContain('operators of record');
    expect(hint).not.toContain(settings.auth.clientSecret);
    const fixed = ardentHiveMemOperatorHint({ ...settings, auth: { kind: 'token', token: 'fixture-static-enrollment-token' } });
    expect(fixed).toContain('MAGNUS_ARDENT_HIVEMEM_ENROLLMENT_TOKEN');
    expect(fixed).not.toContain('fixture-static-enrollment-token');
  });
});

describe('renewing an adopted identity', () => {
  it('renews the agent and workspace of the record, not ones derived from the node, profile or settings', async () => {
    await adopt();
    now = new Date(START.getTime() + 299 * HOUR);
    expect(await renewal.renewDueArdentHiveMemCredentials()).toEqual({ renewed: 0, failed: 0, untracked: 0, skipped: 0 });
    now = new Date(START.getTime() + 301 * HOUR);
    expect(await renewal.renewDueArdentHiveMemCredentials()).toMatchObject({ renewed: 1, failed: 0 });

    const plan = credential.mock.calls[0]![1] as { action: string; agentId: string; workspaceId: string; request: Record<string, unknown> };
    expect(plan).toMatchObject({ action: 'renew', agentId: 'ardent_scribe', workspaceId: 'default' });
    expect(plan.request).toMatchObject({ action: 'renew', agent_id: 'ardent_scribe', workspace_id: 'default', grace_seconds: 86_400 });
    expect(JSON.stringify(plan)).not.toContain('ardent-agents');
    expect(actions.map(entry => entry.action)).toEqual(['hivemem-credential-set', 'hivemem-credential-reload']);
    expect(actions[0]!.body).toEqual({ token: TOKEN });
    const row = [...store.rows.values()][0]!;
    expect(row).toMatchObject({ ...IDENTITY, renewals: 1, failures: 0, lastRenewedAt: now });
    expect(store.audit.at(-1)).toMatchObject({ action: 'ardent.hivemem.renew', targetId: 'node-id-1:scribe', details: { status: 'succeeded', ...IDENTITY } });
  });

  it('tells an administrator to reissue and adopt again when an adopted credential is lost, never to enroll a new identity', async () => {
    await adopt();
    credential.mockRejectedValue(new HiveMemEnrollmentError(403, 'HiveMem renew answered HTTP 403: This operator has no credential operation on record for the agent'));
    now = new Date(START.getTime() + 601 * HOUR);
    expect(await renewal.renewDueArdentHiveMemCredentials()).toMatchObject({ failed: 1 });
    const notice = store.notifications.at(-1)!;
    expect(notice.severity).toBe('critical');
    expect(notice.message).toContain('ardent_scribe in workspace default');
    expect(notice.message).toContain('magnus-server ardent hivemem adopt');
    expect(notice.message).toContain('Enable HiveMem would enroll a new, empty identity');
    expect(notice.message).not.toContain('Run Enable HiveMem on the profile to enroll it again');
  });
});
