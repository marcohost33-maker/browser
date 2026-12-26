#!/usr/bin/env node
// Compares both clients with the refresh scenarios, step by step.
//
// Two clients that refuse prove nothing unless each refuses for the reason that was
// written down before, and unless the same path can accept (compare-results.mjs has the
// same rules for single decisions). A known difference has to stay one: if python-tuf
// starts to answer like the specification, the note about it is wrong and this fails.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const VERSION_KEYS = ['root', 'timestamp', 'snapshot', 'targets'];

function stepProblem(expected, reason, actual) {
  if (actual === undefined) return 'is missing';
  if (actual.decision !== expected.decision) return `${actual.decision}s (${actual.error?.name ?? 'no error'}), expected ${expected.decision}`;
  if (expected.decision === 'reject') {
    if (typeof reason !== 'string') return 'has no expected reason';
    if (actual.error?.category !== 'repository') return `failed by itself: ${actual.error?.name}: ${actual.error?.message}`;
    if (actual.error.name !== reason) return `rejects with ${actual.error.name}, expected ${reason}`;
  }
  const compared = expected.decision === 'accept' ? VERSION_KEYS : ['root'];
  for (const role of compared) {
    if (!Number.isSafeInteger(expected.versions?.[role])) return `has no expected ${role} version`;
    if (actual.versions?.[role] !== expected.versions[role]) return `keeps ${role} version ${actual.versions?.[role]}, expected ${expected.versions[role]}`;
  }
  return null;
}

export function compareRefresh(corpus, browser, python) {
  const failures = [];
  const differences = [];
  const scenarios = new Map(corpus.scenarios.map((scenario) => [scenario.name, scenario]));
  if (scenarios.size !== corpus.scenarios.length || scenarios.size === 0) failures.push('scenario names are missing or repeated');
  const byName = (results) => new Map(results.map((result) => [result.name, result.steps]));
  const clients = { browser: byName(browser.results), python: byName(python.results) };
  for (const [client, results] of Object.entries(clients)) {
    for (const name of results.keys()) if (!scenarios.has(name)) failures.push(`${client} reports the unknown scenario ${name}`);
  }

  let steps = 0;
  for (const scenario of corpus.scenarios) {
    const observed = { browser: clients.browser.get(scenario.name) ?? [], python: clients.python.get(scenario.name) ?? [] };
    for (const [client, results] of Object.entries(observed)) {
      if (results.length > scenario.steps.length) failures.push(`${scenario.name}: ${client} reports more steps than there are`);
    }
    scenario.steps.forEach((step, index) => {
      steps += 1;
      const at = `${scenario.name}, step ${index + 1}`;
      const ours = stepProblem(step.expect, step.expect.browser_code, observed.browser[index]);
      if (ours !== null) failures.push(`${at}: browser ${ours}`);
      const wanted = step.python_differs ?? step.expect;
      const theirs = stepProblem(wanted, wanted.python_error, observed.python[index]);
      if (theirs !== null) failures.push(`${at}: python ${theirs}`);
      if (step.python_differs) {
        differences.push(at);
        if (step.python_differs.decision === step.expect.decision) failures.push(`${at}: the noted difference is none`);
      }
    });

    const refused = scenario.steps.flatMap((step, index) => (
      [step.expect, step.python_differs].some((expected) => expected?.decision === 'reject') ? [index] : []
    ));
    if (refused.length === 0) continue;
    const accepts = (client) => refused.some((index) => clients[client].get(scenario.control)?.[index]?.decision === 'accept');
    if (!scenarios.has(scenario.control) || !accepts('browser') || !accepts('python')) {
      failures.push(`${scenario.name}: no control that both clients accept where this one is refused`);
    }
  }
  return { summary: { scenarios: scenarios.size, steps, differences: differences.length, failures: failures.length }, differences, failures };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [corpusPath, browserPath, pythonPath, outputPath] = process.argv.slice(2);
  if (!outputPath) {
    throw new Error('usage: node compare-refresh.mjs <refresh-corpus.json> <browser.json> <python.json> <comparison.json>');
  }
  const [corpus, browser, python] = [corpusPath, browserPath, pythonPath].map((file) => JSON.parse(readFileSync(file, 'utf8')));
  const report = { oracle_version: python.version, ...compareRefresh(corpus, browser, python) };
  writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  for (const failure of report.failures) console.error(`FAIL ${failure}`);
  for (const difference of report.differences) console.log(`known difference: ${difference}`);
  console.log(`${report.summary.failures === 0 ? 'PASS' : 'FAIL'}: ${report.summary.scenarios} scenarios, ${report.summary.steps} refreshes, python-tuf ${python.version}`);
  process.exitCode = report.summary.failures === 0 ? 0 : 1;
}
