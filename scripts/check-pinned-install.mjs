#!/usr/bin/env node
/**
 * The pinned published packages install as a node installs them. CI runs this on every change (it is the
 * fast check of a pin-only change; see docs/PUBLISHING.md):
 *
 * 1. The packed agent installs from its tarball with its shrinkwrap (check-packed-agent.mjs).
 * 2. The Ardent release its shrinkwrap pins is fetched like the host installer stages it (`npm pack` of
 *    the pinned version) and its SHA-512 must equal the shrinkwrap integrity.
 * 3. Every reviewed Lucent pin compiled into the packed agent is fetched the same way: the archive must
 *    match its pinned integrity, and the extracted package its packageTreeSha256, computed by the packed
 *    agent's own packageTreeDigest.
 *
 * Build the contracts and the agent first. Needs the public npm registry.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installPackedAgent, pack } from './check-packed-agent.mjs';

const sri = bytes => 'sha512-' + createHash('sha512').update(bytes).digest('base64');

/** `npm pack name@version` from the public registry with an empty npm configuration, as the installers do. */
export function fetchPublished(name, version, directory) {
  mkdirSync(directory, { recursive: true });
  for (const file of ['user.npmrc', 'global.npmrc']) writeFileSync(join(directory, file), '');
  const [report] = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--loglevel=error', '--registry=https://registry.npmjs.org/',
    `--userconfig=${join(directory, 'user.npmrc')}`, `--globalconfig=${join(directory, 'global.npmrc')}`,
    `--cache=${join(directory, 'npm-cache')}`, '--pack-destination', directory, `${name}@${version}`],
  { cwd: directory, encoding: 'utf8', timeout: 180_000 }));
  return join(directory, report.filename);
}

export async function checkPinnedPackages(candidate, manifest, work, fetcher = fetchPublished, log = console.log) {
  const lock = JSON.parse(readFileSync(join(candidate, 'npm-shrinkwrap.json'), 'utf8'));
  const ardent = lock.packages['node_modules/@hivemagnus/ardent'];
  assert.ok(ardent, 'The agent shrinkwrap pins no Ardent release');
  assert.equal(ardent.version, manifest.devDependencies?.['@hivemagnus/ardent'], 'The shrinkwrap Ardent version differs from the agent package pin');
  assert.equal(ardent.resolved, `https://registry.npmjs.org/@hivemagnus/ardent/-/ardent-${ardent.version}.tgz`);
  const staged = fetcher('@hivemagnus/ardent', ardent.version, join(work, 'ardent'));
  assert.equal(sri(readFileSync(staged)), ardent.integrity, `The published Ardent ${ardent.version} differs from the shrinkwrap integrity`);
  log(`Staged Ardent ${ardent.version} matches the shrinkwrap integrity`);

  const extensions = await import(pathToFileURL(join(candidate, 'dist/executors/ardent-extensions.js')).href);
  const { packageTreeDigest } = await import(pathToFileURL(join(candidate, 'dist/executors/ardent-manager.js')).href);
  if (extensions.lucentCore !== ardent.version)
    console.log(`::warning::The reviewed Lucent core (${extensions.lucentCore}) is not the staged Ardent ${ardent.version}: new agents get no reviewed Lucent`);
  const pins = new Map();
  for (const pin of [extensions.reviewedLucent, ...extensions.previouslyReviewedLucent]) {
    const key = `${pin.name}@${pin.version}`, known = pins.get(key);
    if (known) assert.deepEqual([known.integrity, known.packageTreeSha256], [pin.integrity, pin.packageTreeSha256], `${key} is pinned with two digests`);
    else pins.set(key, pin);
  }
  for (const [key, pin] of pins) {
    const directory = join(work, 'reviewed', key.replace(/[@/]/gu, '_'));
    const archive = fetcher(pin.name, pin.version, directory);
    assert.equal(sri(readFileSync(archive)), pin.integrity, `The published ${key} differs from its reviewed integrity`);
    const extracted = join(directory, 'extracted');
    mkdirSync(extracted);
    execFileSync('tar', ['-xzf', archive, '-C', extracted, '--no-same-owner']);
    assert.equal(await packageTreeDigest(join(extracted, 'package')), pin.packageTreeSha256, `The published ${key} package tree differs from its reviewed digest`);
    log(`Reviewed ${key} matches its pinned integrity and package tree`);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const root = resolve(import.meta.dirname, '..');
  const work = mkdtempSync(join(tmpdir(), 'magnus-pinned-install-'));
  try {
    await installPackedAgent(pack(join(root, 'packages/agent'), work), pack(join(root, 'packages/contracts'), work),
      (candidate, manifest) => checkPinnedPackages(candidate, manifest, join(work, 'published')));
    console.log('Pinned packages: the packed agent, its staged Ardent and every reviewed extension pin match the published bytes');
  } finally { rmSync(work, { recursive: true, force: true }); }
}
