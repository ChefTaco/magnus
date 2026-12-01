import { afterEach, describe, expect, it } from 'vitest';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compiledReviewedExtensions, reviewedLucent } from './ardent-extensions.js';
import {
  REVIEWED_EXTENSIONS_ACTIVE, REVIEWED_EXTENSIONS_FILE, REVIEWED_EXTENSIONS_SIGNATURE, installReviewedExtensions, loadReviewedExtensions, publisherKeyFingerprint,
  publisherKeys, reviewedExtensionsDirectory, runReviewedExtensionsCli, verifyReviewedExtensionList, type PublisherKey,
} from './reviewed-extensions.js';

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

const uid = process.getuid!();
const publisher = generateKeyPairSync('ed25519'), other = generateKeyPairSync('ed25519');
const keys: PublisherKey[] = [{ key: publisher.publicKey, fingerprint: publisherKeyFingerprint(publisher.publicKey) }];
const signedLucent = { name: '@hivemagnus/lucent', version: '0.3.0', core: '3.8.3', integrity: `sha512-${'Q'.repeat(86)}==`, packageTreeSha256: 'f'.repeat(64) };
const list = (fields: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({ schema: 1, version: 3, issued: '2026-12-01T00:00:00Z', entries: [signedLucent], ...fields }) + '\n');
const signature = (bytes: Buffer, key: KeyObject = publisher.privateKey) => sign(null, bytes, key);

/** The installed layout, written by hand so that invalid lists can be placed: `active` -> one generation directory. */
async function installed(bytes = list(), sig: Buffer | null = signature(bytes)) {
  const root = await mkdtemp(join(tmpdir(), 'reviewed-extensions-')); dirs.push(root);
  const directory = join(root, 'reviewed-extensions'), generation = join(directory, `list-1-${'0'.repeat(16)}`);
  for (const path of [directory, generation]) { await mkdir(path); await chmod(path, 0o755); }
  await writeFile(join(generation, REVIEWED_EXTENSIONS_FILE), bytes); await chmod(join(generation, REVIEWED_EXTENSIONS_FILE), 0o644);
  if (sig) { await writeFile(join(generation, REVIEWED_EXTENSIONS_SIGNATURE), sig); await chmod(join(generation, REVIEWED_EXTENSIONS_SIGNATURE), 0o644); }
  await symlink(`list-1-${'0'.repeat(16)}`, join(directory, REVIEWED_EXTENSIONS_ACTIVE));
  return { root, directory, generation, load: () => loadReviewedExtensions({ directory, ownerUid: uid, keys }) };
}

describe('signed reviewed-extension list', () => {
  it('pins the Hive suite publisher key and defaults to the agent install directory', () => {
    const [pinned] = publisherKeys();
    expect(pinned!.key.asymmetricKeyType).toBe('ed25519');
    expect(pinned!.fingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(reviewedExtensionsDirectory({})).toBe('/opt/magnus-agent/reviewed-extensions');
    expect(reviewedExtensionsDirectory({ AGENT_INSTALL_DIR: '/opt/example-agent' })).toBe('/opt/example-agent/reviewed-extensions');
  });

  it('adds the verified entries to the compiled pins and reports the list', async () => {
    const status = await (await installed()).load();
    expect(status.signed).toMatchObject({ state: 'verified', version: 3, issued: '2026-12-01T00:00:00Z', keyFingerprint: keys[0]!.fingerprint, added: 1, problem: null });
    expect(status.effective).toContainEqual({ ...signedLucent, source: 'signed' });
    for (const pin of compiledReviewedExtensions) expect(status.effective).toContainEqual(pin);
    expect(status.effective).toHaveLength(compiledReviewedExtensions.length + 1);
  });

  it('reports no list as absent and keeps only the compiled pins', async () => {
    const status = await loadReviewedExtensions({ directory: join(tmpdir(), 'reviewed-extensions-missing', 'none'), ownerUid: uid, keys });
    expect(status.signed.state).toBe('absent');
    expect(status.effective).toHaveLength(compiledReviewedExtensions.length);
  });

  it('ignores a tampered, foreign-key, unsigned or unknown-extension list entirely', async () => {
    const tampered = list(); const sig = signature(tampered); tampered[tampered.length - 2] ^= 1;
    const cases: Array<[Buffer, Buffer | 'sign' | null, RegExp]> = [
      [tampered, sig, /does not verify/],
      [list(), signature(list(), other.privateKey), /does not verify/],
      [list(), null, /incomplete/],
      [list({ entries: [{ ...signedLucent, name: '@example/other' }] }),'sign', /does not accept/],
      [list({ schema: 2 }),'sign', /schema 1/],
      [list({ entries: [signedLucent, signedLucent] }),'sign', /repeats/],
      [list({ entries: Array.from({ length: 65 }, (_, index) => ({ ...signedLucent, version: `0.3.${index}` })) }),'sign', /schema 1/],
      // A signed list can never change a compiled pin's digests.
      [list({ entries: [{ ...signedLucent, version: reviewedLucent.version }] }),'sign', /differ from the compiled pin/],
    ];
    for (const [bytes, given, problem] of cases) {
      const status = await (await installed(bytes, given === 'sign' ? signature(bytes) : given)).load();
      expect(status.signed.state, problem.source).toBe('refused');
      expect(status.signed.problem).toMatch(problem);
      expect(status.effective).toEqual(expect.arrayContaining([...compiledReviewedExtensions]));
      expect(status.effective).toHaveLength(compiledReviewedExtensions.length);
    }
  });

  it('refuses wrong modes, ownership and symbolic links', async () => {
    const fixture = await installed();
    await chmod(join(fixture.generation, REVIEWED_EXTENSIONS_FILE), 0o664);
    expect((await fixture.load()).signed.problem).toMatch(/mode 664/);
    await chmod(join(fixture.generation, REVIEWED_EXTENSIONS_FILE), 0o644);
    for (const path of [fixture.directory, fixture.generation]) {
      await chmod(path, 0o775);
      expect((await fixture.load()).signed.problem).toMatch(/mode 775/);
      await chmod(path, 0o755);
    }
    expect((await fixture.load()).signed.state).toBe('verified');
    // The link may only name a generation that is a direct child.
    const link = join(fixture.directory, REVIEWED_EXTENSIONS_ACTIVE);
    for (const target of [fixture.generation, '../elsewhere', `list-1-${'0'.repeat(16)}/../..`]) {
      await rm(link); await symlink(target, link);
      expect((await fixture.load()).signed.problem).toMatch(/does not name a list generation/);
    }
    // A generation that is itself a symbolic link is refused.
    await rm(link); await symlink(`list-2-${'1'.repeat(16)}`, link);
    await symlink(fixture.generation, join(fixture.directory, `list-2-${'1'.repeat(16)}`));
    expect((await fixture.load()).signed.problem).toMatch(/not a plain directory/);
    await rm(link); await symlink(`list-1-${'0'.repeat(16)}`, link);
    expect((await fixture.load()).signed.state).toBe('verified');
    expect((await loadReviewedExtensions({ directory: fixture.directory, ownerUid: uid + 1, keys })).signed.problem).toMatch(/not owned/);
    const aliased = join(fixture.root, 'aliased');
    await symlink(fixture.directory, aliased);
    expect((await loadReviewedExtensions({ directory: aliased, ownerUid: uid, keys })).signed.problem).toMatch(/not a plain directory/);
    const signatureFile = join(fixture.generation, REVIEWED_EXTENSIONS_SIGNATURE), moved = join(fixture.root, 'list.sig');
    await writeFile(moved, await readFile(signatureFile)); await rm(signatureFile); await symlink(moved, signatureFile);
    expect((await fixture.load()).signed.problem).toMatch(/symbolic link/);
  });

  it('verifies before installing, replaces atomically and refuses a rollback without the flag', async () => {
    const root = await mkdtemp(join(tmpdir(), 'reviewed-extensions-install-')); dirs.push(root);
    const directory = join(root, 'reviewed-extensions'), options = { directory, ownerUid: uid, keys };
    const bad = list(); await expect(installReviewedExtensions(bad, signature(bad, other.privateKey), options)).rejects.toThrow(/does not verify/);
    await expect(stat(directory)).rejects.toThrow();

    const v3 = list();
    expect(await installReviewedExtensions(v3, signature(v3), options)).toMatchObject({ changed: true, version: 3, previousVersion: null, added: 1 });
    expect((await stat(directory)).mode & 0o7777).toBe(0o755);
    const active = await readlink(join(directory, REVIEWED_EXTENSIONS_ACTIVE));
    expect(active).toMatch(/^list-3-[a-f0-9]{16}$/);
    expect((await stat(join(directory, active))).mode & 0o7777).toBe(0o755);
    for (const name of [REVIEWED_EXTENSIONS_FILE, REVIEWED_EXTENSIONS_SIGNATURE]) expect((await stat(join(directory, active, name))).mode & 0o7777).toBe(0o644);
    expect(await readFile(join(directory, active, REVIEWED_EXTENSIONS_FILE))).toEqual(v3);
    expect(await installReviewedExtensions(v3, signature(v3), options)).toMatchObject({ changed: false, version: 3 });

    const v2 = list({ version: 2, entries: [] });
    await expect(installReviewedExtensions(v2, signature(v2), options)).rejects.toThrow(/lower than the installed version 3.*--allow-rollback/);
    const sameVersion = list({ issued: '2026-12-02T00:00:00Z' });
    await expect(installReviewedExtensions(sameVersion, signature(sameVersion), options)).rejects.toThrow(/already installed with different content/);
    expect((await loadReviewedExtensions(options)).signed.version).toBe(3);
    expect(await installReviewedExtensions(v2, signature(v2), { ...options, allowRollback: true })).toMatchObject({ changed: true, version: 2, previousVersion: 3, added: 0 });
    const v4 = list({ version: 4 });
    expect(await installReviewedExtensions(v4, signature(v4), options)).toMatchObject({ changed: true, version: 4, previousVersion: 2 });
    expect((await loadReviewedExtensions(options)).effective).toContainEqual({ ...signedLucent, source: 'signed' });
    // Only the active and the previous generation are kept; no temporary entries remain.
    const left = (await readdir(directory)).sort();
    expect(left).toHaveLength(3);
    expect(left[0]).toBe(REVIEWED_EXTENSIONS_ACTIVE);
    expect(left[1]).toMatch(/^list-2-/);
    expect(left[2]).toMatch(/^list-4-/);
  });

  it('never shows readers no list or a mixed pair while lists are replaced', async () => {
    const root = await mkdtemp(join(tmpdir(), 'reviewed-extensions-race-')); dirs.push(root);
    const directory = join(root, 'reviewed-extensions'), options = { directory, ownerUid: uid, keys };
    const first = list({ version: 1 });
    await installReviewedExtensions(first, signature(first), options);
    let done = false; const seen: string[] = [];
    const reader = async () => {
      while (!done) {
        const status = await loadReviewedExtensions(options);
        seen.push(status.signed.state === 'verified' ? `v${status.signed.version}` : `${status.signed.state}: ${status.signed.problem}`);
      }
    };
    const writer = async () => {
      for (let version = 2; version <= 40; version++) {
        const bytes = list({ version, issued: `2026-12-01T00:00:${String(version % 60).padStart(2, '0')}Z` });
        await installReviewedExtensions(bytes, signature(bytes), options);
      }
      done = true;
    };
    await Promise.all([writer(), reader(), reader(), reader()]);
    expect(seen.length).toBeGreaterThan(39);
    expect(seen.filter(item => !item.startsWith('v'))).toEqual([]);
    expect((await loadReviewedExtensions(options)).signed.version).toBe(40);
  });

  it('leaves the previous list active when an install is interrupted at any step, and a retry succeeds', async () => {
    const steps = ['directory', 'generation', `write ${REVIEWED_EXTENSIONS_FILE}`, `write ${REVIEWED_EXTENSIONS_SIGNATURE}`, 'publish generation', 'link', 'switch'];
    for (const interrupted of steps) {
      const root = await mkdtemp(join(tmpdir(), 'reviewed-extensions-crash-')); dirs.push(root);
      const directory = join(root, 'reviewed-extensions'), options = { directory, ownerUid: uid, keys };
      const v3 = list(), v4 = list({ version: 4 });
      await installReviewedExtensions(v3, signature(v3), options);
      const crash = (name: string) => { if (name === interrupted) throw new Error(`interrupted before ${name}`); };
      await expect(installReviewedExtensions(v4, signature(v4), { ...options, step: crash })).rejects.toThrow(`interrupted before ${interrupted}`);
      expect((await loadReviewedExtensions(options)).signed, interrupted).toMatchObject({ state: 'verified', version: 3 });
      expect(await installReviewedExtensions(v4, signature(v4), options)).toMatchObject({ changed: true, version: 4, previousVersion: 3 });
      expect((await loadReviewedExtensions(options)).signed.version).toBe(4);
      expect((await readdir(directory)).filter(name => name.startsWith('.tmp-')), interrupted).toEqual([]);
    }
    // Leftovers from an interrupted install are never read.
    const fixture = await installed();
    await mkdir(join(fixture.directory, `.tmp-list-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`));
    expect((await fixture.load()).signed.state).toBe('verified');
    expect((await lstat(join(fixture.directory, REVIEWED_EXTENSIONS_ACTIVE))).isSymbolicLink()).toBe(true);
  });

  it('keeps install root-only and reports status as JSON', async () => {
    const lines: string[] = [], errors: string[] = [];
    const io = { out: (line: string) => lines.push(line), err: (line: string) => errors.push(line) };
    const fixture = await installed();
    const file = join(fixture.root, 'list.json'), sig = join(fixture.root, 'list.json.sig');
    await writeFile(file, list({ version: 9 })); await writeFile(sig, signature(list({ version: 9 })));
    expect(await runReviewedExtensionsCli(['install', '--file', file, '--signature', sig], io, { directory: fixture.directory, ownerUid: uid, keys, uid: 1000 + uid + 1 })).toBe(1);
    expect(errors.at(-1)).toMatch(/requires root/);
    expect(await runReviewedExtensionsCli(['install', '--file', file], io, { directory: fixture.directory, ownerUid: uid, keys, uid: 0 })).toBe(1);
    expect(await runReviewedExtensionsCli(['install', '--file', file, '--signature', sig], io, { directory: fixture.directory, ownerUid: uid, keys, uid: 0 })).toBe(0);
    expect(lines.at(-1)).toMatch(/version 9 \(was 3\)/);
    expect(await runReviewedExtensionsCli(['status', '--json'], io, { directory: fixture.directory, ownerUid: uid, keys })).toBe(0);
    const status = JSON.parse(lines.at(-1)!) as { signed: { state: string; version: number }; effective: Array<{ source: string }> };
    expect(status.signed).toMatchObject({ state: 'verified', version: 9 });
    expect(status.effective.filter(item => item.source === 'signed')).toHaveLength(1);
  });

  it('accepts only exact, signed list bytes', () => {
    const bytes = list();
    expect(verifyReviewedExtensionList(bytes, signature(bytes), keys).added).toEqual([{ ...signedLucent, source: 'signed' }]);
    // An entry identical to a compiled pin adds nothing.
    const compiled = compiledReviewedExtensions[0]!;
    const { source: _source, ...same } = compiled;
    const redundant = list({ entries: [same] });
    expect(verifyReviewedExtensionList(redundant, signature(redundant), keys).added).toEqual([]);
    expect(() => verifyReviewedExtensionList(bytes, signature(bytes).subarray(0, 63), keys)).toThrow(/64-byte/);
    const reformatted = Buffer.from(JSON.stringify(JSON.parse(bytes.toString()), null, 2));
    expect(() => verifyReviewedExtensionList(reformatted, signature(bytes), keys)).toThrow(/does not verify/);
  });
});
