// engine-patch-latency: the judgement and the reading of the three sources, without a
// network. The weekly workflow asks the real ones.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { collect, compareVersions, EXIT_MOVE, judgeEngine, main } from '../../scripts/engine-patch-latency.mjs';

const day = (number) => Date.UTC(2026, 10, number);
const electron = [
  { version: '45.0.0', at: day(1), chromium: '156.0.8078.40' },
  { version: '45.1.0', at: day(6), chromium: '156.0.8078.60' },
  { version: '45.2.0', at: day(12), chromium: '156.0.8078.100' },
  { version: '45.10.0', at: day(20), chromium: '156.0.8078.100' },
];
const chrome = [
  { version: '156.0.8078.36', at: day(1) - 1 }, // before 45.0.0, nobody could wait for it
  { version: '156.0.8078.60', at: day(4) },
  { version: '156.0.8078.88', at: day(5) }, // skipped by Electron, 45.2.0 is the first to have it
  { version: '156.0.8078.100', at: day(11) },
];
const judge = (changes = {}) => judgeEngine({ pinned: '45.10.0', majors: [43, 44, 45, 45], electron, chrome, now: day(30), ...changes });
const codes = (entries) => entries.map(({ code }) => code);

test('versions are compared as numbers', () => {
  assert.ok(compareVersions('156.0.8078.100', '156.0.8078.88') > 0);
  assert.ok(compareVersions('45.10.0', '45.2.0') > 0);
  assert.equal(compareVersions('45.2.0', '45.2.0'), 0);
});

test('the newest release of the newest major is current, and the delay is counted per Chromium version', () => {
  const result = judge();
  assert.deepEqual([result.move, result.notes], [[], []]);
  assert.deepEqual(result.latency.map(({ chromium, electron: first, days }) => [chromium, first, days]), [
    ['156.0.8078.60', '45.1.0', 2], ['156.0.8078.88', '45.2.0', 7], ['156.0.8078.100', '45.2.0', 1],
  ]);
  assert.deepEqual(result.summary, { measured: 3, open: 0, medianDays: 2, maxDays: 7 });
  assert.equal(judge({ chrome: chrome.slice(0, 3) }).summary.medianDays, 4.5);
});

test('a newer engine asks for a move and says since when; the same engine is only a note', () => {
  const behind = judge({ pinned: '45.1.0' });
  assert.deepEqual(codes(behind.move), ['ENGINE_UPDATE']);
  assert.match(behind.move[0].text, /45\.10\.0 has Chromium 156\.0\.8078\.100, the pin has 156\.0\.8078\.60;.* 18\.0 days/);
  const same = judge({ pinned: '45.2.0' });
  assert.deepEqual([codes(same.move), codes(same.notes)], [[], ['RUNTIME_UPDATE']]);
});

test('an older major asks for a move, and one behind the newest three has no support', () => {
  assert.deepEqual(codes(judge({ majors: [45, 46] }).move), ['OLD_BRANCH']);
  assert.deepEqual(codes(judge({ majors: [45, 46, 47] }).move), ['OLD_BRANCH']);
  assert.deepEqual(codes(judge({ majors: [45, 46, 47, 48] }).move), ['UNSUPPORTED']);
  assert.throws(() => judge({ majors: [46] }), /not among the majors/);
});

test('a Chromium version that no Electron has yet is open, not zero days', () => {
  const result = judge({ chrome: [...chrome, { version: '156.0.8078.120', at: day(25) }] });
  assert.deepEqual([codes(result.move), codes(result.notes)], [[], ['WAITING_FOR_ELECTRON']]);
  assert.match(result.notes[0].text, /156\.0\.8078\.120 for 5\.0 days/);
  assert.deepEqual([result.latency.at(-1).electron, result.latency.at(-1).days], [null, null]);
  assert.deepEqual([result.summary.measured, result.summary.open], [3, 1]);
});

test('a major without any measured version has no median', () => {
  const { summary } = judge({ chrome: chrome.slice(0, 1) });
  assert.deepEqual(summary, { measured: 0, open: 0, medianDays: null, maxDays: null });
  assert.throws(() => judge({ pinned: '45.9.9' }), /not among the stable releases/);
});

const json = (value) => new Response(JSON.stringify(value));
const iso = (at) => new Date(at).toISOString();
/** The three sources, answering from the tables above. */
function sources({ deps = {}, pages, registry } = {}) {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    if (url === 'https://registry.npmjs.org/electron') {
      return json(registry ?? {
        versions: Object.fromEntries([...electron.map((entry) => entry.version), '44.0.0', '46.0.0-beta.7'].map((version) => [version, {}])),
        // The registry keeps the time of versions it no longer has.
        time: Object.fromEntries([...electron, { version: '45.99.0', at: day(21) }].map(({ version, at }) => [version, iso(at)])),
      });
    }
    const tag = /electron\/electron\/v([\d.]+)\/DEPS$/.exec(url)?.[1];
    if (tag) {
      const chromium = electron.find((entry) => entry.version === tag)?.chromium;
      return chromium ? new Response(deps[tag] ?? `vars = {\n  'chromium_version':\n    '${chromium}',\n}`) : new Response('', { status: 404 });
    }
    const token = new URL(url).searchParams.get('page_token') ?? '';
    return json((pages ?? {
      '': { releases: chrome.slice(1).map(({ version, at }) => ({ version, serving: { startTime: iso(at + 1000) } })), nextPageToken: 'next' },
      // The same versions again: another share of the users, served from an earlier moment.
      next: { releases: chrome.map(({ version, at }) => ({ version, serving: { startTime: iso(at) } })) },
    })[token]);
  };
  return { asked, fetchImpl };
}

test('the sources are read completely: stable versions only, every page, first serving time', async () => {
  const { asked, fetchImpl } = sources();
  const input = await collect('45.10.0', fetchImpl);
  assert.deepEqual([...input.majors].sort(), [44, 45, 45, 45, 45]);
  assert.deepEqual(input.electron, electron);
  assert.deepEqual(input.chrome.sort((a, b) => a.at - b.at), chrome);
  assert.match(decodeURIComponent(asked.at(-1)), /extended\/versions\/all\/releases\?filter=version>=156\.0,version<157&page_size=1000&page_token=next$/);
});

test('an answer that is missing or cannot be read is an error, never "current"', async () => {
  const failing = [
    [{ deps: { '45.1.0': 'vars = {}' } }, /45\.1\.0: no Chromium version/],
    [{ pages: { '': { releases: [] } } }, /no Extended Stable version of milestone 156/],
    [{ pages: { '': { releases: [{ version: '156.0.8078.60' }] } } }, /without version or time/],
    [{ pages: { '': { releases: [], nextPageToken: 'a' }, a: { releases: [], nextPageToken: 'a' } } }, /repeated a page token/],
    [{ registry: { versions: {} } }, /no stable Electron release/],
  ];
  for (const [parts, expected] of failing) await assert.rejects(collect('45.10.0', sources(parts).fetchImpl), expected);
  await assert.rejects(collect('45.10.0', async () => new Response('', { status: 404 })), /HTTP 404/);
});

test('the command reads the pin, writes the evidence and separates its exits', async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'browser-engine-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const pin = path.join(directory, 'release.json');
  const evidence = path.join(directory, 'engine.json');
  const run = async (version, args = []) => {
    writeFileSync(pin, JSON.stringify({ version }));
    let text = '';
    const code = await main(args, { fetchImpl: sources().fetchImpl, now: day(30), pin, out: { write: (part) => { text += part; } } });
    return { code, text };
  };
  const current = await run('45.10.0', ['--json', evidence]);
  assert.equal(current.code, 0);
  assert.match(current.text, /The pin is current\./);
  assert.match(current.text, /median 2\.0 days, longest 7\.0, 3 versions measured, 0 open/);
  assert.equal(JSON.parse(readFileSync(evidence, 'utf8')).pinned.version, '45.10.0');

  const behind = await run('45.1.0');
  assert.deepEqual([behind.code, EXIT_MOVE], [3, 3]);
  assert.match(behind.text, /MOVE THE PIN, ENGINE_UPDATE/);
  for (const args of [['--json'], ['--json', '--x'], ['x']]) assert.equal((await run('45.10.0', args)).code, 2);
});
