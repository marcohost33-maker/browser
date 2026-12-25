// The filter is a program for the kernel, so it is executed here, not compared as text.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { filterBytes, filterInstructions } from '../../spike/outer-sandbox/syscall-filter.js';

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
    else if (code === 0x15) at += accumulator === k ? jt : jf;
    else if (code === 0x25) at += accumulator > k ? jt : jf;
    else if (code === 0x35) at += accumulator >= k ? jt : jf;
    else assert.fail(`unknown instruction ${code.toString(16)}`);
  }
}

const ALLOW = 0x7fff0000;
const KILL = 0x80000000;
const EPERM = 0x00050001;
const EAFNOSUPPORT = 0x00050061;
const MACHINES = { x64: { arch: 0xc000003e, socket: 41 }, arm64: { arch: 0xc00000b7, socket: 198 } };

for (const [name, { arch, socket }] of Object.entries(MACHINES)) {
  test(`${name}: of all address families only four can be opened`, () => {
    const bytes = filterBytes(name);
    const opened = [];
    for (let family = 0; family < 256; family += 1) {
      const verdict = execute(bytes, { nr: socket, arch, args: [family, 1, 0] });
      if (verdict === ALLOW) opened.push(family);
      else assert.equal(verdict, EAFNOSUPPORT, `family ${family}`);
    }
    assert.deepEqual(opened, [1, 2, 10, 16]);
    // The kernel reads the family as an int, so the upper half cannot smuggle anything in.
    assert.equal(execute(bytes, { nr: socket, arch, args: [(1n << 32n) + 40n] }), EAFNOSUPPORT);
    assert.equal(execute(bytes, { nr: socket, arch, args: [-1] }), EAFNOSUPPORT);
  });

  test(`${name}: io_uring is refused, every other call of this machine is allowed`, () => {
    const bytes = filterBytes(name);
    for (let nr = 0; nr < 1024; nr += 1) {
      const wanted = [425, 426, 427].includes(nr) ? EPERM : ALLOW;
      assert.equal(execute(bytes, { nr, arch, args: [1] }), wanted, `call ${nr}`);
    }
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
