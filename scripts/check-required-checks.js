#!/usr/bin/env node
// check-required-checks — can every check that main requires report, and can it fail?
//
//   node scripts/check-required-checks.js                 # workflows against the contract
//   gh api repos/<owner>/<repo>/rules/branches/main > rules.json
//   node scripts/check-required-checks.js --live rules.json   # contract against GitHub
//
// GitHub matches a required check by the name of the job. Two mistakes are silent:
//   - the workflow does not start (paths filter, other branch, renamed job): the check
//     stays "Expected" and blocks every pull request;
//   - the job is skipped by its `if`, or because a job it needs failed: GitHub reports
//     that as success, and the pull request can be merged.
// .github/required-checks.json records which names main requires. This check reads the
// workflows of the same commit and refuses both, without network access.
//
// Two more mistakes concern every job, required or not:
//   - without a time limit of its own a job that hangs reports after six hours;
//   - `test | tee log` is green when the test fails: GitHub starts a step without `shell:`
//     as `bash -e`, and only `shell: bash` as `bash -eo pipefail`.
//
// Known limits. This reads workflows, it does not run them, and it is no shell parser. It
// does not see `npm test || true`, a script that ends with 0 by itself, a comparison whose
// result nobody uses, a step condition that is never true, or a pipe in a script that a
// step starts. Reviewing changes to .github/ stays necessary.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { compareExact } from './lib/evidence-set.js';
import { readWorkflow } from './lib/workflow-outline.js';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOWS = '.github/workflows';
const CONTRACT = '.github/required-checks.json';
const ALWAYS = /^(?:\$\{\{\s*)?always\(\)(?:\s*\}\})?$/;
// What a pull request can do after which its checks have to report again.
const NEEDED_TYPES = ['opened', 'reopened', 'synchronize'];

const list = (value) => (Array.isArray(value) ? value : value === null || value === undefined ? [] : [value]);

function triggerProblems(on, branch) {
  const names = typeof on === 'string' || Array.isArray(on) ? list(on) : Object.keys(on ?? {});
  if (!names.includes('pull_request')) return ['its workflow is not started by pull_request'];
  const filter = (typeof on === 'object' && !Array.isArray(on) && on.pull_request) || {};
  const problems = [];
  for (const key of ['paths', 'paths-ignore', 'branches-ignore']) {
    if (Object.hasOwn(filter, key)) problems.push(`its workflow filters pull_request by ${key}: without a run the check stays pending`);
  }
  if (Object.hasOwn(filter, 'branches')) {
    const branches = list(filter.branches);
    // `!main` after `main` takes it out again; the order decides, so none is accepted.
    if (!branches.includes(branch) || branches.some((pattern) => pattern.startsWith('!'))) {
      problems.push(`its workflow does not run for pull requests to ${branch}`);
    }
  }
  if (Object.hasOwn(filter, 'types')) {
    const missing = NEEDED_TYPES.filter((type) => !list(filter.types).includes(type));
    if (missing.length > 0) problems.push(`its workflow ignores pull_request types: ${missing.join(', ')}`);
  }
  return problems;
}

/** The script without comments. */
const withoutComments = (script) => script.replace(/(^|\s)#.*$/gm, '$1');

/**
 * Whether a step compares the result of job `id`: in its condition, or in a test command,
 * directly or through a variable. Printing a result, or naming it in a comment, does not
 * make the gate fail.
 */
function comparesResult(job, id) {
  const expression = String.raw`\$\{\{\s*(?:needs\.${id}\.result|toJSON\(needs\))\s*\}\}`;
  return list(job.steps).some((step) => {
    if (new RegExp(String.raw`\bneeds\.${id}\.result\s*[!=]=`).test(step.if ?? '') && /(?:^|\n)exit 1$/.test(step.run ?? '')) return true;
    const names = Object.entries({ ...job.env, ...step.env }).filter(([, value]) => new RegExp(expression, 'i').test(value)).map(([name]) => name);
    const used = new RegExp([expression, ...names.map((name) => String.raw`\$\{?${name}\b`)].join('|'), 'i');
    return withoutComments(step.run ?? '').split('\n').some((line) => /(?:^|[\s;&|(!])(?:test|\[\[?|jq\s+(?:-\w+\s+)*-\w*e\w*)\s/.test(line) && used.test(line));
  });
}

function jobProblems(job) {
  const problems = [];
  const needs = list(job.needs);
  const steps = list(job.steps);
  if (needs.length === 0) {
    if (Object.hasOwn(job, 'if')) problems.push(`it has a condition (if: ${job.if}); a skipped job counts as success`);
  } else if (!ALWAYS.test(job.if ?? '')) {
    problems.push(`it needs ${needs.join(', ')} without if: always(); it is skipped, and counts as success, when one of them fails`);
  } else {
    const ignored = needs.filter((id) => !comparesResult(job, id));
    if (ignored.length > 0) problems.push(`it always runs but never compares the result of: ${ignored.join(', ')}`);
  }
  if (Object.hasOwn(job, 'continue-on-error')) problems.push('continue-on-error on the job hides its failure');
  if (job.strategy?.matrix) problems.push('a matrix job reports one name per combination, not this one');
  if (Object.hasOwn(job, 'uses')) problems.push('a called workflow reports other names');
  const never = steps.filter((step) => /^(?:\$\{\{\s*)?false(?:\s*\}\})?$/.test(step.if ?? ''));
  for (const step of never) problems.push(`"${step.name ?? step.run ?? step.uses}" never runs (if: ${step.if})`);
  steps.forEach((step, index) => {
    if (!Object.hasOwn(step, 'continue-on-error') || step['continue-on-error'] === 'false') return;
    const label = step.name ?? step.uses ?? `step ${index + 1}`;
    const enforced = step.id && steps.slice(index + 1).some((later) => (
      new RegExp(`^(?:\\$\\{\\{\\s*)?steps\\.${step.id}\\.outcome\\s*==\\s*'failure'(?:\\s*\\}\\})?$`).test(later.if ?? '')
      && /(?:^|\n)exit 1$/.test(later.run ?? '')
    ));
    if (!enforced) problems.push(`"${label}" may fail (continue-on-error) and no later step turns that into a failure`);
  });
  return problems;
}

/**
 * Whether a job can report `context`. A name with an expression, or the name of a matrix
 * job, to which GitHub adds the values, is only known when it runs; then it is enough
 * that the fixed part fits.
 */
function canReport(name, job, context) {
  if (name === context) return true;
  const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fixed = name.split(/\$\{\{.*?\}\}/);
  if (fixed.length > 1) return new RegExp(`^${fixed.map(literal).join('.*')}$`).test(context);
  return Boolean(job?.strategy?.matrix) && context.startsWith(`${name} (`) && context.endsWith(')');
}

/** @param {{contexts: string[], branch: string}} contract @param {Record<string, string>} workflows file -> text */
export function checkRequired(contract, workflows) {
  const problems = [];
  const producers = [];
  for (const [file, source] of Object.entries(workflows)) {
    let outline;
    try {
      outline = readWorkflow(source, file);
    } catch (error) {
      problems.push(`${file} could not be read: ${error.message}`);
      continue;
    }
    for (const [id, job] of Object.entries(outline.jobs ?? {})) {
      producers.push({ name: job?.name ?? id, file, id, job, on: outline.on });
    }
  }
  const { empty, repeatedInPlan } = compareExact(contract.contexts, []);
  if (empty) problems.push('no check is required');
  for (const name of repeatedInPlan) problems.push(`"${name}" is listed twice`);
  for (const context of new Set(contract.contexts)) {
    const found = producers.filter(({ name, job }) => canReport(name, job, context));
    if (found.length !== 1) {
      problems.push(`"${context}" is reported by ${found.length === 0
        ? 'no job: every pull request would wait for it'
        : `${found.length} jobs (${found.map(({ file, id }) => `${file} ${id}`).join(', ')}): one could stand in for another`}`);
      continue;
    }
    const [{ file, id, job, on }] = found;
    for (const problem of [...triggerProblems(on, contract.branch), ...jobProblems(job)]) {
      problems.push(`"${context}" (${file}, job ${id}): ${problem}`);
    }
  }
  return problems;
}

/**
 * Whether a script pipes one command into another before it sets pipefail: `|` outside
 * quotes, comments and `||`. In double quotes only a text with `$(` is looked at.
 */
function pipesUnguarded(script) {
  const code = withoutComments(script
    .replace(/\\\n/g, ' ')
    .replace(/'[^']*'|"(?:[^"\\]|\\[^])*"/g, (text) => (text.startsWith('"') && text.includes('$(') ? text : '""')));
  const pipe = code.search(/(?<![|>])\|(?!\|)/);
  return pipe >= 0 && !/^set -\w*o pipefail$/m.test(code.slice(0, pipe));
}

/** What makes any job, required or not, report late or report success too easily. */
export function checkEveryJob(workflows) {
  const problems = [];
  for (const [file, source] of Object.entries(workflows)) {
    let outline;
    try {
      outline = readWorkflow(source, file);
    } catch {
      continue; // reported by checkRequired
    }
    for (const [id, job] of Object.entries(outline.jobs ?? {})) {
      // A job that calls a workflow cannot have a limit; the called jobs have theirs.
      if (!Object.hasOwn(job, 'uses') && !Object.hasOwn(job, 'timeout-minutes')) {
        problems.push(`${file}, job ${id}: no timeout-minutes; a job that hangs reports after six hours`);
      }
      list(job.steps).forEach((step, index) => {
        if (typeof step.run !== 'string' || !pipesUnguarded(step.run)) return;
        const shell = step.shell ?? job.defaults?.run?.shell ?? outline.defaults?.run?.shell;
        if (shell === 'bash') return;
        problems.push(`${file}, job ${id}: "${step.name ?? `step ${index + 1}`}" pipes without pipefail; only the last command can fail it`);
      });
    }
  }
  return problems;
}

/** Compare the contract with the answer of GET /repos/{owner}/{repo}/rules/branches/{branch}. */
export function compareLive(contract, rules) {
  const required = rules.filter((rule) => rule.type === 'required_status_checks')
    .flatMap((rule) => rule.parameters.required_status_checks);
  const { missing, unexpected } = compareExact(contract.contexts, [...new Set(required.map((check) => check.context))]);
  return {
    problems: [
      ...missing.map((name) => `"${name}" is in the contract but not required on GitHub`),
      ...unexpected.map((name) => `"${name}" is required on GitHub but not in the contract`),
    ],
    // GitHub: anyone with write access can set a status of that name unless a source is chosen.
    anySource: required.filter((check) => !check.integration_id).map((check) => check.context),
  };
}

export function readRepository(root) {
  const directory = path.join(root, WORKFLOWS);
  return {
    contract: JSON.parse(readFileSync(path.join(root, CONTRACT), 'utf8')),
    workflows: Object.fromEntries(readdirSync(directory).filter((file) => /\.ya?ml$/.test(file)).sort()
      .map((file) => [file, readFileSync(path.join(directory, file), 'utf8')])),
  };
}

export function main(argv, { root = repositoryRoot, out = process.stdout } = {}) {
  const live = argv[0] === '--live' && argv.length === 2;
  if (argv.length > 0 && !live) {
    out.write('usage: node scripts/check-required-checks.js [--live <rules.json>]\n');
    return 2;
  }
  const { contract, workflows } = readRepository(root);
  const problems = [...checkRequired(contract, workflows), ...checkEveryJob(workflows)];
  if (live) {
    const result = compareLive(contract, JSON.parse(readFileSync(argv[1], 'utf8')));
    problems.push(...result.problems);
    if (result.anySource.length > 0) {
      out.write(`note: ${result.anySource.length} required check(s) accept a result from any source; choose GitHub Actions in the ruleset to bind them\n`);
    }
  }
  for (const problem of problems) out.write(`✖ ${problem}\n`);
  out.write(problems.length === 0
    ? `Required checks OK: ${contract.contexts.length} names, each reported by one job that always runs and can fail${live ? '; GitHub requires the same names' : ''}.\n`
    : `Required checks: ${problems.length} problem(s).\n`);
  return problems.length === 0 ? 0 : 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
