// node:test reporter that writes the events scripts/run-tests.js and
// scripts/lib/mutation-verdict.js evaluate, one JSON object per line. It carries no
// judgement and no test output.

const KEPT = new Set(['test:start', 'test:pass', 'test:fail', 'test:summary']);

// Why a test failed, as far as node:test says it. `assertion` separates "the test
// judged and found something else" from "something in it threw".
function failureOf(type, details) {
  if (type !== 'test:fail') return null;
  const error = details?.error;
  return { type: error?.failureType ?? null, assertion: error?.cause?.code === 'ERR_ASSERTION' };
}

export default async function* testEventReporter(source) {
  for await (const { type, data } of source) {
    if (!KEPT.has(type)) continue;
    yield `${JSON.stringify({
      type,
      file: data.file ?? null,
      name: data.name ?? null,
      nesting: data.nesting ?? null,
      // Absent, or `true`/a reason: an empty reason still means "skipped".
      skip: data.skip === undefined || data.skip === false ? null : data.skip,
      todo: data.todo === undefined || data.todo === false ? null : data.todo,
      failure: failureOf(type, data.details),
      counts: data.counts ?? null,
      success: data.success ?? null,
    })}\n`;
  }
}
