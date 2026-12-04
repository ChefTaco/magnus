#!/usr/bin/env node
/**
 * Decide whether a change only moves pins (release versions, dependency pins, lockfiles, the generated
 * Ardent client, reviewed-extension and context-engine pins) or touches code. CI runs its heavy jobs
 * (native systemd, container images and Compose, upgrade end to end) for anything that is not pin-only.
 *
 * Conservative by construction: a path that is not listed below, a deleted or renamed file, a
 * package.json change outside a version or an existing dependency's pin, or a source change outside its
 * pin literals makes the change "full". See docs/PUBLISHING.md (CI paths).
 *
 *   node scripts/classify-pin-only.mjs --base <commit> [--head <commit>]
 *
 * prints `pin_only=true|false` (for $GITHUB_OUTPUT) and writes the reasons to standard error.
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Files any change to which is still pin-only: release notes, release manifests, lockfiles, the generated Ardent client, pin tests. */
const FREE = [
  /^CHANGELOG\.md$/u,
  /^UPGRADING\.md$/u,
  /^release\/\d+\.\d+\.\d+\.json$/u,
  /^(?:.+\/)?package-lock\.json$/u,
  /^(?:.+\/)?npm-shrinkwrap\.json$/u,
  /^services\/control-api\/agent-version\.json$/u,
  /^packages\/contracts\/src\/ardent-openapi\.ts$/u,
  /^packages\/agent\/src\/executors\/ardent-extensions\.test\.ts$/u,
  /^packages\/agent\/src\/executors\/ardent-context-adoption\.test\.ts$/u,
];
/** Files whose only change may be the version literals they pin. */
const LITERAL_ONLY = new Set([
  'packages/agent/build-context-bundle.mjs',
  'packages/agent/src/executors/ardent-context-adoption.ts',
]);
/** Files with a marked pin block: outside it nothing may change; inside it only pin entries (and comments). */
const PIN_BLOCK = new Set(['packages/agent/src/executors/ardent-extensions.ts']);
export const PIN_BLOCK_BEGIN = '// pin-only:begin';
export const PIN_BLOCK_END = '// pin-only:end';

/** package.json fields a pin change may set: the package version, release metadata and existing dependencies' pins. */
const PACKAGE_JSON_PINS = [
  /^version$/u,
  /^(?:dependencies|devDependencies|optionalDependencies|peerDependencies)\.[^.]+$/u,
  /^magnusRelease\.(?:version|summary|notesUrl)$/u,
  /^magnusRelease\.components\.[^.]+$/u,
];

const mask = text => text
  .replace(/'sha512-[A-Za-z0-9+/]{86}=='/gu, "'<integrity>'")
  .replace(/'[a-f0-9]{64}'/gu, "'<sha256>'")
  .replace(/'\d+\.\d+\.\d+'/gu, "'<version>'");
const comment = line => /^\s*(?:\/\/|\/\*\*?|\*\/|\*(?:\s|$))/u.test(line);

function packageJsonProblem(before, after) {
  let a, b;
  try { a = JSON.parse(before); b = JSON.parse(after); } catch { return 'is not valid JSON'; }
  const problems = [];
  const walk = (x, y, path) => {
    const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (object(x) && object(y)) {
      const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
      for (const key of keys) {
        const child = path ? `${path}.${key}` : key;
        if (!(key in x) || !(key in y)) problems.push(`${key in y ? 'adds' : 'removes'} ${child}`);
        else walk(x[key], y[key], child);
      }
      return;
    }
    if (JSON.stringify(x) === JSON.stringify(y)) return;
    if (typeof x !== 'string' || typeof y !== 'string' || !PACKAGE_JSON_PINS.some(pattern => pattern.test(path))) problems.push(`changes ${path}`);
  };
  walk(a, b, '');
  return problems.length ? problems.slice(0, 3).join(', ') : null;
}

function pinBlockProblem(before, after) {
  const split = text => {
    const lines = text.split('\n');
    const marker = (line, name) => line.trim() === name || line.trim().startsWith(`${name} `);
    const begin = lines.findIndex(line => marker(line, PIN_BLOCK_BEGIN)), end = lines.findIndex(line => marker(line, PIN_BLOCK_END));
    if (begin < 0 || end < begin || lines.filter(line => marker(line, PIN_BLOCK_BEGIN) || marker(line, PIN_BLOCK_END)).length !== 2) return null;
    return { outside: [...lines.slice(0, begin), ...lines.slice(end + 1)].join('\n'), inside: lines.slice(begin + 1, end) };
  };
  const a = split(before), b = split(after);
  if (!a || !b) return 'has no single pin-only block';
  if (a.outside !== b.outside) return 'changes code outside its pin-only block';
  const known = new Set(a.inside.filter(line => !comment(line)).map(mask));
  const added = b.inside.filter(line => !comment(line) && !known.has(mask(line)));
  return added.length ? `adds a line to its pin-only block that is not a pin entry: ${added[0].trim().slice(0, 80)}` : null;
}

/**
 * @param {{ path: string, status: string, before?: string, after?: string }[]} changes
 *   `status` is git's letter (A, M, D, R, C, T); `before`/`after` are the file contents for M.
 * @returns {{ pinOnly: boolean, reasons: string[] }}
 */
export function classify(changes) {
  const reasons = [];
  if (!changes.length) reasons.push('no file changes were found');
  for (const { path, status, before, after } of changes) {
    if (FREE.some(pattern => pattern.test(path))) {
      if (!['A', 'M'].includes(status) || (status === 'A' && !path.startsWith('release/'))) reasons.push(`${path}: ${status === 'A' ? 'added' : 'deleted, renamed or retyped'}`);
      continue;
    }
    const known = /^(?:.+\/)?package\.json$/u.test(path) || LITERAL_ONLY.has(path) || PIN_BLOCK.has(path);
    if (!known) { reasons.push(`${path}: not a pin file`); continue; }
    if (status !== 'M' || before === undefined || after === undefined) { reasons.push(`${path}: ${status === 'M' ? 'unreadable' : 'added, deleted or renamed'}`); continue; }
    let problem = null;
    if (path.endsWith('package.json')) problem = packageJsonProblem(before, after);
    else if (LITERAL_ONLY.has(path)) problem = mask(before) === mask(after) ? null : 'changes more than its version pins';
    else problem = pinBlockProblem(before, after);
    if (problem) reasons.push(`${path}: ${problem}`);
  }
  return { pinOnly: reasons.length === 0, reasons };
}

const git = (args, options = {}) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...options });

/** The changes between two commits' trees, with contents where the classification reads them. */
export function changesBetween(base, head, run = git) {
  const fields = run(['diff', '--no-renames', '--name-status', '-z', base, head]).split('\0').filter(Boolean);
  const changes = [];
  for (let index = 0; index < fields.length; index += 2) {
    const status = fields[index].charAt(0), path = fields[index + 1];
    const change = { path, status };
    if (status === 'M' && !FREE.some(pattern => pattern.test(path))) {
      change.before = run(['show', `${base}:${path}`]);
      change.after = run(['show', `${head}:${path}`]);
    }
    changes.push(change);
  }
  return changes;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  const base = option('--base'), head = option('--head') ?? 'HEAD';
  let result;
  if (!base || /^0+$/u.test(base)) result = { pinOnly: false, reasons: ['no base commit to compare with'] };
  else {
    try { result = classify(changesBetween(base, head)); }
    catch (error) { result = { pinOnly: false, reasons: [`the diff could not be read: ${error.message.split('\n')[0]}`] }; }
  }
  console.error(result.pinOnly ? 'Pin-only change: the heavy CI jobs are skipped.' : `Full CI:\n${result.reasons.slice(0, 20).map(reason => `  - ${reason}`).join('\n')}`);
  console.log(`pin_only=${result.pinOnly}`);
}
