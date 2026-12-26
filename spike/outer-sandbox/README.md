# Outer-sandbox spike (Linux)

- Status: SPIKE. No product path imports it, and it is **no T3 claim**.
- Date: 2026-12-25
- Relates to: WS-5 and gate G5-T3 in [`MASTER_ROADMAP.md`](../../docs/MASTER_ROADMAP.md),
  ADR-005, ADR-006, issue #23

A box around an unmodified browser: no network, nothing of the host writable, limits on
memory, processes, CPU, files, scratch space and time. An ordinary account builds it. The
question was whether an outer boundary can hold **without** taking the browser's own
sandbox away, and whether somebody outside the box can tell that it holds.

## How it works

| Part | Does |
|---|---|
| [`box.js`](box.js) | plans the command line, builds the box, starts and ends the program |
| [`observe.js`](observe.js) | reads `/proc` and the control group from outside and lists every deviation |
| [`syscall-filter.js`](syscall-filter.js) | seccomp filter: a list of allowed sockets; no keyrings, mounts, io_uring or core dumps |
| [`without-descriptors.sh`](without-descriptors.sh) | closes what the supervisor inherited, on the way to the box |
| [`messages.js`](messages.js) | reads what the program sends, with a limit, outside the box |
| [`bench.mjs`](bench.mjs) | measures what the box costs |

1. `systemd-run --scope` sets the limits, `bwrap` makes namespaces and mounts.
2. The package goes in as bytes that were checked against their digests, not as a path.
3. bubblewrap reads the filter last. The supervisor holds it back and compares what the
   kernel shows with the plan: exactly these mounts with their flags, sizes, limits,
   accounts, devices, descriptors and package bytes. Only then it sends the filter. Without
   it nothing starts. `openBox` returns when the filter is seen in place as well.
4. The program gets its input and output on descriptors 3 and 4, for Chromium the DevTools
   pipe. Nothing listens anywhere.

```js
const box = await openBox({
  program: '/opt/google/chrome/chrome',
  args: ['--headless=new', '--remote-debugging-pipe', '--user-data-dir=/tmp/profile'],
  readOnlyFolders: ['/opt/google'],
  resources: [{ path: 'index.html', bytes, sha256 }], // appears in /package
  limits: {
    seconds: 60, openFiles: 8192, scratchBytes: 256 << 20,
    cgroup: { memoryBytes: 2 ** 31, tasks: 1000, cpuPercent: 200 },
  },
});
```

## What was measured

In `security-ci` with the Chrome of the runner image on Ubuntu 24.04, in `runtime-eval-ci`
with Electron 45.8.2, and locally with Chromium 159 on kernel 6.18, there without control
groups.

| Demand of gate G5-T3 | Result |
|---|---|
| no external flow, no host loopback | A page **without any policy** tries 44 channels. In the same box with the network of the host 40 reach their endpoint, without it none does. The kernel counted more than 50 connection attempts inside. The other four (workers and a `blob:` window) need an origin, which a page from a file does not have. |
| the same for an application runtime | Electron with a scheme of its own: 41 of 44 without the box, workers included (preconnect, icon and manifest are silent there anyway), none in it. The harness of [ADR-006](../runtime-eval/README.md) runs in the box with every control exercised and passed. |
| no DNS lookup | The queries of the browser end at a closed port inside the box. |
| no ungated child process | Detached processes end with the program, with `stop()` and with the supervisor. |
| no persistence | Only `/tmp` and `/dev/shm` can be written, both in memory. |
| limits | Memory, processes, scratch space, open files and time are exceeded on purpose. The CPU limit is only read back. |
| the browser's own sandbox | Stays on: renderers have namespaces and a filter of their own on top. |
| independent review | **Open**, so the gate is open. A cold review by a second model instance is no substitute (below). |

Each guard was taken out once, and a test failed each time.

What it costs, on the local machine (p50 / p95 in ms; `bench.mjs`):

| | without the box | in the box |
|---|---|---|
| browser until its first page | 195 / 209 | 316 / 339 |
| two million system calls | 192 / 197 | 242 / 260 |
| open and end an empty box | | 13 / 20 |
| the same with 100 / 1000 package files | | 32 / 624 (p50) |

The time grows with the square of the number of files, inside bubblewrap. It takes 9000
arguments, which is about 2900 files; `planBox` refuses more with that reason.

## Findings

- **bubblewrap's gate opens when nobody holds it.** `--block-fd` takes the end of the file
  for the signal to go on, and the box hangs on its parent only after that point. A
  supervisor that dies while it is still checking would start the program unattended.
  An empty filter is an error, so the filter makes the better gate.
- **`--clearenv` is not enough.** The program can read the environment of bubblewrap, its
  first process, in `/proc/1/environ`, with every token of the supervisor.
- **A network namespace does not cover AF_VSOCK**, the channel between a virtual machine
  and its host: shared by default ("global" mode in the kernel source). The filter refuses
  it, as Docker's default profile does.
- **The AppArmor profile Ubuntu offers for bubblewrap does not fit a browser.** By its text
  it takes the capabilities from everything in the box, which the browser's sandbox needs.
  [`bwrap.apparmor`](bwrap.apparmor) says what CI loads instead, and why only there.
- **A list of address families is not a list of sockets.** The kernel turns `AF_INET` with
  the old type `SOCK_PACKET` into `AF_PACKET`, `socketpair()` reaches families such as TIPC,
  and netlink leads to the packet filter and to IPsec. The first version of the filter
  missed all three. It now lists family, type and protocol.
- **Namespaces do not cover keyrings.** The program could read a key in the session keyring
  of its supervisor (measured with a key made for the test).
- **A size limit on `/tmp` is none while the program can mount.** In a user namespace of its
  own it got a second tmpfs without a limit. The browser needs the namespace, not the mount.
- **"Nothing is writable" is not "nothing else is there".** A read-only folder more, or
  scratch space without its limit, went unnoticed until the check compared exact lists.
- **The reader outside has no limits of the box.** A browser that never ends its message
  filled the memory of the supervisor, and broken JSON ended it.
- **A core limit of 0 does not stop core dumps.** If the machine hands them to a program, the
  kernel ignores every limit but 1. On the CI runner `systemd-coredump` took the memory of
  a crashed renderer, outside the box, and Electron did not see the crash within 8 s. With
  the limit 1 it took 4 ms. The filter refuses to lower it again. No limit applies when dumps
  go to a socket (`@`, newer kernels): such a machine gets no box.
- **EACCES can mean "has ended".** `/proc/<pid>/ns` gives this answer for a process that ends
  while it is being read. The check looks again and stops only for one that still runs. The
  cleanup no longer depends on such reads at all.
- **CVE-2026-87766** (bubblewrap before 0.12.0; Ubuntu 24.04 lists its 0.9.0 as vulnerable)
  needs a mount point below content that somebody else controls. The box creates none: its
  root is empty and its own, and shared folders may not lie in each other.
- **What happens out of memory depends on the machine** unless `OOMPolicy` is set.

A review that knew only the code found eight more, all of them outside the box, in the
supervisor. Each was reproduced first and has a test now:

- **An open descriptor goes past every mount.** Node keeps the descriptors it was started
  with to itself, but stops looking at the first gap above 15. A lock file on 200, as in
  `flock 200`, reached the program, and an open folder let it write to the host. This is
  no rare case: the runner of GitHub starts every step with two open pipes on 142 and 145.
  They are now closed on the way to the box, and the gate looks for any that are left.
- **Kill first, look later.** `stop()` read `/proc` before it killed. Without descriptors
  left it threw, the timer dropped the error, and the box outlived its time limit. A long
  chain of processes had the same effect through a recursion.
- **A limit in bytes is no limit in time.** 60 MiB of JSON held the supervisor up for 22 s,
  its timers included. A message now ends at 1 MiB (0.05 s).
- **Valid JSON is not harmless.** `{"message":{"toString":0}}` ended the supervisor when it
  was put into a text. What the receiver stumbles over now ends the conversation only.
- **A start without descriptors left crashed the supervisor** instead of failing.
- **"Exactly the plan" left things out:** a writable `/dev`, groups, `nosuid`, `nodev`, and
  which device is behind a name in `/dev`.
- **The first check after the start came too early**, before the filter was in place.
- **Time:** a limit above 24.8 days fired at once, and the clock of systemd did not count
  the setup.

## Limits

- **Same kernel.** A flaw in Linux ends the boundary. The browser needs user namespaces, so
  they stay available in the box, and with them more of the kernel: routing over netlink,
  for example. Whether T3 needs a virtual machine is prepared, not decided, in
  [the comparison of the options](../../docs/research/2026-12-25_t3-boundary-options.md).
- **The filter is a list of refusals** apart from sockets. A new system call is allowed until
  somebody adds it.
- **Not measured: what a program in the box reaches with sockets of its own.** The channels
  above start in a page. For a taken-over browser the argument is the structure: one
  loopback interface, no route, no socket file, few kinds of sockets. The filter is tested
  as a program for every family, type and protocol, not by opening them.
- **Limits nobody reads back.** `RuntimeMaxSec` belongs to systemd, not to the kernel; the
  timer of the supervisor is the first line.
- **Headless.** A window needs the socket of a display server, sound and GPU need devices.
  Each is a new hole and needs its own design.
- `/usr` of the host is readable, so the program learns what is installed.
- Folders are shared only below `/opt`. A read-only mount does not stop a program from
  connecting to a socket file, which rules out folders such as `/run`.
- Linux only; the filter for arm64 is tested as a program, not on a machine.

## Run

```bash
BROWSER_BIN=/usr/bin/google-chrome npm test -- tests/outer-sandbox tests/e2e
ELECTRON_BIN=/opt/electron/electron node --test tests/e2e/outer-sandbox-electron.e2e.test.js
```

It needs `bwrap`, and systemd with cgroup v2 for the limits. Tests that cannot run say what
is missing; in CI that is a failure. [`prepare-ubuntu.sh`](prepare-ubuntu.sh) sets up a CI
machine and is not meant for a workstation.

## Sources

- [bubblewrap 0.9.0, `bubblewrap.c`](https://github.com/containers/bubblewrap/blob/v0.9.0/bubblewrap.c)
  and [its limitations](https://github.com/containers/bubblewrap#limitations)
- [core(5)](https://man.archlinux.org/man/core.5.en): the limit does not hold for dumps to a program
- [bubblewrap, GHSA-pxhw-h44j-8pfx](https://github.com/containers/bubblewrap/security/advisories/GHSA-pxhw-h44j-8pfx)
  and [its state in Ubuntu](https://ubuntu.com/security/CVE-2026-87766)
- [Linux, `net/vmw_vsock/af_vsock.c`](https://github.com/torvalds/linux/blob/master/net/vmw_vsock/af_vsock.c),
  [`net/socket.c`](https://github.com/torvalds/linux/blob/v6.18/net/socket.c) (`SOCK_PACKET`) and
  [`fs/coredump.c`](https://github.com/torvalds/linux/blob/v6.18/fs/coredump.c) (limit 1),
  [`syscall_64.tbl`](https://github.com/torvalds/linux/blob/v6.18/arch/x86/entry/syscalls/syscall_64.tbl)
- [Flatpak, `flatpak-run.c`](https://github.com/flatpak/flatpak/blob/main/common/flatpak-run.c), the list of
  refused calls that this one was compared with
- [Docker's default seccomp profile](https://github.com/moby/profiles/blob/main/seccomp/default.json)
- [systemd 255, `run.c`](https://github.com/systemd/systemd/blob/v255/src/run/run.c) and
  [`systemd.scope`](https://github.com/systemd/systemd/blob/main/man/systemd.scope.xml)
- [AppArmor, `bwrap-userns-restrict`](https://gitlab.com/apparmor/apparmor/-/blob/master/profiles/apparmor/profiles/extras/bwrap-userns-restrict)
