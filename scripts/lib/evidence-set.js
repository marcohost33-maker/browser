// evidence-set — compare what a check was planned to cover with what it reported.
//
// `results.every((r) => r.ok)` is true for seven good results out of eight planned
// ones, and for an empty list. Every gate that sums up other results therefore needs
// the plan as a second, independent input. This is the one place that compares them.

function tally(labels, side) {
  if (!Array.isArray(labels)) throw new TypeError(`${side} must be an array`);
  const counts = new Map();
  for (const label of labels) {
    if (typeof label !== 'string' || label.trim() === '') {
      throw new TypeError(`${side} contains a label that is not a non-empty string`);
    }
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return counts;
}

/**
 * Exact comparison of a plan with the received labels.
 *
 * @param {string[]} planned every label that has to be reported exactly once
 * @param {string[]} received every label that was reported
 * @returns {{ok: boolean, empty: boolean, repeatedInPlan: string[], missing: string[],
 *   unexpected: string[], repeated: string[]}} `ok` only for a non-empty plan without
 *   repetitions whose every label was received exactly once, and nothing else
 */
export function compareExact(planned, received) {
  const plan = tally(planned, 'plan');
  const seen = tally(received, 'received');
  const pick = (counts, keep) => [...counts.keys()].filter(keep).sort();
  const result = {
    empty: plan.size === 0,
    repeatedInPlan: pick(plan, (label) => plan.get(label) > 1),
    missing: pick(plan, (label) => !seen.has(label)),
    unexpected: pick(seen, (label) => !plan.has(label)),
    repeated: pick(seen, (label) => plan.has(label) && seen.get(label) > 1),
  };
  return {
    ok: !result.empty && ['repeatedInPlan', 'missing', 'unexpected', 'repeated']
      .every((key) => result[key].length === 0),
    ...result,
  };
}
