import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ARDENT_EXTENSION_MANIFEST, compiledReviewedExtensions, currentReviewedExtension, extendWithReviewedLucent, type ReviewedExtension, lucentCore, previouslyReviewedLucent, supportsStoppedLucent, reviewedLucent, ardentExtensionManifestSchema, assertArdentPluginsRetained, readArdentExtensionBundle, summarizeArdentExtensionBundle, validateArdentExtensionLock } from './ardent-extensions.js';
import { packageTreeDigest } from './ardent-manager.js';
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const sri = (value: string | Buffer) => `sha512-${createHash('sha512').update(value).digest('base64')}`;
async function fixture() {
  const install = await mkdtemp(join(tmpdir(), 'ardent-extension-')); dirs.push(install);
  const name = '@example/extension', directory = join(install, 'node_modules', name);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0' }), { mode: 0o644 });
  await writeFile(join(directory, 'index.js'), 'export default {name:"example"};\n');
  const archive = 'extension-0.tgz', archiveBytes = Buffer.from('fixture archive');
  await writeFile(join(install, archive), archiveBytes, { mode: 0o600 });
  const manifest = { schemaVersion: 1, packages: [{ name, version: '1.0.0', archive, integrity: sri(archiveBytes), packageTreeSha256: await packageTreeDigest(directory) }] };
  const text = JSON.stringify(manifest) + '\n', digest = sha(text);
  await writeFile(join(install, ARDENT_EXTENSION_MANIFEST), text, { mode: 0o600 });
  const bundle = await readArdentExtensionBundle(install, process.getuid!(), digest, packageTreeDigest);
  if (!bundle) throw Error('Missing fixture bundle');
  return { install, name, directory, archive, manifest, text, digest, bundle };
}
it('retains exact reviewed packages and refuses configured plugins without a retained bundle', async () => {
  const f = await fixture();
  expect(f.bundle.sha256).toBe(f.digest);
  expect(() => assertArdentPluginsRetained([f.name, `${f.name}/feature`], f.bundle)).not.toThrow();
  expect(() => assertArdentPluginsRetained(['@example/other'], f.bundle)).toThrow('reviewed extension bundle');
  expect(() => assertArdentPluginsRetained([f.name], null)).toThrow();
  expect(() => assertArdentPluginsRetained([], null)).not.toThrow();
  await expect(readArdentExtensionBundle(f.install, process.getuid!(), undefined, packageTreeDigest)).rejects.toThrow('receipt differ');
});
it('rejects altered archive bytes, private manifest permissions and symlink paths', async () => {
  const f = await fixture(), archive = join(f.install, f.archive);
  const original = await readFile(archive); await writeFile(archive, 'tampered');
  await expect(readArdentExtensionBundle(f.install, process.getuid!(), f.digest, packageTreeDigest)).rejects.toThrow('integrity');
  await writeFile(archive, original); await chmod(join(f.install, ARDENT_EXTENSION_MANIFEST), 0o644);
  await expect(readArdentExtensionBundle(f.install, process.getuid!(), f.digest, packageTreeDigest)).rejects.toThrow('ownership');
  await chmod(join(f.install, ARDENT_EXTENSION_MANIFEST), 0o600);
  const link = join(f.install, 'aliased'); await symlink(f.install, link);
  await expect(readArdentExtensionBundle(link, process.getuid!(), f.digest, packageTreeDigest)).rejects.toThrow('aliased');
  await writeFile(join(f.directory, 'index.js'), 'tampered');
  await expect(readArdentExtensionBundle(f.install, process.getuid!(), f.digest, packageTreeDigest)).rejects.toThrow('reviewed package');
});
it('refuses forged receipts, missing archives, package aliases and reserved package names', async () => {
  const f = await fixture();
  await expect(readArdentExtensionBundle(f.install, process.getuid!(), '0'.repeat(64), packageTreeDigest)).rejects.toThrow('reviewed receipt');
  await expect(readArdentExtensionBundle(f.install, process.getuid!() + 1, f.digest, packageTreeDigest)).rejects.toThrow('ownership');
  expect(() => ardentExtensionManifestSchema.parse({ ...f.manifest, packages: [f.manifest.packages[0], f.manifest.packages[0]] })).toThrow();
  expect(() => ardentExtensionManifestSchema.parse({ ...f.manifest, packages: [{ ...f.manifest.packages[0], name: '@hivemagnus/ardent' }] })).toThrow();
  await rm(join(f.install, f.archive)); await symlink(join(f.directory, 'index.js'), join(f.install, f.archive));
  await expect(readArdentExtensionBundle(f.install, process.getuid!(), f.digest, packageTreeDigest)).rejects.toThrow();
});
it('pins local package integrities, rejects foreign registries and forbids a second host runtime', async () => {
  const f = await fixture(), core = { name: '@hivemagnus/ardent', version: '3.1.0', integrity: sri('core') };
  const packages = { '': {}, [`node_modules/${core.name}`]: { version: core.version, integrity: core.integrity, resolved: 'file:core-package.tgz' },
    [`node_modules/${f.name}`]: { version: '1.0.0', integrity: f.manifest.packages[0]!.integrity, resolved: 'file:extension-0.tgz' },
    'node_modules/dependency': { version: '1.0.0', integrity: sri('dependency'), resolved: 'https://registry.npmjs.org/dependency/-/dependency-1.0.0.tgz' } };
  const lock = { lockfileVersion: 3, packages };
  expect(() => validateArdentExtensionLock(lock, core, f.bundle)).not.toThrow();
  expect(() => validateArdentExtensionLock({ ...lock, packages: { ...packages, 'node_modules/dependency': { ...packages['node_modules/dependency'], resolved: 'https://untrusted.example.com/package.tgz' } } }, core, f.bundle)).toThrow('origin');
  expect(() => validateArdentExtensionLock({ ...lock, packages: { ...packages, [`node_modules/${f.name}/node_modules/${core.name}`]: { version: '3.0.0', integrity: sri('old'), resolved: 'https://registry.npmjs.org/ardent.tgz' } } }, core, f.bundle)).toThrow('runtime peer');
  expect(() => validateArdentExtensionLock({ ...lock, packages: { ...packages, [`node_modules/${f.name}`]: { ...packages[`node_modules/${f.name}`], integrity: sri('other') } } }, core, f.bundle)).toThrow('reviewed packages');
});
it('summarizes the receipt-bound bundle for the inventory without its archive paths', async () => {
  const f = await fixture();
  expect(await summarizeArdentExtensionBundle(f.install, process.getuid!(), f.digest)).toEqual([
    { name: f.name, version: '1.0.0', integrity: f.manifest.packages[0]!.integrity, packageTreeSha256: f.manifest.packages[0]!.packageTreeSha256 }]);
  await expect(summarizeArdentExtensionBundle(f.install, process.getuid!(), '0'.repeat(64))).rejects.toThrow('reviewed receipt');
  await expect(summarizeArdentExtensionBundle(f.install, process.getuid!(), undefined)).rejects.toThrow('receipt differ');
  const empty = await mkdtemp(join(tmpdir(), 'ardent-extension-')); dirs.push(empty);
  expect(await summarizeArdentExtensionBundle(empty, process.getuid!(), undefined)).toEqual([]);
});

it('adds Lucent to compatible installations, preserves other pins and refuses a conflicting archive', async () => {
  const core = { name: '@hivemagnus/ardent', version: lucentCore };
  expect(extendWithReviewedLucent(null, { ...core, version: '3.8.0' })).toBeNull();
  expect(extendWithReviewedLucent(null, { ...core, version: '3.6.0' })).toBeNull();
  expect(extendWithReviewedLucent(null, { ...core, name: '@example/ardent' })).toBeNull();
  const initial = extendWithReviewedLucent(null, core)!;
  expect(initial.manifest.packages).toEqual([{ ...reviewedLucent, archive: 'extension-0.tgz' }]);
  expect(extendWithReviewedLucent(initial, core)).toBe(initial);
  const retained = (await fixture()).bundle;
  const combined = extendWithReviewedLucent(retained, core)!;
  expect(combined.manifest.packages).toEqual([...retained.manifest.packages, { ...reviewedLucent, archive: 'extension-1.tgz' }]);
  combined.manifest.packages[1]!.integrity = retained.manifest.packages[0]!.integrity;
  expect(() => extendWithReviewedLucent(combined, core)).toThrow('Review the existing Lucent');
});

it('recognizes only the verified Lucent startup code on the Ardent version that classifies its journal', () => {
  const core = { name: '@hivemagnus/ardent', version: lucentCore };
  const plugins = [reviewedLucent.name];
  const bundle = extendWithReviewedLucent(null, core)!;
  expect(supportsStoppedLucent(plugins, bundle, core)).toBe(true);
  expect(supportsStoppedLucent(plugins, null, core)).toBe(false);
  expect(supportsStoppedLucent(plugins, bundle, { ...core, version: '3.6.0' })).toBe(false);
  // Ardent 3.8.0 does not classify the Lucent 0.2 tables.
  expect(supportsStoppedLucent(plugins, bundle, { ...core, version: '3.8.0' })).toBe(false);
  expect(supportsStoppedLucent([...plugins, './private-plugin.js'], bundle, core)).toBe(false);
  bundle.manifest.packages[0]!.packageTreeSha256 = '0'.repeat(64);
  expect(supportsStoppedLucent(plugins, bundle, core)).toBe(false);
});

it('keeps recognizing a stopped profile on the earlier reviewed pair and upgrades its archive in place', () => {
  const earlier = previouslyReviewedLucent.find(pin => pin.version === '0.1.0')!;
  const { core: earlierCore, ...pin } = earlier;
  const old = ardentExtensionManifestSchema.parse({ schemaVersion: 1, packages: [
    { name: '@example/other', version: '1.0.0', integrity: 'sha512-' + 'A'.repeat(86) + '==', packageTreeSha256: 'b'.repeat(64), archive: 'extension-0.tgz' },
    { ...pin, archive: 'extension-1.tgz' }] });
  const text = JSON.stringify(old) + '\n';
  const bundle = { manifest: old, text, sha256: 'c'.repeat(64) };
  const plugins = [reviewedLucent.name];
  expect(supportsStoppedLucent(plugins, bundle, { name: '@hivemagnus/ardent', version: earlierCore })).toBe(true);
  // The earlier archive on another core is not a reviewed pair.
  expect(supportsStoppedLucent(plugins, bundle, { name: '@hivemagnus/ardent', version: '3.8.0' })).toBe(false);
  const upgraded = extendWithReviewedLucent(bundle, { name: '@hivemagnus/ardent', version: lucentCore })!;
  expect(upgraded.manifest.packages).toEqual([old.packages[0], { ...reviewedLucent, archive: 'extension-1.tgz' }]);
  expect(supportsStoppedLucent(plugins, upgraded, { name: '@hivemagnus/ardent', version: lucentCore })).toBe(true);
  // An unknown Lucent archive is never replaced automatically.
  const tampered = { ...bundle, manifest: { ...old, packages: [old.packages[0]!, { ...old.packages[1]!, packageTreeSha256: '0'.repeat(64) }] } };
  expect(() => extendWithReviewedLucent(tampered, { name: '@hivemagnus/ardent', version: lucentCore })).toThrow('Review the existing Lucent');
});

it('recognizes earlier reviewed Lucent on its Ardent core and replaces it with the current review on upgrade', () => {
  const { core, ...pin } = previouslyReviewedLucent.find(item => item.version === '0.2.0')!;
  const manifest = ardentExtensionManifestSchema.parse({ schemaVersion: 1, packages: [{ ...pin, archive: 'extension-0.tgz' }] });
  const bundle = { manifest, text: JSON.stringify(manifest) + '\n', sha256: 'd'.repeat(64) };
  expect(supportsStoppedLucent([reviewedLucent.name], bundle, { name: '@hivemagnus/ardent', version: core })).toBe(true);
  // An earlier reviewed archive is recognized on each core it was reviewed with, and the current
  // reviewed archive only on the cores it was reviewed with.
  const { core: earlierCore, ...earlierPin } = previouslyReviewedLucent.find(item => item.core !== core)!;
  const earlier = ardentExtensionManifestSchema.parse({ schemaVersion: 1, packages: [{ ...earlierPin, archive: 'extension-0.tgz' }] });
  const earlierBundle = { manifest: earlier, text: JSON.stringify(earlier) + '\n', sha256: 'f'.repeat(64) };
  expect(supportsStoppedLucent([reviewedLucent.name], earlierBundle, { name: '@hivemagnus/ardent', version: earlierCore })).toBe(true);
  const current = ardentExtensionManifestSchema.parse({ schemaVersion: 1, packages: [{ ...reviewedLucent, archive: 'extension-0.tgz' }] });
  const currentBundle = { manifest: current, text: JSON.stringify(current) + '\n', sha256: 'e'.repeat(64) };
  const reviewedCores = [lucentCore, ...previouslyReviewedLucent.filter(item => item.version === reviewedLucent.version).map(item => item.core)];
  expect(supportsStoppedLucent([reviewedLucent.name], currentBundle, { name: '@hivemagnus/ardent', version: '3.8.0' })).toBe(reviewedCores.includes('3.8.0'));
  expect(extendWithReviewedLucent(currentBundle, { name: '@hivemagnus/ardent', version: lucentCore })).toBe(currentBundle);
  const upgraded = extendWithReviewedLucent(bundle, { name: '@hivemagnus/ardent', version: lucentCore })!;
  expect(upgraded.manifest.packages).toEqual([{ ...reviewedLucent, archive: 'extension-0.tgz' }]);
});

describe('the effective reviewed set (compiled pins plus a signed list)', () => {
  const signed: ReviewedExtension = { name: '@hivemagnus/lucent', version: '0.9.0', core: lucentCore,
    integrity: 'sha512-' + 'Q'.repeat(86) + '==', packageTreeSha256: 'f'.repeat(64), source: 'signed' };
  const effective = [...compiledReviewedExtensions, signed];
  const core = { name: '@hivemagnus/ardent', version: lucentCore };
  const { core: _core, source: _source, ...signedPin } = signed;

  it('selects the highest reviewed version for a core, compiled or signed', () => {
    expect(currentReviewedExtension(reviewedLucent.name, lucentCore, compiledReviewedExtensions)).toMatchObject({ version: reviewedLucent.version, source: 'compiled' });
    expect(currentReviewedExtension(reviewedLucent.name, lucentCore, effective)).toEqual(signed);
    // 0.10.0 sorts above 0.9.0 numerically.
    const later = { ...signed, version: '0.10.0' };
    expect(currentReviewedExtension(reviewedLucent.name, lucentCore, [...effective, { ...signed, version: '0.9.0' }, later])).toEqual(later);
    expect(currentReviewedExtension(reviewedLucent.name, '3.8.1', effective)).toMatchObject({ version: '0.2.2' });
    expect(currentReviewedExtension(reviewedLucent.name, '3.8.0', effective)).toBeUndefined();
    // A signed entry for a new core makes that core installable with Lucent.
    expect(extendWithReviewedLucent(null, { ...core, version: '3.9.0' }, [...effective, { ...signed, core: '3.9.0' }])!.manifest.packages)
      .toEqual([{ ...signedPin, archive: 'extension-0.tgz' }]);
  });

  it('installs the signed release and replaces an earlier reviewed archive in place', () => {
    expect(extendWithReviewedLucent(null, core, effective)!.manifest.packages).toEqual([{ ...signedPin, archive: 'extension-0.tgz' }]);
    const current = ardentExtensionManifestSchema.parse({ schemaVersion: 1, packages: [
      { name: '@example/other', version: '1.0.0', integrity: 'sha512-' + 'A'.repeat(86) + '==', packageTreeSha256: 'b'.repeat(64), archive: 'extension-0.tgz' },
      { ...reviewedLucent, archive: 'extension-1.tgz' }] });
    const bundle = { manifest: current, text: JSON.stringify(current) + '\n', sha256: 'c'.repeat(64) };
    const upgraded = extendWithReviewedLucent(bundle, core, effective)!;
    expect(upgraded.manifest.packages).toEqual([current.packages[0], { ...signedPin, archive: 'extension-1.tgz' }]);
    // Without the signed list the compiled pin stays current.
    expect(extendWithReviewedLucent(bundle, core)).toBe(bundle);
    expect(extendWithReviewedLucent(upgraded, core, effective)).toBe(upgraded);
  });

  it('recognizes a stopped profile on a signed-only release and refuses unknown or newer archives', () => {
    const manifest = ardentExtensionManifestSchema.parse({ schemaVersion: 1, packages: [{ ...signedPin, archive: 'extension-0.tgz' }] });
    const bundle = { manifest, text: JSON.stringify(manifest) + '\n', sha256: 'd'.repeat(64) };
    expect(supportsStoppedLucent([reviewedLucent.name], bundle, core, effective)).toBe(true);
    expect(supportsStoppedLucent([reviewedLucent.name], bundle, core)).toBe(false);
    expect(supportsStoppedLucent([reviewedLucent.name], bundle, { ...core, version: '3.8.1' }, effective)).toBe(false);
    // Once the list is gone, the signed-only archive is no longer reviewed: the upgrade stops for review.
    expect(() => extendWithReviewedLucent(bundle, core)).toThrow('Review the existing Lucent');
    // A reviewed archive newer than the current release for the target core is never downgraded.
    expect(() => extendWithReviewedLucent(bundle, { ...core, version: '3.8.1' }, effective)).toThrow('newer than the reviewed release');
  });
});
