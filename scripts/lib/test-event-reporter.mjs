// node:test reporter that writes the events scripts/run-tests.js evaluates, one JSON
// object per line. It carries no judgement and no test output.

const KEPT = new Set(['test:start', 'test:pass', 'test:fail', 'test:summary']);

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
      counts: data.counts ?? null,
      success: data.success ?? null,
    })}\n`;
  }
}
