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
| [`syscall-filter.js`](syscall-filter.js) | seccomp filter: four address families, no io_uring |

1. `systemd-run --scope` sets the limits, `bwrap` makes namespaces and mounts.
2. The package goes in as bytes that were checked against their digests, not as a path.
3. bubblewrap reads the filter last. The supervisor holds it back, compares what the kernel
   shows with what was asked for, and only then sends it. Without it nothing starts.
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

In `security-ci` with Chrome 158 on Ubuntu 24.04 (kernel 7.0), and locally with Chromium
159 on kernel 6.18, there without control groups.

| Demand of gate G5-T3 | Result |
|---|---|
| no external flow, no host loopback | A page **without any policy** tries 20 channels. In the same box with the network of the host all 20 reach their endpoint, without it none does. The kernel counted 30 connection attempts inside. |
| no DNS lookup | The queries of the browser end at a closed port inside the box. |
| no ungated child process | Detached processes end with the program, with `stop()` and with the supervisor. |
| no persistence | Only `/tmp` and `/dev/shm` can be written, both in memory. |
| limits | Memory, processes, scratch space, open files and time are exceeded on purpose. The CPU limit is only read back. |
| the browser's own sandbox | Stays on: renderers have namespaces and a filter of their own on top. |
| independent review | **Open**, so the gate is open. |

Each guard was taken out once, and a test failed each time.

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
- **What happens out of memory depends on the machine** unless `OOMPolicy` is set.

## Limits

- **Same kernel.** A flaw in Linux ends the boundary. The browser needs user namespaces, so
  they stay available in the box, and with them more of the kernel. Whether T3 needs a
  virtual machine is not decided here.
- **Not measured: what a program in the box reaches with sockets of its own.** The channels
  above start in a page. For a taken-over browser the argument is the structure: one
  loopback interface, no route, no socket file, four address families.
- **Headless.** A window needs the socket of a display server, sound and GPU need devices.
  Each is a new hole and needs its own design.
- `/usr` of the host is readable, so the program learns what is installed.
- Folders are shared only below `/opt`. A read-only mount does not stop a program from
  connecting to a socket file, which rules out folders such as `/run`.
- Linux only; the filter for arm64 is tested as a program, not on a machine.

## Run

```bash
BROWSER_BIN=/usr/bin/google-chrome npm test -- tests/outer-sandbox tests/e2e
```

It needs `bwrap`, and systemd with cgroup v2 for the limits. Tests that cannot run say what
is missing; in CI that is a failure.

## Sources

- [bubblewrap 0.9.0, `bubblewrap.c`](https://github.com/containers/bubblewrap/blob/v0.9.0/bubblewrap.c)
  and [its limitations](https://github.com/containers/bubblewrap#limitations)
- [Linux, `net/vmw_vsock/af_vsock.c`](https://github.com/torvalds/linux/blob/master/net/vmw_vsock/af_vsock.c)
- [Docker's default seccomp profile](https://github.com/moby/profiles/blob/main/seccomp/default.json)
- [systemd 255, `run.c`](https://github.com/systemd/systemd/blob/v255/src/run/run.c) and
  [`systemd.scope`](https://github.com/systemd/systemd/blob/main/man/systemd.scope.xml)
- [AppArmor, `bwrap-userns-restrict`](https://gitlab.com/apparmor/apparmor/-/blob/master/profiles/apparmor/profiles/extras/bwrap-userns-restrict)
