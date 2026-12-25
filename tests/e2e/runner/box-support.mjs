// Can this machine build the outer box? The answer is a reason to skip, or false. In CI
// tests/expected-skips.json does not accept the skip, so a missing tool fails there.
import { openBox } from '../../../spike/outer-sandbox/box.js';

export const BASIC = Object.freeze({ seconds: 20, openFiles: 4096, scratchBytes: 16 << 20, cgroup: null });
export const CGROUP = Object.freeze({ memoryBytes: 64 << 20, tasks: 32, cpuPercent: 50 });

async function reasonAgainst(limits) {
  try {
    await (await openBox({ program: '/usr/bin/true', limits })).ended;
    return false;
  } catch (error) {
    return error.message.split('\n')[0];
  }
}

export const [noBox, noLimits] = await Promise.all([
  reasonAgainst(BASIC), reasonAgainst({ ...BASIC, cgroup: CGROUP }),
]);
