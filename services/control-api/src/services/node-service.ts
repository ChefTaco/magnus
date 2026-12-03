/**
 * Node cascade-delete helper.
 *
 * Deletes node-owned records in dependency order before removing the node.
 */
import { getDb } from '../db/index.js';
import { HttpError } from '../middleware/error-handler.js';
import { lockResourceNode } from './resource-node-lock.js';

/** Remove a node while preserving unresolved ownership and active admission fences. */
export async function deleteNodeCascade(nodeId: string) {
  const db = getDb();
  return db.$transaction(async (tx) => {
    await lockResourceNode(tx, nodeId);
    const [node] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status::text FROM nodes WHERE id = ${nodeId} FOR UPDATE
    `;
    if (!node) throw new HttpError(404, 'NOT_FOUND', 'Node not found');

    const enrollment = await tx.resourceEnrollment.findUnique({ where: { nodeId }, select: { state: true } });
    const scope = await tx.ardentScopeEnrollment.findUnique({ where: { nodeId }, select: { nodeId: true } });
    if ((enrollment || scope) && node.status !== 'OFFLINE' && node.status !== 'DECOMMISSIONED') {
      throw new HttpError(409, 'NODE_STILL_ACTIVE', 'An enrolled node must be offline or decommissioned before it can be unenrolled.');
    }
    const blocking = await Promise.all([
      tx.admissionFence.findUnique({ where: { nodeId }, select: { nodeId: true } }),
      tx.resourceParticipantWork.findFirst({ where: { nodeId, state: { not: 'released' } }, select: { workId: true } }),
      tx.commandResourceLease.findFirst({ where: { nodeId, state: { not: 'released' } }, select: { id: true } }),
      tx.remoteCommand.findFirst({ where: { nodeId, status: { in: ['PENDING', 'QUEUED', 'RUNNING'] } }, select: { id: true } }),
      tx.ardentAgentOperation.findFirst({ where: { nodeId, status: 'running' }, select: { id: true } }),
      tx.managedCronOccurrence.findFirst({ where: { nodeId, state: { in: ['admitting', 'running', 'unknown'] } }, select: { id: true } }),
    ]);
    if (enrollment?.state === 'draining' || blocking.some(Boolean)) {
      throw new HttpError(409, 'NODE_UNENROLLMENT_BLOCKED', 'Resolve this node’s active work, unresolved ownership, or admission fence before unenrolling it.');
    }

    await tx.resourceParticipantWork.deleteMany({ where: { nodeId, state: 'released' } });
    await tx.ardentScopeEnrollment.deleteMany({ where: { nodeId } });
    await tx.resourceDrainParticipant.deleteMany({ where: { nodeId } });
    await tx.resourceEnrollment.deleteMany({ where: { nodeId } });
    // Hermes posture is node-owned snapshot state. The schema cascade is the
    // final invariant; this explicit delete also supports databases created
    // before the foreign-key migration is deployed.
    await tx.hermesInstallation.deleteMany({ where: { nodeId } });
    await tx.rolloutTarget.deleteMany({ where: { nodeId } });
    await tx.skillInstallation.deleteMany({ where: { nodeId } });
    await tx.cronJobExecution.deleteMany({ where: { nodeId } });
    await tx.cronJob.deleteMany({ where: { nodeId } });
    await tx.filePatchTask.deleteMany({ where: { nodeId } });
    // Anomaly records protect their source snapshots from retention. Explicit
    // node deletion removes that evidence relationship before its snapshots.
    await tx.anomalyEvent.deleteMany({ where: { nodeId } });
    // The schema FK cascades this after migration; keep the explicit cleanup so
    // node deletion is deterministic across rolling upgrades.
    await tx.engineeringMetricSample.deleteMany({ where: { nodeId } });
    await tx.healthSnapshot.deleteMany({ where: { nodeId } });
    await tx.logEntry.deleteMany({ where: { nodeId } });
    await tx.remoteCommand.deleteMany({ where: { nodeId } });
    await tx.agent.deleteMany({ where: { nodeId } });
    return tx.node.delete({ where: { id: nodeId }, select: { name: true, hostname: true } });
  });
}
