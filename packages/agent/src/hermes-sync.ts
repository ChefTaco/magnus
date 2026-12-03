#!/usr/bin/env node
import { config } from 'dotenv';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { chmod, lchown, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseGatewayStatusText } from './executors/hermes-gateway-status.js';
import { childEnvironment } from './utils/child-env.js';
import { armChildTimeout } from './utils/child-timeout.js';
import { homeOwner, ownerExecution, type OwnerExecutionDeps } from './utils/owner-exec.js';
import { assertBatch, fileOf, ownerFs, removeTree, writeOp, type OwnerFs, type OwnerFsOp } from './utils/owner-fs.js';

// Compare real paths: the service may start this file through a link (node_modules -> current/node_modules).
const invokedAsService = (() => {
  try {
    return Boolean(process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)));
  } catch {
    return false;
  }
})();
if (invokedAsService) config({ path: join(process.env['AGENT_INSTALL_DIR'] ?? '/opt/magnus-agent', '.env'), quiet: true });
const api = new URL('/api/v1/hermes-registry/', process.env['CONTROL_API_URL'] ?? 'https://localhost:4000');
const token = process.env['HERMES_REGISTRY_TOKEN'] ?? '';
const hostname = (process.env['HOST_FQDN'] ?? '').split('.')[0]?.toLowerCase();
const submitOnly = process.argv.includes('--submit-only');
const hostFqdn = (process.env['HOST_FQDN'] ?? '').toLowerCase();
// Registry pulls install desired state on this host, so they are an explicit opt-in.
const pullEnabled = (process.env['MAGNUS_HERMES_SYNC_PULL'] ?? 'false').toLowerCase() === 'true';
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const safeSlug = (value: string) => /^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(value) && !value.includes('..');
export const pluginEnabled = (status: string | undefined) => /^(enabled|loaded|active)$/i.test(status?.trim() ?? '');
type FileEntry = { path: string; contentBase64: string; sha256: string; mode: 420 | 493 };
type SkillArtifact = { format: 'magnus-hermes-skill-v1'; installPath: string; files: FileEntry[] };
type Component = { kind: 'skill' | 'plugin' | 'mcp'; slug: string; profileId: string; profileHome: string; hermesBin: string; installPath?: string; revision: number; sha256: string; observedRevision: number | null };
type Receipt = { revision: number; sha256: string; treeSha256: string };

export interface OwnerCommand { command: string; env: Record<string, string>; uid?: number; gid?: number; cwd?: string }

/**
 * How a program runs against a Hermes profile home. A root agent runs it as the account that
 * controls the home or the program (see `ownerExecution`), never as whoever owns what the home
 * resolves to: that account can make the home a link to a root-owned directory.
 */
export async function ownerCommand(bin: string, home: string, overrides: Partial<OwnerExecutionDeps> = {}): Promise<OwnerCommand> {
  const ownerHome = home.match(/^\/home\/[^/]+/)?.[0] ?? '/root';
  if (bin === 'hermes') bin = join(ownerHome, '.local/bin/hermes');
  if (!(isAbsolute(bin) && /^\/(?:home|usr|opt)\/[a-zA-Z0-9_./-]+$/.test(bin))) throw new Error('Unsafe Hermes binary path');
  const execution = await ownerExecution(bin, { home }, overrides);
  if (!execution.ok) throw new Error(execution.reason);
  const sessionUid = execution.uid ?? process.getuid?.() ?? 0;
  return {
    command: execution.command,
    env: { HOME: ownerHome, XDG_RUNTIME_DIR: `/run/user/${sessionUid}`, DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${sessionUid}/bus`,
      PATH: `${ownerHome}/.local/bin:/usr/local/bin:/usr/bin:/bin`, ...execution.env, HERMES_HOME: home },
    ...(execution.uid === undefined ? {} : { uid: execution.uid }),
    ...(execution.gid === undefined ? {} : { gid: execution.gid }),
    ...(execution.cwd === undefined ? {} : { cwd: execution.cwd }),
  };
}

/**
 * Every read and write below a profile home goes through `ownerFs`: a root agent does it as the
 * account that controls the home, so a directory or file swapped for a link there reaches only
 * what that account could reach itself, and what the sync installs belongs to the account.
 */
const profileFiles = (home: string): Promise<OwnerFs> => ownerFs(home);

/** A directory the sync writes into must be a real directory, not a link placed where it is expected. */
async function assertDirectory(files: OwnerFs, path: string, label: string): Promise<void> {
  if ((await files.stat(path))?.type !== 'dir') throw new Error(`${label} is not a directory`);
}

const MAX_MARKER_BYTES = 64 * 1024;
/** A small JSON file the sync or Hermes keeps in the home; undefined when it is absent. A marker an earlier root agent left unreadable to the account is still read. */
async function readJson(files: OwnerFs, path: string, options: { follow?: boolean; maxBytes?: number } = {}): Promise<unknown> {
  const file = await files.readOptional(path, { maxBytes: options.maxBytes ?? MAX_MARKER_BYTES, rootOwnedFallback: true, ...(options.follow ? { follow: true } : {}) });
  return file ? JSON.parse(file.data.toString('utf8')) as unknown : undefined;
}

async function runAsOwner(bin: string, home: string, args: string[], timeoutMs = 30_000): Promise<string> {
  const run = await ownerCommand(bin, home);
  return new Promise((done, fail) => {
    const child = spawn(run.command, args, { env: { ...childEnvironment(), ...run.env }, stdio: ['ignore', 'pipe', 'pipe'],
      ...(run.uid === undefined ? {} : { uid: run.uid }), ...(run.gid === undefined ? {} : { gid: run.gid }),
      ...(run.cwd === undefined ? {} : { cwd: run.cwd }) });
    let output = ''; let error = '';
    const disarm = armChildTimeout(child, timeoutMs, () => {});
    child.stdout.on('data', (chunk: Buffer) => { output = (output + chunk.toString('utf8')).slice(-128_000); });
    child.stderr.on('data', (chunk: Buffer) => { error = (error + chunk.toString('utf8')).slice(-8_000); });
    child.on('error', err => { disarm(); fail(err); });
    child.on('close', code => { disarm(); if (code === 0) done(output); else fail(new Error(`Hermes ${args[0]} failed (${code}): ${error.slice(-500)}`)); });
  });
}

function runHermes(bin: string, home: string, args: string[], timeoutMs = 30_000): Promise<string> {
  return runAsOwner(bin, home, args, timeoutMs);
}

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const { controlApiFetch } = await import('./tls.js');
  const response = await controlApiFetch(new URL(path, api), { method, headers: { 'x-hermes-registry-token': token,
    ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Registry ${method} ${path} failed (${response.status})`);
  const parsed = await response.json() as { success: boolean; data: T };
  if (!parsed.success) throw new Error('Registry response was unsuccessful');
  return parsed.data;
}

function profileHome(value: string): string {
  let home = value;
  if (home.startsWith('~/')) {
    const owner = process.env['HERMES_USER'];
    if (!owner || !/^[a-z_][a-z0-9_-]*$/i.test(owner)) throw new Error('Relative Hermes home requires HERMES_USER');
    home = join('/home', owner, home.slice(2));
  }
  if (!isAbsolute(home) || !/^\/(?:home\/[a-z_][a-z0-9_-]*|root)\/\.hermes(?:\/|$)/i.test(home)
    || resolve(home) !== home) throw new Error('Unsafe Hermes profile home');
  return home;
}

export function safeInstallPath(value: string): boolean {
  return value.length <= 240 && value.split('/').every(safeSlug) && !value.startsWith('/');
}

const MAX_SKILL_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_TREE_BYTES = 16 * 1024 * 1024;

async function collect(files: OwnerFs, dir: string, installPath: string): Promise<SkillArtifact> {
  if (!safeInstallPath(installPath)) throw new Error('Unsafe skill install path');
  const wanted: string[] = [];
  let total = 0;
  for (const entry of await files.walk(dir, { maxDepth: 16, maxEntries: 4096 })) {
    const segments = entry.path.split('/');
    if (segments.some(segment => segment === '.magnus-registry.json' || segment.startsWith('.magnus-sync-'))) continue;
    if (segments.some(segment => !safeSlug(segment))) throw new Error('Unsafe local skill path');
    if (entry.type === 'link') throw new Error('Local skill contains a symlink');
    if (entry.type === 'dir') continue;
    if (entry.type !== 'file') throw new Error('Unsupported local skill file');
    if (entry.size > MAX_SKILL_FILE_BYTES) throw new Error('Local skill file exceeds limit');
    total += entry.size;
    wanted.push(entry.path);
  }
  if (!wanted.includes('SKILL.md') || wanted.length > 256 || total > MAX_SKILL_TREE_BYTES) throw new Error('Invalid local Hermes skill');
  // Read what the listing named and nothing else: a file replaced by a link after the listing is refused.
  const reads: OwnerFsOp[] = wanted.map(path => ({ op: 'read', path: join(dir, path), maxBytes: MAX_SKILL_FILE_BYTES }));
  const results = await files.batch(reads);
  const collected: FileEntry[] = wanted.map((path, index) => {
    const file = fileOf(results[index]!);
    return { path, contentBase64: file.data.toString('base64'), sha256: digest(file.data), mode: (file.mode & 0o111) ? 493 : 420 };
  });
  collected.sort((a, b) => a.path.localeCompare(b.path));
  return { format: 'magnus-hermes-skill-v1', installPath, files: collected };
}

export function verifyArtifact(value: unknown, expectedSha: string): SkillArtifact {
  if (!value || typeof value !== 'object') throw new Error('Missing artifact');
  const artifact = value as SkillArtifact;
  if (artifact.format !== 'magnus-hermes-skill-v1' || !safeInstallPath(artifact.installPath)
    || !Array.isArray(artifact.files) || artifact.files.length > 256)
    throw new Error('Invalid skill artifact');
  if (digest(JSON.stringify(artifact)) !== expectedSha) throw new Error('Registry artifact hash mismatch');
  const names = new Set<string>();
  let size = 0;
  for (const file of artifact.files) {
    if (typeof file.path !== 'string' || file.path.split('/').some(segment => !safeSlug(segment)) || names.has(file.path)
      || (file.mode !== 420 && file.mode !== 493)) throw new Error('Unsafe skill artifact path or mode');
    names.add(file.path);
    const bytes = Buffer.from(file.contentBase64, 'base64');
    if (bytes.toString('base64') !== file.contentBase64 || digest(bytes) !== file.sha256) throw new Error('Skill artifact file hash mismatch');
    size += bytes.length;
  }
  if (!names.has('SKILL.md') || size > 3 * 1024 * 1024) throw new Error('Incomplete skill artifact');
  return artifact;
}

async function report(component: Component, status: 'applied' | 'drifted' | 'failed' | 'busy' | 'unsupported', error?: string): Promise<void> {
  await request('/receipts', 'POST', { kind: component.kind, slug: component.slug, profileId: component.profileId,
    revision: component.revision, sha256: component.sha256, status, details: error ? { error: error.slice(0, 500) } : {} });
}

async function captureProfiles(): Promise<Set<string>> {
  const result = await request<{ hermesBin: string; profiles: Array<{ id: string; profileHome: string }> }>('/profiles');
  const captured = new Set<string>();
  const inventory: Array<{ profileId: string; kind: 'plugin' | 'mcp'; slug: string; pluginType: string | null; sourceKind: string; sourceUrl: string | null;
    commit: string | null; version: string | null; status: string }> = [];
  for (const profile of result.profiles) {
    const home = profileHome(profile.profileHome);
    const root = join(home, 'skills');
    const files = await profileFiles(home);
    if (!submitOnly) {
      try {
        const surface = parseToolSurface(await toolsSummary(result.hermesBin, home));
        await request('/tool-surface', 'POST', { profileId: profile.id, surface });
      } catch (error) { process.stderr.write(`Tool inventory failed: ${error instanceof Error ? error.message : String(error)}\n`); }
      try {
        const provenance = (await readJson(files, join(home, 'plugins', '.install-metadata.json'), { follow: true, maxBytes: 1024 * 1024 }).catch(() => undefined) ?? {}) as
          Record<string, { source?: string; revision?: string }>;
        // Which typed plugin directories hold which plugins, read once for the profile.
        const prefixes = ['memory', 'context', 'platforms', 'image_gen', 'video_gen'];
        const typedDirectories = prefixes.flatMap(prefix => [join(home, 'plugins', prefix), join(home, 'hermes-agent', 'plugins', prefix)]);
        const typedListings = await files.batch(typedDirectories.map(path => ({ op: 'list', path, optional: true })));
        const typed = new Map<string, Set<string>>();
        typedListings.forEach((listing, index) => {
          const prefix = prefixes[Math.floor(index / 2)]!;
          if (!listing.ok) return;
          const names = typed.get(prefix) ?? new Set<string>();
          for (const entry of listing['entries'] as Array<{ name: string }>) names.add(entry.name);
          typed.set(prefix, names);
        });
        const rows = JSON.parse(await runHermes(result.hermesBin, home, ['plugins', 'list', '--json'])) as Array<Record<string, unknown>>;
        const coreHead = (await runAsOwner('/usr/bin/git', home, ['-C', join(home, 'hermes-agent'), 'rev-parse', 'HEAD']).catch(() => '')).trim();
        for (const row of rows) {
          const slug = typeof row['name'] === 'string' ? row['name'] : '';
          if (!safeSlug(slug)) continue;
          const source = typeof row['source'] === 'string' ? row['source'] : 'unknown';
          const record = provenance[slug];
          const commit = record?.revision && /^[a-f0-9]{40}$/.test(record.revision) ? record.revision
            : source === 'bundled' && /^[a-f0-9]{40}$/.test(coreHead) ? coreHead : null;
          const candidateUrl = record?.source?.startsWith('https://') ? record.source
            : record?.source && /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(record.source) ? `https://github.com/${record.source}`
              : source === 'bundled' ? 'https://github.com/NousResearch/hermes-agent' : null;
          let sourceUrl: string | null = null;
          try { if (candidateUrl) { const parsed = new URL(candidateUrl); if (!parsed.username && !parsed.password && !parsed.search && !parsed.hash) sourceUrl = parsed.toString(); } }
          catch { /* unresolved or secret-bearing provenance stays local */ }
          let pluginType: string = 'general';
          for (const prefix of prefixes) {
            if (typed.get(prefix)?.has(slug)) {
              pluginType = prefix === 'memory' ? 'memory-provider' : prefix === 'context' ? 'context-engine'
                : prefix === 'platforms' ? 'transport' : 'provider'; break;
            }
          }
          inventory.push({ profileId: profile.id, kind: 'plugin', slug, pluginType, sourceKind: source === 'bundled' ? 'bundled' : commit && sourceUrl ? 'git' : source === 'user' ? 'local' : 'unknown',
            sourceUrl, commit, version: typeof row['version'] === 'string' ? row['version'].slice(0, 100) : null,
            status: typeof row['status'] === 'string' ? row['status'].slice(0, 100) : 'unknown' });
        }
      } catch (error) { process.stderr.write(`Plugin inventory failed: ${error instanceof Error ? error.message : String(error)}\n`); }
      try {
        const listed = await runHermes(result.hermesBin, home, ['mcp', 'list']);
        for (const line of listed.split('\n')) {
          const match = line.match(/^\s{2}([a-zA-Z0-9][a-zA-Z0-9._+-]*)\s{2,}.+?\s{2,}(?:all|\d+)\s{2,}(.+)$/);
          if (!match || !safeSlug(match[1]!)) continue;
          const slug = match[1]!;
          let status = match[2]!.trim().slice(0, 100);
          if (/enabled/i.test(status)) {
            try { await runHermes(result.hermesBin, home, ['mcp', 'test', slug], 20_000); status = 'healthy'; }
            catch { status = 'unhealthy'; }
          }
          inventory.push({ profileId: profile.id, kind: 'mcp', slug, pluginType: null, sourceKind: 'unknown', sourceUrl: null,
            commit: null, version: null, status });
        }
      } catch (error) { process.stderr.write(`MCP inventory failed: ${error instanceof Error ? error.message : String(error)}\n`); }
    }
    // Skill directories: the first directory on each branch that holds a SKILL.md, at most five levels down.
    const skillPaths: string[] = [];
    let level = [''];
    for (let depth = 0; depth <= 5 && level.length; depth++) {
      const listings = await files.batch(level.map(relative => ({ op: 'list', path: relative ? join(root, relative) : root, optional: true })));
      const next: string[] = [];
      listings.forEach((listing, index) => {
        if (!listing.ok) return;
        const relative = level[index]!;
        const entries = listing['entries'] as Array<{ name: string; type: string }>;
        if (relative && entries.some(entry => entry.name === 'SKILL.md' && entry.type === 'file')) { skillPaths.push(relative); return; }
        for (const entry of entries) {
          if (entry.type !== 'dir' || !safeSlug(entry.name) || entry.name.startsWith('.magnus-sync-')) continue;
          next.push(relative ? `${relative}/${entry.name}` : entry.name);
        }
      });
      level = next;
    }
    for (const installPath of skillPaths) {
      const skillDir = join(root, installPath);
      const name = installPath.split('/').at(-1)!;
      const slug = installPath.includes('/') ? `${name}-${digest(installPath).slice(0, 12)}` : name;
      try {
        const artifact = await collect(files, skillDir, installPath);
        let receipt: Receipt | null = null;
        try { receipt = (await readJson(files, join(skillDir, '.magnus-registry.json')) ?? null) as Receipt | null; } catch { /* unmanaged */ }
        if (receipt?.treeSha256 === digest(JSON.stringify(artifact))) continue;
        const frontmatter = Buffer.from(artifact.files.find(file => file.path === 'SKILL.md')!.contentBase64, 'base64').toString('utf8').split('---', 3)[1] ?? '';
        const tagLine = frontmatter.match(/^tags:\s*\[([^\]]*)\]/m)?.[1] ?? '';
        const tags = tagLine.split(',').map(tag => tag.trim().replace(/^['"]|['"]$/g, '')).filter(safeSlug);
        const response = await request<{ status: string; duplicate: boolean }>('/capture', 'POST', { slug, profileId: profile.id,
          artifact, baseRevision: receipt?.revision ?? 0, tags });
        if (response.status === 'published' && !response.duplicate) captured.add(`${profile.id}:${slug}`);
        else if (response.status !== 'published') process.stderr.write(`Capture held for ${slug}: ${response.status}\n`);
      } catch (error) {
        process.stderr.write(`Capture failed for ${slug}: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
  }
  if (!submitOnly && inventory.length) await request('/inventory', 'POST', { items: inventory.slice(0, 500) });
  return captured;
}

async function publishLocal(files: OwnerFs, component: Component, skillDir: string): Promise<boolean> {
  const existing = await files.stat(skillDir);
  if (!existing) return false;
  if (existing.type !== 'dir') throw new Error('Local skill is not a directory');
  const artifact = await collect(files, skillDir, component.installPath ?? component.slug);
  const treeSha256 = digest(JSON.stringify(artifact));
  let receipt: Receipt | null = null;
  try { receipt = (await readJson(files, join(skillDir, '.magnus-registry.json')) ?? null) as Receipt | null; } catch { /* unmanaged */ }
  if (receipt?.treeSha256 === treeSha256) return false;
  const captured = await request<{ status: string; duplicate: boolean; revision: number; sha256: string }>('/capture', 'POST', { slug: component.slug, profileId: component.profileId,
    artifact, baseRevision: receipt?.revision ?? 0, tags: [] });
  if (captured.status !== 'published') throw new Error(`Local skill capture retained as ${captured.status}`);
  if (captured.duplicate) {
    if (captured.revision !== component.revision || captured.sha256 !== component.sha256)
      throw new Error('Local skill matches a different registry revision; pin preserved');
    await files.write(join(skillDir, '.magnus-registry.json'), JSON.stringify({ revision: captured.revision,
      sha256: captured.sha256, treeSha256 } satisfies Receipt), { mode: 0o600 });
    return false;
  }
  return true;
}

async function applySkill(component: Component): Promise<void> {
  if (!safeSlug(component.slug)) throw new Error('Invalid skill slug');
  const home = profileHome(component.profileHome);
  const skillRoot = join(home, 'skills');
  const installPath = component.installPath ?? component.slug;
  if (!safeInstallPath(installPath)) throw new Error('Invalid skill install path');
  const destination = join(skillRoot, installPath);
  const files = await profileFiles(home);
  if ((await files.stat(home))?.type !== 'dir') throw new Error('Hermes profile home is not a directory');
  const rootInfo = await files.stat(skillRoot);
  if (rootInfo && rootInfo.type !== 'dir') throw new Error('Hermes skills root is not a directory');
  // Capture local changes before downloading a replacement. The new revision
  // will be selected on the next tick, preventing a same-tick lost edit.
  if (await publishLocal(files, component, destination)) { await report(component, 'drifted', 'Local edit captured; waiting for new manifest'); return; }
  let current: Receipt | null = null;
  try { current = (await readJson(files, join(destination, '.magnus-registry.json')) ?? null) as Receipt | null; } catch { /* first install */ }
  if (current?.revision === component.revision && current.sha256 === component.sha256) return;
  const response = await request<{ sha256: string; artifact: unknown }>(`/artifacts/skill/${component.slug}/${component.revision}`);
  if (response.sha256 !== component.sha256) throw new Error('Manifest and artifact hashes differ');
  const artifact = verifyArtifact(response.artifact, component.sha256);
  if (artifact.installPath !== installPath) throw new Error('Manifest and artifact install paths differ');
  const staging = join(skillRoot, `.magnus-sync-${component.slug}-${randomUUID()}`);
  const backup = join(skillRoot, `.magnus-sync-${component.slug}-${randomUUID()}-backup`);
  let backedUp = false;
  try {
    // Staged, and later swapped in, by the account itself: nothing here is created by root and handed over.
    const stage: OwnerFsOp[] = [
      { op: 'mkdir', path: skillRoot, recursive: true },
      { op: 'mkdir', path: staging, mode: 0o700, exclusive: true },
      ...artifact.files.map(file => writeOp(join(staging, file.path), Buffer.from(file.contentBase64, 'base64'), { mode: file.mode, parents: true, exclusive: true })),
      writeOp(join(staging, '.magnus-registry.json'), JSON.stringify({ revision: component.revision, sha256: component.sha256,
        treeSha256: digest(JSON.stringify(artifact)) } satisfies Receipt), { mode: 0o600, exclusive: true }),
      { op: 'mkdir', path: dirname(destination), recursive: true },
    ];
    assertBatch(stage, await files.batch(stage));
    if (await files.stat(destination)) { await files.rename(destination, backup); backedUp = true; }
    await files.rename(staging, destination);
    const instructions = Buffer.from(artifact.files.find(file => file.path === 'SKILL.md')!.contentBase64, 'base64').toString('utf8');
    const declaredName = instructions.match(/^name:\s*['"]?([^\n'"#]+)['"]?\s*$/m)?.[1]?.trim();
    if (!declaredName) throw new Error('Deployed skill has no declared name');
    const nativeList = await runHermes(component.hermesBin, home, ['skills', 'list'], 30_000);
    if (!nativeList.includes(declaredName)) throw new Error('Hermes did not load the deployed skill');
    await report(component, 'applied');
    if (backedUp) await files.remove(backup, { recursive: true });
  } catch (error) {
    if (backedUp) {
      await files.remove(destination, { recursive: true });
      await files.rename(backup, destination);
    }
    throw error;
  } finally { await files.remove(staging, { recursive: true }).catch(() => undefined); }
}

async function applyPlugin(component: Component): Promise<void> {
  const home = profileHome(component.profileHome);
  const response = await request<{ sha256: string; artifact: unknown }>(`/artifacts/plugin/${component.slug}/${component.revision}`);
  if (digest(JSON.stringify(response.artifact)) !== component.sha256 || response.sha256 !== component.sha256)
    throw new Error('Plugin artifact hash mismatch');
  const artifact = response.artifact as { format?: string; sourceUrl?: string; commit?: string };
  if (artifact.format !== 'magnus-hermes-plugin-v1' || !artifact.sourceUrl?.startsWith('https://')
    || !/^[a-f0-9]{40}$/.test(artifact.commit ?? '')) throw new Error('Invalid plugin release');
  const metadataPath = join(home, 'plugins', '.install-metadata.json');
  const markerPath = join(home, 'plugins', `.magnus-registry-${component.slug}.json`);
  const files = await profileFiles(home);
  const readMetadata = async (): Promise<unknown> => readJson(files, metadataPath, { follow: true, maxBytes: 1024 * 1024 });
  const writeMarker = (commit: string): Promise<void> => files.write(markerPath,
    JSON.stringify({ revision: component.revision, sha256: component.sha256, treeSha256: commit }), { mode: 0o600 });
  const metadata = (await readMetadata().catch(() => undefined) ?? {}) as Record<string, { revision?: string; source?: string; pinned?: boolean }>;
  const installed = metadata[component.slug];
  let marker: Receipt | null = null;
  try { marker = (await readJson(files, markerPath) ?? null) as Receipt | null; } catch { /* not Magnus-managed */ }
  const listedBefore = JSON.parse(await runHermes(component.hermesBin, home, ['plugins', 'list', '--json'])) as Array<{ name?: string; status?: string }>;
  const previouslyEnabled = listedBefore.some(row => row.name === component.slug && pluginEnabled(row.status));
  if (installed?.pinned && !marker) {
    await report(component, 'drifted', 'Hermes explicit plugin pin is retained until the operator enrolls it in Magnus'); return;
  }
  if (installed?.revision === artifact.commit) {
    await runHermes(component.hermesBin, home, ['plugins', 'doctor', component.slug, '--ci'], 2 * 60_000);
    if (!previouslyEnabled) { await report(component, 'drifted', 'Plugin is installed but not enabled'); return; }
    await writeMarker(artifact.commit!);
    await report(component, 'applied'); return;
  }
  if (installed && (!marker || marker.revision !== component.observedRevision)) {
    await report(component, 'drifted', 'Existing plugin pin is not owned by this registry target'); return;
  }
  // Native installer enforces full commit identity, scanning and per-plugin
  // grants. It cannot add new capabilities or dependencies noninteractively.
  try {
    await runHermes(component.hermesBin, home, ['plugins', 'install', artifact.sourceUrl!, '--force', '--ref', artifact.commit!], 10 * 60_000);
    const updated = (await readMetadata() ?? {}) as Record<string, { revision?: string; source?: string }>;
    if (updated[component.slug]?.revision !== artifact.commit) throw new Error('Native plugin install did not record the exact commit');
    await runHermes(component.hermesBin, home, ['plugins', 'doctor', component.slug, '--ci'], 2 * 60_000);
    if (previouslyEnabled) {
      const listedAfter = JSON.parse(await runHermes(component.hermesBin, home, ['plugins', 'list', '--json'])) as Array<{ name?: string; status?: string }>;
      if (!listedAfter.some(row => row.name === component.slug && pluginEnabled(row.status)))
        throw new Error('Previously enabled plugin is no longer enabled');
    }
    await writeMarker(artifact.commit!);
    await report(component, 'applied');
  } catch (error) {
    if (installed?.revision && installed.source && /^[a-f0-9]{40}$/.test(installed.revision)) {
      await runHermes(component.hermesBin, home, ['plugins', 'install', installed.source, '--force', '--ref', installed.revision], 10 * 60_000);
    }
    throw error;
  }
}

async function applyMcp(component: Component): Promise<void> {
  const home = profileHome(component.profileHome);
  if (!safeSlug(component.slug)) throw new Error('Invalid MCP backend slug');
  const response = await request<{ sha256: string; artifact: unknown }>(`/artifacts/mcp/${component.slug}/${component.revision}`);
  if (response.sha256 !== component.sha256 || digest(JSON.stringify(response.artifact)) !== component.sha256)
    throw new Error('MCP release artifact hash mismatch');
  const artifact = response.artifact as { format?: string; ownerHost?: string; adapter?: string; rollbackAdapter?: string;
    serviceUnit?: string; healthProbe?: string; files?: FileEntry[] };
  if (artifact.format !== 'magnus-hermes-mcp-v1' || artifact.ownerHost?.toLowerCase() !== hostname
    || artifact.adapter !== 'systemd-user-tree-v1' || artifact.rollbackAdapter !== 'symlink-restore-v1'
    || !/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*\.service$/.test(artifact.serviceUnit ?? '')
    || !Array.isArray(artifact.files) || !artifact.files.length) throw new Error('Unsupported MCP release contract');
  const probe = new URL(artifact.healthProbe ?? '');
  if (!['127.0.0.1', 'localhost', ...(hostFqdn.includes('.') ? [hostFqdn] : [])].includes(probe.hostname)
    || !['http:', 'https:'].includes(probe.protocol) || (probe.protocol === 'http:' && probe.hostname !== '127.0.0.1')
    || probe.username || probe.password) throw new Error('MCP health probe is outside owning host');
  const unit = artifact.serviceUnit!;
  const root = join(home, 'magnus-mcp', component.slug);
  const current = join(root, 'current');
  const unitDefinition = await runAsOwner('/usr/bin/systemctl', home, ['--user', 'cat', unit]);
  if (!unitDefinition.split('\n').some(line => /^\s*(?:ExecStart|WorkingDirectory)=/.test(line) && line.includes(current)))
    throw new Error('MCP systemd unit does not execute from the managed release path');
  const service = await runAsOwner('/usr/bin/systemctl', home, ['--user', 'is-active', unit]).catch(() => 'inactive');
  if (service.trim() !== 'active') { await report(component, 'drifted', 'MCP service was inactive; no restart or activation attempted'); return; }
  const releases = join(root, 'revisions');
  const files = await profileFiles(home);
  let previous: string;
  try {
    if ((await files.stat(current))?.type !== 'link') throw new Error('Current MCP release is not a managed symlink');
    previous = await files.readlink(current);
    if (!/^revisions\/[a-zA-Z0-9._-]+$/.test(previous)) throw new Error('Current MCP release points outside managed revisions');
  } catch (error) { throw new Error(`MCP backend has no safe rollback release: ${error instanceof Error ? error.message : String(error)}`); }
  const name = `${component.revision}-${component.sha256.slice(0, 16)}`;
  const revisionDir = join(releases, name);
  const marker = join(revisionDir, '.magnus-mcp.json');
  const staged = await readJson(files, marker) as { sha256?: unknown } | undefined;
  const alreadyStaged = staged?.sha256 === component.sha256;
  if (alreadyStaged) {
    if (artifact.files.some(file => file.path.split('/').some(segment => !safeSlug(segment)))) throw new Error('Unsafe staged MCP path');
    const digests = await files.batch(artifact.files.map(file => ({ op: 'digest', path: join(revisionDir, file.path), optional: true })));
    if (digests.some((result, index) => !result.ok || result['sha256'] !== artifact.files![index]!.sha256))
      throw new Error('Staged MCP release differs from its immutable artifact');
  }
  if (!alreadyStaged) {
    if (await files.stat(revisionDir)) throw new Error('MCP release directory exists with different content');
    await files.mkdir(releases, { recursive: true });
    for (const [path, label] of [[join(home, 'magnus-mcp'), 'MCP root'], [root, 'MCP backend directory'], [releases, 'MCP releases directory']] as const)
      await assertDirectory(files, path, label);
    const staging = join(releases, `.staging-${randomUUID()}`);
    try {
      let total = 0;
      const stage: OwnerFsOp[] = [{ op: 'mkdir', path: staging, mode: 0o700, exclusive: true }];
      for (const file of artifact.files) {
        if (file.path.split('/').some(segment => !safeSlug(segment)) || (file.mode !== 420 && file.mode !== 493))
          throw new Error('Unsafe MCP release file path');
        const bytes = Buffer.from(file.contentBase64, 'base64');
        if (bytes.toString('base64') !== file.contentBase64 || digest(bytes) !== file.sha256) throw new Error('MCP release file hash mismatch');
        total += bytes.length;
        if (total > 3 * 1024 * 1024) throw new Error('MCP release exceeds admission size');
        stage.push(writeOp(join(staging, file.path), bytes, { mode: file.mode, parents: true, exclusive: true }));
      }
      stage.push(writeOp(join(staging, '.magnus-mcp.json'), JSON.stringify({ sha256: component.sha256, revision: component.revision }), { mode: 0o600, exclusive: true }));
      stage.push({ op: 'rename', from: staging, to: revisionDir, noReplace: true });
      assertBatch(stage, await files.batch(stage));
    } finally { await files.remove(staging, { recursive: true }).catch(() => undefined); }
  }
  const next = `revisions/${name}`;
  if (previous === next) {
    const check = await fetch(probe, { signal: AbortSignal.timeout(5_000) }).catch(() => null);
    if (!check?.ok) throw new Error('Installed MCP backend failed its enrolled health probe');
    await report(component, 'applied'); return;
  }
  // The link is replaced atomically, by the account that owns it.
  await files.symlink(current, next);
  try {
    await runAsOwner('/usr/bin/systemctl', home, ['--user', 'restart', unit], 2 * 60_000);
    let healthy = false;
    for (let attempt = 0; attempt < 6; attempt++) {
      const check = await fetch(probe, { signal: AbortSignal.timeout(5_000) }).catch(() => null);
      if (check?.ok) { healthy = true; break; }
      await new Promise(done => setTimeout(done, 2_000));
    }
    if (!healthy) throw new Error('MCP backend failed its enrolled health probe');
    await report(component, 'applied');
  } catch (error) {
    await files.symlink(current, previous);
    await runAsOwner('/usr/bin/systemctl', home, ['--user', 'restart', unit], 2 * 60_000);
    throw error;
  }
}

type CoreSlot = { allowed: boolean; status: string; commit: string; bootstrapScriptSha256: string; hermesHome: string; hermesBin: string };
type CoreEvidence = { beforeVersion?: string; afterVersion?: string; beforeGatewayActive?: boolean; afterGatewayActive?: boolean;
  backupSha256?: string; nativeReceiptSha256?: string; toolCheck?: boolean; pluginCheck?: boolean; error?: string };

async function toolsSummary(bin: string, home: string): Promise<string> {
  // Hermes renders this command through a TTY even when --summary is used.
  if (!(isAbsolute(bin) && /^\/(?:home|usr|opt)\/[a-zA-Z0-9_./-]+$/.test(bin)))
    throw new Error('Unsafe Hermes binary path for tool inventory');
  const output = await runAsOwner('/usr/bin/script', home, ['-q', '-e', '-c', `${bin} tools --summary`, '/dev/null']);
  const clean = output.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\r/g, '');
  if (!clean.includes('Tool Summary') || !clean.includes('✓')) throw new Error('Hermes tool inventory was unavailable');
  return clean;
}

export function parseToolSurface(summary: string): Array<{ platform: string; enabled: string[] }> {
  const surfaces: Array<{ platform: string; enabled: string[] }> = [];
  for (const line of summary.split('\n')) {
    const heading = line.match(/^  (.+?)\s+\(\d+\/\d+\)/);
    if (heading) {
      surfaces.push({ platform: heading[1]!.replace(/^[^A-Za-z0-9]+/u, '').trim().toLowerCase(), enabled: [] });
      continue;
    }
    const tool = line.trim().match(/^✓\s+(.+)$/);
    if (tool && surfaces.length) surfaces[surfaces.length - 1]!.enabled.push(tool[1]!.trim());
  }
  if (!surfaces.length || surfaces.every(surface => !surface.enabled.length)) throw new Error('Hermes tool summary has no enabled tools');
  return surfaces;
}

async function coreUpdate(): Promise<void> {
  const slot = await request<CoreSlot>('/core/slot', 'POST', {});
  if (!slot.allowed) return;
  const evidence: CoreEvidence = {};
  try {
    const home = profileHome(slot.hermesHome);
    const bin = slot.hermesBin;
    if (!/^[a-f0-9]{40}$/.test(slot.commit) || !/^[a-f0-9]{64}$/.test(slot.bootstrapScriptSha256))
      throw new Error('Invalid core release identity');
    const checkout = join(home, 'hermes-agent');
    const files = await profileFiles(home);
    // Hermes writes its receipts as the account; a link it keeps to the latest one is followed as the account.
    const nativeReceipt = async (): Promise<Buffer> => (await files.read(join(home, 'logs/update_receipts/latest.json'), { follow: true, maxBytes: 4 * 1024 * 1024 })).data;
    const current = (await runAsOwner('/usr/bin/git', home, ['-C', checkout, 'rev-parse', 'HEAD'])).trim();
    evidence.beforeVersion = (await runHermes(bin, home, ['--version'])).trim().slice(0, 100);
    const gatewayBefore = await runHermes(bin, home, ['gateway', 'status']);
    evidence.beforeGatewayActive = parseGatewayStatusText(gatewayBefore) === 'running';
    const pluginsBefore = await runHermes(bin, home, ['plugins', 'list', '--json']);
    const toolsBefore = await toolsSummary(bin, home);
    if (current === slot.commit) {
      // A prior tick may have completed the update before its receipt reached Magnus.
      const receiptBytes = await nativeReceipt();
      const receipt = JSON.parse(receiptBytes.toString('utf8')) as { outcome?: string; post_update?: { sha?: string } };
      if (receipt.outcome !== 'success' || receipt.post_update?.sha !== slot.commit)
        throw new Error('Installed core has no matching native update receipt');
      evidence.nativeReceiptSha256 = digest(receiptBytes);
    } else {
      const help = await runHermes(bin, home, ['update', '--help']);
      if (!help.includes('--plan')) throw new Error('Hermes updater lacks the read-only fleet plan');
      await runHermes(bin, home, ['update', '--plan'], 2 * 60_000);
      const backupDir = join(home, 'backups');
      await files.mkdir(backupDir, { recursive: true });
      const backup = join(backupDir, `magnus-pre-core-${slot.commit}.zip`);
      await runHermes(bin, home, ['backup', '-o', backup], 30 * 60_000);
      evidence.backupSha256 = await files.digest(backup);
      if (!help.includes('--channel')) {
        // Older source installs predate stable channels. Bootstrap the exact
        // published commit after the full backup, then use its native updater.
        const scriptUrl = `https://raw.githubusercontent.com/NousResearch/hermes-agent/${slot.commit}/scripts/install.sh`;
        const response = await fetch(scriptUrl, { signal: AbortSignal.timeout(30_000) });
        if (!response.ok) throw new Error('Pinned Hermes bootstrap download failed');
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > 200_000 || digest(bytes) !== slot.bootstrapScriptSha256)
          throw new Error('Hermes bootstrap digest mismatch');
        const tempDir = await mkdtemp(join(tmpdir(), 'magnus-hermes-bootstrap-'));
        try {
          const script = join(tempDir, 'install.sh');
          await writeFile(script, bytes, { mode: 0o600 });
          await chmod(script, 0o644);
          const owner = await homeOwner(home);
          if (owner) {
            // The script first, while its directory is still root's alone: once the directory is the
            // account's, a name inside it can be replaced, and nothing in it is touched by path again.
            await lchown(script, owner.uid, owner.gid);
            await lchown(tempDir, owner.uid, owner.gid);
          }
          await runAsOwner('/usr/bin/bash', home, [script, '--commit', slot.commit, '--non-interactive', '--skip-setup', '--hermes-home', home,
            '--dir', checkout], 90 * 60_000);
        } finally { await removeTree(tempDir); }
      }
      const updatedHelp = await runHermes(bin, home, ['update', '--help']);
      if (!updatedHelp.includes('--channel') || !updatedHelp.includes('--backup'))
        throw new Error('Updated Hermes lacks stable-channel backup support');
      await runHermes(bin, home, ['update', '--channel', 'stable', '--plan'], 2 * 60_000);
      await runHermes(bin, home, ['update', '--channel', 'stable', '--backup', '--yes'], 110 * 60_000);
      const head = (await runAsOwner('/usr/bin/git', home, ['-C', checkout, 'rev-parse', 'HEAD'])).trim();
      if (head !== slot.commit) throw new Error('Stable channel moved beyond the admitted rollout commit');
      const receiptBytes = await nativeReceipt();
      const receipt = JSON.parse(receiptBytes.toString('utf8')) as { outcome?: string; post_update?: { sha?: string }; fleet?: Array<{ state?: string }> };
      if (receipt.outcome !== 'success' || receipt.post_update?.sha !== slot.commit
        || receipt.fleet?.some(row => row.state !== 'current')) throw new Error('Native update receipt or gateway fleet check failed');
      evidence.nativeReceiptSha256 = digest(receiptBytes);
    }
    evidence.afterVersion = (await runHermes(bin, home, ['--version'])).trim().slice(0, 100);
    const gatewayAfter = await runHermes(bin, home, ['gateway', 'status']);
    evidence.afterGatewayActive = parseGatewayStatusText(gatewayAfter) === 'running';
    const pluginsAfter = await runHermes(bin, home, ['plugins', 'list', '--json']);
    const before = JSON.parse(pluginsBefore) as Array<{ name?: string; status?: string }>;
    const after = JSON.parse(pluginsAfter) as Array<{ name?: string; status?: string }>;
    const enabled = before.filter(row => pluginEnabled(row.status)).map(row => row.name);
    evidence.pluginCheck = enabled.every(name => after.some(row => row.name === name && pluginEnabled(row.status)));
    const toolsAfter = await toolsSummary(bin, home);
    const enabledTools = toolsBefore.split('\n').map(row => row.trim()).filter(row => row.startsWith('✓'));
    evidence.toolCheck = enabledTools.length > 0 && enabledTools.every(row => toolsAfter.includes(row));
    if (evidence.afterGatewayActive && !evidence.beforeGatewayActive) throw new Error('Updater started an inactive gateway');
    if (!evidence.pluginCheck || !evidence.toolCheck) throw new Error('Previously enabled plugin or tool surface changed');
    await request('/core/receipts', 'POST', { commit: slot.commit, status: 'applied', evidence });
  } catch (error) {
    evidence.error = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    await request('/core/receipts', 'POST', { commit: slot.commit, status: 'failed', evidence });
    throw new Error(`Core update failed: ${evidence.error}`);
  }
}

async function applyToolsetPolicies(): Promise<void> {
  type Policy = { id: string; profileHome: string; hermesBin: string; toolset: string; enabled: boolean; platforms: string[];
    approvalMode: string; perToolHooks: unknown; allowList: unknown; denyList: unknown };
  const { policies } = await request<{ policies: Policy[] }>('/policy');
  for (const policy of policies) {
    let status: 'applied' | 'failed' | 'unsupported' = 'applied';
    let error = '';
    try {
      const home = profileHome(policy.profileHome);
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._:+-]*$/.test(policy.toolset) || policy.toolset.includes('..'))
        throw new Error('Unsafe toolset name');
      if (policy.approvalMode !== 'auto' || !Array.isArray(policy.perToolHooks) || policy.perToolHooks.length
        || !Array.isArray(policy.allowList) || policy.allowList.length || !Array.isArray(policy.denyList) || policy.denyList.length) {
        status = 'unsupported'; error = 'Native CLI cannot reconcile this approval, hook, or list policy noninteractively';
      } else {
        for (const platform of policy.platforms) {
          if (!safeSlug(platform)) throw new Error('Unsafe tool platform');
          if (policy.toolset.includes(':')) {
            if (!/^[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$/.test(policy.toolset)) throw new Error('Unsafe MCP tool identity');
            const [server, tool] = policy.toolset.split(':');
            const listed = await runHermes(policy.hermesBin, home, ['tools', 'list', '--platform', platform]);
            if (!listed.includes(`${server}  `)) throw new Error('MCP server is not configured on this profile');
            let included: unknown = null;
            try { included = JSON.parse(await runHermes(policy.hermesBin, home, ['config', 'get', `mcp_servers.${server}.tools.include`, '--json'])); }
            catch { /* absent include filter */ }
            if (Array.isArray(included)) throw new Error('MCP include-only policy needs interactive reconciliation');
            await runHermes(policy.hermesBin, home, ['tools', policy.enabled ? 'enable' : 'disable', policy.toolset, '--platform', platform]);
            let excluded: unknown = null;
            try { excluded = JSON.parse(await runHermes(policy.hermesBin, home, ['config', 'get', `mcp_servers.${server}.tools.exclude`, '--json'])); }
            catch { /* absent exclude filter means all tools are enabled */ }
            if ((Array.isArray(excluded) && excluded.includes(tool)) === policy.enabled)
              throw new Error('Hermes MCP tool policy did not take effect');
            continue;
          }
          const args = ['tools', 'list', '--platform', platform];
          const before = await runHermes(policy.hermesBin, home, args);
          const row = before.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').split('\n')
            .find(line => new RegExp(`^\\s*[✓✗]\\s+(?:enabled|disabled)\\s+${policy.toolset.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s`).test(line));
          if (!row) throw new Error('Hermes did not list the assigned toolset or MCP tool');
          if (row.includes(policy.enabled ? '✗ disabled' : '✓ enabled'))
            await runHermes(policy.hermesBin, home, ['tools', policy.enabled ? 'enable' : 'disable', policy.toolset, '--platform', platform]);
          const after = await runHermes(policy.hermesBin, home, args);
          const expected = policy.enabled ? '✓ enabled' : '✗ disabled';
          if (!after.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').split('\n').some(line => line.includes(expected) && line.includes(`  ${policy.toolset}  `)))
            throw new Error('Hermes tool policy did not take effect');
        }
      }
    } catch (failure) { status = 'failed'; error = failure instanceof Error ? failure.message : String(failure); }
    await request('/policy/receipts', 'POST', { id: policy.id, status, ...(error ? { error: error.slice(0, 500) } : {}) });
  }
}

async function main(): Promise<void> {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) throw new Error('HERMES_REGISTRY_TOKEN is required');
  if (!submitOnly && !pullEnabled) throw new Error('Registry pulls are disabled; set MAGNUS_HERMES_SYNC_PULL=true or use --submit-only');
  // In the unit's own runtime directory when systemd provides one (deploy/magnus-hermes-sync.service); /run for an older unit.
  const runtimeDirectory = process.env['RUNTIME_DIRECTORY']?.split(':')[0];
  const backoffPath = runtimeDirectory && isAbsolute(runtimeDirectory) ? join(runtimeDirectory, 'backoff.json') : '/run/magnus-hermes-sync-backoff.json';
  let previous: { failures: number; nextAt: number } = { failures: 0, nextAt: 0 };
  try { previous = JSON.parse(await readFile(backoffPath, 'utf8')) as typeof previous; } catch { /* first run */ }
  if (Number.isFinite(previous.nextAt) && previous.nextAt > Date.now()) return;
  try {
    const captured = await captureProfiles();
    if (submitOnly) return; // Submit-only hosts never request desired state or artifacts.
    const manifest = await request<{ components: Component[] }>('/manifest');
    for (const component of manifest.components) {
      try {
        if (captured.has(`${component.profileId}:${component.slug}`)) { await report(component, 'drifted', 'Local edit captured; waiting for new manifest'); continue; }
        if (component.kind === 'skill') await applySkill(component);
        else if (component.kind === 'plugin') await applyPlugin(component);
        else await applyMcp(component);
      } catch (error) {
        await report(component, 'failed', error instanceof Error ? error.message : 'Unknown failure');
      }
    }
    await coreUpdate();
    await applyToolsetPolicies();
    await rm(backoffPath, { force: true });
  } catch (error) {
    const failures = Math.min(6, (Number.isInteger(previous.failures) ? previous.failures : 0) + 1);
    await writeFile(backoffPath, JSON.stringify({ failures, nextAt: Date.now() + 5 * 60_000 * 2 ** (failures - 1) }), { mode: 0o600 });
    throw error;
  }
}

if (invokedAsService)
  main().catch(error => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
