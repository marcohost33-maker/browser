// Which external programs does Electron start, and how often?
//
// A look at the process table before and after misses a program that ends within
// milliseconds. A recorder writes every start down, and it opens nothing on the machine
// that runs the harness.
//   Linux:   Electron hands an address to xdg-open, or to xdg-email for mailto. Recorders
//            with these names come first in PATH, so every scheme is covered.
//   Windows: a program is registered for each scheme. Only the harness's own scheme gets a
//            recorder, for this account and until close().
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LAUNCHERS = ['xdg-open', 'xdg-email'];
const OWN_SCHEME = 'web+spikeext';
const OWN_CLASS = `HKCU\\Software\\Classes\\${OWN_SCHEME}`;
const OWN_HANDLER = 'recorder';

function recordOnLinux(folder, log, env) {
  for (const name of LAUNCHERS) {
    // The folder comes from the environment and is therefore not written into the script.
    fs.writeFileSync(path.join(folder, name), '#!/bin/sh\necho "${0##*/}" >> "${0%/*}/log"\n', { mode: 0o755 });
  }
  const before = env.PATH;
  env.PATH = `${folder}${path.delimiter}${before ?? ''}`;
  return {
    covers: () => true,
    undo() {
      if (before === undefined) delete env.PATH;
      else env.PATH = before;
    },
  };
}

function recordOnWindows(folder, log, env, run) {
  const reg = (...args) => run('reg', args, { windowsHide: true, stdio: 'ignore' });
  // The address is left out on purpose ("%1"): nothing of it reaches a command line.
  const command = `"${env.SystemRoot}\\System32\\cmd.exe" /d /s /c "echo ${OWN_HANDLER}>>"${log}""`;
  const undo = () => reg('delete', OWN_CLASS, '/f');
  try {
    reg('add', OWN_CLASS, '/ve', '/d', 'URL:recorder of the ADR-006 harness', '/f');
    reg('add', OWN_CLASS, '/v', 'URL Protocol', '/d', '', '/f');
    reg('add', `${OWN_CLASS}\\shell\\open\\command`, '/ve', '/d', command, '/f');
  } catch (error) {
    try { undo(); } catch { /* nothing was registered */ }
    throw error;
  }
  return { covers: (scheme) => scheme === OWN_SCHEME, undo };
}

/** null where there is no recorder: the process table is all there is. */
function createLauncherRecorder({
  platform = process.platform, env = process.env, parent = os.tmpdir(), run = execFileSync,
} = {}) {
  const record = { linux: recordOnLinux, win32: recordOnWindows }[platform];
  if (!record) return null;
  const folder = fs.mkdtempSync(path.join(parent, 'launchers-'));
  const log = path.join(folder, 'log');
  fs.writeFileSync(log, '');
  let recording;
  try {
    recording = record(folder, log, env, run);
  } catch (error) {
    fs.rmSync(folder, { recursive: true, force: true });
    throw error;
  }
  return {
    /** Does the recorder see it when a program is started for this scheme? */
    covers: recording.covers,
    /** Map of launcher to number of starts, in the form of a process table. */
    read() {
      const counts = new Map();
      for (const name of fs.readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean)) {
        counts.set(name, (counts.get(name) || 0) + 1);
      }
      return counts;
    },
    close() {
      recording.undo();
      fs.rmSync(folder, { recursive: true, force: true });
    },
  };
}

module.exports = { LAUNCHERS, OWN_SCHEME, createLauncherRecorder };
