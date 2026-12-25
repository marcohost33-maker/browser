// The seccomp filter of the outer box, as the classic BPF program the kernel reads.
//
// A network namespace separates IP, abstract Unix sockets and the like, but not every
// address family: AF_VSOCK, the channel between a virtual machine and its host, is shared
// by default ("global" mode, net/vmw_vsock/af_vsock.c). So the filter lists the families
// a browser needs and refuses all others. io_uring is refused as a whole, because it can
// open sockets without the system call that is filtered here.
//
// Everything else stays allowed. The browser installs stricter filters for its own
// processes on top, and a filter can never loosen an earlier one.

export const ALLOWED_FAMILIES = Object.freeze({ AF_UNIX: 1, AF_INET: 2, AF_INET6: 10, AF_NETLINK: 16 });

const ARCHITECTURES = Object.freeze({
  x64: { audit: 0xc000003e, socket: 41, x32: true },
  arm64: { audit: 0xc00000b7, socket: 198, x32: false },
});
const IO_URING = [425, 427]; // setup, enter, register: the same numbers everywhere
const X32_BIT = 0x40000000;

const KILL_PROCESS = 0x80000000;
const ALLOW = 0x7fff0000;
const refuse = (errno) => 0x00050000 | errno;
const EPERM = 1;
const EAFNOSUPPORT = 97;

// Offsets in struct seccomp_data; both architectures are little-endian.
const NUMBER = 0;
const ARCHITECTURE = 4;
const FIRST_ARGUMENT = 16;

const load = (offset) => ({ code: 0x20, k: offset });
const result = (k) => ({ code: 0x06, k });
// Continue after the next `skip` instructions unless the comparison holds.
const unlessEqual = (k, skip) => ({ code: 0x15, jt: 0, jf: skip, k });
const unlessAtLeast = (k, skip) => ({ code: 0x35, jt: 0, jf: skip, k });

export function filterInstructions(arch = process.arch) {
  const machine = ARCHITECTURES[arch];
  if (!Object.hasOwn(ARCHITECTURES, arch)) throw new Error(`no system call filter for ${arch}`);
  return [
    load(ARCHITECTURE),
    { code: 0x15, jt: 1, jf: 0, k: machine.audit },
    // The numbers below mean other calls in a 32-bit program.
    result(KILL_PROCESS),
    load(NUMBER),
    ...(machine.x32 ? [unlessAtLeast(X32_BIT, 1), result(KILL_PROCESS)] : []),
    unlessAtLeast(IO_URING[0], 2),
    { code: 0x25, jt: 1, jf: 0, k: IO_URING[1] },
    result(refuse(EPERM)),
    unlessEqual(machine.socket, 1 + 2 * Object.keys(ALLOWED_FAMILIES).length + 1),
    load(FIRST_ARGUMENT),
    ...Object.values(ALLOWED_FAMILIES).flatMap((family) => [unlessEqual(family, 1), result(ALLOW)]),
    result(refuse(EAFNOSUPPORT)),
    result(ALLOW),
  ];
}

/** struct sock_filter[]: u16 code, u8 jt, u8 jf, u32 k. */
export function filterBytes(arch = process.arch) {
  const instructions = filterInstructions(arch);
  const bytes = Buffer.alloc(instructions.length * 8);
  instructions.forEach(({ code, jt = 0, jf = 0, k }, index) => {
    bytes.writeUInt16LE(code, index * 8);
    bytes.writeUInt8(jt, index * 8 + 2);
    bytes.writeUInt8(jf, index * 8 + 3);
    bytes.writeUInt32LE(k >>> 0, index * 8 + 4);
  });
  return bytes;
}
