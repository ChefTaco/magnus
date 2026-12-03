import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const run = randomUUID().slice(0, 8);
const nodeName = `adopt-${run}`;
const HOUR = 3_600_000;

/** The record and audit event an adoption leaves, against real tables. HiveMem and the node are stand-ins. */
describe.skipIf(!process.env['TEST_DATABASE_URL'])('adopting a HiveMem identity for renewal (PostgreSQL)', () => {
  let db: ReturnType<typeof import('../db/index.js')['getDb']>;
  let service: typeof import('./ardent-hivemem-adopt.js');
  let renewal: typeof import('./ardent-hivemem-renewal.js');
  let nodeId = '';
  let auditDirectory = '';
  /** The audit trail is a JSON-lines file per day. */
  const audited = () => readdirSync(auditDirectory).flatMap(name => readFileSync(join(auditDirectory, name), 'utf8').split('\n').filter(Boolean))
    .map(line => JSON.parse(line) as { action: string; actorId: string; targetType: string; targetId: string; details: Record<string, unknown> })
    .filter(entry => entry.action === 'ardent.hivemem.adopt');
  const agentId = `ardent_${run}`;
  const settings = { apiUrl: 'https://memory.example.com/', agentUrl: 'https://memory.example.com/', workspaceId: 'ardent-agents', hours: 720,
    auth: { kind: 'token' as const, token: 'fixture-static-enrollment-token' } };
  let reported = { status: 'ready', agent_id: agentId, workspace_id: 'default', reason: null as string | null };
  const deps = () => ({
    settings: () => settings, capabilities: async () => ({ renewal: true, assignment: true }), operator: async () => 'native:magnus-fleet',
    installation: async (id: string) => ({ nodeId: id, nodeName, hostname: `${nodeName}.example.com`, reachable: true, installed: true, version: '3.9.0', owner: 'operator',
      checkedAt: new Date().toISOString(), error: null,
      profiles: [{ id: 'scribe', name: 'scribe', backend: 'llamacpp', apiPort: 9910, running: true, a2aEnabled: false, channels: {}, error: null }] }) as never,
    read: async <T,>() => reported as T,
  });

  beforeAll(async () => {
    const url = process.env['TEST_DATABASE_URL']!; if (!new URL(url).pathname.startsWith('/magnus_ideas')) throw new Error('Disposable fixture required');
    vi.stubEnv('DATABASE_URL', url);
    vi.stubEnv('AUDIT_HMAC_SECRET', 'fixture-adopt-audit-secret-at-least-32-chars');
    auditDirectory = mkdtempSync(join(tmpdir(), 'magnus-adopt-audit-'));
    vi.stubEnv('AUDIT_LOG_DIR', auditDirectory);
    db = (await import('../db/index.js')).getDb();
    service = await import('./ardent-hivemem-adopt.js');
    renewal = await import('./ardent-hivemem-renewal.js');
    nodeId = (await db.node.create({ data: { name: nodeName, hostname: `${nodeName}.example.com`, ipAddress: '192.0.2.61', port: 4100, os: 'fixture', arch: 'fixture',
      token: randomUUID(), status: 'ONLINE' } })).id;
  });
  afterAll(async () => {
    if (db) {
      await db.ardentHiveMemCredential.deleteMany({ where: { nodeId } });
      await db.node.deleteMany({ where: { id: nodeId } });
      await (await import('../db/index.js')).disconnectDb();
    }
    if (auditDirectory) rmSync(auditDirectory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('records one row due at half-life with an audit event, is idempotent, and never replaces another identity', async () => {
    const issuedAt = new Date(Date.now() - 100 * HOUR);
    const expiresAt = new Date(Date.now() + 500 * HOUR);
    const input = { node: nodeName, profile: 'scribe', agentId, workspaceId: 'default', expiresAt: expiresAt.toISOString(), issuedAt: issuedAt.toISOString() };

    expect((await service.adoptArdentHiveMemIdentity({ ...input, dryRun: true }, deps())).outcome).toBe('dry-run');
    expect(await db.ardentHiveMemCredential.count({ where: { nodeId } })).toBe(0);
    expect(audited()).toEqual([]);

    const adopted = await service.adoptArdentHiveMemIdentity(input, deps());
    expect(adopted).toMatchObject({ outcome: 'adopted', node: { id: nodeId, name: nodeName }, agentId, workspaceId: 'default',
      nextRenewalAt: new Date(issuedAt.getTime() + 300 * HOUR).toISOString() });
    const row = await db.ardentHiveMemCredential.findUniqueOrThrow({ where: { nodeId_profile: { nodeId, profile: 'scribe' } } });
    expect(row).toMatchObject({ agentId, workspaceId: 'default', issuedAt, expiresAt, nextAttemptAt: new Date(issuedAt.getTime() + 300 * HOUR),
      failures: 0, renewals: 0, lastError: null, pendingJson: null, recoveryRequired: false, leaseToken: null });
    expect(audited()).toEqual([expect.objectContaining({ actorId: 'system:magnus-server-cli', targetType: 'ardent-profile', targetId: `${nodeId}:scribe`,
      details: expect.objectContaining({ nodeId, nodeName, profile: 'scribe', agentId, workspaceId: 'default', expiresAt: expiresAt.toISOString() }) })]);
    expect(JSON.stringify(audited())).not.toContain(settings.auth.token);
    // The profile list shows it like any credential Magnus renews.
    expect((await renewal.ardentHiveMemCredentialStatuses([nodeId])).get(`${nodeId}:scribe`)).toMatchObject({ agentId, workspaceId: 'default', state: 'ok', failures: 0 });

    const again = await service.adoptArdentHiveMemIdentity({ ...input, expiresAt: new Date(Date.now() + 700 * HOUR).toISOString(), issuedAt: undefined }, deps());
    expect(again).toMatchObject({ outcome: 'already-adopted', expiresAt: expiresAt.toISOString() });
    expect(await db.ardentHiveMemCredential.findUniqueOrThrow({ where: { id: row.id } })).toEqual(row);
    expect(audited()).toHaveLength(1);

    reported = { ...reported, agent_id: `${agentId}_2` };
    await expect(service.adoptArdentHiveMemIdentity({ ...input, agentId: `${agentId}_2` }, deps())).rejects.toMatchObject({ code: 'ALREADY_TRACKED_AS_ANOTHER_IDENTITY' });
    expect(await db.ardentHiveMemCredential.findUniqueOrThrow({ where: { id: row.id } })).toEqual(row);
  });
});
