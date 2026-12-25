import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { checkLabel, isolatedLabel, MAX_CODE_POINTS } from '../../spike/consent-surface/label.js';

const schema = JSON.parse(readFileSync(new URL('../../spike/consent-surface/label.schema.json', import.meta.url), 'utf8'));

/** The few JSON Schema keywords the file uses; any other keyword is an error. */
function matchesSchema(value, rule = schema) {
  return Object.entries(rule).every(([keyword, operand]) => {
    switch (keyword) {
      case '$schema': case '$comment': case 'title': return true;
      case 'type': assert.equal(operand, 'string'); return typeof value === 'string';
      case 'minLength': return [...value].length >= operand;
      case 'maxLength': return [...value].length <= operand;
      case 'pattern': return new RegExp(operand, 'u').test(value);
      case 'not': return !matchesSchema(value, operand);
      case 'allOf': return operand.every((part) => matchesSchema(value, part));
      default: throw new Error(`unknown keyword ${keyword}`);
    }
  });
}

test('labels people use are accepted as they are', () => {
  for (const label of ['Notes', 'Notizen für Zürich', 'メモ帳', 'ملاحظات', 'פתקים 2', 'e\u0301te\u0301', '📓 Notes', 'x'.repeat(MAX_CODE_POINTS), '📓'.repeat(MAX_CODE_POINTS)]) {
    assert.deepEqual(checkLabel(label), { ok: true }, label);
    assert.equal(matchesSchema(label), true, label);
  }
});

test('every refusal has its reason, and the schema refuses the same labels', () => {
  for (const [label, code] of [
    ['', 'EMPTY'],
    ['x'.repeat(MAX_CODE_POINTS + 1), 'TOO_LONG'],
    ['📓'.repeat(MAX_CODE_POINTS + 1), 'TOO_LONG'],
    [' '.repeat(1_000_000), 'TOO_LONG'], // trimming first would call this empty
    ['a\n', 'CONTROL'],
    ['a\u0000b', 'CONTROL'],
    ['a\u0085', 'CONTROL'],
    ['invoice\u202Efdp.exe', 'BIDI_CONTROL'],
    ['a\u200Fb', 'BIDI_CONTROL'],
    ['Not\u200Bes', 'INVISIBLE'],
    ['Notes\u{E0041}', 'INVISIBLE'],
    ['\u3164', 'INVISIBLE'],
    ['\u2800', 'INVISIBLE'],
    ['Z\uFFFDrich', 'SPECIAL'],
    ['a\u{10FFFF}', 'NONCHARACTER'],
    ['a\uE000', 'PRIVATE_USE'],
    ['a\u00A0b', 'SPACE'],
    ['a\u2028b', 'SPACE'],
    [' a', 'SPACE'], ['a ', 'SPACE'], ['a  b', 'SPACE'], [' ', 'SPACE'],
  ]) {
    assert.deepEqual(checkLabel(label), { ok: false, code }, JSON.stringify(label.slice(0, 20)));
    assert.equal(matchesSchema(label), false, JSON.stringify(label.slice(0, 20)));
  }
  assert.deepEqual(checkLabel('a\uD800'), { ok: false, code: 'SURROGATE' });
  for (const value of [undefined, null, 7, ['a'], new String('a')]) {
    assert.deepEqual(checkLabel(value), { ok: false, code: 'TYPE' });
  }
});

test('model and schema agree on every Unicode scalar value, in every position', () => {
  const refused = schema.allOf.map((part) => new RegExp(part.not.pattern, 'u'));
  const accepted = createHash('sha256');
  let count = 0;
  for (let point = 0; point <= 0x10FFFF; point += 1) {
    if (point >= 0xD800 && point <= 0xDFFF) continue;
    const char = String.fromCodePoint(point);
    const results = [`${char}ab`, `a${char}b`, `ab${char}`].map((label) => {
      const { ok } = checkLabel(label);
      if (ok === refused.some((pattern) => pattern.test(label))) assert.fail(`U+${point.toString(16)} in ${JSON.stringify(label)}`);
      return ok;
    });
    if (results[1]) {
      count += 1;
      accepted.update(`${point.toString(16)}\n`);
    }
  }
  // cross_engine.py prints the same two values for Python; a change of the set is a
  // change of the contract.
  assert.equal(count, 970_267);
  assert.equal(accepted.digest('hex'), '1750e5a2b824e5ebd71574625454665e4067428b97416b360175f8bc5489d82f');
});

test('a label is isolated from the text around it, and refused labels never get that far', () => {
  assert.equal(isolatedLabel('ملاحظات'), '\u2068ملاحظات\u2069');
  assert.throws(() => isolatedLabel('a\u2069b'), /BIDI_CONTROL/);
});
