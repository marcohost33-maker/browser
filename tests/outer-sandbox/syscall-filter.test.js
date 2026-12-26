// The filter is a program for the kernel, so it is executed here, not compared as text.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { filterBytes, filterInstructions, REFUSED_CALLS } from '../../spike/outer-sandbox/syscall-filter.js';

/** Classic BPF as in Documentation/networking/filter.rst, the subset seccomp allows. */
function execute(bytes, { nr, arch, args = [] }) {
  const data = Buffer.alloc(64);
  data.writeUInt32LE(nr >>> 0, 0);
  data.writeUInt32LE(arch, 4);
  args.forEach((value, index) => data.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), 16 + index * 8));
  let accumulator = 0;
  for (let at = 0; ;) {
    assert.ok(at * 8 < bytes.length, 'ran past the end');
    const [code, jt, jf, k] = [bytes.readUInt16LE(at * 8), bytes[at * 8 + 2], bytes[at * 8 + 3], bytes.readUInt32LE(at * 8 + 4)];
    at += 1;
    if (code === 0x06) return k;
    if (code === 0x20) accumulator = data.readUInt32LE(k);
    else if (code === 0x54) accumulator = (accumulator & k) >>> 0;
    else if (code === 0x15) at += accumulator === k ? jt : jf;
    else if (code === 0x25) at += accumulator > k ? jt : jf;
    else if (code === 0x35) at += accumulator >= k ? jt : jf;
    else assert.fail(`unknown instruction ${code.toString(16)}`);
  }
}

const ALLOW = 0x7fff0000;
const KILL = 0x80000000;
const EPERM = 0x00050001;
const EPROTONOSUPPORT = 0x0005005d;
const EAFNOSUPPORT = 0x00050061;
const MACHINES = {
  x64: { arch: 0xc000003e, socket: 41, socketpair: 53, setrlimit: 160, prlimit64: 302 },
  arm64: { arch: 0xc00000b7, socket: 198, socketpair: 199, setrlimit: 164, prlimit64: 261 },
};
// SOCK_STREAM to SOCK_PACKET, and what a program may add to the type.
const TYPES = [1, 2, 3, 4, 5, 6, 10];
const FLAGS = [0, 0o4000, 0o2000000, 0o2004000];
const PROTOCOLS = [...Array(300).keys()];
const UPPER_HALF = 7n << 32n;

for (const [name, { arch, socket, socketpair, setrlimit, prlimit64 }] of Object.entries(MACHINES)) {
  test(`${name}: exactly these kinds of sockets can be opened`, () => {
    const bytes = filterBytes(name);
    const opened = new Set();
    for (let family = 0; family < 256; family += 1) {
      for (const type of TYPES) {
        for (const protocol of PROTOCOLS) {
          const verdicts = FLAGS.map((flags) => execute(bytes, { nr: socket, arch, args: [family, type | flags, protocol] }));
          assert.equal(new Set(verdicts).size, 1, 'a flag changes the verdict');
          if (verdicts[0] === ALLOW) opened.add(`${family}/${family === 1 ? '*' : type}/${family === 1 ? '*' : protocol}`);
          else assert.equal(verdicts[0], [2, 10, 16].includes(family) ? EPROTONOSUPPORT : EAFNOSUPPORT);
        }
      }
    }
    // Netlink answers the same for every type; the kernel accepts two of them.
    const ip = [2, 10].flatMap((family) => [1, 2].flatMap((type) => [0, 6, 17].map((protocol) => `${family}/${type}/${protocol}`)));
    assert.deepEqual([...opened].sort(), ['1/*/*', ...ip, ...TYPES.map((type) => `16/${type}/0`)].sort());
  });

  test(`${name}: the packet family cannot be reached by its old name`, () => {
    // AF_INET with SOCK_PACKET becomes AF_PACKET in the kernel.
    for (const protocol of [0, 3, 0x0300]) {
      assert.equal(execute(filterBytes(name), { nr: socket, arch, args: [2, 10, protocol] }), EPROTONOSUPPORT);
    }
  });

  test(`${name}: the upper half of an argument changes nothing, as in the kernel`, () => {
    const bytes = filterBytes(name);
    const verdict = (...args) => execute(bytes, { nr: socket, arch, args });
    assert.equal(verdict(UPPER_HALF + 40n, 1, 0), EAFNOSUPPORT);
    assert.equal(verdict(-1, 1, 0), EAFNOSUPPORT);
    assert.equal(verdict(2, UPPER_HALF + 3n, 6), EPROTONOSUPPORT);
    assert.equal(verdict(2, UPPER_HALF + 1n, UPPER_HALF + 6n), ALLOW);
    assert.equal(verdict(2, 1, -1), EPROTONOSUPPORT);
  });

  test(`${name}: a pair of sockets is one of Unix sockets`, () => {
    for (let family = 0; family < 256; family += 1) {
      assert.equal(execute(filterBytes(name), { nr: socketpair, arch, args: [family, 1, 0] }), family === 1 ? ALLOW : EAFNOSUPPORT);
    }
  });

  test(`${name}: the limit for core dumps can be read but not set, every other one can be set`, () => {
    const verdict = (nr, ...args) => execute(filterBytes(name), { nr, arch, args });
    const pointer = 0x7ffd00001000n;
    for (let resource = 0; resource < 16; resource += 1) {
      const wanted = resource === 4 ? EPERM : ALLOW;
      assert.equal(verdict(setrlimit, resource, pointer), wanted);
      // For any process, and wherever the new value lies.
      for (const pid of [0, 7]) {
        for (const value of [pointer, 0x1000n, 1n << 32n]) assert.equal(verdict(prlimit64, pid, resource, value, 0), wanted);
        assert.equal(verdict(prlimit64, pid, resource, 0, pointer), ALLOW);
      }
    }
    // The kernel reads the number of the limit as 32 bits.
    assert.equal(verdict(setrlimit, UPPER_HALF + 4n, pointer), EPERM);
    assert.equal(verdict(prlimit64, 0, UPPER_HALF + 4n, pointer, 0), EPERM);
  });

  test(`${name}: the listed calls are refused, every other one of this machine is allowed`, () => {
    // Numbers written down a second time, from arch/x86/entry/syscalls/syscall_64.tbl and
    // scripts/syscall.tbl, so that a slip in the list is one here as well.
    const wanted = {
      x64: [103, 155, 163, 165, 166, 179, 248, 249, 250, 298, 304, 308, 321, 323],
      arm64: [39, 40, 41, 60, 89, 116, 217, 218, 219, 241, 265, 268, 280, 282],
    }[name].concat([425, 426, 427, 428, 429, 430, 431, 432, 433, 442, 443, 467]);
    const bytes = filterBytes(name);
    const refused = [];
    for (let nr = 0; nr < 1024; nr += 1) {
      const verdict = execute(bytes, { nr, arch, args: [1] });
      if (verdict === EPERM) refused.push(nr);
      else assert.equal(verdict, ALLOW, `call ${nr}`);
    }
    assert.deepEqual(refused, wanted.sort((a, b) => a - b));
    assert.equal(refused.length, Object.keys(REFUSED_CALLS).length);
  });

  test(`${name}: a program of another machine is ended`, () => {
    for (const other of [0x40000003, 0x40000028, ...Object.values(MACHINES).map((machine) => machine.arch).filter((value) => value !== arch)]) {
      for (const nr of [0, 41, 198, 359]) assert.equal(execute(filterBytes(name), { nr, arch: other }), KILL);
    }
  });
}

test('x64: the second numbering of the same machine (x32) is refused', () => {
  const { arch } = MACHINES.x64;
  for (const nr of [0x40000000, 0x40000000 + 41, 0x7fffffff, 0xffffffff]) {
    assert.equal(execute(filterBytes('x64'), { nr, arch, args: [40] }), KILL);
  }
});

test('an unknown machine gets no filter instead of a wrong one', () => {
  assert.throws(() => filterInstructions('ia32'), /no system call filter for ia32/);
  assert.throws(() => filterInstructions('constructor'), /no system call filter/);
});
