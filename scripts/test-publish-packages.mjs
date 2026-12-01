import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse } from 'yaml';
import { checkImageRelease } from './check-image-release.mjs';
import { PACKAGE_DIRECTORIES, UNPUBLISHED_DIRECTORIES, assertBootstrapMode, distTagFor, latestDistTag, publishedVersionExists, publishPackages } from './publish-packages.mjs';

function releaseFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'magnus-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{"version":"1.0.1","private":true}');
  for (const [index, directory] of PACKAGE_DIRECTORIES.entries()) {
    mkdirSync(join(root, directory), { recursive: true });
    writeFileSync(join(root, directory, 'package.json'), JSON.stringify({
      name: `@example/package-${index}`, version: '1.0.1', publishConfig: { access: 'public' },
      ...(index ? { dependencies: { '@example/package-0': '1.0.1' } } : {}),
      ...(directory === 'packages/magnus' ? { magnusRelease: { version: '1.0.1', components: { '@example/package-0': '1.0.1' } } } : {}),
    }));
  }
  for (const [index, directory] of UNPUBLISHED_DIRECTORIES.entries()) {
    mkdirSync(join(root, directory), { recursive: true });
    writeFileSync(join(root, directory, 'package.json'), JSON.stringify({ name: `@example/unpublished-${index}`, version: '1.0.1', private: true }));
  }
  writeFileSync(join(root, 'services/control-api/agent-version.json'), '{"version":"1.0.1"}');
  return root;
}

test('only an explicit 404 means a version is absent; other registry failures stop publication', async () => {
  assert.equal(await publishedVersionExists('@example/package', '1.0.1', async (url, options) => {
    assert.equal(url, 'https://registry.npmjs.org/%40example%2Fpackage/1.0.1');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers, undefined);
    return new Response('', { status: 404 });
  }), false);
  assert.equal(await publishedVersionExists('@example/package', '1.0.1', async () =>
    Response.json({ name: '@example/package', version: '1.0.1' })), true);
  for (const status of [401, 403, 429, 500, 503]) {
    await assert.rejects(publishedVersionExists('@example/package', '1.0.1', async () => new Response('', { status })), new RegExp(`HTTP ${status}`));
  }
  await assert.rejects(publishedVersionExists('@example/package', '1.0.1', async () => Response.json({})), /Unexpected npm metadata/);
  await assert.rejects(publishedVersionExists('@example/package', '1.0.1', async () => { throw new Error('connection failed'); }), /connection failed/);
});

test('bootstrap requires explicit real publication and an environment credential without exposing its value', () => {
  const credential = 'fixture-bootstrap-credential';
  assert.throws(() => assertBootstrapMode(true, true, credential), error => {
    assert.match(error.message, /disable dry_run explicitly/);
    assert.ok(!error.message.includes(credential));
    return true;
  });
  assert.throws(() => assertBootstrapMode(false, true, ''), /NPM_BOOTSTRAP_TOKEN/);
  assert.doesNotThrow(() => assertBootstrapMode(false, true, credential));
  assert.doesNotThrow(() => assertBootstrapMode(false, false, undefined));
  assert.doesNotThrow(() => assertBootstrapMode(true, false, undefined));
});

test('the workflow exposes a bootstrap credential only to the final, explicitly selected publication step', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8'));
  const job = workflow.jobs.publish;
  assert.equal(job.environment, 'npm-publish');
  assert.equal(workflow.on.workflow_dispatch.inputs.bootstrap.default, false);
  const steps = job.steps;
  const publication = steps.at(-1);
  assert.equal(publication.run, 'node scripts/publish-packages.mjs');
  assert.ok(steps.some(step => step.run === 'node scripts/check-publish-environment.mjs' && step.if === "env.DRY_RUN != 'true'"));
  assert.match(publication.env.NODE_AUTH_TOKEN, /github.event_name == 'workflow_dispatch' && inputs.bootstrap && !inputs.dry_run && secrets.NPM_BOOTSTRAP_TOKEN/);
  const credentialPaths = [];
  function visit(value, path = []) {
    if (typeof value === 'string' && value.includes('secrets.NPM_BOOTSTRAP_TOKEN')) credentialPaths.push(path.join('.'));
    else if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) visit(child, [...path, key]);
  }
  visit(workflow);
  assert.deepEqual(credentialPaths, [`jobs.publish.steps.${steps.length - 1}.env.NODE_AUTH_TOKEN`]);
});

test('real publication requires the version tag and checks all packages before any mutation', async t => {
  const root = releaseFixture(t);
  const options = { root, dryRun: false, ref: 'refs/tags/v1.0.1' };
  let lookups = 0;
  let publications = 0;
  const run = () => { publications++; };
  await assert.rejects(publishPackages({ ...options, ref: 'refs/heads/main', run }), /matching release tag/);
  await assert.rejects(publishPackages({ ...options, ref: 'refs/tags/v1.0.0', run }), /matching release tag/);
  await assert.rejects(publishPackages({ ...options, run, fetcher: async () => {
    lookups++;
    return new Response('', { status: lookups === PACKAGE_DIRECTORIES.length ? 503 : 404 });
  } }), /HTTP 503/);
  assert.equal(lookups, PACKAGE_DIRECTORIES.length);
  assert.equal(publications, 0);
});

test('dry runs validate all packages without version lookups or provenance publication, under the tag a release would use', async t => {
  const root = releaseFixture(t);
  const calls = [];
  await publishPackages({ root, dryRun: true, ref: 'refs/heads/main', fetcher: async url => {
    if (!url.endsWith('/dist-tags')) throw new Error('unexpected registry lookup');
    return Response.json({ latest: url.includes('package-0') ? '2.0.0' : '1.0.0' });
  }, run: (...args) => calls.push(args) });
  assert.equal(calls.length, PACKAGE_DIRECTORIES.length);
  assert.equal(PACKAGE_DIRECTORIES.at(-1), 'packages/magnus');
  assert.deepEqual(calls[0][1], ['publish', '--dry-run', '--tag', 'maintenance-1.0', '--ignore-scripts', '--access', 'public', '--registry', 'https://registry.npmjs.org/']);
  assert.deepEqual(calls[1][1].slice(0, 3), ['publish', '--dry-run', '--tag']);
  assert.equal(calls[1][1][3], 'latest');
  assert.equal(calls[0][2].cwd, join(root, PACKAGE_DIRECTORIES[0]));
});

test('release metadata mismatches stop before calling npm', async t => {
  const root = releaseFixture(t);
  const options = { root, dryRun: true, run: () => assert.fail('npm must not run') };
  writeFileSync(join(root, 'services/control-api/agent-version.json'), '{"version":"0.0.0"}');
  await assert.rejects(publishPackages(options), /bundled agent version/);
  writeFileSync(join(root, 'services/control-api/agent-version.json'), '{"version":"1.0.1"}');
  writeFileSync(join(root, 'apps/dashboard/package.json'), JSON.stringify({
    name: '@example/package-5', version: '1.0.1', publishConfig: { access: 'public' },
    devDependencies: { '@example/package-0': '1.0.0' },
  }));
  await assert.rejects(publishPackages(options), /must depend on/);
  writeFileSync(join(root, 'apps/dashboard/package.json'), JSON.stringify({
    name: '@example/package-5', version: '1.0.1', publishConfig: { access: 'public' },
  }));
  writeFileSync(join(root, 'packages/contracts/package.json'), JSON.stringify({
    name: '@example/package-0', version: '1.0.0', publishConfig: { access: 'public' },
  }));
  await assert.rejects(publishPackages(options), /same valid version/);
  await assert.rejects(publishPackages({ ...options, dryRun: undefined }), /explicit boolean/);
});

test('a workspace outside npm stays private and on the release version, and is bundled by whatever needs it', async t => {
  const options = (root) => ({ root, dryRun: true, run: () => assert.fail('npm must not run') });
  const stray = releaseFixture(t);
  writeFileSync(join(stray, UNPUBLISHED_DIRECTORIES[0], 'package.json'), JSON.stringify({ name: '@example/unpublished-0', version: '1.0.1' }));
  await assert.rejects(publishPackages(options(stray)), /must be private/);
  const behind = releaseFixture(t);
  writeFileSync(join(behind, UNPUBLISHED_DIRECTORIES[0], 'package.json'), JSON.stringify({ name: '@example/unpublished-0', version: '1.0.0', private: true }));
  await assert.rejects(publishPackages(options(behind)), /must be private/);

  const needs = (bundleDependencies) => JSON.stringify({ name: '@example/package-4', version: '1.0.1', publishConfig: { access: 'public' },
    dependencies: { '@example/unpublished-0': '1.0.1' }, ...(bundleDependencies ? { bundleDependencies } : {}) });
  const root = releaseFixture(t);
  writeFileSync(join(root, 'services/control-api/package.json'), needs());
  await assert.rejects(publishPackages(options(root)), /must bundle @example\/unpublished-0/);
  writeFileSync(join(root, 'services/control-api/package.json'), needs(['@example/unpublished-0']));
  let publications = 0;
  await publishPackages({ root, dryRun: true, fetcher: async () => new Response('', { status: 404 }), run: () => { publications++; } });
  assert.equal(publications, PACKAGE_DIRECTORIES.length);
});

test('real publication skips existing versions and stops on the first publish failure', async t => {
  const root = releaseFixture(t);
  const calls = [];
  await assert.rejects(publishPackages({ root, dryRun: false, ref: 'refs/tags/v1.0.1', fetcher: async url =>
    url.includes('package-0/') ? Response.json({ name: '@example/package-0', version: '1.0.1' }) : new Response('', { status: 404 }),
  run: (...args) => { calls.push(args); throw new Error('publish failed'); } }), /publish failed/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2].cwd, join(root, PACKAGE_DIRECTORIES[1]));
  assert.ok(calls[0][1].includes('--provenance'));
});

test('a release older than npm latest is published under a maintenance tag, never as latest', async t => {
  assert.equal(distTagFor('1.0.1', null), 'latest');
  assert.equal(distTagFor('1.0.1', '1.0.0'), 'latest');
  assert.equal(distTagFor('2.0.0', '1.9.9'), 'latest');
  assert.equal(distTagFor('2.10.3', '3.0.0'), 'maintenance-2.10');
  assert.equal(distTagFor('2.9.2', '2.10.3'), 'maintenance-2.9');
  assert.equal(await latestDistTag('@example/package', async url => {
    assert.equal(url, 'https://registry.npmjs.org/-/package/%40example%2Fpackage/dist-tags');
    return Response.json({ latest: '3.0.0', 'maintenance-2.10': '2.10.3' });
  }), '3.0.0');
  assert.equal(await latestDistTag('@example/package', async () => new Response('', { status: 404 })), null);
  await assert.rejects(latestDistTag('@example/package', async () => new Response('', { status: 503 })), /HTTP 503/);
  await assert.rejects(latestDistTag('@example/package', async () => Response.json({ latest: 'not a version' })), /Unexpected npm dist-tags/);

  const root = releaseFixture(t);
  const calls = [];
  await publishPackages({ root, dryRun: false, ref: 'refs/tags/v1.0.1', run: (...args) => calls.push(args), fetcher: async url =>
    url.includes('dist-tags') ? Response.json({ latest: url.includes('package-0') ? '2.0.0' : '1.0.0' }) : new Response('', { status: 404 }) });
  assert.equal(calls.length, PACKAGE_DIRECTORIES.length);
  assert.deepEqual(calls[0][1].slice(0, 4), ['publish', '--provenance', '--tag', 'maintenance-1.0']);
  assert.deepEqual(calls[1][1].slice(0, 4), ['publish', '--provenance', '--tag', 'latest']);
});

test('the images job scans the digest it pushed and asks for no OIDC token', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8'));
  const job = workflow.jobs.images;
  assert.equal(job.permissions['id-token'], undefined);
  const names = job.steps.map(step => step.name);
  const push = job.steps.find(step => step.name === 'Build and push');
  const scan = job.steps.find(step => step.name === 'Execute and scan the published digest');
  assert.equal(push.id, 'push');
  assert.ok(names.indexOf(scan.name) > names.indexOf(push.name));
  assert.equal(scan.if, "env.DRY_RUN != 'true'");
  assert.match(scan.env.IMAGE_REF, /@\$\{\{ steps\.push\.outputs\.digest \}\}$/);
  assert.match(scan.run, /--image-src remote --platform "linux\/\$arch"[\s\S]*--exit-code 1 "\$IMAGE_REF"/);
  // The classic image store refuses a second platform under the same pulled digest: each
  // architecture's local copy is removed before the next one is pulled.
  assert.match(scan.run, /for arch in amd64 arm64; do\s+docker pull --platform "linux\/\$arch" "\$IMAGE_REF"[\s\S]*docker image rm "\$IMAGE_REF"[\s\S]*done/);
  assert.equal(names.at(-1), 'Retain unfiltered security reports');
  // No tag exists until the scan passed: push by digest, then move the tags to that digest.
  assert.equal(push.with.tags, undefined);
  assert.match(push.with.outputs, /push-by-digest=true/);
  const promote = job.steps.find(step => step.name === 'Tag the scanned digest');
  assert.ok(names.indexOf(promote.name) > names.indexOf(scan.name));
  assert.equal(promote.if, "env.DRY_RUN != 'true'");
  assert.equal(promote.env.IMAGE_REF, scan.env.IMAGE_REF);
  assert.match(promote.run, /imagetools create "\$\{args\[@\]\}" "\$IMAGE_REF"/);
});

test('nothing is published before the full CI set and the image checks passed for this tree', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8'));
  const { gate, ci, publish, images } = workflow.jobs;
  assert.equal(gate.environment, undefined);
  assert.match(gate.steps.at(-1).run, /find-ci-gate\.mjs --tree/);
  assert.equal(ci.uses, './.github/workflows/ci.yml');
  assert.equal(ci.if, "needs.gate.outputs.reuse != 'true'");
  assert.deepEqual(publish.needs, ['gate', 'ci', 'image-check']);
  assert.match(publish.if, /needs\.gate\.result == 'success'/);
  assert.match(publish.if, /needs\.image-check\.result == 'success'/);
  assert.match(publish.if, /needs\.gate\.outputs\.reuse == 'true' \|\| needs\.ci\.result == 'success'/);
  assert.equal(images.needs, 'publish');
  // publish runs with always() and CI skips when a run is reused: the images job must check
  // publish's result itself, or the skipped CI job skips it too.
  assert.match(images.if, /^!cancelled\(\) && \(needs\.publish\.result == 'success'/);
  // The image check pushes nothing and logs in nowhere.
  const check = JSON.stringify(workflow.jobs['image-check']);
  assert.doesNotMatch(check, /login-action|build-push-action|imagetools|"packages":"write"/);
  const called = parse(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  assert.ok(called.on.workflow_call);
  assert.equal(called.on.push.tags, undefined);
});

test('an images-only run skips every npm step and pushes only after its tag check', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8'));
  const { gate, publish, images } = workflow.jobs;
  assert.equal(workflow.on.workflow_dispatch.inputs.images_for_tag.default, '');
  const notImagesOnly = "github.event_name != 'workflow_dispatch' || inputs.images_for_tag == ''";
  assert.equal(gate.if, notImagesOnly);
  assert.equal(workflow.jobs['image-check'].if, notImagesOnly);
  // publish needs a successful gate, so it cannot run in an images-only run.
  assert.match(publish.if, /needs\.gate\.result == 'success'/);
  assert.match(images.if, /inputs\.images_for_tag != '' && needs\.publish\.result == 'skipped'/);
  const names = images.steps.map(step => step.name);
  const check = images.steps.find(step => step.name === 'Require the tag on main and on npm');
  assert.equal(check.env.TAG, '${{ inputs.images_for_tag }}');
  assert.match(check.run, /check-image-release\.mjs --root \. --tag "\$TAG"\s+rm -rf \.release-check/);
  assert.ok(names.indexOf(check.name) < names.indexOf('Log in to GHCR'));
  assert.ok(names.indexOf(check.name) < names.indexOf('Build and push'));
});

test('images of a tag follow only its npm publication, on main', async t => {
  const root = releaseFixture(t);
  const git = (state = {}) => (...args) => {
    if (args[0] === 'rev-parse') return args[1] === 'HEAD' ? 'aaa' : (state.tagCommit ?? 'aaa');
    if (args[0] === 'merge-base' && state.offMain) throw new Error('not ancestor');
    return '';
  };
  const fetcher = async url => {
    const name = decodeURIComponent(url.split('/')[3]);
    return Response.json({ name, version: '1.0.1' });
  };
  assert.equal(await checkImageRelease({ root, tag: 'v1.0.1', git: git(), fetcher }), '1.0.1');
  await assert.rejects(checkImageRelease({ root, tag: 'main', git: git(), fetcher }), /release tag/);
  await assert.rejects(checkImageRelease({ root, tag: 'v1.0.2', git: git(), fetcher }), /does not match/);
  await assert.rejects(checkImageRelease({ root, tag: 'v1.0.1', git: git({ tagCommit: 'bbb' }), fetcher }), /checkout is not v1\.0\.1/);
  await assert.rejects(checkImageRelease({ root, tag: 'v1.0.1', git: git({ offMain: true }), fetcher }), /not on main/);
  await assert.rejects(checkImageRelease({ root, tag: 'v1.0.1', git: git(), fetcher: async url =>
    url.includes('package-0') ? new Response('', { status: 404 }) : fetcher(url) }), /Not on npm yet: @example\/package-0/);
});
