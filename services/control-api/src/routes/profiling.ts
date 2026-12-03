import { z } from 'zod';
import { Hono } from 'hono'
import type { AppVariables } from '../types/index.js'
import { authMiddleware, getUser, requireRole } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { HttpError } from '../middleware/error-handler.js'
import { agentFetch } from '../services/node-agent-auth.js'
import { SENTINEL_NODE_IDS } from '../utils/sentinel-nodes.js'
import { logAuditEvent } from '../services/audit-service.js'

import { assertNodeOperationReach } from '../services/control-host-reach.js';
/** The agent's profiling endpoints. `type` selects one; without it the agent returns all of them. */
const profileTypeSchema = z.enum(['heap', 'cpu', 'process'])

export const profilingRouter = new Hono<AppVariables>()
profilingRouter.use('*', authMiddleware)

/**
 * GET /profiling/:nodeId
 * Collect full V8/CPU/memory profile from a specific node's agent.
 */
profilingRouter.get('/:nodeId', requireRole('ADMIN', 'OPERATOR'), async (c) => {
  const db = getDb()
  const node = await db.node.findUnique({ where: { id: z.string().min(1).parse(c.req.param('nodeId')) } })
  if (!node) throw new HttpError(404, 'NOT_FOUND', 'Node not found')
  await assertNodeOperationReach(node.id, 'profile processes')

  const rawType = c.req.query('type')
  const parsedType = rawType === undefined || rawType === '' ? undefined : profileTypeSchema.safeParse(rawType)
  if (parsedType && !parsedType.success) throw new HttpError(400, 'VALIDATION_ERROR', 'type must be heap, cpu or process')
  const type = parsedType?.data
  const path = type ? `/api/v1/profiling/${type}` : '/api/v1/profiling'

  const agentUrl = `https://${node.ipAddress}:${node.port}${path}`
  await logAuditEvent({ action: 'node.profile', actorId: getUser(c).userId, targetType: 'node', targetId: node.id, details: { type: type ?? 'full', readOnly: true } })

  try {
    const res = await agentFetch({ nodeId: node.id }, agentUrl, {
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    })

    if (!res.ok) {
      throw new HttpError(502, 'INTERNAL_ERROR', `Agent returned ${res.status}`)
    }

    const data = await res.json() as Record<string, unknown>
    return c.json({
      success: true,
      data: {
        nodeId: node.id,
        nodeName: node.name,
        ...(data as { data?: unknown }).data as Record<string, unknown>,
      },
    })
  } catch (err) {
    if (err instanceof HttpError) throw err
    const msg = err instanceof Error ? err.message : String(err)
    throw new HttpError(502, 'INTERNAL_ERROR', `Failed to collect profiling data: ${msg}`)
  }
})

/**
 * GET /profiling
 * Collect profiling data from all online nodes.
 */
profilingRouter.get('/', requireRole('ADMIN', 'OPERATOR'), async (c) => {
  const db = getDb()
  const nodes = await db.node.findMany({
    where: { id: { notIn: SENTINEL_NODE_IDS }, status: { notIn: ['DECOMMISSIONED', 'OFFLINE'] } },
    select: { id: true, name: true, ipAddress: true, port: true },
  })

  const results = await Promise.allSettled(
    nodes.map(async (node) => {
      const res = await agentFetch({ nodeId: node.id }, `https://${node.ipAddress}:${node.port}/api/v1/profiling`, {
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      })

      if (!res.ok) return { nodeId: node.id, nodeName: node.name, error: `Agent returned ${res.status}` }

      const data = await res.json() as { data?: Record<string, unknown> }
      return { nodeId: node.id, nodeName: node.name, ...data.data }
    }),
  )

  const profiles = results.map((r) =>
    r.status === 'fulfilled' ? r.value : { error: 'Failed to collect' },
  )

  return c.json({ success: true, data: profiles })
})
