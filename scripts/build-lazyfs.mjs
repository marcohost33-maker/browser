#!/usr/bin/env node
// build-lazyfs — build LazyFS for the power-loss lane (tests/tuf/tuf-client-lazyfs.test.js)
// from pinned commits, without any download the pins do not cover.
//
//   node scripts/build-lazyfs.mjs <workdir>
//
// Writes <workdir>/provenance.json (every source commit, the binary's SHA-256, the
// cmake and compiler versions, `ldd` of the binary) and prints the binary path.
// Needs git, cmake, g++, pkg-config and libfuse3-dev (Ubuntu: apt-get install
// cmake g++ pkg-config libfuse3-dev fuse3). Runs in CI only
// (.github/workflows/power-loss-lazyfs.yml): it builds and later mounts external
// code, which is the workflow's job, not a developer machine's.
//
// Upstream fetches spdlog as a release tarball and toml11 by tag; both are
// replaced by checked-out commits (FETCHCONTENT_SOURCE_DIR_*), with every other
// download disabled (FETCHCONTENT_FULLY_DISCONNECTED). Each checkout is verified
// against its pin (`git rev-parse HEAD`).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PINS = Object.freeze({
  lazyfs: Object.freeze({
    url: 'https://github.com/dsrhaslab/lazyfs.git',
    commit: '3edad01aa936b81fed9bd64e47e725fc5ef6c977',
    // main of 2026-11-12. Not older: before a65488d, listing a directory made every
    // file in it 0 bytes in the kernel's view (READDIRPLUS with zeroed attributes),
    // which the client's directory listings would have turned into false K1 failures.
    why: 'main 2026-11-12, includes a65488d (readdir kept sizes) and 5d8ace7 (statfs)',
  }),
  spdlog: Object.freeze({
    url: 'https://github.com/gabime/spdlog.git',
    commit: '76fb40d95455f249bd70824ecfcae7a8f0930fa3',
    why: 'tag v1.10.0, the version libpcache declares',
  }),
  toml11: Object.freeze({
    url: 'https://github.com/ToruNiina/toml11.git',
    commit: 'dcfe39a783a94e8d52c885e5883a6fbb21529019',
    why: 'tag v3.7.1, the version libpcache declares',
  }),
});

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
  if (result.error) throw new Error(`${command}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited ${result.status}\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

function checkout(dir, { url, commit }) {
  mkdirSync(dir, { recursive: true });
  run('git', ['init', '-q', dir]);
  run('git', ['-C', dir, 'fetch', '-q', '--depth', '1', url, commit]);
  run('git', ['-C', dir, 'checkout', '-q', '--detach', 'FETCH_HEAD']);
  const head = run('git', ['-C', dir, 'rev-parse', 'HEAD']).trim();
  if (head !== commit) throw new Error(`${url}: checked out ${head}, pinned ${commit}`);
  return head;
}

export function main(argv = process.argv.slice(2)) {
  if (argv.length !== 1) {
    console.error('usage: node scripts/build-lazyfs.mjs <workdir>');
    return 2;
  }
  const work = path.resolve(argv[0]);
  const source = {
    lazyfs: path.join(work, 'lazyfs'),
    spdlog: path.join(work, 'spdlog'),
    toml11: path.join(work, 'toml11'),
  };
  const commits = {};
  for (const [name, pin] of Object.entries(PINS)) commits[name] = checkout(source[name], pin);

  const jobs = String(availableParallelism());
  // lazyfs/CMakeLists.txt expects libpcache's build tree at exactly this path.
  const pcache = path.join(source.lazyfs, 'libs', 'libpcache', 'build');
  // toml11 v3.7.1 declares cmake_minimum_required(VERSION 3.1); CMake 4 refuses
  // anything below 3.5 unless the policy floor is raised. Harmless on CMake 3.
  run('cmake', [
    '-S', path.join(source.lazyfs, 'libs', 'libpcache'), '-B', pcache,
    '-DCMAKE_BUILD_TYPE=Release',
    '-DCMAKE_POLICY_VERSION_MINIMUM=3.5',
    `-DFETCHCONTENT_SOURCE_DIR_SPDLOG=${source.spdlog}`,
    `-DFETCHCONTENT_SOURCE_DIR_TOML=${source.toml11}`,
    '-DFETCHCONTENT_FULLY_DISCONNECTED=ON',
  ]);
  run('cmake', ['--build', pcache, '-j', jobs]);
  // lazyfs includes spdlog from libpcache's _deps/spdlog-src, which a source-dir
  // override leaves empty.
  mkdirSync(path.join(pcache, '_deps'), { recursive: true });
  symlinkSync(source.spdlog, path.join(pcache, '_deps', 'spdlog-src'));

  const build = path.join(source.lazyfs, 'lazyfs', 'build');
  run('cmake', [
    '-S', path.join(source.lazyfs, 'lazyfs'), '-B', build,
    '-DCMAKE_BUILD_TYPE=Release',
    '-DCMAKE_POLICY_VERSION_MINIMUM=3.5',
    '-DLAZYFS_BUILD_TESTS=OFF',
    '-DFETCHCONTENT_FULLY_DISCONNECTED=ON',
  ]);
  run('cmake', ['--build', build, '-j', jobs]);

  const binary = path.join(build, 'lazyfs');
  const ldd = run('ldd', [binary]);
  if (/not found/.test(ldd)) throw new Error(`${binary} has unresolved libraries:\n${ldd}`);
  const provenance = {
    schema_version: 1,
    pins: PINS,
    commits,
    binary,
    binary_sha256: createHash('sha256').update(readFileSync(binary)).digest('hex'),
    cmake: run('cmake', ['--version']).split('\n')[0],
    compiler: run('c++', ['--version']).split('\n')[0],
    ldd: ldd.trim().split('\n').map((line) => line.trim()),
  };
  writeFileSync(path.join(work, 'provenance.json'), `${JSON.stringify(provenance, null, 2)}\n`);
  console.log(binary);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
