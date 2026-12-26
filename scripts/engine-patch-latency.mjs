#!/usr/bin/env node
// engine-patch-latency — how far the pinned Electron is behind its engine, and how long
// Electron needs to pass on a Chromium update (ADR-006, "engine patch responsibility").
//
// Sources, all public and read only:
//   - registry.npmjs.org: which stable Electron versions exist, and since when
//   - the DEPS file of each Electron tag: which Chromium it is built from
//   - Chrome VersionHistory: since when Chrome serves a version on Extended Stable (on
//     Windows; Linux has no such channel), whose milestones Electron follows
//
// What the numbers mean: the delay is counted per VERSION, not per fix. Electron also
// picks single fixes without raising the Chromium version, so the delay is an upper bound
// for a fix that was picked. It ends with the Electron release: the way from there to a
// user is this project's own, and there is no product release to measure yet.
//
// No limit in days is built in. What is acceptable is a decision of the owner (ADR-006).
//
// Usage: node scripts/engine-patch-latency.mjs [--json <file>]
// Exit 0 nothing to do, 3 the pin should move, 1 evidence incomplete, 2 usage error.

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { persistent } from './external-tool-evidence.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PIN = path.join(REPO, 'spike', 'runtime-eval', 'harness', 'electron', 'release.json');
const DAY = 86_400_000;
const STABLE = /^\d+\.\d+\.\d+$/;
const CHROMIUM = /^\d+\.\d+\.\d+\.\d+$/;
/** Electron supports the latest three stable majors (Electron Timelines). */
const SUPPORTED_MAJORS = 3;

export const EXIT_MOVE = 3;

const numbers = (version) => version.split('.').map(Number);
const major = (version) => numbers(version)[0];

export function compareVersions(a, b) {
  const [left, right] = [numbers(a), numbers(b)];
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/**
 * @param {object} input
 * @param {string} input.pinned Electron version of the pin
 * @param {number[]} input.majors every major with a stable release
 * @param {{version: string, at: number, chromium: string}[]} input.electron stable releases of the pinned major
 * @param {{version: string, at: number}[]} input.chrome Extended Stable versions of its milestone, with first serving time
 * @param {number} input.now
 */
export function judgeEngine({ pinned, majors, electron, chrome, now }) {
  const releases = [...electron].sort((a, b) => compareVersions(a.version, b.version));
  const own = releases.find((release) => release.version === pinned);
  if (!own) throw new Error(`Electron ${pinned} is not among the stable releases`);
  const newest = releases.at(-1);
  const ranked = [...new Set(majors)].sort((a, b) => b - a);
  const rank = ranked.indexOf(major(pinned));
  if (rank < 0) throw new Error(`Electron ${major(pinned)} is not among the majors`);
  const days = (since) => (now - since) / DAY;

  // Before the first stable release of the major nobody could wait for one.
  const start = releases[0].at;
  const byVersion = [...chrome].sort((a, b) => compareVersions(a.version, b.version));
  const latency = byVersion.filter(({ at }) => at >= start).map(({ version, at }) => {
    // By date, not by number: the earliest release that has at least this version.
    const release = releases.filter((entry) => compareVersions(entry.chromium, version) >= 0)
      .sort((a, b) => a.at - b.at)[0];
    return { chromium: version, served: at, electron: release?.version ?? null, days: release ? Math.max(0, (release.at - at) / DAY) : null };
  });
  const closed = latency.filter((entry) => entry.days !== null).map((entry) => entry.days);

  const move = [];
  const notes = [];
  if (rank >= SUPPORTED_MAJORS) {
    move.push({ code: 'UNSUPPORTED', text: `Electron ${major(pinned)} gets no fixes any more; supported are ${ranked.slice(0, SUPPORTED_MAJORS).join(', ')}` });
  } else if (rank > 0) {
    move.push({ code: 'OLD_BRANCH', text: `Electron ${ranked[0]} follows the supported Chromium branch; ${major(pinned)} is left with single picked fixes` });
  }
  const newerEngine = releases.find((release) => compareVersions(release.chromium, own.chromium) > 0);
  if (newerEngine) {
    move.push({ code: 'ENGINE_UPDATE', text: `Electron ${newest.version} has Chromium ${newest.chromium}, the pin has ${own.chromium}; a newer engine has been available for ${days(newerEngine.at).toFixed(1)} days` });
  } else if (newest !== own) {
    notes.push({ code: 'RUNTIME_UPDATE', text: `Electron ${newest.version} is out with the same Chromium; look in its release notes for picked security fixes` });
  }
  const waiting = byVersion.find(({ version }) => compareVersions(version, newest.chromium) > 0);
  if (waiting) {
    notes.push({ code: 'WAITING_FOR_ELECTRON', text: `Chrome has served ${waiting.version} for ${days(waiting.at).toFixed(1)} days; no Electron ${major(pinned)} has it yet` });
  }
  return {
    pinned: { version: pinned, chromium: own.chromium },
    newest: { version: newest.version, chromium: newest.chromium },
    move,
    notes,
    latency,
    summary: { measured: closed.length, open: latency.length - closed.length, medianDays: closed.length > 0 ? median(closed) : null, maxDays: closed.length > 0 ? Math.max(...closed) : null },
  };
}

async function read(fetchImpl, url, as) {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response[as]();
}

export async function collect(pinned, fetchImpl) {
  const registry = await read(fetchImpl, 'https://registry.npmjs.org/electron', 'json');
  const stable = Object.keys(registry.versions ?? {}).filter((version) => STABLE.test(version));
  if (stable.length === 0) throw new Error('the npm registry names no stable Electron release');
  const electron = await Promise.all(stable.filter((version) => major(version) === major(pinned)).map(async (version) => {
    const deps = await read(fetchImpl, `https://raw.githubusercontent.com/electron/electron/v${version}/DEPS`, 'text');
    const chromium = /'chromium_version':\s*'([^']*)'/.exec(deps)?.[1] ?? '';
    const at = Date.parse(registry.time?.[version]);
    if (!CHROMIUM.test(chromium) || Number.isNaN(at)) throw new Error(`Electron ${version}: no Chromium version or release time`);
    return { version, at, chromium };
  }));
  const milestone = major(electron.find((release) => release.version === pinned)?.chromium ?? '0');
  const chrome = new Map();
  let token = '';
  do {
    const query = new URLSearchParams({ filter: `version>=${milestone}.0,version<${milestone + 1}`, page_size: '1000', ...(token && { page_token: token }) });
    const page = await read(fetchImpl, `https://versionhistory.googleapis.com/v1/chrome/platforms/win64/channels/extended/versions/all/releases?${query}`, 'json');
    for (const { version, serving } of page.releases ?? []) {
      const at = Date.parse(serving?.startTime);
      if (!CHROMIUM.test(version) || Number.isNaN(at)) throw new Error('Chrome VersionHistory returned a release without version or time');
      chrome.set(version, Math.min(at, chrome.get(version) ?? Infinity));
    }
    if (page.nextPageToken && page.nextPageToken === token) throw new Error('Chrome VersionHistory repeated a page token');
    token = page.nextPageToken ?? '';
  } while (token);
  // Without this, a wrong milestone or an empty answer would read as "nothing to wait for".
  if (chrome.size === 0) throw new Error(`Chrome served no Extended Stable version of milestone ${milestone}`);
  return { majors: stable.map(major), electron, chrome: [...chrome].map(([version, at]) => ({ version, at })) };
}

export function report(result, now) {
  const date = (time) => new Date(time).toISOString().slice(0, 10);
  const { summary } = result;
  return [
    `Engine patch state on ${date(now)}`,
    '',
    `Pin: Electron ${result.pinned.version}, Chromium ${result.pinned.chromium}. Newest of this major: Electron ${result.newest.version}, Chromium ${result.newest.chromium}.`,
    '',
    ...(result.move.length > 0 ? result.move.map(({ code, text }) => `- MOVE THE PIN, ${code}: ${text}`) : ['- The pin is current.']),
    ...result.notes.map(({ code, text }) => `- note, ${code}: ${text}`),
    '',
    summary.measured > 0
      ? `Electron ${major(result.pinned.version)} after Chrome Extended Stable: median ${summary.medianDays.toFixed(1)} days, longest ${summary.maxDays.toFixed(1)}, ${summary.measured} versions measured, ${summary.open} open.`
      : `No version measured yet, ${summary.open} open.`,
    '',
    '| Chromium | Served since | First Electron | Days |',
    '|---|---|---|---:|',
    ...result.latency.map((entry) => `| ${entry.chromium} | ${date(entry.served)} | ${entry.electron ?? 'none yet'} | ${entry.days === null ? '' : entry.days.toFixed(1)} |`),
    '',
  ].join('\n');
}

export async function main(argv, { fetchImpl = persistent(fetch), out = process.stdout, now = Date.now(), pin = PIN } = {}) {
  if (argv.length > 0 && !(argv.length === 2 && argv[0] === '--json' && !argv[1].startsWith('--'))) {
    out.write('usage: node scripts/engine-patch-latency.mjs [--json <file>]\n');
    return 2;
  }
  const { version } = JSON.parse(readFileSync(pin, 'utf8'));
  const result = judgeEngine({ pinned: version, ...await collect(version, fetchImpl), now });
  if (argv.length === 2) writeFileSync(argv[1], `${JSON.stringify({ generated_at: new Date(now).toISOString(), ...result }, null, 2)}\n`);
  out.write(report(result, now));
  return result.move.length > 0 ? EXIT_MOVE : 0;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`engine-patch-latency: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  }
}
