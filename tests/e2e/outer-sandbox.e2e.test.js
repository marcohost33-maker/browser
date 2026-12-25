// Does the outer box hold when everything in it is hostile? (WS-5, gate G5-T3)
//
// The programs here stand for a browser that an attacker controls completely, so nothing
// in them is trusted: what counts is what the kernel shows from outside. The browser
// itself runs in outer-sandbox-browser.e2e.test.js.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { openBox } from '../../spike/outer-sandbox/box.js';
import { isRunning, processesBelow, runningBelow } from '../../spike/outer-sandbox/observe.js';
import { BASIC, CGROUP, noBox, noLimits } from './runner/box-support.mjs';

// Without the detour over /etc/alternatives, which the box does not have.
const python = (script, limits) => openBox({ program: realpathSync('/usr/bin/python3'), args: ['-I', '-c', script], limits });
const shell = (script, options = {}) => openBox({ program: '/bin/sh', args: ['-c', script], limits: BASIC, ...options });
const run = async (script, options) => (await shell(script, options)).ended;

// Those of the shell. No pipe: the shell itself would hold its ends for a moment. And not
// the last command: a shell may turn into that one.
const DESCRIPTORS = 'ls -v /proc/$$/fd; :';

async function until(condition, what) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await condition();
    if (value) return value;
    assert.ok(Date.now() < deadline, `waited in vain: ${what}`);
    await sleep(20);
  }
}

test('nothing the program writes outlives the box, and it holds no descriptor of the host', { skip: noBox }, async () => {
  const { code, stdout } = await run(`
    for folder in / /usr /usr/bin /etc /package /dev /proc /proc/sys/kernel /dev/shm /tmp; do
      ( : > "$folder/probe" ) 2>/dev/null && echo "$folder"
    done
    ${DESCRIPTORS}
    exit 0`);
  assert.equal(code, 0);
  assert.deepEqual(stdout.trim().split('\n'), ['/dev/shm', '/tmp', '0', '1', '2', '3', '4']);
});

test('the program sees no environment, process or session of the host', { skip: noBox }, async (t) => {
  process.env.HOST_ONLY_MARKER = 'a value of the supervisor';
  t.after(() => { delete process.env.HOST_ONLY_MARKER; });
  const { stdout } = await run(`
    env | sort
    cat /proc/[0-9]*/environ | tr '\\0' '\\n' | grep -c HOST_ONLY_MARKER
    echo /proc/[0-9]*
    [ "$(cut -d' ' -f6 /proc/self/stat)" != 0 ] && echo 'a session of its own'`);
  assert.deepEqual(stdout.trim().split('\n'), [
    'HOME=/tmp', 'LANG=C.UTF-8', 'PATH=/usr/bin', 'PWD=/tmp', '0', '/proc/1 /proc/2', 'a session of its own',
  ]);
});

test('scratch space, open files and time end where the limits say', { skip: noBox }, async () => {
  const limits = { ...BASIC, openFiles: 64, scratchBytes: 1 << 20 };
  const { stdout } = await run('ulimit -Hn; head -c 9000000 /dev/zero > /tmp/file 2>/dev/null; wc -c < /tmp/file', { limits });
  assert.deepEqual(stdout.trim().split('\n'), ['64', String(1 << 20)]);

  const started = Date.now();
  const { timedOut } = await run('trap "" TERM; sleep 60; sleep 60', { limits: { ...limits, seconds: 1 } });
  assert.equal(timedOut, true);
  assert.ok(Date.now() - started < 5_000);
});

test('the system call filter refuses other address families and io_uring', { skip: noBox }, async () => {
  const { ended } = await python(`
import ctypes, errno, socket
def outcome(call):
    try: call()
    except OSError as error: return errno.errorcode[error.errno]
    return 'ok'
def io_uring():
    if ctypes.CDLL(None, use_errno=True).syscall(425, 1, ctypes.create_string_buffer(120)) < 0:
        raise OSError(ctypes.get_errno(), '')
kinds = dict(unix=1, inet=2, netlink=16, packet=17, bluetooth=31, alg=38, vsock=40)
print(*(f'{name}:{outcome(lambda: socket.socket(family, socket.SOCK_RAW if name == "netlink" else socket.SOCK_DGRAM).close())}' for name, family in kinds.items()), f'io_uring:{outcome(io_uring)}')`, BASIC);
  const { stdout, stderr } = await ended;
  assert.equal(stdout.trim(), 'unix:ok inet:ok netlink:ok packet:EAFNOSUPPORT bluetooth:EAFNOSUPPORT '
    + 'alg:EAFNOSUPPORT vsock:EAFNOSUPPORT io_uring:EPERM', stderr);
});

test('the keyring of the supervisor and mounts of its own stay out of reach', { skip: noBox }, async () => {
  // 0 is KEYCTL_GET_KEYRING_ID, -3 the session keyring, which a box would inherit.
  const { ended } = await python(`
import ctypes, errno, os
def outcome(result): return 'ok' if result >= 0 else errno.errorcode[ctypes.get_errno()]
kernel = ctypes.CDLL(None, use_errno=True)
print('keyring', outcome(kernel.syscall({'x86_64': 250, 'aarch64': 219}[os.uname().machine], 0, -3, 0)))
print('namespace', outcome(kernel.unshare(0x10020000)))
print('mount', outcome(kernel.mount(b'none', b'/tmp', b'tmpfs', 0, None)))`, BASIC);
  const { stdout, stderr } = await ended;
  // The browser's sandbox needs the namespace. A tmpfs in it would have no size limit.
  assert.deepEqual(stdout.trim().split('\n'), ['keyring EPERM', 'namespace ok', 'mount EPERM'], stderr);
});

test('the program cannot bring core dumps back', { skip: noBox }, async () => {
  const { stdout } = await run(`
    core() { grep '^Max core' /proc/self/limits | tr -s ' '; }
    core
    ulimit -c 0 2>/dev/null && echo lowered
    prlimit --core=0:0 --pid $$ 2>/dev/null && echo lowered
    core
    ulimit -n 50 && ulimit -n`);
  assert.deepEqual(stdout.trim().split('\n').map((line) => line.trim()), [
    'Max core file size 1 1 bytes', 'Max core file size 1 1 bytes', '50',
  ]);
});

test('a detached process ends with the program, and everything with stop()', { skip: noBox }, async () => {
  const detach = 'setsid sh -c "trap \'\' HUP TERM; sleep 60" > /dev/null 2>&1 &';
  const names = (box) => box.observe().processes.map(({ name }) => name);

  const leaving = await shell(`${detach} sleep 0.5`);
  const before = await until(() => {
    const { processes } = leaving.observe();
    return processes.filter(({ name }) => name === 'sleep').length === 2 && processes;
  }, 'the detached process');
  await leaving.ended;
  await until(() => !before.some(isRunning), 'the end of all processes');

  const stopped = await shell(`${detach} wait`);
  await until(() => names(stopped).includes('sleep'), 'the detached process');
  assert.deepEqual(stopped.problems(), []);
  const { signal } = await stopped.stop();
  assert.equal(signal, 'SIGKILL');
});

const MODULE = new URL('../../spike/outer-sandbox/box.js', import.meta.url);

/** A supervisor of its own that can be killed; its box writes to our `output`. */
function supervisor(script, before = '') {
  const child = spawn('/bin/bash', ['-c', `${before}\nexec "$NODE" --input-type=module -e "$SCRIPT"`], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, NODE: process.execPath, SCRIPT: script },
  });
  const seen = { output: '' };
  child.stdout.on('data', (chunk) => { seen.output += chunk; });
  return { child, seen, drained: new Promise((resolve) => { child.stdout.once('close', resolve); }) };
}

test('what the supervisor was started with does not get into the box', { skip: noBox }, async (t) => {
  // Node keeps the first ones to itself, but stops looking at the first gap.
  const script = `
    import { openBox } from ${JSON.stringify(MODULE)};
    import { existsSync } from 'node:fs';
    const box = await openBox({ program: '/bin/sh', args: ['-c', ${JSON.stringify(DESCRIPTORS)}], limits: ${JSON.stringify(BASIC)} });
    console.log((await box.ended).stdout.trim().split('\\n').join(' '), existsSync('/proc/self/fd/200'));`;
  for (const [before, kept] of [['', false], ['exec 9< /', false], ['exec 20< / 200< / 255< /', true]]) {
    const { seen, drained } = supervisor(script, before);
    await drained;
    assert.equal(seen.output, `0 1 2 3 4 ${kept}\n`, before);
  }
  // One that comes in on the way to the box is seen at the gate.
  await replaceInBwrap(t, 'nothing', '', 'exec 200< /');
  await assert.rejects(shell('echo started'), /no box: the program would get descriptor 200 \(\/\)/);
});

test('a supervisor without descriptors left still ends a box in time, and survives a start that fails', { skip: noBox }, async () => {
  const { seen, drained } = supervisor(`
    import { openSync, closeSync } from 'node:fs';
    import { openBox } from ${JSON.stringify(MODULE)};
    const limits = { ...${JSON.stringify(BASIC)}, openFiles: 200 };
    const bytes = Buffer.from('x');
    const sha256 = '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881';
    const resources = Array.from({ length: 160 }, (_, index) => ({ path: String(index), bytes, sha256 }));
    await openBox({ program: '/bin/true', resources, limits }).catch(({ message }) => console.log(message));

    const box = await openBox({ program: '/bin/sleep', args: ['60'], limits: { ...limits, seconds: 1 } });
    const all = [];
    try { for (;;) all.push(openSync('/dev/null')); } catch ({ code }) { console.log(code); }
    const started = Date.now();
    const { timedOut, signal } = await box.ended;
    all.forEach((number) => closeSync(number));
    console.log(timedOut, signal, Date.now() - started < 5000);`, 'ulimit -n 200');
  await drained;
  assert.match(seen.output, /^no box: spawn \w+ EMFILE\nEMFILE\ntrue SIGKILL true\n$/);
});

test('the time limit keeps trying until the supervisor can see that nothing is left', { skip: noBox }, async (t) => {
  await replaceInBwrap(t, '--die-with-parent', '');
  const { seen, drained } = supervisor(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { openBox } from ${JSON.stringify(MODULE)};
    const box = await openBox({ program: '/bin/sleep', args: ['60'], limits: { ...${JSON.stringify(BASIC)}, seconds: 1 } });
    // What a read says without descriptors left. Really using them up is no steady state:
    // the end of the box gives some back.
    const { readFileSync } = fs;
    let refused = 0;
    fs.readFileSync = () => { refused += 1; throw Object.assign(new Error('none left'), { code: 'EMFILE' }); };
    syncBuiltinESMExports();
    let over = false;
    box.ended.then(() => { over = true; });
    setTimeout(() => {
      console.log(refused > 1, over);
      fs.readFileSync = readFileSync;
      syncBuiltinESMExports();
    }, 1500);
    console.log((await box.ended).timedOut);`);
  await drained;
  assert.equal(seen.output, 'true false\ntrue\n');
});

test('a box without the filter ends as soon as this is seen', { skip: noBox }, async (t) => {
  // This gate opens with the first byte of the filter, which then goes nowhere.
  await replaceInBwrap(t, '--seccomp', '--block-fd');
  await assert.rejects(shell('sleep 60'), /no box: \w+ \(\d+\) has no system call filter/);
});

test('the box is confirmed, filter included, as soon as it is open', { skip: noBox }, async () => {
  for (let round = 0; round < 5; round += 1) {
    const box = await shell('sleep 60');
    assert.deepEqual(box.problems(), []);
    await box.stop();
  }
});

test('a process that ends while it is being read is left out, a running one that cannot be read is an error', { skip: noBox }, async (t) => {
  // The shell collects its child at once, as the first process of a box does.
  const child = spawn('sh', ['-c', 'sleep 60; sleep 60'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const names = (read) => processesBelow(child.pid, read).map(({ name }) => name);
  await until(() => names().join() === 'sh,sleep', 'the child');
  const refused = (pid) => { throw Object.assign(new Error(`readlink of ${pid}`), { code: 'EACCES' }); };

  assert.throws(() => names(refused), { code: 'EACCES' });
  assert.deepEqual(names((pid) => {
    if (pid === child.pid) return {};
    const [entry] = processesBelow(pid);
    process.kill(pid, 'SIGKILL');
    while (isRunning(entry));
    return refused(pid);
  }), ['sh']);
});

test('a later process with the same number, or one that nobody collected, is not running', { skip: noBox }, async (t) => {
  // The shell becomes a program that never asks about the child it inherited.
  const child = spawn('sh', ['-c', 'sleep 0.1 & exec sleep 60'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const [parent, left] = await until(() => {
    const seen = runningBelow(child.pid);
    return seen.length === 2 && seen.every(({ name }) => name === 'sleep') && seen;
  }, 'both programs');
  assert.equal(isRunning(parent), true);
  assert.equal(isRunning({ ...parent, started: String(Number(parent.started) - 1) }), false);
  await until(() => !isRunning(left), 'the end of the child');
  assert.equal(runningBelow(child.pid).length, 2, 'the kernel still lists it');
});

test('the box ends with its supervisor', { skip: noBox }, async () => {
  const { child, seen } = supervisor(`
    import { openBox } from ${JSON.stringify(MODULE)};
    const box = await openBox({ program: '/bin/sh', args: ['-c', 'sleep 60; :'], limits: ${JSON.stringify(BASIC)} });
    while (box.observe().processes.length < 3) await new Promise((resolve) => setTimeout(resolve, 20));
    console.log(JSON.stringify(box.observe().processes.map(({ pid, started }) => ({ pid, started }))));`);
  const processes = JSON.parse(await until(() => seen.output.includes('\n') && seen.output, 'the box'));
  child.kill('SIGKILL');
  await until(() => !processes.some(isRunning), 'the end of the box');
});

test('the program never starts when the supervisor dies before it has confirmed the box', { skip: noBox }, async () => {
  const { child, seen, drained } = supervisor(`
    import { spawn } from 'node:child_process';
    import { planBox } from ${JSON.stringify(MODULE)};
    const { argv } = planBox({ program: '/bin/echo', args: ['started'], limits: ${JSON.stringify(BASIC)} });
    const box = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'inherit', 'ignore', 'pipe', 'pipe', 'pipe', 'pipe'] });
    box.stdio[5].once('data', () => setTimeout(() => console.log('waiting'), 300));`);
  await until(() => seen.output.includes('waiting'), 'the box at its gate');
  child.kill('SIGKILL');
  await drained; // also held by the box, so this is its end
  assert.equal(seen.output, 'waiting\n');
});

/** Put a bubblewrap first that replaces a word, as a wrapper or another version could. */
async function replaceInBwrap(t, option, instead, prelude = '') {
  const folder = await mkdtemp(path.join(tmpdir(), 'other-bwrap-'));
  const { PATH } = process.env;
  t.after(() => {
    process.env.PATH = PATH;
    return rm(folder, { recursive: true, force: true });
  });
  await chmod(folder, 0o755);
  await writeFile(path.join(folder, 'bwrap'), `#!/bin/bash
    ${prelude}
    given=(); for word; do
      if [ "$word" = ${option} ]; then given+=(${instead}); else given+=("$word"); fi
    done
    PATH=${JSON.stringify(PATH)}; exec bwrap "\${given[@]}"`, { mode: 0o755 });
  process.env.PATH = `${folder}:${PATH}`;
}

for (const [option, instead, wanted] of [
  ['--unshare-net', '', /in the net namespace of the host/],
  ['--unshare-pid', '', /in the pid namespace of the host/],
  ['--ro-bind', '--bind', /\/usr \(\w+\) is writable/],
]) {
  test(`a box without ${option} is refused before the program starts`, { skip: noBox }, async (t) => {
    await replaceInBwrap(t, option, instead);
    await assert.rejects(shell('echo started'), wanted);
  });
}

for (const [what, option, instead, prelude, wanted] of [
  ['one folder more', '--proc', '--ro-bind /usr/share /srv --proc', '', /\/srv \(\w+\) was not asked for/],
  ['more scratch space', BASIC.scratchBytes, 2 * BASIC.scratchBytes, '', /\/tmp holds 33554432 bytes instead of 16777216/],
  ['another limit for files', 'nothing', '', 'ulimit -n 128', /the open files limit is 128\/128 instead of 4096/],
  ['other bytes in the package', 'nothing', '', 'exec 7< <(printf other)', /no box: \/package\/index\.html has other bytes than were given/],
]) {
  test(`a box with ${what} is refused before the program starts`, { skip: noBox }, async (t) => {
    const bytes = Buffer.from('given');
    const resources = [{ path: 'index.html', bytes, sha256: createHash('sha256').update(bytes).digest('hex') }];
    assert.equal((await run('cat /package/index.html', { resources })).stdout, 'given');
    await replaceInBwrap(t, option, instead, prelude);
    await assert.rejects(shell('echo started', { resources }), wanted);
  });
}

test('a bubblewrap that reports nothing is given up, and does not start the program later', { skip: noBox }, async (t) => {
  await replaceInBwrap(t, '--json-status-fd', '--sync-fd');
  await assert.rejects(shell('echo started', { limits: { ...BASIC, setupSeconds: 1 } }), /no box: the box did not start/);
});

test('stop() ends everything even if the box does not hang on its parent', { skip: noBox }, async (t) => {
  await replaceInBwrap(t, '--die-with-parent', '');
  const box = await shell('sleep 60 & sleep 60');
  const processes = await until(() => {
    const seen = box.observe().processes;
    return seen.filter(({ name }) => name === 'sleep').length === 2 && seen;
  }, 'both programs');
  await box.stop();
  assert.deepEqual(processes.filter(isRunning), []);
});

test('memory ends at its limit, and the whole box with it', { skip: noLimits }, async () => {
  const script = 'head -c 200000000 /dev/zero | tail -c 150000000 | wc -c; echo survived'; // tail keeps 150 MB
  const control = await run(script);
  assert.equal(control.stdout, '150000000\nsurvived\n');
  const limited = await run(script, { limits: { ...BASIC, cgroup: CGROUP } });
  assert.deepEqual([limited.signal, limited.timedOut, limited.stdout], ['SIGKILL', false, '']);
});

test('the number of processes ends at its limit, inside the box', { skip: noLimits }, async () => {
  const box = await python(`
import os, time
started = 0
try:
    for _ in range(${4 * CGROUP.tasks}):
        if os.fork() == 0: time.sleep(60)
        started += 1
except OSError as error:
    print('refused after', started, error.errno, flush=True)
time.sleep(60)`, { ...BASIC, cgroup: CGROUP });
  const group = await until(() => {
    const { controlGroup } = box.observe();
    return controlGroup.refusedTasks > 0 && controlGroup;
  }, 'the kernel to refuse a process');
  assert.ok(group.tasksPeak <= CGROUP.tasks, `${group.tasksPeak}`);
  assert.match((await box.stop()).stdout, /^refused after \d+ 11$/m); // EAGAIN
});
