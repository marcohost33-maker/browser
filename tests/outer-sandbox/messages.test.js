// The reader outside the box, against a sender that keeps to no rule.
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';

import { MAX_MESSAGE_BYTES, readMessages } from '../../spike/outer-sandbox/messages.js';
import { connect } from '../e2e/runner/chromium-pipe.mjs';

/** Feed `chunks` one by one: what was read, what was wrong, and whether it still listens. */
async function read(chunks, options = {}) {
  const stream = new PassThrough();
  const seen = { messages: [], violations: [], stream };
  readMessages(stream, {
    onMessage: (message) => seen.messages.push(message),
    onViolation: ({ message }) => seen.violations.push(message),
    ...options,
  });
  for (const chunk of chunks) {
    if (!stream.destroyed) stream.write(chunk);
    await turn();
  }
  return seen;
}

test('messages are found wherever the pieces begin and end', async () => {
  const bytes = Buffer.from('{"id":1,"text":"ä€😀"}\0{"id":2}\0{"id":3}\0');
  const wanted = [{ id: 1, text: 'ä€😀' }, { id: 2 }, { id: 3 }];
  for (let size = 1; size <= bytes.length; size += 1) {
    const chunks = [];
    for (let at = 0; at < bytes.length; at += size) chunks.push(bytes.subarray(at, at + size));
    const { messages, violations } = await read(chunks);
    assert.deepEqual({ messages, violations }, { messages: wanted, violations: [] }, `pieces of ${size}`);
  }
});

test('what is no JSON object ends the conversation once, and nothing after it is read', async () => {
  for (const text of ['', '{', 'null', '1', '"text"', '[]', '{"id":1}{"id":2}']) {
    const { messages, violations, stream } = await read([`{"id":0}\0${text}\0{"id":9}\0`, '{"id":10}\0']);
    assert.deepEqual(messages, [{ id: 0 }], text);
    assert.deepEqual(violations, ['a message from the box is not a JSON object'], text);
    assert.equal(stream.destroyed, true);
  }
});

test('a message has a greatest length, with and without an end', async () => {
  const fitting = `{"a":"${'x'.repeat(92)}"}`;
  assert.equal(fitting.length, 100);
  assert.equal((await read([`${fitting}\0${fitting}\0`], { maxBytes: 100 })).messages.length, 2);
  for (const chunks of [[`${fitting}\0`], [fitting], [fitting.slice(0, 60), fitting.slice(60)]]) {
    const { messages, violations, stream } = await read(chunks, { maxBytes: 99 });
    assert.deepEqual([messages, violations], [[], ['a message from the box is longer than 99 bytes']]);
    assert.equal(stream.destroyed, true);
  }
});

test('a message that the receiver stumbles over ends the conversation, not the supervisor', async () => {
  const stream = new PassThrough();
  const violations = [];
  readMessages(stream, {
    onMessage: ({ id }) => { if (id === 2) throw new Error('id 2'); },
    onViolation: ({ message }) => violations.push(message),
  });
  stream.write('{"id":1}\0{"id":2}\0{"id":2}\0');
  await turn();
  assert.deepEqual(violations, ['a message from the box cannot be handled: id 2']);
  assert.equal(stream.destroyed, true);
});

test('without a word about it a message ends at 1 MiB, which is read in a moment', async () => {
  const item = '{},';
  const worst = `{"a":[${item.repeat(Math.floor((MAX_MESSAGE_BYTES - 9) / item.length))}{}]}`;
  assert.ok(worst.length <= MAX_MESSAGE_BYTES && worst.length > MAX_MESSAGE_BYTES - 8);
  const started = performance.now();
  assert.equal((await read([`${worst}\0`])).messages.length, 1);
  assert.ok(performance.now() - started < 2_000);
  assert.equal((await read([`${worst}${' '.repeat(8)}\0`])).violations.length, 1);
});

test('a browser that breaks the protocol, or has ended, fails every call at once', async () => {
  const fromBrowser = new PassThrough();
  const broken = connect({ toBrowser: new PassThrough(), fromBrowser, gone: new Promise(() => {}), log: () => '' });
  const waiting = broken.send('Browser.getVersion');
  fromBrowser.write('not JSON\0');
  await assert.rejects(waiting, /not a JSON object/);
  await assert.rejects(broken.send('Browser.close'), /not a JSON object/);

  // Neither text nor something that can be made one, and too deep to be shown.
  for (const [text, wanted] of [
    ['{"toString":0,"valueOf":0}', /^Error: Browser\.close: \{"toString":0,"valueOf":0\}$/],
    ['['.repeat(200_000) + ']'.repeat(200_000), /cannot be handled/],
  ]) {
    const answers = new PassThrough();
    const hostile = connect({ toBrowser: new PassThrough(), fromBrowser: answers, gone: new Promise(() => {}), log: () => '' });
    const call = hostile.send('Browser.close');
    answers.write(`{"id":1,"error":{"message":${text}}}\0`);
    await assert.rejects(call, wanted);
  }

  const gone = connect({ toBrowser: new PassThrough(), fromBrowser: new PassThrough(), gone: Promise.resolve('it ended'), log: () => '' });
  await turn();
  await assert.rejects(gone.send('Browser.close'), /it ended/);
});
