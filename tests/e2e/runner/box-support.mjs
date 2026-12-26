// Can this machine build the outer box? The answer is a reason to skip, or false. In CI
// tests/expected-skips.json does not accept the skip, so a missing tool fails there.
//
// Asked of the tools directly and not of spike/outer-sandbox: a defect there has to fail
// a test, not to look like a machine without bubblewrap.
import { spawnSync } from 'node:child_process';

export const BASIC = Object.freeze({ seconds: 20, openFiles: 4096, scratchBytes: 16 << 20, cgroup: null });
export const CGROUP = Object.freeze({ memoryBytes: 64 << 20, tasks: 32, cpuPercent: 50 });

function reasonAgainst(command, ...args) {
  if (process.platform !== 'linux') return 'needs Linux';
  const { status, error, stderr } = spawnSync(command, args, {
    encoding: 'utf8',
    env: { XDG_RUNTIME_DIR: `/run/user/${process.getuid()}`, ...process.env },
  });
  return status !== 0 && `needs ${command}: ${(error?.message ?? stderr).trim().split('\n')[0]}`;
}

const superuser = process.getuid?.() === 0;
const bwrap = ['bwrap', '--unshare-user', '--unshare-net', '--ro-bind', '/', '/', 'true'];

export const noBox = superuser
  ? reasonAgainst('setpriv', '--reuid=65534', '--regid=65534', '--clear-groups', ...bwrap)
  : reasonAgainst(...bwrap);
export const noLimits = noBox || reasonAgainst(
  'systemd-run', ...(superuser ? [] : ['--user']), '--scope', '--quiet', '--property=MemoryMax=64M', 'true',
);

/**
 * Open several boxes at once: {name: open} becomes {name: box}. If one fails, the others
 * are ended first. Left open, they would keep the test process waiting for their limit.
 */
export async function openTogether(openers) {
  const results = await Promise.allSettled(Object.values(openers).map((open) => open()));
  const failure = results.find(({ status }) => status === 'rejected');
  if (failure) {
    await Promise.all(results.map(({ value }) => value?.stop()));
    throw failure.reason;
  }
  return Object.fromEntries(Object.keys(openers).map((name, index) => [name, results[index].value]));
}
