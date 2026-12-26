// workflow-outline — read the part of a GitHub Actions workflow that decides whether
// and when a job reports: triggers and jobs, as nested maps.
//
// This is not a YAML parser. It reads block maps, block sequences, flow sequences of
// plain scalars and block scalars, which is all the workflows here use, and throws on
// anything else (tabs, anchors, aliases, tags, merge keys, flow maps, repeated keys).
// A file it cannot read is a finding, never "no rule applies".

export class OutlineError extends Error {}

const KEY = /^(?:"([^"\\]*)"|'([^']*)'|([A-Za-z_][\w.-]*))\s*:(?:\s+(.*))?$/;

/** The text without a trailing comment; `#` inside quotes stays. */
function stripComment(text) {
  let quote = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === quote) quote = null;
    } else if ((char === '"' || char === "'") && (index === 0 || /[\s[,:]/.test(text[index - 1]))) quote = char;
    else if (char === '#' && (index === 0 || /\s/.test(text[index - 1]))) return text.slice(0, index).trimEnd();
  }
  return text.trimEnd();
}

function scalar(text, at) {
  if (/^["']/.test(text)) {
    const quoted = /^"([^"\\]*)"$|^'([^']*)'$/.exec(text);
    if (!quoted) throw new OutlineError(`${at}: quoted value this reader does not support`);
    return quoted[1] ?? quoted[2];
  }
  if (text.startsWith('[')) {
    if (!/^\[[^[\]{}]*\]$/.test(text)) throw new OutlineError(`${at}: flow sequence this reader does not support`);
    const inner = text.slice(1, -1).trim();
    return inner === '' ? [] : inner.split(',').map((item) => scalar(item.trim(), at));
  }
  if (text === '{}') return {};
  if (/^[&*!{|>%@`]/.test(text)) throw new OutlineError(`${at}: YAML feature this reader does not support: ${text}`);
  return text;
}

export function readWorkflow(source, name = 'workflow') {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  let position = 0;
  const indentOf = (line) => line.search(/\S/);
  const at = () => `${name}:${position + 1}`;

  function skipBlank() {
    while (position < lines.length && /^\s*(?:#.*)?$/.test(lines[position])) position += 1;
    if (position < lines.length && /^\s*\t/.test(lines[position])) throw new OutlineError(`${at()}: tab indentation`);
  }

  /** Lines of a `|` or `>` scalar below a key at `indent`, joined. */
  function blockScalar(indent) {
    const text = [];
    while (position < lines.length && (lines[position].trim() === '' || indentOf(lines[position]) > indent)) {
      text.push(lines[position].trim());
      position += 1;
    }
    return text.join('\n').trim();
  }

  function valueAfterKey(rest, indent) {
    if (/^[|>][+-]?\d?$/.test(rest)) return blockScalar(indent);
    if (rest !== '') return scalar(rest, at());
    skipBlank();
    if (position >= lines.length) return null;
    const next = indentOf(lines[position]);
    if (next > indent || (next === indent && /^\s*- /.test(lines[position]))) return node(next);
    return null;
  }

  function map(indent, first) {
    const result = {};
    let text = first;
    for (;;) {
      if (text === undefined) {
        skipBlank();
        if (position >= lines.length || indentOf(lines[position]) < indent) return result;
        if (indentOf(lines[position]) > indent) throw new OutlineError(`${at()}: unexpected indentation`);
        text = lines[position].slice(indent);
        if (/^-(?:\s|$)/.test(text)) return result;
      }
      const match = KEY.exec(stripComment(text));
      if (!match) throw new OutlineError(`${at()}: not a key this reader understands: ${text.trim()}`);
      const key = match[1] ?? match[2] ?? match[3];
      if (Object.hasOwn(result, key)) throw new OutlineError(`${at()}: key ${key} is repeated`);
      position += 1;
      result[key] = valueAfterKey(match[4] ?? '', indent);
      text = undefined;
    }
  }

  function sequence(indent) {
    const items = [];
    for (;;) {
      skipBlank();
      if (position >= lines.length || indentOf(lines[position]) !== indent
        || !/^-(?:\s|$)/.test(lines[position].slice(indent))) return items;
      const marker = /^-\s*/.exec(lines[position].slice(indent))[0];
      const text = lines[position].slice(indent + marker.length);
      if (KEY.test(stripComment(text))) items.push(map(indent + marker.length, text));
      else {
        const value = scalar(stripComment(text), at());
        position += 1;
        items.push(value);
      }
    }
  }

  function node(indent) {
    return /^-(?:\s|$)/.test(lines[position].slice(indent)) ? sequence(indent) : map(indent);
  }

  skipBlank();
  if (position >= lines.length) throw new OutlineError(`${name}: empty`);
  const root = node(indentOf(lines[position]));
  skipBlank();
  if (position < lines.length) throw new OutlineError(`${at()}: could not be read`);
  return root;
}
