// label — may a name that a package gives itself be shown on a consent surface?
//
// Such a name is untrusted text. It is refused, never repaired: a repaired label is a
// text nobody signed, and two components that repair differently show different names.
// The rules follow from Unicode properties here; label.schema.json states the same set
// as plain character ranges, and the tests compare the two over every code point.
//
// A valid label is still not an identity. Look-alike letters pass, so a surface has to
// show the verified identity next to it (see consent-gate.js).

export const MAX_CODE_POINTS = 64;

// Each entry is a way to show something other than what is stored.
const REFUSED = [
  ['SURROGATE', /\p{Cs}/u], // ill-formed: becomes U+FFFD or an error elsewhere
  ['CONTROL', /\p{Cc}/u],
  ['NONCHARACTER', /\p{Noncharacter_Code_Point}/u],
  ['BIDI_CONTROL', /\p{Bidi_Control}/u], // reorders the text around it
  // Two labels that look the same. U+2800 is an empty Braille cell: a visible symbol
  // for Unicode, a gap for the reader.
  ['INVISIBLE', /[\p{Default_Ignorable_Code_Point}\u2800]/u],
  // Annotation anchors, object placeholder, and U+FFFD, which marks text already lost.
  ['SPECIAL', /[\uFFF0-\uFFFD]/u],
  ['PRIVATE_USE', /\p{Co}/u], // the font decides what it shows
  ['SPACE', /(?! )\p{White_Space}/u], // line breaks and spaces of other widths
  ['SPACE', /^ | $| {2}/u],
];

/** @returns {{ok: true} | {ok: false, code: string}} */
export function checkLabel(value) {
  if (typeof value !== 'string') return { ok: false, code: 'TYPE' };
  // Counted on the value as received, before anything could trim it.
  const { length } = [...value.slice(0, 2 * MAX_CODE_POINTS + 1)];
  if (length === 0) return { ok: false, code: 'EMPTY' };
  if (length > MAX_CODE_POINTS) return { ok: false, code: 'TOO_LONG' };
  const hit = REFUSED.find(([, pattern]) => pattern.test(value));
  return hit ? { ok: false, code: hit[0] } : { ok: true };
}

/**
 * The label for a plain-text surface (system dialog, log line), inside a first-strong
 * isolate, so that right-to-left text cannot reorder what follows it. In HTML use
 * `textContent` of a `<bdi>` element instead.
 */
export function isolatedLabel(value) {
  const result = checkLabel(value);
  if (!result.ok) throw new TypeError(`label refused: ${result.code}`);
  return `\u2068${value}\u2069`;
}
