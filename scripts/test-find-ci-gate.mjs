import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findGate, jobsProblem, matchingRun } from './find-ci-gate.mjs';

const repository = 'example/magnus', tree = 'a'.repeat(40);
const run = (fields = {}) => ({ id: 7, path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', status: 'completed', conclusion: 'success',
  html_url: 'https://github.com/example/magnus/actions/runs/7', created_at: '2026-01-01T00:00:00Z',
  repository: { full_name: repository }, head_repository: { full_name: repository }, head_commit: { tree_id: tree }, ...fields });
const passed = [
  { name: 'Classify changes', status: 'completed', conclusion: 'success' },
  { name: 'Verify (Node 24.22.3)', status: 'completed', conclusion: 'success' },
  { name: 'Upgrade end to end (Node 24.22.3)', status: 'completed', conclusion: 'skipped' },
  { name: 'CI result', status: 'completed', conclusion: 'success' },
];
function fetcher(runs, jobs = passed) {
  const calls = [];
  const fake = async url => {
    calls.push(url);
    const body = url.includes('/jobs') ? { jobs } : { workflow_runs: typeof runs === 'function' ? runs(calls.length) : runs };
    return { ok: true, json: async () => body };
  };
  return Object.assign(fake, { calls });
}

test('only a main push run of the CI workflow with the same tree matches', () => {
  assert.equal(matchingRun([run()], { repository, tree })?.id, 7);
  for (const other of [{ event: 'pull_request' }, { head_branch: 'feature' }, { path: '.github/workflows/publish.yml' },
    { head_repository: { full_name: 'fork/magnus' } }, { head_commit: { tree_id: 'b'.repeat(40) } }])
    assert.equal(matchingRun([run(other)], { repository, tree }), null, JSON.stringify(other));
  assert.equal(matchingRun([run({ id: 1 }), run({ id: 2, created_at: '2026-01-02T00:00:00Z' })], { repository, tree })?.id, 2);
});

test('the aggregate and Node 24 verify jobs must pass; skipped heavy jobs are fine', () => {
  assert.equal(jobsProblem(passed), null);
  assert.match(jobsProblem(passed.filter(job => job.name !== 'CI result')), /no "CI result"/u);
  assert.match(jobsProblem(passed.map(job => job.name.startsWith('Verify') ? { ...job, conclusion: 'skipped' } : job)), /Verify/u);
  assert.match(jobsProblem([...passed, { name: 'Native systemd, root and Docker tests', status: 'completed', conclusion: 'failure' }]), /Native.*failure/u);
});

test('reuses a passed run, waits for a running one and otherwise runs the gates', async () => {
  const quiet = () => {};
  assert.equal((await findGate({ repository, tree, token: 't', fetcher: fetcher([run()]), log: quiet })).reuse, true);
  assert.equal((await findGate({ repository, tree, token: 't', fetcher: fetcher([]), log: quiet })).reuse, false);
  assert.equal((await findGate({ repository, tree, token: 't', fetcher: fetcher([run({ conclusion: 'failure' })]), log: quiet })).reuse, false);
  assert.equal((await findGate({ repository, tree, token: 't', fetcher: fetcher([run()], passed.slice(0, 2)), log: quiet })).reuse, false);
  assert.equal((await findGate({ repository, tree: 'nope', token: 't', fetcher: fetcher([run()]), log: quiet })).reuse, false);

  let clock = 0;
  const waiting = fetcher(call => [run(call < 3 ? { status: 'in_progress', conclusion: null } : {})]);
  const result = await findGate({ repository, tree, token: 't', fetcher: waiting, sleep: async ms => { clock += ms; }, now: () => clock, log: quiet });
  assert.equal(result.reuse, true);
  assert.equal(clock, 40_000);

  clock = 0;
  const stuck = fetcher([run({ status: 'in_progress', conclusion: null })]);
  const late = await findGate({ repository, tree, token: 't', waitMinutes: 1, fetcher: stuck, sleep: async ms => { clock += ms; }, now: () => clock, log: quiet });
  assert.equal(late.reuse, false);
  assert.match(late.reason, /did not finish/u);
});
