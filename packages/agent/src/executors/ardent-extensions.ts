import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { z } from 'zod';

export const ARDENT_EXTENSION_MANIFEST = 'extension-bundle.json';
const packageName = z.string().regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/);
const integrity = z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const extension = z.object({
  name: packageName, version: z.string().regex(/^\d+\.\d+\.\d+$/),
  archive: z.string().regex(/^extension-[0-9]+\.tgz$/), integrity,
  packageTreeSha256: digest,
}).strict();
export const ardentExtensionManifestSchema = z.object({ schemaVersion: z.literal(1), packages: z.array(extension).min(1).max(32) }).strict()
  .refine(value => new Set(value.packages.map(item => item.name)).size === value.packages.length &&
    new Set(value.packages.map(item => item.archive)).size === value.packages.length &&
    value.packages.every(item => item.name !== '@hivemagnus/ardent'), 'Duplicate or reserved extension package');
export type ArdentExtensionManifest = z.infer<typeof ardentExtensionManifestSchema>;
export type ArdentExtensionBundle = { manifest: ArdentExtensionManifest; text: string; sha256: string };

// pin-only:begin (CI treats a change to the reviewed pins alone as pin-only; scripts/classify-pin-only.mjs)
/** Released archive and installed tree verified for the Ardent core version in `lucentCore`. */
export const reviewedLucent = {
  name: '@hivemagnus/lucent', version: '0.3.1',
  integrity: 'sha512-cwi0Fu1xEfY0hM6xrJYDf50hvmUUtrspofg8CBGlE06tT99RO115I2pYQbIVrWvgZeFaJl4d6tYNX+uYmb5AjA==',
  packageTreeSha256: 'ce84db9ea01e5d98f4f65a6ed6872c6655124543d6f17270a845ae9458e9444c',
} as const;
const reviewedLucent030 = {
  name: '@hivemagnus/lucent', version: '0.3.0',
  integrity: 'sha512-3r1O1Smy9bWfxlVgliTbByplGayAr15tjXUETO9j1WVtPYY0TPvEQy6yRj51rAaJErRc0IfzlHSqXjnrsabM6Q==',
  packageTreeSha256: 'f5bdbf1324a2fcab7fba84713fcf27569cab5dd4f2b3f62ca31cc444f84f6b54',
} as const;
/** The Ardent release New Agent stages with the reviewed Lucent (3.8.3 and later classify every Lucent 0.2/0.3 table as idle-safe). */
export const lucentCore = '3.10.1';

/**
 * Earlier reviewed Lucent releases and the Ardent core each was reviewed with. A stopped profile on one of these
 * pairs is still recognized, and an Ardent upgrade replaces the archive with the current reviewed release.
 */
export const previouslyReviewedLucent = [
  { ...reviewedLucent030, core: '3.10.0' },
  { ...reviewedLucent030, core: '3.9.0' },
  { ...reviewedLucent030, core: '3.8.4' },
  { name: '@hivemagnus/lucent', version: '0.2.2', core: '3.8.3',
    integrity: 'sha512-W7013eDsPqCGOsV/Q6pEH2ZPkMI2v7GqiBWuT1dksa+dYHSVqtOjIAS7IrppULRql+h9F+eriKIM908Gb02FCQ==',
    packageTreeSha256: '0442b6c092b3d8251b8cf7ae82c19d606a7951520c0e1922ac10c04ac8e5b536' },
  { name: '@hivemagnus/lucent', version: '0.2.2', core: '3.8.1',
    integrity: 'sha512-W7013eDsPqCGOsV/Q6pEH2ZPkMI2v7GqiBWuT1dksa+dYHSVqtOjIAS7IrppULRql+h9F+eriKIM908Gb02FCQ==',
    packageTreeSha256: '0442b6c092b3d8251b8cf7ae82c19d606a7951520c0e1922ac10c04ac8e5b536' },
  { name: '@hivemagnus/lucent', version: '0.2.0', core: '3.8.1',
    integrity: 'sha512-l7ae+kVFVrwtLW1JHq5QkG0HiOwaEZ4mloeVfPY/Sw/AgrFE8KbyWVG5aDbKZeOyCdM4ZLlOxIh0dhLxtLBA8Q==',
    packageTreeSha256: '0166f42a09242582363e2f85c3fb54d8fbde1f3b87d2508a9b0d05496c124b7f' },
  { name: '@hivemagnus/lucent', version: '0.1.0', core: '3.7.0',
    integrity: 'sha512-/DhXYyu1BErVRhc5hwKiaA/5W0F+MM3XhbkS1E+q8lUr9G9gf1Argow3ksCqWljOmHsbc5pItD3dtdCzCgHAOw==',
    packageTreeSha256: 'd7ef5e9eb765ae41db2f194ae3dc28d71ab7a4598618a3953af9699ea90ac1b3' },
] as const;
// pin-only:end

type ReviewedPin = { name: string; version: string; integrity: string; packageTreeSha256: string };
const samePin = (item: ReviewedPin | undefined, pin: ReviewedPin) => item !== undefined && item.name === pin.name
  && item.version === pin.version && item.integrity === pin.integrity && item.packageTreeSha256 === pin.packageTreeSha256;

/** One reviewed extension release and the Ardent core it was reviewed with, compiled into this agent or from a signed list. */
export type ReviewedExtension = {
  name: string; version: string; core: string; integrity: string; packageTreeSha256: string; source: 'compiled' | 'signed';
};

/** The reviewed pins compiled into this agent: the floor a signed reviewed-extension list can only add to. */
export const compiledReviewedExtensions: readonly ReviewedExtension[] = Object.freeze(
  [{ ...reviewedLucent, core: lucentCore }, ...previouslyReviewedLucent].map(pin => Object.freeze({ ...pin, source: 'compiled' as const })));

/** Numeric X.Y.Z order (both sides are validated release versions). */
export function compareReleaseVersions(a: string, b: string): number {
  const left = a.split('.').map(Number), right = b.split('.').map(Number);
  for (let index = 0; index < 3; index++) if ((left[index] ?? 0) !== (right[index] ?? 0)) return (left[index] ?? 0) - (right[index] ?? 0);
  return 0;
}

/** The current reviewed release of `name` for an Ardent core: the entry with that core and the highest version. */
export function currentReviewedExtension(name: string, core: string, reviewed: readonly ReviewedExtension[]): ReviewedExtension | undefined {
  return reviewed.filter(item => item.name === name && item.core === core)
    .sort((a, b) => compareReleaseVersions(b.version, a.version))[0];
}

/**
 * The Ardent core classifies this plugin's study runs and projection queue in the stopped journal. `reviewed` is the
 * effective reviewed set (`loadReviewedExtensions`); without it, only the compiled pins count.
 */
export function supportsStoppedLucent(plugins: string[], verified: ArdentExtensionBundle | null, core: unknown,
  reviewed: readonly ReviewedExtension[] = compiledReviewedExtensions): boolean {
  const retained = verified?.manifest.packages.find(item => item.name === reviewedLucent.name);
  const parsed = z.object({ name: z.literal('@hivemagnus/ardent'), version: z.string() }).safeParse(core);
  if (!parsed.success || plugins.length === 0 || !plugins.every(specifier => specifier === reviewedLucent.name)) return false;
  return reviewed.some(pin => pin.name === reviewedLucent.name && pin.core === parsed.data.version && samePin(retained, pin));
}

/**
 * The extension bundle a runtime upgrade to `core` installs: the current reviewed Lucent for that core is added, or
 * replaces an earlier reviewed Lucent archive in its own slot. Any other Lucent archive stops the upgrade for review.
 */
export function extendWithReviewedLucent(retained: ArdentExtensionBundle | null, core: { name: string; version: string },
  reviewed: readonly ReviewedExtension[] = compiledReviewedExtensions): ArdentExtensionBundle | null {
  if (core.name !== '@hivemagnus/ardent') return retained;
  const current = currentReviewedExtension(reviewedLucent.name, core.version, reviewed);
  if (!current) return retained;
  const pin = { name: current.name, version: current.version, integrity: current.integrity, packageTreeSha256: current.packageTreeSha256 };
  const packages = retained?.manifest.packages ?? [];
  const existing = packages.find(item => item.name === pin.name);
  let next: typeof packages;
  if (existing) {
    if (samePin(existing, pin)) return retained;
    // Replace only an earlier reviewed archive, in its own slot; anything else needs a person to review it.
    if (!reviewed.some(item => item.name === pin.name && samePin(existing, item))) throw new Error('Review the existing Lucent package before upgrading Ardent');
    if (compareReleaseVersions(existing.version, pin.version) > 0)
      throw new Error('The retained Lucent package is newer than the reviewed release for this Ardent core');
    next = packages.map(item => item === existing ? { ...pin, archive: existing.archive } : item);
  } else {
    let index = 0;
    while (packages.some(item => item.archive === `extension-${index}.tgz`)) index++;
    next = [...packages, { ...pin, archive: `extension-${index}.tgz` }];
  }
  const manifest = ardentExtensionManifestSchema.parse({ schemaVersion: 1, packages: next });
  const text = JSON.stringify(manifest) + '\n';
  return { manifest, text, sha256: createHash('sha256').update(text).digest('hex') };
}

async function ownedFile(file: string, uid: number, maximum: number, privateFile = true) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || (stat.mode & (privateFile ? 0o077 : 0o022)) !== 0 || stat.size > maximum || await realpath(file) !== file)
      throw new Error('Ardent extension file ownership, mode, path or size differs');
    return await handle.readFile();
  } finally { await handle.close(); }
}

/** Only explicitly retained, receipt-bound packages can follow a managed runtime upgrade. */
export async function readArdentExtensionBundle(
  install: string, uid: number, expectedSha256: string | undefined,
  packageTreeDigest: (directory: string) => Promise<string>,
): Promise<ArdentExtensionBundle | null> {
  const file = join(install, ARDENT_EXTENSION_MANIFEST);
  const present = await lstat(file).then(() => true, (error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  });
  if (!present && expectedSha256 === undefined) return null;
  if (!present || expectedSha256 === undefined) throw new Error('Ardent extension bundle and package receipt differ');
  if (await realpath(install) !== resolve(install)) throw new Error('Ardent extension installation path is aliased');
  const bytes = await ownedFile(file, uid, 256 * 1024), sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== expectedSha256) throw new Error('Ardent extension bundle differs from its reviewed receipt');
  const text = bytes.toString('utf8'), manifest = ardentExtensionManifestSchema.parse(JSON.parse(text) as unknown);
  for (const item of manifest.packages) {
    const archive = await ownedFile(join(install, item.archive), uid, 16 * 1024 * 1024);
    if (`sha512-${createHash('sha512').update(archive).digest('base64')}` !== item.integrity) throw new Error('Ardent extension archive integrity differs');
    const directory = join(install, 'node_modules', ...item.name.split('/'));
    if (await realpath(directory) !== directory || await packageTreeDigest(directory) !== item.packageTreeSha256)
      throw new Error('Installed Ardent extension differs from its reviewed package');
    const metadata = z.object({ name: packageName, version: z.string() }).parse(JSON.parse(
      (await ownedFile(join(directory, 'package.json'), uid, 1024 * 1024, false)).toString('utf8')) as unknown);
    if (metadata.name !== item.name || metadata.version !== item.version) throw new Error('Ardent extension package identity differs');
  }
  return { manifest, text, sha256 };
}

/** One retained extension as the inventory reports it: identity and digests, never the archive path. */
export type ArdentRetainedExtension = { name: string; version: string; integrity: string; packageTreeSha256: string };

/**
 * The retained extensions for the inventory and agent definitions, cheaply: the manifest must be the one the
 * package receipt pins (`expectedSha256`) and owned like the bundle; archives and package trees are checked
 * in full by `readArdentExtensionBundle` before any runtime replacement. Empty without a bundle.
 */
export async function summarizeArdentExtensionBundle(install: string, uid: number, expectedSha256: string | undefined): Promise<ArdentRetainedExtension[]> {
  const file = join(install, ARDENT_EXTENSION_MANIFEST);
  const present = await lstat(file).then(() => true, (error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  });
  if (!present && expectedSha256 === undefined) return [];
  if (!present || expectedSha256 === undefined) throw new Error('Ardent extension bundle and package receipt differ');
  const bytes = await ownedFile(file, uid, 256 * 1024);
  if (createHash('sha256').update(bytes).digest('hex') !== expectedSha256) throw new Error('Ardent extension bundle differs from its reviewed receipt');
  const manifest = ardentExtensionManifestSchema.parse(JSON.parse(bytes.toString('utf8')) as unknown);
  return manifest.packages.map(item => ({ name: item.name, version: item.version, integrity: item.integrity, packageTreeSha256: item.packageTreeSha256 }));
}

export function assertArdentPluginsRetained(plugins: readonly string[], bundle: ArdentExtensionBundle | null): void {
  if (plugins.some(specifier => !bundle?.manifest.packages.some(item => specifier === item.name || specifier.startsWith(`${item.name}/`))))
    throw new Error('Configured Ardent plugins require a reviewed extension bundle before replacing the runtime');
}

/** npm's peer solver must use the selected host runtime, never a second SDK/runtime copy. */
export function validateArdentExtensionLock(lock: unknown, core: { name: string; version: string; integrity: string }, bundle: ArdentExtensionBundle): void {
  const parsed = z.object({ lockfileVersion: z.number().min(3), packages: z.record(z.string(), z.object({
    version: z.string().optional(), integrity: z.string().optional(), resolved: z.string().optional(), link: z.boolean().optional(),
  }).passthrough()) }).passthrough().parse(lock);
  const expected = new Map<string, { version: string; archive: string; integrity: string }>([[`node_modules/${core.name}`, { ...core, archive: 'core-package.tgz' }],
    ...bundle.manifest.packages.map(item => [`node_modules/${item.name}`, item] as const)]);
  for (const [name, item] of Object.entries(parsed.packages)) {
    if (name === '') continue;
    if (item.link || !item.integrity || !/^sha(?:256|384|512)-/.test(item.integrity)) throw new Error('Ardent dependency integrity is missing');
    const pinned = expected.get(name);
    if (pinned) {
      if (item.version !== pinned.version || item.integrity !== pinned.integrity || item.resolved !== `file:${pinned.archive}`)
        throw new Error('Ardent extension dependency lock differs from reviewed packages');
    } else if (!item.resolved?.startsWith('https://registry.npmjs.org/') || name.endsWith(`/node_modules/${core.name}`))
      throw new Error('Ardent extension dependency origin or runtime peer differs');
  }
  for (const name of expected.keys()) if (!parsed.packages[name]) throw new Error('Ardent extension is absent from the dependency lock');
}
