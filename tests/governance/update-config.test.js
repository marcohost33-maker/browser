// What keeps the pinned actions current, and how CI starts the tests. All these rules
// come from something that was wrong for months without a red check on any pull request.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { readWorkflow } from '../../scripts/lib/workflow-outline.js';

const github = fileURLToPath(new URL('../../.github/', import.meta.url));
const yaml = Object.fromEntries(readdirSync(github, { recursive: true })
  .map((name) => name.replaceAll('\\', '/'))
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => [name, readFileSync(`${github}${name}`, 'utf8').replaceAll('\r\n', '\n')])); // a Windows checkout

/** Each action has one commit in all files, and the version that a reader can look up. */
function pinProblems(files) {
  const problems = [];
  const pins = new Map();
  for (const [name, text] of Object.entries(files)) {
    text.split('\n').forEach((line, index) => {
      const uses = /^\s*(?:-\s+)?uses:\s*(.*)$/.exec(line)?.[1];
      if (uses === undefined || uses.startsWith('./')) return;
      const pin = /^([\w.-]+\/[\w./-]+)@([0-9a-f]{40})  # (v\d+\.\d+\.\d+)$/.exec(uses);
      if (!pin) problems.push(`${name}:${index + 1}: expected owner/action@<commit>  # vX.Y.Z, got ${uses}`);
      else pins.set(pin[1], (pins.get(pin[1]) ?? new Set()).add(`${pin[2]} ${pin[3]}`));
    });
  }
  for (const [action, found] of pins) if (found.size > 1) problems.push(`${action} has ${found.size} pins`);
  if (pins.size === 0) problems.push('no action found');
  return problems;
}

test('every action has one pin in all workflows and names its version', () => {
  assert.deepEqual(pinProblems(yaml), []);
  const [a, b] = ['a', 'b'].map((digit) => digit.repeat(40));
  const good = `    steps:\n      - uses: o/x@${a}  # v1.0.0\n      - name: n\n        uses: o/x/sub@${b}  # v2.0.0\n      - uses: ./.github/actions/own\n`;
  assert.deepEqual(pinProblems({ good }), []);
  assert.deepEqual(pinProblems({ good, bad: `      - uses: o/x@${b}  # v1.0.1\n` }), ['o/x has 2 pins']);
  assert.deepEqual(pinProblems({ good, bad: `      - uses: o/x@${a}  # v1.0.1\n` }), ['o/x has 2 pins']);
  for (const bad of [`o/y@${a}`, 'o/y@v1  # v1.0.0', `o/y@${a}  # v1`, `"o/y@${a}"  # v1.0.0`]) {
    assert.match(pinProblems({ good, bad: `      - uses: ${bad}\n` }).join(), /^bad:1: expected owner/, bad);
  }
  assert.deepEqual(pinProblems({}), ['no action found']);
});

// GitHub refuses the whole file for one option an ecosystem does not have. From
// 2026-07-14 to 2026-12-28 nothing was updated for that reason, npm packages included,
// and the only sign was a failed check of Dependabot on the commit in main.
const COOLDOWN = {
  npm: ['default-days', 'semver-major-days', 'semver-minor-days', 'semver-patch-days'],
  'github-actions': ['default-days'],
};
function dependabotProblems(text) {
  const { version, updates } = readWorkflow(text, 'dependabot.yml');
  const problems = version === '2' ? [] : [`version ${version}`];
  const covered = updates.map((entry) => entry['package-ecosystem']);
  for (const ecosystem of Object.keys(COOLDOWN)) if (!covered.includes(ecosystem)) problems.push(`${ecosystem} is not updated`);
  for (const { 'package-ecosystem': ecosystem, cooldown = {} } of updates) {
    for (const option of Object.keys(cooldown)) {
      if (!COOLDOWN[ecosystem]?.includes(option)) problems.push(`${ecosystem} has no cooldown option ${option}`);
    }
  }
  return problems;
}

test('Dependabot gets a configuration that GitHub accepts, for npm and for the actions', () => {
  const text = yaml['dependabot.yml'];
  assert.deepEqual(dependabotProblems(text), []);
  const last = text.lastIndexOf('      default-days: 7\n');
  assert.deepEqual(dependabotProblems(`${text.slice(0, last)}      semver-major-days: 21\n${text.slice(last)}`),
    ['github-actions has no cooldown option semver-major-days']);
  assert.deepEqual(dependabotProblems(text.replace('github-actions', 'docker')),
    ['github-actions is not updated', 'docker has no cooldown option default-days']);
});

// scripts/validate-lockfile.js refuses the registry URLs that npm writes by default, so
// that every update by npm or Dependabot was red until someone removed them by hand.
test('npm writes the lockfile in the form that lockfile:check accepts', () => {
  const npmrc = readFileSync(`${github}../.npmrc`, 'utf8').split(/\r?\n/);
  assert.ok(npmrc.includes('omit-lockfile-registry-resolved=true'));
});

// Plain `node --test` is green for an empty file and for a pattern that matches nothing,
// says nothing about skipped tests, and has no network guard.
test('CI starts the test files through scripts/run-tests.js only', () => {
  const direct = (text) => /\bnode\s+(?:\S+\s+)*--test\b/.test(text.replace(/^\s*#.*$/gm, ''));
  assert.deepEqual(Object.keys(yaml).filter((name) => direct(yaml[name])), []);
  assert.equal(direct('        run: node --test "tests/tuf/*.test.js"\n'), true);
  assert.equal(direct('      # node --test\n        run: node scripts/run-tests.js tests/tuf\n'), false);
});
