import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const run = randomUUID().slice(0, 8);
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const hostA = `cap${run}a`;
const hostB = `cap${run}b`;
const slug = `maps-${run}`;

function skill(description: string) {
  const bytes = Buffer.from(`---\nname: maps\ndescription: ${description}\n---\n# Maps\n`);
  return { format: 'magnus-hermes-skill-v1', installPath: slug,
    files: [{ path: 'SKILL.md', contentBase64: bytes.toString('base64'), sha256: sha(bytes), mode: 420 }] };
}

describe.skipIf(!process.env['TEST_DATABASE_URL'])('captured Hermes skills (PostgreSQL)', () => {
  let db: ReturnType<typeof import('../db/index.js')['getDb']>;
  let registry: typeof import('./hermes-registry-service.js');
  const installation = { a: '', b: '' };
  const profile = { a: '', b: '' };

  beforeAll(async () => {
    const url = process.env['TEST_DATABASE_URL']!; if (!new URL(url).pathname.startsWith('/magnus_ideas')) throw new Error('Disposable fixture required');
    vi.stubEnv('DATABASE_URL', url); vi.stubEnv('TLS_CERT_PATH', 'fixture'); vi.stubEnv('TLS_KEY_PATH', 'fixture');
    vi.stubEnv('MAGNUS_REGISTRY_DEPLOY_HOSTS', `${hostA}:0,${hostB}:1`);
    db = (await import('../db/index.js')).getDb(); registry = await import('./hermes-registry-service.js');
    for (const [key, host] of [['a', hostA], ['b', hostB]] as const) {
      const node = await db.node.create({ data: { name: host, hostname: `${host}.example.com`, ipAddress: '192.0.2.41', port: 4100, os: 'fixture', arch: 'fixture', token: randomUUID(), status: 'ONLINE' } });
      const created = await db.hermesInstallation.create({ data: { nodeId: node.id, hostname: `${host}.example.com`, hermesHome: '/home/operator/.hermes' } });
      installation[key] = created.id;
      profile[key] = (await db.hermesProfile.create({ data: { installationId: created.id, name: 'main', profileHome: '/home/operator/.hermes/profiles/main',
        metadata: JSON.stringify({ groups: [`writers-${run}`] }) } })).id;
    }
  });
  afterAll(async () => {
    if (db) {
      await db.hermesRegistryTarget.deleteMany({ where: { slug: { contains: run } } });
      await db.hermesRegistryRevision.deleteMany({ where: { slug: { contains: run } } });
      await db.hermesRegistrySlugOwner.deleteMany({ where: { slug: { contains: run } } });
      await db.node.deleteMany({ where: { name: { in: [hostA, hostB] } } });
      await (await import('../db/index.js')).disconnectDb();
    }
    vi.unstubAllEnvs();
  });

  it('holds a capture for its own installation until it is approved, and protects the owner', async () => {
    const captured = await registry.captureSkillRevision({ slug, artifact: skill('First'), tags: [`writers-${run}`], profileId: profile.a,
      installationId: installation.a, sourceHost: hostA, baseRevision: 0 });
    expect(captured).toMatchObject({ duplicate: false, revision: { revision: 1, status: 'needs-consent' } });
    expect(await db.hermesRegistrySlugOwner.findUnique({ where: { kind_slug: { kind: 'skill', slug } } })).toMatchObject({ installationId: installation.a });
    expect(await registry.assignSkillTargets(slug, [`writers-${run}`], profile.a, hostA, installation.a)).toBe(1);
    expect((await db.hermesRegistryTarget.findMany({ where: { slug } })).map(row => row.installationId)).toEqual([installation.a]);

    // Another installation gets nothing, even with a target of its own.
    await db.hermesRegistryTarget.create({ data: { kind: 'skill', slug, installationId: installation.b, profileId: profile.b } });
    expect(await registry.desiredManifest(installation.b)).toEqual([]);
    await expect(registry.captureSkillRevision({ slug, artifact: skill('Replaced'), tags: [], profileId: profile.b,
      installationId: installation.b, sourceHost: hostB, baseRevision: 0 })).rejects.toMatchObject({ status: 403, code: 'REGISTRY_SLUG_OWNED' });
    expect(await db.hermesRegistryRevision.count({ where: { slug } })).toBe(1);

    const approved = await registry.approveCapturedSkill(slug, 1, { evidence: 'Read every file of the fixture skill.', approvedBy: 'fixture-admin' });
    expect(approved).toMatchObject({ revision: 1, capturedByInstallationId: installation.a, assignedTargets: 2 });
    expect(await registry.desiredManifest(installation.b)).toEqual([expect.objectContaining({ slug, revision: 1 })]);

    // On top of the published revision the other installation may propose an edit, which waits again.
    const edited = await registry.captureSkillRevision({ slug, artifact: skill('Edited'), tags: [], profileId: profile.b,
      installationId: installation.b, sourceHost: hostB, baseRevision: 1 });
    expect(edited.revision).toMatchObject({ revision: 2, status: 'needs-consent' });
    expect((await registry.desiredManifest(installation.a))[0]).toMatchObject({ slug, revision: 1 });
    await expect(registry.approveCapturedSkill(slug, 1, { evidence: 'Read every file of the fixture skill.', approvedBy: 'fixture-admin' }))
      .rejects.toMatchObject({ code: 'CONSENT_NOT_PENDING' });
  });

  it('records the first capturing installation as the owner of a skill that existed before', async () => {
    const legacy = `legacy-${run}`;
    const personal = `personal-${run}`;
    const artifact = JSON.stringify(skill('Legacy'));
    await db.hermesRegistryRevision.createMany({ data: [
      { kind: 'skill', slug: legacy, revision: 1, sha256: sha(artifact), artifactJson: artifact, publishedBy: `node:${installation.a}`, sourceHost: hostA },
      { kind: 'skill', slug: legacy, revision: 2, sha256: sha(`${artifact}2`), artifactJson: artifact, publishedBy: `node:${installation.b}`, sourceHost: hostB },
      { kind: 'skill', slug: personal, revision: 1, sha256: sha(artifact), artifactJson: artifact, publishedBy: 'fixture-admin' },
    ] });
    const migration = readFileSync(new URL('../../prisma/migrations/20261203120000_hermes_registry_slug_owners/migration.sql', import.meta.url), 'utf8');
    const backfill = migration.slice(migration.indexOf('INSERT INTO "hermes_registry_slug_owners"')).trim().replace(/;$/u, '');
    await db.$executeRawUnsafe(`${backfill} ON CONFLICT DO NOTHING`);
    expect(await db.hermesRegistrySlugOwner.findUnique({ where: { kind_slug: { kind: 'skill', slug: legacy } } })).toMatchObject({ installationId: installation.a });
    expect(await db.hermesRegistrySlugOwner.findUnique({ where: { kind_slug: { kind: 'skill', slug: personal } } })).toBeNull();
    // Published revisions are left as they were.
    expect((await db.hermesRegistryRevision.findMany({ where: { slug: legacy }, orderBy: { revision: 'asc' } })).map(row => row.status)).toEqual(['published', 'published']);
  });
});
