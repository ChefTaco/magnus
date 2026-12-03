import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbMock = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $executeRaw: vi.fn(async () => 1),
  $queryRaw: vi.fn(async () => [{ status: 'OFFLINE' }]),
  resourceEnrollment: { findUnique: vi.fn(), deleteMany: vi.fn() },
  ardentScopeEnrollment: { findUnique: vi.fn(), deleteMany: vi.fn() },
  resourceDrainParticipant: { deleteMany: vi.fn() },
  admissionFence: { findUnique: vi.fn() },
  resourceParticipantWork: { findFirst: vi.fn(), deleteMany: vi.fn() },
  commandResourceLease: { findFirst: vi.fn() },
  ardentAgentOperation: { findFirst: vi.fn() },
  managedCronOccurrence: { findFirst: vi.fn() },
  hermesInstallation: { deleteMany: vi.fn(async () => undefined) },
  rolloutTarget: { deleteMany: vi.fn(async () => undefined) },
  skillInstallation: { deleteMany: vi.fn(async () => undefined) },
  cronJobExecution: { deleteMany: vi.fn(async () => undefined) },
  cronJob: { deleteMany: vi.fn(async () => undefined) },
  filePatchTask: { deleteMany: vi.fn(async () => undefined) },
  anomalyEvent: { deleteMany: vi.fn(async () => undefined) },
  engineeringMetricSample: { deleteMany: vi.fn(async () => undefined) },
  healthSnapshot: { deleteMany: vi.fn(async () => undefined) },
  logEntry: { deleteMany: vi.fn(async () => undefined) },
  remoteCommand: { findFirst: vi.fn(), deleteMany: vi.fn(async () => undefined) },
  agent: { deleteMany: vi.fn(async () => undefined) },
  node: { delete: vi.fn(async () => undefined) },
}));

vi.mock('../db/index.js', () => ({ getDb: () => dbMock }));

import { deleteNodeCascade } from './node-service.js';

describe('deleteNodeCascade', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMock.$transaction.mockImplementation(async (callback: (tx: typeof dbMock) => Promise<void>) => callback(dbMock));
  });

  it('removes Hermes snapshots before deleting their node', async () => {
    await deleteNodeCascade('node-five');

    expect(dbMock.hermesInstallation.deleteMany).toHaveBeenCalledWith({ where: { nodeId: 'node-five' } });
    expect(dbMock.node.delete).toHaveBeenCalledWith({ where: { id: 'node-five' }, select: { name: true, hostname: true } });
    expect(dbMock.hermesInstallation.deleteMany.mock.invocationCallOrder[0]!)
      .toBeLessThan(dbMock.node.delete.mock.invocationCallOrder[0]!);
    expect(dbMock.anomalyEvent.deleteMany.mock.invocationCallOrder[0]!)
      .toBeLessThan(dbMock.healthSnapshot.deleteMany.mock.invocationCallOrder[0]!);
    expect(dbMock.engineeringMetricSample.deleteMany).toHaveBeenCalledWith({ where: { nodeId: 'node-five' } });
    expect(dbMock.engineeringMetricSample.deleteMany.mock.invocationCallOrder[0]!)
      .toBeLessThan(dbMock.node.delete.mock.invocationCallOrder[0]!);
    expect(dbMock.$transaction).toHaveBeenCalledOnce();
  });

  it('clears settled enrollment data for an offline host before deleting it', async () => {
    dbMock.resourceEnrollment.findUnique.mockResolvedValueOnce({ state: 'enrolled' });
    await deleteNodeCascade('node-five');

    expect(dbMock.resourceParticipantWork.deleteMany).toHaveBeenCalledWith({ where: { nodeId: 'node-five', state: 'released' } });
    expect(dbMock.resourceDrainParticipant.deleteMany).toHaveBeenCalledWith({ where: { nodeId: 'node-five' } });
    expect(dbMock.resourceDrainParticipant.deleteMany.mock.invocationCallOrder[0]!)
      .toBeLessThan(dbMock.resourceEnrollment.deleteMany.mock.invocationCallOrder[0]!);
    expect(dbMock.resourceEnrollment.deleteMany.mock.invocationCallOrder[0]!)
      .toBeLessThan(dbMock.node.delete.mock.invocationCallOrder[0]!);
  });

  it('refuses to remove a managed node that is still online', async () => {
    dbMock.resourceEnrollment.findUnique.mockResolvedValueOnce({ state: 'enrolled' });
    dbMock.$queryRaw.mockResolvedValueOnce([{ status: 'ONLINE' }]);
    await expect(deleteNodeCascade('node-five')).rejects.toMatchObject({ status: 409, code: 'NODE_STILL_ACTIVE' });
    expect(dbMock.resourceEnrollment.deleteMany).not.toHaveBeenCalled();
    expect(dbMock.node.delete).not.toHaveBeenCalled();
  });

  it.each([
    ['draining', dbMock.resourceEnrollment.findUnique, { state: 'draining' }],
    ['participant work', dbMock.resourceParticipantWork.findFirst, { workId: 'work-id' }],
    ['command lease', dbMock.commandResourceLease.findFirst, { id: 'lease-id' }],
    ['admission fence', dbMock.admissionFence.findUnique, { nodeId: 'node-five' }],
  ] as const)('keeps the node and related rows when %s blocks retirement', async (_name, guard, value) => {
    guard.mockResolvedValueOnce(value);
    await expect(deleteNodeCascade('node-five')).rejects.toMatchObject({ status: 409, code: 'NODE_UNENROLLMENT_BLOCKED' });
    expect(dbMock.resourceEnrollment.deleteMany).not.toHaveBeenCalled();
    expect(dbMock.node.delete).not.toHaveBeenCalled();
  });

  it('rolls back the whole operation when a child deletion fails', async () => {
    const committed: string[] = [];
    const transactional = {
      ...dbMock,
      hermesInstallation: { deleteMany: vi.fn(async () => { committed.push('hermes'); }) },
      rolloutTarget: { deleteMany: vi.fn(async () => { throw new Error('injected failure'); }) },
      node: { delete: vi.fn(async () => { committed.push('node'); }) },
    };
    dbMock.$transaction.mockImplementationOnce(async (callback: (tx: typeof transactional) => Promise<void>) => {
      try { await callback(transactional); } catch (error) { committed.length = 0; throw error; }
    });

    await expect(deleteNodeCascade('node-five')).rejects.toThrow('injected failure');
    expect(committed).toEqual([]);
    expect(transactional.node.delete).not.toHaveBeenCalled();
  });
});
