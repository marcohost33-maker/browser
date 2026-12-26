// A required check that cannot report blocks everybody; one that is skipped counts as
// success. Both are visible in the workflow text, so both are refused here. Every
// refusal is checked for its reason, next to the variant that has to stay accepted.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkEveryJob, checkRequired, compareLive, main, readRepository } from '../../scripts/check-required-checks.js';
import { OutlineError, readWorkflow } from '../../scripts/lib/workflow-outline.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const contract = { branch: 'main', contexts: ['gate'] };

const workflow = ({ on = 'on:\n  pull_request:\n    branches: ["main"]', job = '', steps = '      - run: npm test' } = {}) => (
  `name: ci\n${on}\npermissions: {}\njobs:\n  gate-job:\n    name: gate\n    runs-on: ubuntu-24.04\n${job}    steps:\n${steps}\n`
);
const problemsOf = (parts) => checkRequired(contract, { 'ci.yml': workflow(parts) });

test('the workflows of this repository satisfy the recorded contract', () => {
  const { contract: recorded, workflows } = readRepository(root);
  assert.deepEqual(checkRequired(recorded, workflows), []);
  assert.ok(recorded.contexts.length >= 4);
  assert.deepEqual(checkEveryJob(workflows), []);
});

const ACCEPTED = {
  'a plain job': {},
  'pull_request without a filter': { on: 'on:\n  pull_request:\n  push:\n    paths: ["src/**"]' },
  'triggers as a list': { on: 'on: [push, pull_request]' },
  'all needed types': { on: 'on:\n  pull_request:\n    types: [opened, reopened, synchronize, edited]' },
  'a failure that is recorded first and enforced later': {
    steps: "      - name: lint\n        id: lint\n        continue-on-error: true\n        run: npm run lint\n"
      + "      - name: enforce\n        if: steps.lint.outcome == 'failure'\n        run: exit 1",
  },
  'a gate that looks at every result': {
    job: '    if: always()\n    needs: [a, b]\n',
    steps: '      - env:\n          A: ${{ needs.a.result }}\n          B: ${{ needs.b.result }}\n        run: test "$A$B" = successsuccess',
  },
  'a gate that compares the result in its condition': {
    job: '    if: always()\n    needs: [a]\n',
    steps: "      - if: needs.a.result != 'success'\n        run: exit 1",
  },
  'a gate that reads all results at once': {
    job: '    if: always()\n    needs: [a, b]\n    env:\n      RESULTS: ${{ toJSON(needs) }}\n',
    steps: `      - run: jq -e 'all(.[]; .result == "success")' <<< "$RESULTS"`,
  },
};
for (const [name, parts] of Object.entries(ACCEPTED)) {
  test(`accepted: ${name}`, () => assert.deepEqual(problemsOf(parts), []));
}

const REFUSED = {
  'a paths filter': [{ on: 'on:\n  pull_request:\n    paths: ["src/**"]' }, /filters pull_request by paths/],
  'another branch': [{ on: 'on:\n  pull_request:\n    branches: ["next"]' }, /does not run for pull requests to main/],
  'no pull_request': [{ on: 'on:\n  push:\n    branches: ["main"]' }, /not started by pull_request/],
  'a missing type': [{ on: 'on:\n  pull_request:\n    types: [opened]' }, /ignores pull_request types: reopened, synchronize/],
  'a condition on the job': [{ job: "    if: github.actor != 'bot'\n" }, /skipped job counts as success/],
  'needs without always()': [{ job: '    needs: [a]\n' }, /needs a without if: always\(\)/],
  'needs with success()': [{ job: '    needs: a\n    if: success()\n' }, /needs a without if: always\(\)/],
  'a gate that ignores one result': [
    { job: '    if: always()\n    needs: [a, b]\n', steps: '      - run: test "${{ needs.a.result }}" = success' },
    /never compares the result of: b/,
  ],
  'a gate that only prints the result': [
    { job: '    if: always()\n    needs: [a]\n', steps: '      - env:\n          A: ${{ needs.a.result }}\n        run: echo "$A ${{ needs.a.result }}"' },
    /never compares the result of: a/,
  ],
  'a gate that names the result only in a comment': [
    { job: '    if: always()\n    needs: [a]\n', steps: '      - run: |\n          # test "${{ needs.a.result }}" = success\n          true' },
    /never compares the result of: a/,
  ],
  'a condition on the result with nothing that fails': [
    { job: '    if: always()\n    needs: [a]\n', steps: "      - if: needs.a.result != 'success'\n        run: echo failed" },
    /never compares the result of: a/,
  ],
  'a branch that is taken out again': [{ on: 'on:\n  pull_request:\n    branches: ["main", "!main"]' }, /does not run for pull requests to main/],
  'a step that never runs': [{ steps: '      - name: tests\n        if: false\n        run: npm test' }, /"tests" never runs/],
  'a step that never runs, as an expression': [{ steps: '      - name: tests\n        if: ${{ false }}\n        run: npm test' }, /"tests" never runs/],
  'continue-on-error on the job': [{ job: '    continue-on-error: true\n' }, /hides its failure/],
  'a matrix': [{ job: '    strategy:\n      matrix:\n        os: [a, b]\n' }, /one name per combination/],
  'a called workflow': [{ job: '    uses: ./.github/workflows/other.yml\n' }, /called workflow reports other names/],
  'a step that may fail': [{ steps: '      - name: lint\n        continue-on-error: true\n        run: npm run lint' }, /"lint" may fail/],
  'a step that is only reported later': [
    { steps: "      - id: lint\n        continue-on-error: true\n        run: npm run lint\n      - if: steps.lint.outcome == 'failure'\n        run: echo failed" },
    /may fail/,
  ],
  'a file that cannot be read': [{ job: '    env: &shared\n      A: b\n' }, /could not be read/],
};
for (const [name, [parts, expected]] of Object.entries(REFUSED)) {
  test(`refused: ${name}`, () => {
    const problems = problemsOf(parts);
    assert.ok(problems.some((problem) => expected.test(problem)), JSON.stringify(problems));
  });
}

test('refused: a required name that no job or more than one job reports, and an empty contract', () => {
  const text = workflow();
  assert.match(checkRequired(contract, { 'ci.yml': text.replace('name: gate', 'name: other') })[0], /reported by no job/);
  assert.match(checkRequired(contract, { 'a.yml': text, 'b.yml': text })[0], /reported by 2 jobs/);
  // A second job whose name is only known when it runs.
  const other = (name, matrix) => text.replace('name: gate', `name: ${name}`).replace('gate-job', 'other-job')
    .replace('    steps:', `${matrix ? '    strategy:\n      matrix:\n        os: [gate, b]\n' : ''}    steps:`);
  const both = (context, ...rest) => checkRequired({ ...contract, contexts: [context] }, {
    'a.yml': text.replace('name: gate', `name: ${context}`), 'b.yml': other(...rest),
  });
  assert.match(both('gate', '${{ matrix.os }}', true)[0], /reported by 2 jobs/);
  assert.match(both('gate (b)', 'gate', true)[0], /reported by 2 jobs/);
  assert.match(both('gate (b)', 'gate (${{ matrix.os }})', true)[0], /reported by 2 jobs/);
  assert.deepEqual(both('gate', 'store (${{ matrix.os }})', true), []);
  assert.deepEqual(both('gate (b)', 'gate', false), []);
  assert.deepEqual(checkRequired({ ...contract, contexts: [] }, { 'ci.yml': text }), ['no check is required']);
  assert.match(checkRequired({ ...contract, contexts: ['gate', 'gate'] }, { 'ci.yml': text })[0], /listed twice/);
});

test('every job has a time limit, and no step hides a failure behind a pipe', () => {
  const limit = '    timeout-minutes: 5\n';
  const problems = (parts) => checkEveryJob({ 'ci.yml': workflow({ job: limit, ...parts }) });
  const step = (...lines) => ({ steps: ['      - name: tests', '        run: |', ...lines.map((line) => `          ${line}`)].join('\n') });

  assert.deepEqual(problems({}), []);
  assert.match(problems({ job: '' })[0], /gate-job: no timeout-minutes/);
  assert.deepEqual(problems({ job: '    uses: ./.github/workflows/other.yml\n' }), []);

  for (const lines of [['npm test | tee log'], ['npm test 2>&1 \\', '  | tee log'], ['npm test |& tee log'], ['set -eu', 'npm test | tee log'],
    ['npm test | tee log', 'set -o pipefail'], ['count="$(npm test | wc -l)"']]) {
    assert.match(problems(step(...lines))[0] ?? '', /"tests" pipes without pipefail/, lines.join('\n'));
  }
  for (const lines of [
    ['set -euo pipefail', 'npm test | tee log'], ['set -o pipefail', 'npm test | tee log'],
    ['npm test || exit 1'], ['echo "a | b" \'c | d\''], ['true # a | b'], ['echo x >| file'],
    ['set -o pipefail', 'count="$(npm test | wc -l)"'],
  ]) assert.deepEqual(problems(step(...lines)), [], lines.join('\n'));
  assert.deepEqual(problems({ steps: '      - shell: bash\n        run: npm test | tee log' }), []);
  assert.deepEqual(problems({ job: `${limit}    defaults:\n      run:\n        shell: bash\n`, ...step('npm test | tee log') }), []);
  assert.match(problems({ steps: '      - shell: sh\n        run: npm test | tee log' })[0], /step 1" pipes/);
});

test('the contract is compared with GitHub in both directions, and unbound sources are named', () => {
  const rules = (...checks) => [{ type: 'deletion' }, { type: 'required_status_checks', parameters: { required_status_checks: checks } }];
  assert.deepEqual(compareLive(contract, rules({ context: 'gate', integration_id: 15368 })), { problems: [], anySource: [] });
  assert.deepEqual(compareLive(contract, rules({ context: 'gate' })).anySource, ['gate']);
  assert.match(compareLive(contract, []).problems[0], /not required on GitHub/);
  assert.match(compareLive(contract, rules({ context: 'gate' }, { context: 'new' })).problems[0], /"new".*not in the contract/);
});

test('the command separates problems from wrong usage', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'browser-rules-'));
  try {
    const file = path.join(directory, 'rules.json');
    writeFileSync(file, '[]');
    const out = { write() {} };
    assert.equal(main([], { root, out }), 0);
    assert.equal(main(['--live', file], { root, out }), 1);
    assert.equal(main(['--live'], { root, out }), 2);

    // A repository of its own: the name is reported as required, but its job has no limit.
    mkdirSync(path.join(directory, '.github', 'workflows'), { recursive: true });
    writeFileSync(path.join(directory, '.github', 'required-checks.json'), JSON.stringify(contract));
    const save = (job) => writeFileSync(path.join(directory, '.github', 'workflows', 'ci.yml'), workflow({ job }));
    save('    timeout-minutes: 5\n');
    assert.equal(main([], { root: directory, out }), 0);
    save('');
    assert.equal(main([], { root: directory, out }), 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the reader understands what workflows here use and refuses the rest', () => {
  assert.deepEqual(readWorkflow([
    'name: "a # b"  # comment', "'on':", '  push:', 'env:', '  X: a#b', 'jobs:', '  one:', '    steps:',
    '    - run: |', '        first: line', '', '        - second', '      name: n', '    - uses: x@y', 'list: [a, "b c"]', 'none: []',
  ].join('\n')), {
    name: 'a # b',
    on: { push: null },
    env: { X: 'a#b' },
    jobs: { one: { steps: [{ run: 'first: line\n\n- second', name: 'n' }, { uses: 'x@y' }] } },
    list: ['a', 'b c'],
    none: [],
  });
  for (const text of [
    '', '\tname: x', 'a: *b', 'a: {b: c}', 'a: [[b]]', 'a: 1\na: 2', '<<: x', 'just text', 'a: !!str b', 'a: "b\\n"', 'a: b\n    c: d', '  a: b\nc: d',
  ]) {
    assert.throws(() => readWorkflow(text), OutlineError, JSON.stringify(text));
  }
});
