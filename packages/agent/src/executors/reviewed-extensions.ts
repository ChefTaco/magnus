/**
 * Signed reviewed-extension list (docs/ARDENT.md, "Signed reviewed-extension list").
 *
 * The Hive suite publisher signs a list of reviewed extension releases so that a reviewed Lucent release
 * reaches nodes without a new Magnus release. It is installed in `<agent install dir>/reviewed-extensions/`:
 *
 *   reviewed-extensions.json      {"schema":1,"version":<n>,"issued":"<ISO-8601 UTC>","entries":[{"name","version",
 *                                  "core","integrity","packageTreeSha256"}]}
 *   reviewed-extensions.json.sig  raw 64-byte Ed25519 signature over the exact file bytes
 *
 * root-owned, the directory 0755 and both files 0644, no symbolic links. Every read verifies the signature
 * with a publisher key pinned below, the schema, the extension-name allowlist, ownership and modes. The
 * effective reviewed set is the compiled pins plus the verified entries: a list can only add releases, never
 * remove or change a compiled pin. A list that fails any check is ignored as a whole (the compiled pins
 * remain) and the reason is reported.
 */
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile, chmod } from 'node:fs/promises';
import { createHash, createPublicKey, randomUUID, verify, type KeyObject } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { compareReleaseVersions, compiledReviewedExtensions, type ReviewedExtension } from './ardent-extensions.js';

export const REVIEWED_EXTENSIONS_DIRECTORY = 'reviewed-extensions';
export const REVIEWED_EXTENSIONS_FILE = 'reviewed-extensions.json';
export const REVIEWED_EXTENSIONS_SIGNATURE = 'reviewed-extensions.json.sig';
export const REVIEWED_EXTENSIONS_MAX_BYTES = 64 * 1024;
export const REVIEWED_EXTENSIONS_MAX_ENTRIES = 64;
/** Extensions a signed list may name. */
export const REVIEWED_EXTENSION_NAMES: readonly string[] = ['@hivemagnus/lucent'];

/** Hive suite publisher keys (Ed25519, SPKI PEM) that may sign the list. Public keys only. */
export const REVIEWED_EXTENSION_PUBLISHER_KEYS: readonly string[] = [
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAkMQKJnXcY/e/m2tS9Y35aO2q9qD/jJVEkcMj0Ulkig0=\n-----END PUBLIC KEY-----\n',
];

const release = z.string().regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}$/);
const entrySchema = z.object({
  name: z.string().min(1).max(214),
  version: release,
  core: release,
  integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/),
  packageTreeSha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export const reviewedExtensionListSchema = z.object({
  schema: z.literal(1),
  version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  issued: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/).refine(value => !Number.isNaN(Date.parse(value)), 'Invalid date'),
  entries: z.array(entrySchema).max(REVIEWED_EXTENSIONS_MAX_ENTRIES),
}).strict();
export type ReviewedExtensionList = z.infer<typeof reviewedExtensionListSchema>;

export type PublisherKey = { key: KeyObject; fingerprint: string };
/** `sha256:<hex>` of the key's DER SubjectPublicKeyInfo. */
export function publisherKeyFingerprint(key: KeyObject): string {
  return `sha256:${createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex')}`;
}
export function publisherKeys(pems: readonly string[] = REVIEWED_EXTENSION_PUBLISHER_KEYS): PublisherKey[] {
  return pems.map(pem => {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('A reviewed-extension publisher key is not Ed25519');
    return { key, fingerprint: publisherKeyFingerprint(key) };
  });
}

export function reviewedExtensionsDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolve(env['AGENT_INSTALL_DIR'] || '/opt/magnus-agent'), REVIEWED_EXTENSIONS_DIRECTORY);
}

export class ReviewedListRefused extends Error {}

/**
 * Verify a list and its detached signature: signature by a pinned key over the exact bytes, schema, allowed
 * names, and consistency with the compiled pins (a release keeps one digest pair). Returns the signed entries
 * the list adds to the compiled pins. Throws `ReviewedListRefused` with the reason.
 */
export function verifyReviewedExtensionList(bytes: Buffer, signature: Buffer, keys: readonly PublisherKey[] = publisherKeys(),
  compiled: readonly ReviewedExtension[] = compiledReviewedExtensions): { list: ReviewedExtensionList; keyFingerprint: string; added: ReviewedExtension[] } {
  if (bytes.length === 0 || bytes.length > REVIEWED_EXTENSIONS_MAX_BYTES) throw new ReviewedListRefused('The list is empty or larger than 64 KiB');
  if (signature.length !== 64) throw new ReviewedListRefused('The signature is not a raw 64-byte Ed25519 signature');
  const signer = keys.find(item => verify(null, bytes, item.key, signature));
  if (!signer) throw new ReviewedListRefused('The signature does not verify with a pinned publisher key');
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch { throw new ReviewedListRefused('The list is not JSON'); }
  const result = reviewedExtensionListSchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new ReviewedListRefused(`The list does not match schema 1${issue ? ` (${issue.path.join('.') || 'list'}: ${issue.message})` : ''}`);
  }
  const list = result.data;
  const unknown = list.entries.find(entry => !REVIEWED_EXTENSION_NAMES.includes(entry.name));
  if (unknown) throw new ReviewedListRefused(`The list names an extension this agent does not accept: ${unknown.name.slice(0, 100)}`);
  const digests = new Map(compiled.map(item => [`${item.name}@${item.version}`, item]));
  const seen = new Set<string>();
  const added: ReviewedExtension[] = [];
  for (const entry of list.entries) {
    const pair = `${entry.name}@${entry.version}`, key = `${pair} ${entry.core}`;
    if (seen.has(key)) throw new ReviewedListRefused(`The list repeats ${pair} for Ardent ${entry.core}`);
    seen.add(key);
    const known = digests.get(pair);
    if (known && (known.integrity !== entry.integrity || known.packageTreeSha256 !== entry.packageTreeSha256))
      throw new ReviewedListRefused(`The list gives ${pair} digests that differ from ${known.source === 'compiled' ? 'the compiled pin' : 'another entry'}`);
    digests.set(pair, known ?? { ...entry, source: 'signed' });
    if (!compiled.some(item => item.name === entry.name && item.version === entry.version && item.core === entry.core)) added.push({ ...entry, source: 'signed' });
  }
  return { list, keyFingerprint: signer.fingerprint, added };
}

export type SignedReviewedListStatus = {
  state: 'absent' | 'verified' | 'refused';
  directory: string;
  version: number | null;
  issued: string | null;
  keyFingerprint: string | null;
  /** Entries the list adds to the compiled pins. */
  added: number;
  problem: string | null;
};
export type ReviewedExtensionsStatus = { signed: SignedReviewedListStatus; effective: ReviewedExtension[] };
export type LoadOptions = { directory?: string; ownerUid?: number; keys?: readonly PublisherKey[] };

const ordered = (items: readonly ReviewedExtension[]) => [...items].sort((a, b) => a.name.localeCompare(b.name)
  || compareReleaseVersions(a.core, b.core) || compareReleaseVersions(a.version, b.version) || a.source.localeCompare(b.source));

function missing(error: unknown): boolean { return error instanceof Error && 'code' in error && error.code === 'ENOENT'; }

/** Read one list file: a plain, single-link, root-owned 0644 file, never through a symbolic link. */
async function controlledFile(path: string, ownerUid: number, maximum: number): Promise<Buffer> {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ELOOP') throw new ReviewedListRefused(`${path} is a symbolic link`);
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) throw new ReviewedListRefused(`${path} is not a plain file`);
    if (info.uid !== ownerUid) throw new ReviewedListRefused(`${path} is not owned by ${ownerUid === 0 ? 'root' : `uid ${ownerUid}`}`);
    if ((info.mode & 0o7777) !== 0o644) throw new ReviewedListRefused(`${path} has mode ${(info.mode & 0o7777).toString(8)}, not 644`);
    if (info.size > maximum) throw new ReviewedListRefused(`${path} is too large`);
    return await handle.readFile();
  } finally { await handle.close(); }
}

/** Read and verify the installed list's files, or null when no list is installed. */
async function readInstalledList(directory: string, ownerUid: number): Promise<{ bytes: Buffer; signature: Buffer } | null> {
  const info = await lstat(directory).catch((error: unknown) => { if (missing(error)) return null; throw error; });
  if (!info) return null;
  if (info.isSymbolicLink() || !info.isDirectory()) throw new ReviewedListRefused(`${directory} is not a plain directory`);
  if (info.uid !== ownerUid) throw new ReviewedListRefused(`${directory} is not owned by ${ownerUid === 0 ? 'root' : `uid ${ownerUid}`}`);
  if ((info.mode & 0o7777) !== 0o755) throw new ReviewedListRefused(`${directory} has mode ${(info.mode & 0o7777).toString(8)}, not 755`);
  if (await realpath(directory) !== directory) throw new ReviewedListRefused(`${directory} is reached through a symbolic link`);
  const read = (name: string, maximum: number) => controlledFile(join(directory, name), ownerUid, maximum)
    .catch((error: unknown) => { if (missing(error)) return null; throw error; });
  const [bytes, signature] = [await read(REVIEWED_EXTENSIONS_FILE, REVIEWED_EXTENSIONS_MAX_BYTES), await read(REVIEWED_EXTENSIONS_SIGNATURE, 64)];
  if (!bytes && !signature) return null;
  if (!bytes) throw new ReviewedListRefused('The signature has no list beside it');
  if (!signature) throw new ReviewedListRefused('The list is unsigned (no reviewed-extensions.json.sig)');
  return { bytes, signature };
}

/**
 * The effective reviewed set: the compiled pins plus the entries of a verified signed list. Never throws: a list
 * that fails any check is ignored as a whole and reported as refused.
 */
export async function loadReviewedExtensions(options: LoadOptions = {}): Promise<ReviewedExtensionsStatus> {
  const directory = resolve(options.directory ?? reviewedExtensionsDirectory());
  const signed: SignedReviewedListStatus = { state: 'absent', directory, version: null, issued: null, keyFingerprint: null, added: 0, problem: null };
  try {
    const files = await readInstalledList(directory, options.ownerUid ?? 0);
    if (!files) return { signed, effective: ordered(compiledReviewedExtensions) };
    const verified = verifyReviewedExtensionList(files.bytes, files.signature, options.keys ?? publisherKeys());
    return {
      signed: { ...signed, state: 'verified', version: verified.list.version, issued: verified.list.issued, keyFingerprint: verified.keyFingerprint, added: verified.added.length },
      effective: ordered([...compiledReviewedExtensions, ...verified.added]),
    };
  } catch (error: unknown) {
    const problem = error instanceof ReviewedListRefused ? error.message : `The list could not be read: ${error instanceof Error ? error.message : 'unknown error'}`;
    return { signed: { ...signed, state: 'refused', problem: problem.slice(0, 300) }, effective: ordered(compiledReviewedExtensions) };
  }
}

export type InstallOptions = LoadOptions & { allowRollback?: boolean };
export type InstallResult = { changed: boolean; version: number; previousVersion: number | null; added: number; keyFingerprint: string };

/**
 * Verify a list and its signature, then replace the installed ones. Refuses a lower list version than the
 * installed, verified one (and a different list under the same version) unless `allowRollback`. Both files
 * are written into a new directory that replaces the old one with a rename, so a reader sees the old list,
 * no list, or the new list; never a mix.
 */
export async function installReviewedExtensions(bytes: Buffer, signature: Buffer, options: InstallOptions = {}): Promise<InstallResult> {
  const directory = resolve(options.directory ?? reviewedExtensionsDirectory());
  const ownerUid = options.ownerUid ?? 0;
  const verified = verifyReviewedExtensionList(bytes, signature, options.keys ?? publisherKeys());
  const parent = await lstat(dirname(directory)).catch(() => null);
  if (!parent || parent.isSymbolicLink() || !parent.isDirectory()) throw new ReviewedListRefused(`${dirname(directory)} is not a plain directory`);
  const current = await loadReviewedExtensions({ ...options, directory });
  let previousVersion: number | null = null;
  if (current.signed.state === 'verified') {
    previousVersion = current.signed.version;
    const installed = await readInstalledList(directory, ownerUid);
    if (installed && installed.bytes.equals(bytes) && installed.signature.equals(signature))
      return { changed: false, version: verified.list.version, previousVersion, added: verified.added.length, keyFingerprint: verified.keyFingerprint };
    if (!options.allowRollback && previousVersion !== null && verified.list.version <= previousVersion)
      throw new ReviewedListRefused(verified.list.version === previousVersion
        ? `List version ${previousVersion} is already installed with different content; publish a higher version`
        : `List version ${verified.list.version} is lower than the installed version ${previousVersion}; pass --allow-rollback to install it`);
  }
  const stage = `${directory}.new-${randomUUID()}`, retired = `${directory}.old-${randomUUID()}`;
  await mkdir(stage, { mode: 0o755 });
  let moved = false;
  try {
    await chmod(stage, 0o755);
    for (const [name, content] of [[REVIEWED_EXTENSIONS_FILE, bytes], [REVIEWED_EXTENSIONS_SIGNATURE, signature]] as const) {
      await writeFile(join(stage, name), content, { mode: 0o644, flag: 'wx' });
      await chmod(join(stage, name), 0o644);
      const handle = await open(join(stage, name), constants.O_RDONLY);
      try { await handle.sync(); } finally { await handle.close(); }
    }
    const existing = await lstat(directory).catch((error: unknown) => { if (missing(error)) return null; throw error; });
    if (existing) { await rename(directory, retired); moved = true; }
    try { await rename(stage, directory); }
    catch (error: unknown) { if (moved) await rename(retired, directory); moved = false; throw error; }
  } catch (error: unknown) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
  if (moved) await rm(retired, { recursive: true, force: true });
  const check = await loadReviewedExtensions({ ...options, directory });
  if (check.signed.state !== 'verified' || check.signed.version !== verified.list.version)
    throw new Error(`The installed list does not verify: ${check.signed.problem ?? 'unknown reason'}`);
  return { changed: true, version: verified.list.version, previousVersion, added: verified.added.length, keyFingerprint: verified.keyFingerprint };
}

/** `magnus-agent reviewed-extensions install|status`. */
export async function runReviewedExtensionsCli(args: readonly string[], io: { out: (line: string) => void; err: (line: string) => void } = {
  out: line => console.log(line), err: line => console.error(line) }, options: InstallOptions & { uid?: number } = {}): Promise<number> {
  const [action, ...rest] = args;
  const usage = 'usage: magnus-agent reviewed-extensions install --file FILE --signature FILE [--allow-rollback] | status [--json]';
  if (action === 'status') {
    if (rest.some(arg => arg !== '--json')) { io.err(usage); return 1; }
    const status = await loadReviewedExtensions(options);
    if (rest.includes('--json')) io.out(JSON.stringify(status, null, 2));
    else {
      const { signed } = status;
      io.out(signed.state === 'verified'
        ? `Signed list version ${signed.version} (issued ${signed.issued}, key ${signed.keyFingerprint}) adds ${signed.added} reviewed release(s).`
        : signed.state === 'absent' ? `No signed list in ${signed.directory}: only the compiled pins apply.`
          : `Signed list in ${signed.directory} REFUSED (${signed.problem}); only the compiled pins apply.`);
      for (const item of status.effective) io.out(`  ${item.name}@${item.version}  Ardent ${item.core}  ${item.source}`);
    }
    return status.signed.state === 'refused' ? 2 : 0;
  }
  if (action !== 'install') { io.err(usage); return 1; }
  const value = (name: string) => { const index = rest.indexOf(name); return index >= 0 ? rest[index + 1] : undefined; };
  const file = value('--file'), signatureFile = value('--signature');
  const allowRollback = rest.includes('--allow-rollback');
  const known = new Set(['--file', '--signature', '--allow-rollback', file, signatureFile]);
  if (!file || !signatureFile || rest.some(arg => !known.has(arg))) { io.err(usage); return 1; }
  if ((options.uid ?? process.getuid?.()) !== 0) { io.err('magnus-agent: reviewed-extensions install requires root'); return 1; }
  try {
    const read = async (path: string, maximum: number) => {
      const info = await lstat(path);
      if (!info.isFile() || info.size > maximum) throw new ReviewedListRefused(`${path} is not a regular file of at most ${maximum} bytes`);
      return readFile(path);
    };
    const result = await installReviewedExtensions(await read(file, REVIEWED_EXTENSIONS_MAX_BYTES), await read(signatureFile, 64), { ...options, allowRollback });
    io.out(result.changed
      ? `Installed signed reviewed-extension list version ${result.version}${result.previousVersion === null ? '' : ` (was ${result.previousVersion})`}: ${result.added} release(s) beyond the compiled pins, key ${result.keyFingerprint}.`
      : `Signed reviewed-extension list version ${result.version} is already installed.`);
    return 0;
  } catch (error: unknown) {
    io.err(`magnus-agent: ${error instanceof Error ? error.message : 'the reviewed-extension list was not installed'}`);
    return 1;
  }
}
