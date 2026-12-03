import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDb, getDb } from '../db/index.js';
import { deleteNodeCascade } from './node-service.js';

describe.skipIf(!process.env['TEST_DATABASE_URL'])('unenrollment with PostgreSQL', () => {
  const nodeId = randomUUID();
  const workId = randomUUID();
  const hostname = 'retired.example.com';

  beforeAll(async () => {
    const url = process.env['TEST_DATABASE_URL']!;
    if (!new URL(url).pathname.startsWith('/magnus_ideas')) throw new Error('Disposable magnus_ideas database required');
    vi.stubEnv('DATABASE_URL', url);
    const barrierId = randomUUID();
    const db = getDb();
    await db.node.create({ data: {
      id: nodeId, name: 'retired', hostname, ipAddress: '192.0.2.42', os: 'linux', arch: 'x64', token: randomUUID(), status: 'OFFLINE',
      resourceEnrollment: { create: {
        nodeFqdn: hostname, state: 'enrolled', epoch: 1, barrierId,
        participants: { create: { participant: 'agent', epoch: 1, barrierId, challengeId: randomUUID(),
          challengeExpiresAt: new Date(), status: 'verified' } },
      } },
    } });
    await db.resourceParticipantWork.create({ data: {
      workId, nodeId, participant: 'agent', ownerId: 'fixture-owner', kind: 'terminal', epoch: 1, state: 'unknown',
    } });
  });

  afterAll(async () => {
    if (!process.env['DATABASE_URL'] || process.env['DATABASE_URL'] !== process.env['TEST_DATABASE_URL']) return;
    const db = getDb();
    try {
      await db.resourceParticipantWork.deleteMany({ where: { nodeId } });
      await db.resourceDrainParticipant.deleteMany({ where: { nodeId } });
      await db.resourceEnrollment.deleteMany({ where: { nodeId } });
      await db.node.deleteMany({ where: { id: nodeId } });
    } finally {
      await disconnectDb();
      vi.unstubAllEnvs();
    }
  });

  it('preserves unresolved work, then removes the offline node once that work is settled', async () => {
    const db = getDb();
    await expect(deleteNodeCascade(nodeId)).rejects.toMatchObject({ status: 409, code: 'NODE_UNENROLLMENT_BLOCKED' });
    expect(await db.resourceEnrollment.count({ where: { nodeId } })).toBe(1);
    expect(await db.resourceDrainParticipant.count({ where: { nodeId } })).toBe(1);
    expect(await db.resourceParticipantWork.count({ where: { nodeId, state: 'unknown' } })).toBe(1);

    await db.resourceParticipantWork.update({ where: { workId }, data: { state: 'released' } });
    await expect(deleteNodeCascade(nodeId)).resolves.toEqual({ name: 'retired', hostname });
    expect(await db.node.count({ where: { id: nodeId } })).toBe(0);
    expect(await db.resourceEnrollment.count({ where: { nodeId } })).toBe(0);
    expect(await db.resourceDrainParticipant.count({ where: { nodeId } })).toBe(0);
    expect(await db.resourceParticipantWork.count({ where: { nodeId } })).toBe(0);
  });
});
