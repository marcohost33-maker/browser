// Which external programs does Electron start on Linux, and for which address?
//
// Electron hands an external address to xdg-open, or xdg-email for mailto. Both end
// within milliseconds, so a look at the process table before and after would miss them.
// This puts recorders with these names first in PATH: every start is written down, and
// nothing is opened on the machine that runs the harness.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LAUNCHERS = ['xdg-open', 'xdg-email'];

function createLauncherRecorder({ env = process.env, parent = os.tmpdir() } = {}) {
  const folder = fs.mkdtempSync(path.join(parent, 'launchers-'));
  const log = path.join(folder, 'log');
  fs.writeFileSync(log, '');
  for (const name of LAUNCHERS) {
    // The folder comes from the environment and is therefore not written into the script.
    fs.writeFileSync(path.join(folder, name), '#!/bin/sh\necho "${0##*/}" >> "${0%/*}/log"\n', { mode: 0o755 });
  }
  const before = env.PATH;
  env.PATH = `${folder}${path.delimiter}${before ?? ''}`;
  return {
    /** Map of launcher to number of starts, in the form of a process table. */
    read() {
      const counts = new Map();
      for (const name of fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)) {
        counts.set(name, (counts.get(name) || 0) + 1);
      }
      return counts;
    },
    close() {
      if (before === undefined) delete env.PATH;
      else env.PATH = before;
      fs.rmSync(folder, { recursive: true, force: true });
    },
  };
}

module.exports = { LAUNCHERS, createLauncherRecorder };
