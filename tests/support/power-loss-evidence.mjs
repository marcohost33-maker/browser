// What a power-loss run on LazyFS has to prove before its result counts. Pure: needs no
// LazyFS, so tests/governance/power-loss-evidence.test.js covers it on every platform.
// Not a test file.

/**
 * Whether the LazyFS tests may skip. Whoever names a build or requires LazyFS gets a
 * measurement or a failure, never a skip.
 *
 * @param {Record<string, string|undefined>} env
 * @param {string|null} unavailable why LazyFS cannot run here
 * @param {string|false} [otherwise] another reason to skip when nobody asked for LazyFS
 * @returns {{skip: string|false, refusal: string|null}} `refusal` fails the test
 */
export function lazyfsGate(env, unavailable, otherwise = false) {
  const { BROWSER_REQUIRE_LAZYFS: required = '', BROWSER_LAZYFS_BIN: bin = '' } = env;
  const asked = [
    ...(['', '0'].includes(required) ? [] : [`BROWSER_REQUIRE_LAZYFS=${required}`]),
    ...(bin === '' ? [] : [`BROWSER_LAZYFS_BIN=${bin}`]),
  ];
  if (asked.length === 0) return { skip: otherwise || unavailable || false, refusal: null };
  return { skip: false, refusal: unavailable === null ? null : `${asked.join(', ')}, but ${unavailable}` };
}

/**
 * What is missing in the cuts of one scenario of runPowerLossMatrix: every crash point
 * once, and every cut proven by its canary. After a violation the matrix does not go on
 * to the second cut; without one, or with `bothCuts`, the second cut must be there too.
 * `clears` is how often the backend confirmed a cut.
 */
export function cutProblems({ trace, rows }, { clears, bothCuts = false }) {
  const problems = [];
  const points = rows.map(({ crashAt }) => crashAt);
  const planned = Array.from({ length: trace.length + 1 }, (_, index) => index + 1);
  if (JSON.stringify(points) !== JSON.stringify(planned)) {
    problems.push(`crash points ${JSON.stringify(points)}, expected 1 to ${planned.length}`);
  }
  for (const { crashAt, cuts, violations } of rows) {
    const complete = cuts.length === 2 || (cuts.length === 1 && violations.length > 0 && !bothCuts);
    if (!complete) problems.push(`crash point ${crashAt}: ${cuts.length} cuts`);
    cuts.forEach((proven, index) => {
      if (proven !== true) problems.push(`crash point ${crashAt}: cut ${index + 1} lost no unsynced data`);
    });
  }
  const cut = rows.reduce((sum, { cuts }) => sum + cuts.length, 0);
  if (clears !== cut) problems.push(`${cut} cuts in the rows, ${clears} confirmed by the backend`);
  return problems;
}

/**
 * How many file syncs `lied` names were reached: once in the uninterrupted run and once
 * per crash point behind them. A lying io must have skipped exactly that many.
 */
export function reachedSyncs({ trace, rows }, lied) {
  const count = (calls) => calls.filter(({ kind, path }) => kind === 'sync' && lied(path)).length;
  return rows.reduce((sum, { crashAt }) => sum + count(trace.slice(0, crashAt - 1)), count(trace));
}

/**
 * The TUF worker's log of a refresh with a `lie` (process-kill-worker.mjs), killed at
 * `killAt`: null if exactly the syncs before that point went unperformed.
 */
export function lieProblem(lines, steps, killAt, lie) {
  const kinds = [...(lie.fileSync ? ['fsync'] : []), ...(lie.directorySync ? ['fsync-dir'] : [])];
  const expected = steps.slice(0, killAt - 1).filter((label) => kinds.includes(label.split(' ')[0]));
  const actual = lines.filter(({ lied }) => lied !== undefined).map(({ lied }) => lied);
  if (kinds.length === 0) return `the lie ${JSON.stringify(lie)} names no sync`;
  if (JSON.stringify(actual) === JSON.stringify(expected)) return null;
  return `unperformed syncs ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`;
}
