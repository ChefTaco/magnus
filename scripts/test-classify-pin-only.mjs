import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classify } from './classify-pin-only.mjs';

const repo = resolve(fileURLToPath(new URL('..', import.meta.url)));
const read = path => readFileSync(join(repo, path), 'utf8');
const extensions = 'packages/agent/src/executors/ardent-extensions.ts';
const integrity = letter => `sha512-${letter.repeat(86)}==`;

test('a release bump with lockfiles, notes, manifests and dependency pins is pin-only', () => {
  const pkg = read('packages/agent/package.json');
  const manifest = JSON.parse(pkg);
  const bumped = structuredClone(manifest);
  bumped.version = '99.0.0';
  bumped.dependencies['@hivemagnus/magnus-contracts'] = '99.0.0';
  bumped.devDependencies['@hivemagnus/ardent'] = '99.1.0';
  const installer = JSON.parse(read('packages/magnus/package.json'));
  const release = structuredClone(installer);
  release.magnusRelease.version = '99.0.0';
  release.magnusRelease.summary = 'Something new.';
  for (const name of Object.keys(release.magnusRelease.components)) release.magnusRelease.components[name] = '99.0.0';
  const result = classify([
    { path: 'CHANGELOG.md', status: 'M' }, { path: 'UPGRADING.md', status: 'M' }, { path: 'release/99.0.0.json', status: 'A' },
    { path: 'package-lock.json', status: 'M' }, { path: 'packages/agent/npm-shrinkwrap.json', status: 'M' },
    { path: 'services/control-api/agent-version.json', status: 'M' }, { path: 'packages/contracts/src/ardent-openapi.ts', status: 'M' },
    { path: 'packages/agent/package.json', status: 'M', before: pkg, after: JSON.stringify(bumped, null, 2) + '\n' },
    { path: 'packages/magnus/package.json', status: 'M', before: JSON.stringify(installer), after: JSON.stringify(release) },
  ]);
  assert.deepEqual(result, { pinOnly: true, reasons: [] });
});

test('new reviewed extension pins and engine pins are pin-only; code in the pin block is not', () => {
  const before = read(extensions);
  const after = before
    .replace(/export const lucentCore = '[^']+';/u, "export const lucentCore = '3.9.0';")
    .replace(/(export const reviewedLucent = \{\n {2}name: '@hivemagnus\/lucent', version: )'[^']+'/u, "$1'0.3.0'")
    .replace('export const previouslyReviewedLucent = [\n', `export const previouslyReviewedLucent = [
  // A new comment about the earlier pin.
  { name: '@hivemagnus/lucent', version: '0.2.2', core: '3.8.3',
    integrity: '${integrity('B')}',
    packageTreeSha256: '${'e'.repeat(64)}' },
`);
  assert.notEqual(after, before);
  const adoption = 'packages/agent/src/executors/ardent-context-adoption.ts', bundle = 'packages/agent/build-context-bundle.mjs';
  const engine = read(adoption), builder = read(bundle);
  assert.deepEqual(classify([
    { path: extensions, status: 'M', before, after },
    { path: 'packages/agent/src/executors/ardent-extensions.test.ts', status: 'M' },
    { path: adoption, status: 'M', before: engine, after: engine.replaceAll("'0.8.1'", "'0.8.2'") },
    { path: bundle, status: 'M', before: builder, after: builder.replaceAll("'0.8.1'", "'0.8.2'") },
  ]), { pinOnly: true, reasons: [] });

  const code = after.replace("export const lucentCore = '3.9.0';", "export const lucentCore = '3.9.0';\nexport const extra = process.env['X'];");
  assert.match(classify([{ path: extensions, status: 'M', before, after: code }]).reasons[0], /not a pin entry/u);
  const outside = after.replace('const samePin', 'const samePinCode');
  assert.match(classify([{ path: extensions, status: 'M', before, after: outside }]).reasons[0], /outside its pin-only block/u);
  const unmarked = after.replace('// pin-only:end\n', '');
  assert.match(classify([{ path: extensions, status: 'M', before, after: unmarked }]).reasons[0], /no single pin-only block/u);
  assert.match(classify([{ path: adoption, status: 'M', before: engine, after: engine.replace('z.literal', 'z.string().or(z.literal') }]).reasons[0], /more than its version pins/u);
});

test('anything else, and package.json changes beyond pins, run the full CI', () => {
  const pkg = read('packages/agent/package.json'), manifest = JSON.parse(pkg);
  const withScript = { ...manifest, scripts: { ...manifest.scripts, build: 'true' } };
  const withDependency = { ...manifest, dependencies: { ...manifest.dependencies, 'left-pad': '1.3.0' } };
  const launcher = { ...manifest, magnusAgent: { ...manifest.magnusAgent, minLauncher: 99 } };
  const cases = [
    [{ path: 'packages/agent/src/executors/ardent-manager.ts', status: 'M', before: 'a', after: 'b' }, /not a pin file/u],
    [{ path: '.github/workflows/ci.yml', status: 'M', before: 'a', after: 'b' }, /not a pin file/u],
    [{ path: 'scripts/classify-pin-only.mjs', status: 'M', before: 'a', after: 'b' }, /not a pin file/u],
    [{ path: 'packages/agent/package.json', status: 'M', before: pkg, after: JSON.stringify(withScript) }, /changes scripts\.build/u],
    [{ path: 'packages/agent/package.json', status: 'M', before: pkg, after: JSON.stringify(withDependency) }, /adds dependencies\.left-pad/u],
    [{ path: 'packages/agent/package.json', status: 'M', before: pkg, after: JSON.stringify(launcher) }, /changes magnusAgent\.minLauncher/u],
    [{ path: 'packages/agent/package.json', status: 'A', after: pkg }, /added, deleted or renamed/u],
    [{ path: 'package-lock.json', status: 'D' }, /deleted/u],
    [{ path: 'docs/new.md', status: 'A' }, /not a pin file/u],
    [{ path: 'release/notes.json', status: 'A' }, /not a pin file/u],
  ];
  for (const [change, reason] of cases) {
    const result = classify([{ path: 'CHANGELOG.md', status: 'M' }, change]);
    assert.equal(result.pinOnly, false, change.path);
    assert.match(result.reasons.join('\n'), reason);
  }
  assert.equal(classify([]).pinOnly, false);
});
