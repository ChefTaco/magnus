#!/usr/bin/env node
// Checks that the container images of a release tag may be pushed on their own: Publish to npm,
// run by hand with `images_for_tag`, after a tag run published npm but pushed no image. The checkout
// in `--root` must be that tag, on main, and every npm package of its version must already be
// published: images still follow npm and never precede it.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishedVersionExists, readReleasePackages } from './publish-packages.mjs';

export const RELEASE_TAG = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export async function checkImageRelease({ root, tag, git, fetcher = fetch }) {
  if (typeof tag !== 'string' || !RELEASE_TAG.test(tag)) throw new Error('images_for_tag must be a release tag such as v1.2.3');
  const packages = readReleasePackages(root);
  const { version } = packages[0];
  if (`v${version}` !== tag) throw new Error(`${tag} does not match the release version ${version} of the checkout`);
  const head = git('rev-parse', 'HEAD');
  if (git('rev-parse', `refs/tags/${tag}^{commit}`) !== head) throw new Error(`The checkout is not ${tag}`);
  try {
    git('merge-base', '--is-ancestor', head, 'refs/remotes/origin/main');
  } catch {
    throw new Error(`${tag} is not on main`);
  }
  const missing = [];
  for (const pkg of packages) if (!(await publishedVersionExists(pkg.name, version, fetcher))) missing.push(pkg.name);
  if (missing.length) throw new Error(`Not on npm yet: ${missing.join(', ')}. Images are pushed only after the npm publication`);
  return version;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = name => { const at = args.indexOf(name); return at === -1 ? undefined : args[at + 1]; };
  const root = resolve(option('--root') ?? '.');
  const git = (...gitArgs) => execFileSync('git', ['-C', root, ...gitArgs], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    const version = await checkImageRelease({ root, tag: option('--tag'), git });
    console.log(`${version}: tag on main, every npm package published; images may follow`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
