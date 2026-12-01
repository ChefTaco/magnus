#!/usr/bin/env node
/**
 * Gate reuse for the publish workflow: find a Magnus CI run on `main` (a push, the nightly schedule or a
 * manual run, so only merged code) whose commit has exactly the tree being published and in which every
 * job passed, the heavy ones included: a pin-only run, which skips them, never counts. A run of that
 * tree that is still going is awaited, up to --wait-minutes, unless it already skipped or failed one of
 * them. Anything else (no such run, a failed or cancelled one, an API error) means the publish workflow
 * runs the whole CI workflow on the release commit.
 *
 *   GH_TOKEN=... GITHUB_REPOSITORY=owner/repo node scripts/find-ci-gate.mjs --tree <tree sha> [--wait-minutes 20]
 *
 * prints `reuse=true|false` and `run=<url>` for $GITHUB_OUTPUT; the reasoning goes to standard error.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CI_WORKFLOW = '.github/workflows/ci.yml';
/** Every job of the full path: aggregate, Verify (the publish Gates checks) and the heavy jobs. */
export const REQUIRED_JOBS = ['CI result', 'Secrets and private data', 'Verify (Node 24.22.3)', 'Verify (Node 26.13.1)',
  'Pinned packages install like a node', 'Native systemd, root and Docker tests', 'Container images and Compose',
  'Upgrade end to end (Node 24.22.3)', 'Upgrade end to end (Node 26.13.1)'];
const MAIN_EVENTS = new Set(['push', 'schedule', 'workflow_dispatch']);

/** The newest main-branch run (push, nightly or manual) of the CI workflow for this tree, or null. */
export function matchingRun(runs, { repository, tree }) {
  return runs
    .filter(run => run.path === CI_WORKFLOW && MAIN_EVENTS.has(run.event) && run.head_branch === 'main'
      && run.repository?.full_name === repository && run.head_repository?.full_name === repository
      && run.head_commit?.tree_id === tree)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0] ?? null;
}

/** Why the jobs of a completed run do not stand in for the full CI set, or null when they do. */
export function jobsProblem(jobs) {
  for (const name of REQUIRED_JOBS) {
    const job = jobs.find(item => item.name === name);
    if (!job) return `the run has no "${name}" job`;
    if (job.status !== 'completed' || job.conclusion !== 'success') return `"${name}" did not succeed (${job.conclusion ?? job.status})`;
  }
  const failed = jobs.find(job => job.status === 'completed' && !['success', 'skipped'].includes(job.conclusion));
  return failed ? `"${failed.name}" ended ${failed.conclusion}` : null;
}

async function api(path, token, fetcher) {
  const base = process.env.GITHUB_API_URL || 'https://api.github.com';
  const response = await fetcher(`${base}${path}`, { headers: {
    accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' } });
  if (!response.ok) throw new Error(`GitHub API ${path.split('?')[0]} answered ${response.status}`);
  return response.json();
}

export async function findGate({ repository, tree, token, waitMinutes = 20, fetcher = fetch, sleep = ms => new Promise(done => setTimeout(done, ms)), now = Date.now, log = console.error }) {
  if (!/^[0-9a-f]{40}$/u.test(tree ?? '')) return { reuse: false, reason: 'no tree to match' };
  if (!token || !/^[\w.-]+\/[\w.-]+$/u.test(repository ?? '')) return { reuse: false, reason: 'no repository or token' };
  const deadline = now() + waitMinutes * 60_000;
  for (;;) {
    const { workflow_runs: runs } = await api(`/repos/${repository}/actions/workflows/ci.yml/runs?branch=main&per_page=50`, token, fetcher);
    const run = matchingRun(runs ?? [], { repository, tree });
    if (!run) return { reuse: false, reason: `no CI run on main has tree ${tree}` };
    if (run.status === 'completed') {
      if (run.conclusion !== 'success') return { reuse: false, reason: `CI run ${run.html_url} for this tree ended ${run.conclusion}`, run: run.html_url };
      const { jobs } = await api(`/repos/${repository}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`, token, fetcher);
      const problem = jobsProblem(jobs ?? []);
      return problem ? { reuse: false, reason: `CI run ${run.html_url}: ${problem}`, run: run.html_url } : { reuse: true, reason: `CI run ${run.html_url} passed every job, the heavy ones included, on this tree`, run: run.html_url };
    }
    // A pin-only run skips the heavy jobs at once; a failed job will not pass later. Neither is worth waiting for.
    const { jobs: sofar } = await api(`/repos/${repository}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`, token, fetcher);
    const settled = (sofar ?? []).find(job => REQUIRED_JOBS.includes(job.name) && job.status === 'completed' && job.conclusion !== 'success');
    if (settled) return { reuse: false, reason: `CI run ${run.html_url} for this tree: "${settled.name}" ended ${settled.conclusion}`, run: run.html_url };
    if (now() >= deadline) return { reuse: false, reason: `CI run ${run.html_url} for this tree did not finish within ${waitMinutes} minutes`, run: run.html_url };
    log(`Waiting for CI run ${run.html_url} (${run.status}) on this tree...`);
    await sleep(20_000);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  const wait = Number(option('--wait-minutes') ?? 20);
  let result;
  try {
    result = await findGate({ repository: process.env.GITHUB_REPOSITORY, tree: option('--tree'), token: process.env.GH_TOKEN,
      waitMinutes: Number.isFinite(wait) && wait >= 0 && wait <= 60 ? wait : 20 });
  } catch (error) { result = { reuse: false, reason: `gate lookup failed: ${error.message}` }; }
  console.error(result.reuse ? `Reusing the full CI run: ${result.reason}` : `Running the full CI on the release commit: ${result.reason}`);
  console.log(`reuse=${result.reuse}`);
  if (result.run) console.log(`run=${result.run}`);
}
