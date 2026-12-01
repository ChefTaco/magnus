import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findGate, jobsProblem, matchingRun } from './find-ci-gate.mjs';

const repository = 'example/magnus', tree = 'a'.repeat(40);
const run = (fields = {}) => ({ id: 7, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', status: 'completed', conclusion: 'success',
  html_url: 'https://github.com/example/magnus/actions/runs/7', created_at: '2026-01-01T00:00:00Z',
  repository: { full_name: repository }, head_repository: { full_name: repository }, head_commit: { tree_id: tree }, ...fields });
const passed = [{ name: 'Classify changes', status: 'completed', conclusion: 'success' },
  ...['CI result', 'Secrets and private data', 'Verify (Node 24.22.3)', 'Verify (Node 26.13.1)', 'Pinned packages install like a node',
    'Native systemd, root and Docker tests', 'Container images and Compose', 'Upgrade end to end (Node 24.22.3)', 'Upgrade end to end (Node 26.13.1)']
    .map(name => ({ name, status: 'completed', conclusion: 'success' }))];
const pinOnly = passed.map(job => /Native|Container|Upgrade/u.test(job.name) ? { ...job, conclusion: 'skipped' } : job);
function fetcher(runs, jobs = passed) {
  const calls = [];
  let listed = 0;
  const fake = async url => {
    calls.push(url);
    if (!url.includes('/jobs')) listed++;
    const body = url.includes('/jobs') ? { jobs: typeof jobs === 'function' ? jobs(listed) : jobs } : { workflow_runs: typeof runs === 'function' ? runs(listed) : runs };
    return { ok: true, json: async () => body };
  };
  return Object.assign(fake, { calls });
}

test('only a main run (push, nightly or manual) of the CI workflow with the same tree matches', () => {
  assert.equal(matchingRun([run()], { repository, tree })?.id, 7);
  assert.equal(matchingRun([run({ event: 'schedule' })], { repository, tree })?.id, 7);
  for (const other of [{ event: 'pull_request' }, { head_branch: 'feature' }, { path: '.github/workflows/publish.yml' },
    { head_repository: { full_name: 'fork/magnus' } }, { head_commit: { tree_id: 'b'.repeat(40) } }])
    assert.equal(matchingRun([run(other)], { repository, tree }), null, JSON.stringify(other));
  assert.equal(matchingRun([run({ id: 1 }), run({ id: 2, created_at: '2026-01-02T00:00:00Z' })], { repository, tree })?.id, 2);
});

test('every full-path job must pass: a pin-only run that skipped the heavy jobs never counts', () => {
  assert.equal(jobsProblem(passed), null);
  assert.match(jobsProblem(pinOnly), /Native.*skipped/u);
  assert.match(jobsProblem(passed.filter(job => job.name !== 'CI result')), /no "CI result"/u);
  assert.match(jobsProblem(passed.filter(job => job.name !== 'Upgrade end to end (Node 26.13.1)')), /no "Upgrade end to end/u);
  assert.match(jobsProblem([...passed, { name: 'Gitleaks extra', status: 'completed', conclusion: 'failure' }]), /Gitleaks extra.*failure/u);
});

test('reuses a passed run, waits for a running one and otherwise runs the gates', async () => {
  const quiet = () => {};
  assert.equal((await findGate({ repository, tree, token: 't', fetcher: fetcher([run()]), log: quiet })).reuse, true);
  assert.equal((await findGate({ repository, tree, token: 't', fetcher: fetcher([]), log: quiet })).reuse, false);
  assert.equal((await findGate({ repository, tree, token: 't', fetcher: fetcher([run({ conclusion: 'failure' })]), log: quiet })).reuse, false);
  assert.equal((await findGate({ repository, tree, token: 't', fetcher: fetcher([run()], pinOnly), log: quiet })).reuse, false);
  assert.equal((await findGate({ repository, tree: 'nope', token: 't', fetcher: fetcher([run()]), log: quiet })).reuse, false);

  let clock = 0;
  const running = passed.map(job => /Upgrade|CI result/u.test(job.name) ? { ...job, status: 'in_progress', conclusion: null } : job);
  const waiting = fetcher(call => [run(call < 3 ? { status: 'in_progress', conclusion: null } : {})], call => call < 3 ? running : passed);
  const result = await findGate({ repository, tree, token: 't', fetcher: waiting, sleep: async ms => { clock += ms; }, now: () => clock, log: quiet });
  assert.equal(result.reuse, true);
  assert.equal(clock, 40_000);

  clock = 0;
  const stuck = fetcher([run({ status: 'in_progress', conclusion: null })], running);
  const late = await findGate({ repository, tree, token: 't', waitMinutes: 1, fetcher: stuck, sleep: async ms => { clock += ms; }, now: () => clock, log: quiet });
  assert.equal(late.reuse, false);
  assert.match(late.reason, /did not finish/u);

  // A running pin-only run has already skipped the heavy jobs: no waiting.
  clock = 0;
  const light = await findGate({ repository, tree, token: 't', fetcher: fetcher([run({ status: 'in_progress', conclusion: null })], pinOnly),
    sleep: async ms => { clock += ms; }, now: () => clock, log: quiet });
  assert.equal(light.reuse, false);
  assert.match(light.reason, /skipped/u);
  assert.equal(clock, 0);
});
