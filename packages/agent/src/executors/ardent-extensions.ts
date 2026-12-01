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
  name: '@hivemagnus/lucent', version: '0.2.2',
  integrity: 'sha512-W7013eDsPqCGOsV/Q6pEH2ZPkMI2v7GqiBWuT1dksa+dYHSVqtOjIAS7IrppULRql+h9F+eriKIM908Gb02FCQ==',
  packageTreeSha256: '0442b6c092b3d8251b8cf7ae82c19d606a7951520c0e1922ac10c04ac8e5b536',
} as const;
/** The Ardent release New Agent stages with the reviewed Lucent (3.8.3 first classifies every Lucent 0.2 table as idle-safe). */
export const lucentCore = '3.8.3';
// Probe: a comment inside the pin block.

/**
 * Earlier reviewed Lucent releases and the Ardent core each was reviewed with. A stopped profile on one of these
 * pairs is still recognized, and an Ardent upgrade replaces the archive with the current reviewed release.
 */
export const previouslyReviewedLucent = [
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

/** The Ardent core classifies this plugin's study runs and projection queue in the stopped journal. */
export function supportsStoppedLucent(plugins: string[], verified: ArdentExtensionBundle | null, core: unknown): boolean {
  const retained = verified?.manifest.packages.find(item => item.name === reviewedLucent.name);
  const parsed = z.object({ name: z.literal('@hivemagnus/ardent'), version: z.string() }).safeParse(core);
  if (!parsed.success || plugins.length === 0 || !plugins.every(specifier => specifier === reviewedLucent.name)) return false;
  return [{ ...reviewedLucent, core: lucentCore }, ...previouslyReviewedLucent]
    .some(pin => pin.core === parsed.data.version && samePin(retained, pin));
}

export function extendWithReviewedLucent(retained: ArdentExtensionBundle | null, core: { name: string; version: string }): ArdentExtensionBundle | null {
  if (core.name !== '@hivemagnus/ardent' || core.version !== lucentCore) return retained;
  const packages = retained?.manifest.packages ?? [];
  const existing = packages.find(item => item.name === reviewedLucent.name);
  let next: typeof packages;
  if (existing) {
    if (samePin(existing, reviewedLucent)) return retained;
    // Replace only an earlier reviewed archive, in its own slot; anything else needs a person to review it.
    if (!previouslyReviewedLucent.some(pin => samePin(existing, pin))) throw new Error('Review the existing Lucent package before upgrading Ardent');
    next = packages.map(item => item === existing ? { ...reviewedLucent, archive: existing.archive } : item);
  } else {
    let index = 0;
    while (packages.some(item => item.archive === `extension-${index}.tgz`)) index++;
    next = [...packages, { ...reviewedLucent, archive: `extension-${index}.tgz` }];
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
