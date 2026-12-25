// The seccomp filter of the outer box, as the classic BPF program the kernel reads.
//
// It closes what namespaces leave open:
//   - sockets: a network namespace separates IP and abstract Unix sockets, but not every
//     family. AF_VSOCK, the channel between a virtual machine and its host, is shared by
//     default ("global" mode, net/vmw_vsock/af_vsock.c). Only listed kinds can be opened.
//   - the keyrings of the kernel: the box inherits the session keyring of its supervisor.
//   - what a program may do with capabilities in a user namespace of its own. The browser's
//     sandbox needs such namespaces, but not a mount in them: each new tmpfs would be
//     scratch space without the limit of the box.
//   - the limit that stops core dumps. The program could lower it from 1 to 0, and 0 lets
//     them out again (CORE_LIMIT in observe.js).
//   - io_uring, which can open sockets without the system call that is filtered here.
//
// Everything else stays allowed. The browser installs stricter filters for its own
// processes on top, and a filter can never loosen an earlier one.

const AF_UNIX = 1;
const AF_INET = 2;
const AF_INET6 = 10;
const AF_NETLINK = 16;
const NETLINK_ROUTE = 0;
const DATAGRAM = 2; // SOCK_STREAM is 1, and every other type is greater
const RLIMIT_CORE = 4;
const TYPE_MASK = 0xf; // above it are SOCK_CLOEXEC and SOCK_NONBLOCK
const IP_PROTOCOLS = [0, 6, 17]; // the usual one of the type, TCP, UDP

/** Refused calls: [number on x64, number on arm64], from the tables of Linux 6.18. */
export const REFUSED_CALLS = Object.freeze({
  // Keyrings, which no namespace of the box separates.
  add_key: [248, 217],
  request_key: [249, 218],
  keyctl: [250, 219],
  // Mounts and other namespaces.
  mount: [165, 40],
  umount2: [166, 39],
  pivot_root: [155, 41],
  setns: [308, 268],
  open_tree: [428, 428],
  move_mount: [429, 429],
  fsopen: [430, 430],
  fsconfig: [431, 431],
  fsmount: [432, 432],
  fspick: [433, 433],
  mount_setattr: [442, 442],
  open_tree_attr: [467, 467],
  open_by_handle_at: [304, 265],
  // Large parts of the kernel that a browser does not use.
  io_uring_setup: [425, 425],
  io_uring_enter: [426, 426],
  io_uring_register: [427, 427],
  bpf: [321, 280],
  perf_event_open: [298, 241],
  userfaultfd: [323, 282],
  // About the machine, not about the box.
  syslog: [103, 116],
  acct: [163, 89],
  quotactl: [179, 60],
  quotactl_fd: [443, 443],
});

const ARCHITECTURES = Object.freeze({
  x64: { column: 0, audit: 0xc000003e, socket: 41, socketpair: 53, setrlimit: 160, prlimit64: 302, x32: true },
  arm64: { column: 1, audit: 0xc00000b7, socket: 198, socketpair: 199, setrlimit: 164, prlimit64: 261, x32: false },
});
const X32_BIT = 0x40000000;

const KILL_PROCESS = 0x80000000;
const ALLOW = 0x7fff0000;
const refuse = (errno) => 0x00050000 | errno;
const EPERM = 1;
const EPROTONOSUPPORT = 93;
const EAFNOSUPPORT = 97;

// Offsets in struct seccomp_data; both architectures are little-endian. The kernel reads
// the arguments of socket() as int, so their upper halves do not matter.
const NUMBER = 0;
const ARCHITECTURE = 4;
const argument = (index) => 16 + index * 8;

const load = (offset) => ({ code: 0x20, k: offset });
const mask = (k) => ({ code: 0x54, k });
const result = (k) => ({ code: 0x06, k });
// Run `body` only if the comparison holds; otherwise continue behind it.
const ifEqual = (k, body) => [{ code: 0x15, jt: 0, jf: body.length, k }, ...body];
const ifAtLeast = (k, body) => [{ code: 0x35, jt: 0, jf: body.length, k }, ...body];
const allowOnly = (values, errno) => [
  ...values.flatMap((value) => ifEqual(value, [result(ALLOW)])),
  result(refuse(errno)),
];

// The type matters as well: the kernel turns AF_INET with SOCK_PACKET into AF_PACKET
// (net/socket.c, __sock_create), and raw sockets need no more than a user namespace.
const IP_SOCKET = [
  load(argument(1)),
  mask(TYPE_MASK),
  ...ifAtLeast(DATAGRAM + 1, [result(refuse(EPROTONOSUPPORT))]),
  load(argument(2)),
  ...allowOnly(IP_PROTOCOLS, EPROTONOSUPPORT),
];
const SOCKET = [
  load(argument(0)),
  ...ifEqual(AF_UNIX, [result(ALLOW)]),
  ...ifEqual(AF_INET, IP_SOCKET),
  ...ifEqual(AF_INET6, IP_SOCKET),
  // Which addresses there are. Other protocols lead to the packet filter, IPsec and more.
  ...ifEqual(AF_NETLINK, [load(argument(2)), ...allowOnly([NETLINK_ROUTE], EPROTONOSUPPORT)]),
  result(refuse(EAFNOSUPPORT)),
];

const SETRLIMIT = [
  load(argument(0)),
  ...ifEqual(RLIMIT_CORE, [result(refuse(EPERM))]),
  result(ALLOW),
];
// Reading a limit is the same call without a new value. That one is a pointer: both halves.
const PRLIMIT64 = [
  load(argument(1)),
  ...ifEqual(RLIMIT_CORE, [
    load(argument(2)),
    ...ifEqual(0, [load(argument(2) + 4), ...ifEqual(0, [result(ALLOW)])]),
    result(refuse(EPERM)),
  ]),
  result(ALLOW),
];

export function filterInstructions(arch = process.arch) {
  if (!Object.hasOwn(ARCHITECTURES, arch)) throw new Error(`no system call filter for ${arch}`);
  const machine = ARCHITECTURES[arch];
  return [
    load(ARCHITECTURE),
    // The numbers below mean other calls in a 32-bit program.
    { code: 0x15, jt: 1, jf: 0, k: machine.audit },
    result(KILL_PROCESS),
    load(NUMBER),
    ...(machine.x32 ? ifAtLeast(X32_BIT, [result(KILL_PROCESS)]) : []),
    ...ifEqual(machine.socket, SOCKET),
    // Some families, TIPC for example, can be reached by socketpair() as well.
    ...ifEqual(machine.socketpair, [load(argument(0)), ...allowOnly([AF_UNIX], EAFNOSUPPORT)]),
    ...ifEqual(machine.setrlimit, SETRLIMIT),
    ...ifEqual(machine.prlimit64, PRLIMIT64),
    ...Object.values(REFUSED_CALLS).flatMap((numbers) => ifEqual(numbers[machine.column], [result(refuse(EPERM))])),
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
