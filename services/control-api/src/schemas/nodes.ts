/**
 * Zod schemas for node routes.
 */

import { isIP } from 'node:net';
import { z } from 'zod';

const DNS_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/**
 * Whether a value is something the server may dial as a node's address: an IPv4 or IPv6 literal
 * (IPv6 with or without brackets), or a DNS name. Nothing with a port, a path, a user, a scheme,
 * white space or any other URL syntax: the value goes into the URL of every request to the node's
 * agent, and consoles build links from it.
 */
export function isNodeAddress(value: string): boolean {
  if (value.length === 0 || value.length > 253) return false;
  const unbracketed = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  if (isIP(unbracketed) === 6) return !unbracketed.includes('%');
  if (unbracketed !== value) return false;
  if (isIP(value) === 4) return true;
  const labels = value.split('.');
  // A name whose last label is a number is read as an IPv4 address by URL parsers.
  return labels.every((label) => DNS_LABEL.test(label)) && !/^(?:\d+|0[xX][0-9a-fA-F]*)$/.test(labels.at(-1)!);
}

// ── POST /nodes/register ──
export const registerNodeSchema = z.object({
  name: z.string().min(1, 'name is required'),
  hostname: z.string().min(1, 'hostname is required'),
  ipAddress: z.string().min(1, 'ipAddress is required')
    .refine(isNodeAddress, 'ipAddress must be an IP address or a DNS name, without a port, path or other URL parts'),
  port: z.number().int().min(1).max(65535).optional().default(4100),
  os: z.string().optional(),
  arch: z.string().optional(),
  tags: z.array(z.string()).optional().default([]),
  metadata: z.record(z.string(), z.unknown()).optional().default({}),
  agentVersion: z.string().optional(),
});

// ── PATCH /nodes/:nodeId ──
export const updateNodeSchema = z.object({
  name: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  status: z.string().optional(),
  roleId: z.string().nullable().optional(),
});

// ── POST /nodes/tags/bulk ──
export const bulkNodeTagsSchema = z.object({
  nodeIds: z.array(z.string().min(1).max(128)).min(1).max(500),
  action: z.enum(['add', 'remove']),
  tags: z.array(z.string().max(64)).max(100),
});

// ── POST /nodes/:nodeId/migrate ──
export const migrateNodeSchema = z.object({
  targetControlApiUrl: z.string().url('targetControlApiUrl must be a valid URL'),
  targetSecret: z.string().optional(),
});

// ── POST /nodes/:nodeId/provision-user, /nodes/:nodeId/change-password ──
// The same limits the node agent applies, so a bad request is refused here with a
// clear 400 instead of travelling to the node first.
const linuxUsername = z.string().min(1).max(32).regex(/^[a-z][a-z0-9_-]*$/, 'username must be a lowercase Linux account name');
const linuxPassword = z.string().min(1).max(512)
  .refine((value) => !/[\r\n\0]/.test(value), 'password must not contain line breaks or NUL');

export const provisionNodeUserSchema = z.object({
  username: linuxUsername,
  password: linuxPassword,
  group: z.string().min(1).max(32).regex(/^[a-z_][a-z0-9_-]*$/, 'group must be a lowercase Linux group name').optional(),
});

export const changeNodeUserPasswordSchema = z.object({
  username: linuxUsername,
  password: linuxPassword,
});
