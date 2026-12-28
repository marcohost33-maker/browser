# Threat model of the local TUF trusted state

Scope: the files of one metadata directory and how `client-core.mjs` reads them. The
network side is TUF itself; this document is about who can touch the disk.

No exploit is claimed here. The path-based read this replaces left windows between
check and use, but no actor with the access to use them, and without that access
they were not an attack. This document says which actor is stopped by what, and
which one is not stopped at all.

## Actors

| Actor | Capability | Position | Enforced by |
| --- | --- | --- | --- |
| Remote repository or mirror | Serves any bytes | Stopped | TUF signatures, versions, expiry, byte ceilings |
| Other account, same machine (cross-account) | Own UID, no write access to the state | Stopped on POSIX | Secure-directory rule (FIO15-C) on the directory, its ancestors and every file, repeated on the open descriptor |
| Other account with write access to an ancestor | Could rename the directory away | Refused before a byte is read | Ancestor rule, `INSECURE_LOCAL_STATE` |
| Same account (same UID), any process | Can rewrite, delete or swap every file | **Not stopped** | Nothing can be, see below |
| Administrator / root, kernel, hypervisor | Everything | Not stopped | Outside this model |
| Other account on Windows | Depends on ACLs | **Not evaluated** | ACLs are not inspected; link and type rule only |

### Same account

A same-account writer can delete the role files, which clears the rollback floors.
That is equivalent to a forged reset marker, and
`tests/tuf/tuf-client-trust-boundary.test.js` proves the equivalence over the
differential corpus. It can also write back an older signed chain. TUF has no answer
either (specification issue #107). A real defence needs a monotonic backstop outside
mutable storage: a TPM NV counter, a signed image, an OS-protected store.

So the descriptor checks below are **not** a defence against this actor. Against it
they only narrow the windows in which a change goes unnoticed, and a change that
restores size, mtime and ctime can stay unnoticed. What they do provide:

- every later verification sees exactly the bytes that were read;
- a concurrent or crashing writer of the same account fails closed instead of
  producing a mixed read;
- a cross-account object that appears despite the directory rule, for instance after
  an administrator changed the rights, is checked on the descriptor.

## Where the state may live (directory rule)

`secureMetadataDir()` runs before every load and every init:

1. Canonicalise the PARENT of the requested directory (`realpath`), or its nearest
   existing ancestor when init has to create the tail. The directory itself is not
   resolved, so a link there stays visible to the type rule.
2. Every directory from there up to `/` belongs to the running (effective) account or
   to the superuser and is writable by group/others only with the sticky bit.
3. The metadata directory and every role file are judged on that canonical path, the
   path all further IO uses. Judging them through the requested path, as the client
   did until 2026-12-02, let a link above the directory that was re-pointed during
   the check make the client approve one directory and then use another.
4. `initClient()` looks again once `mkdir -p` has created the directory and before
   the first byte is written: `mkdir -p` succeeds on a directory or a link that is
   already there, and in a sticky parent such as `/tmp` another account can plant
   one between the check and `mkdir`. The re-check must find a real, private
   directory of this account at the same canonical path (`INSECURE_LOCAL_STATE`,
   `LOCAL_STATE_CHANGED` when the tail resolves elsewhere).

The walk in step 2 goes from the directory upwards, as OpenSSH's `safe_path()` does;
SEI CERT FIO15-C (a recommendation) walks from `/` down, and so does the activation
store. For a check of fixed canonical paths the order does not change the verdict: an
attack needs a directory on the path that the attacker can write; the topmost such
directory cannot be replaced by the attacker (its parent is not theirs) and cannot be
made secure by them (`chmod` and `chown` need its owner or the superuser), so it
fails the rule whenever the walk reaches it. The order would matter for a walk that
descends through already-checked directory handles (`openat`), which the client does
not do (see the `openat2` section below). OpenSSH is stricter in one respect: it
accepts no group/other write even with the sticky bit; the client accepts a sticky
`/tmp`-like ancestor, because only the owner of an entry can rename or delete it
there and the directory itself must still be private.

## What a read does

`readTrustedFileOnce()`, the only reader of trusted state:

1. `lstat` the path: regular file, owner, mode.
2. Open once with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`.
3. `fstat` the descriptor: the same rules again, plus `dev` and `ino` equal to step 1
   (as bigint, because an NTFS file id does not fit a double).
4. Read through that descriptor, bounded by the limit plus one byte.
5. `fstat` again: size, mtime and ctime unchanged. On POSIX this also refuses an
   atomic replacement during the read, although the bytes read are intact: the rename
   takes a link from the open inode, which changes its ctime. A concurrent refresh can
   therefore make a read fail; `loadTrustedState()` then reads again (see below).
6. Return those bytes. There is no second open of the path.

`readTrustedRoleFiles()` also compares the directory's `dev`/`ino` before and after
all role files, so the files of two directory instances are never verified as one
state.

After a refresh, and before `download` authorises a target, `loadVerifiedChain()`
reads everything once more this way and runs the full chain through the core verifier
from those bytes, without any retained floor. After an update, the digests must equal
the files that were verified. This re-verification catches a disk that does not hold
what was verified. It does not prove the disk will still hold it a moment later.

### Bounded fresh re-read (BR64-02)

`loadTrustedState()` repeats the whole read after `LOCAL_STATE_CHANGED`, at most
three attempts in total, pausing 10 ms and then 50 ms. Every attempt starts from
the requested path: the directory boundary rules run again (a directory replaced
in between is a new object and must pass them), every role file and the marker are
opened through new descriptors, and nothing from a refused attempt is kept. Only
`LOCAL_STATE_CHANGED` is retried; `INSECURE_LOCAL_STATE` and every parse or
verification error fail at once. After the third refusal the error is thrown with
`details.attempts = 3`. The refusal rule itself is unchanged: no attempt is ever
accepted with an object that changed under it. An attempt may still see the state
between two writes of a concurrent refresh; that is the state a crash leaves and
is handled the same way (resumed by the next refresh, refused by the read-back).
`tests/tuf/tuf-client-read-retry.test.js` pins all of this, and four mutants of the
study fail it.

| Result | Meaning |
| --- | --- |
| `INSECURE_LOCAL_STATE` | The object breaks the account rule, or became a link between check and open |
| `LOCAL_STATE_CHANGED` | Another rule-conforming object or changed content. A concurrent atomic replacement looks the same, so this names no cause |
| `PERSISTED_STATE_UNVERIFIED` | The disk is not one complete chain, or not the verified bytes. Whichever chain check fails first, the code is this one; the verifier's own code is `details.cause`, an incomplete or reset state is named in `details` |

## Limits

- **Directory path resolution stays path-based.** Node has no `openat()`. Between the
  directory check and each open, an intermediate component can change. The `realpath`
  from the existing boundary and the identity comparison above make this fail closed
  in most interleavings. They do not close it: a swap and a swap back between two
  checks is not seen.
- **Windows:** `O_NOFOLLOW` and `O_NONBLOCK` do not exist there, so step 1 and step 3
  carry the rule alone, without the owner and mode bits. A file held open by a reader
  cannot be renamed over (EPERM, measured), which also makes a concurrent refresh fail
  rather than interleave. ACLs are not inspected.
- **mtime granularity:** a same-size rewrite within the file system's timestamp
  resolution, with an equal ctime, is not detected. This is a consistency check, not
  an integrity check.
- **Process kills and I/O errors are measured. Power loss is measured for its data
  half and modelled for its directory half. Neither is measured on real hardware.**
  `tests/tuf/tuf-client-process-kill.test.js` kills real refresh processes with
  SIGKILL (single kills, a second kill inside the recovery, kills during the
  bootstrap). A SIGKILL leaves the page cache intact, so it proves the ORDER of the
  protocol against a process crash, OOM kill or forced termination, and cannot show a
  missing fsync. Power loss has two halves, covered by two complementary methods:
  - Data: `tests/tuf/tuf-client-lazyfs.test.js` measures it on LazyFS (Ramos et al.,
    PVLDB 2024), a FUSE filesystem that drops every unsynced byte on command. Every
    kill point is followed by such a cut, and K1-K6 are checked
    (`.github/workflows/power-loss-lazyfs.yml`, CI only, pinned build).
  - Directory entries: LazyFS passes create, rename and unlink straight to the
    backing filesystem and has no directory fsync, so it cannot see a missing one
    (measured: the "blind spot" test).
    `tests/tuf/tuf-client-power-loss.test.js` covers that half with the abstract
    persistence model of ALICE (Pillai et al., OSDI 2014;
    `tests/tuf/power-loss-model.mjs`). The exact operations of a refresh are
    recorded, and every on-disk state a power cut after each operation may leave is
    built and checked. The model is stricter than ext4 `data=ordered`: data is
    durable only after fsync of the file, directory operations only after fsync of
    the directory, and any subset of pending operations may survive.

  `tests/tuf/tuf-client-io-error.test.js` makes every step fail once (ENOSPC, EIO)
  with the process alive, which neither a kill nor a cut reaches.

  Not covered:
  - torn writes inside one write call. On the data side they are subsumed: an
    unsynced write is lost whole, and a temp is never published before its fsync
    returned;
  - devices that acknowledge a flush they did not perform. The negative control
    shows such a lie would be caught in the data half;
  - reordering of metadata operations by the filesystem, which only the model
    explores;
  - real hardware.

## The target directory of `download`

The directory a download writes to is the caller's. It is **not** trusted state:
no owner, mode or ancestor rule is applied to it, and whoever consumes a downloaded
file verifies it again at the point of use. Three rules keep the client itself
safe and tidy there (`tests/tuf/tuf-client-target-cache.test.js`):

| Rule | Why (measured before the rule, 2026-11-16) |
| --- | --- |
| A cache hit is decided on one open descriptor: opened without following a link and without blocking, a regular file, and at most the signed length plus one byte is read | A link at the output path was served as the cached target; a file over 2 GiB failed the download with `ERR_FS_FILE_TOO_LARGE`; a FIFO blocked it for good |
| Whatever is not a cache hit is replaced by the verified bytes through a temp file and a rename, never rewritten in place | A link is replaced, not what it points to; a kill never leaves a torn target |
| Before each target, the temps of a killed download of **that** target are removed: exact name `.<file>.tmp-<pid>-<n>` in the target's own directory, dead pid, regular file, no link followed | A kill between `create` and `rename` left a full or partial copy beside the target, and nothing ever removed it |

The sweep is narrower than the one in the metadata directory on purpose: it never
judges another target's temps, because the directory is not the client's alone. A
file the caller created under exactly the client's temp name is indistinguishable
from a leftover and is removed. On Windows there is no `O_NOFOLLOW`; a link at the
output path is followed there, and the bytes behind it are still verified against
the signed descriptor.

## Linux `openat2` (evaluation, not implemented)

`openat2(2)` with `RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS`, relative to a descriptor of
the checked directory, would remove the path-resolution window on Linux instead of
detecting it. No portable Node API exposes it: `fs` offers neither `openat` nor
`openat2`, and `/proc/self/fd/<n>/<file>` emulates only the directory anchoring, with
a dependency on a mounted `/proc`. Using it means a native addon or a helper process,
that is a new native dependency in a project whose statement is "runtime dependencies:
none", for a window that only an actor already refused by the ancestor rule, or the
same account, can reach. Not adopted for this spike. It belongs on the table when a
native runtime (#23) exists anyway, together with the monotonic backstop.

## Crash evidence (BR64-04)

Contract per kill point, checked by a fresh process that first observes the
directory exactly as the killed process left it:

| ID | Property |
| --- | --- |
| K1 | Every role file is byte-equal to its old or its new version (no torn, empty or foreign file) |
| K2 | `verifyTrustedStateOffline()` verifies exactly the old or the new complete chain and refuses everything in between with `PERSISTED_STATE_UNVERIFIED`; an untouched old state stays usable offline |
| K3 | Replaying the old bundle never verifies after a crash, and fails once anything new was committed (no floor goes back through a crash) |
| K4 | One refresh with the new bundle reaches exactly the new state, without reset marker and verified offline; a second refresh is a no-update |
| K5 | No temp file survives the next refresh |
| K6 | (power loss) Once a refresh has returned, every power-loss state is exactly the new state, without reset marker, also if an earlier refresh was killed. What a refresh found on disk is durable even if it is refused |

For an I/O error at a step (the process lives on), additionally:

| ID | Property |
| --- | --- |
| I1 | The refresh rejects, with the error code of the failed call (no false success) |
| I2 | Nothing is published after the failure: no rename and no marker removal follows it, in particular never the rename of a temp whose fsync failed. Linux may drop the dirty pages of a failed fsync and report the next fsync as a success ("fsyncgate", PostgreSQL 2018), so a retried fsync proves nothing |
| I3 | The failed refresh leaves no temp file behind |

Measured on Linux (Node 22, ext4/overlay in a container, as superuser; the same
tests passed in CI on `ubuntu-latest` as an unprivileged user, run 42798074801); step
counts as of 2026-12-28:

| Matrix | Points | Result |
| --- | --- | --- |
| Single kill, update v2->v3 | 18 | K1-K5 hold; 6 old / 10 between / 2 new |
| Single kill, rotation with reset (C2) | 29 | K1-K5 hold; 10 / 17 / 2 |
| Single kill, rotation over targets floor 99999 (C3) | 29 | K1-K5 hold; 10 / 17 / 2 |
| Double kill (second kill inside the recovery), C2, every third recovery step and the last | 137 recovery kills from 16 distinct first-kill states | K1-K5 hold |
| Double kill, all scenarios, every recovery step (`BROWSER_TUF_CRASH_EXHAUSTIVE=1`, 232 s) | 186 + 451 + 478 = 1,115 recovery kills from 10 + 16 + 17 distinct first-kill states | K1-K5 hold; states after the second kill 160 old / 875 between / 80 new |
| Kill during the bootstrap (`initClient`) | 10 | no torn root; re-init completes an absent root, refuses a present one; first refresh verifies and sweeps temps; the root survives a power cut after the next command |
| Power loss (model), three scenarios | 16 + 28 + 28 operations, 10 + 16 + 17 distinct states | K1-K6 hold; one state after return each, the new one |
| Kill, second refresh, then power loss (model), three scenarios | 18 + 29 + 29 kill points | K6 holds; at 2 points each the second refresh has nothing to fetch |
| Kill, refused refresh (a mirror that has nothing), then power loss (model), C2 | 29 kill points | One state after the refusal, the one the refresh had found |
| I/O error at every step (ENOSPC at mkdir, create, write; EIO at fsync, directory fsync, rename, unlink), three scenarios | 17 + 28 + 28 | I1-I3 and K1-K5 hold; 6 old / 10 between / 1 new, 10 / 17 / 1, 10 / 17 / 1 (a failure at the last directory fsync leaves the new files, unconfirmed) |

Measured on LazyFS in CI (`power-loss-lazyfs`, run 51873581553 at `6520b33`, 2026-12-26; first green run 51872734264): GitHub-hosted
`ubuntu-24.04` (image 20261129.29.1), LazyFS `3edad01` built from pinned sources
(`scripts/build-lazyfs.mjs`), fuse3 3.14.0, backing filesystem ext4 (statfs magic
`0xef53`), kernel 7.0.0-1020-azure, unprivileged user:

| Matrix | Points | Result |
| --- | --- | --- |
| Calibration | 4 files, 2 cuts | Unsynced data lost (renamed temp comes back empty, unsynced tail cut off); synced data, rename and unlink survive |
| Kill, then cut (data half of a power loss), three scenarios | 20 + 33 + 33 | K1-K6 hold; 6 / 12 / 2, 11 / 20 / 2, 11 / 20 / 2; every cut lost its unsynced canary (86/86) and changed no published file |
| Negative control: file fsync acknowledged, not performed, update v2->v3 | 20 | Caught at all 14 points after the first rename, at none of the 6 before; the cut empties a published file exactly from there on; the returned refresh fails K1 |
| Blind spot: directory fsync acknowledged, not performed | 1 (after return) | Not seen by LazyFS; covered by the model (`client-write-without-directory-fsync`) |
| Null backend (loses nothing), same file-fsync lie | 1 | Not seen: the detection above comes from lost data, not from the harness |

Repeated with the client as reworked by #69 (roots stored as soon as they are
verified), on the merge `5bc2342`: run 52013504312, kernel 7.0.0-1018-aws, the
same step counts and the same results in every row. Since 2026-12-28 a refresh no longer
calls `mkdir` for a directory that exists and syncs the metadata directory once at its
start; the job now cuts at 18 + 29 + 29 points.

The rows with a kill and a power loss in one record exist because their combination was
missing. Up to 2026-12-28 a refresh that was killed between a rename and the sync of the
directory left a state that the next refresh found in the page cache, reported as
`no-update` and never synced. A power cut after that took it back, although a refresh had
returned. The same held for a cached target and for a directory whose creator had died.
The kill matrix could not see it, because a kill loses nothing, and the power-loss model
could not, because it started from durable files only.

### What a refused refresh keeps

A refresh that ends with an error is no crash, but it leaves a state too. Every root it
verified stays (TUF 5.3.8), and with it the revocation of older keys. A timestamp, snapshot
or targets stays only if all three verified. TUF 5.4.5 and 5.5.7 store the first two at
once; departing from that is deliberate, the reasons and the price are in
`../conformance/README.md`. A mirror can therefore not undo
a rotation by holding back the files that follow it. It can do something smaller: serve
the new root and nothing else. After a rotation of the timestamp or snapshot key the
client then has no usable chain until a mirror serves one, and the start without a network
refuses. That is the denial of service any mirror can cause by not answering, moved to the
next start; TUF accepts it.

Compared with the `Updater` of python-tuf over several refreshes in a row:
`../differential/README.md`, `tests/tuf/tuf-refresh-scenarios.test.js`. Checked with the
official TUF suite: `../conformance/README.md`.

### Crash evidence for `download`

A download continues after the refresh: it writes the verified target through its
own temp file in the target's directory. `tests/tuf/tuf-client-download-kill.test.js`
kills a real `downloadTargets()` process before every step of **all** directories
and after the last one. A fresh process observes them, downloads again, and
downloads once more. The properties hold for each target of the call.

| ID | Property |
| --- | --- |
| T1 | The output path is absent (only if it was before), or byte-equal to the previously verified target, or to the newly authorised one |
| T2 | The new target is on disk only under completely committed new metadata, and never before the targets asked for earlier in the same call; the metadata itself keeps K1 and K2 |
| T3 | One download by a fresh process converges: new metadata verified offline, the output is exactly the authorised bytes, and correct bytes already there are not fetched again |
| T4 | No temp file is left in the metadata directory or beside the target |
| T5 | A second download is a pure cache hit, without a target request |
| T6 | (power loss) Once a download has returned, every power-loss state of all directories holds the new bytes, also if an earlier download was killed |

Measured on Linux (Node 22.23.1, as superuser, 2026-12-28):

| Matrix | Points | Result |
| --- | --- | --- |
| Single kill, first download (target directories do not exist yet) | 10 steps, 11 kill points | T1-T6 hold; target absent 9 / new 2; 3 kill points leave a target temp |
| Single kill, update v2->v3 that replaces the cached target | 22 steps, 23 kill points | T1-T6 hold; target old 21 / new 2; 3 kill points leave a target temp |
| Single kill, the same update with a second target in a new directory | 29 steps, 30 kill points | T1-T6 hold; both missing 21 / first new 7 / both new 2; 6 kill points leave a target temp |
| Power loss (model), first download | 10 operations, 6 distinct states | T1-T6 hold; one state after return, the new one |
| Power loss (model), update with two targets | 28 operations, 17 distinct states | T1-T6 hold; one state after return, the new one |

Before the sweep existed, 3 of 9 and 3 of 26 kill points (as counted then), and one
power-loss state, failed T4. The model covers all directories together, new ones included:
the entry of a new directory is one of its parent, and without the sync of the parent the
directory is lost with everything in it. As a control the test removes the sync of each
directory that gained an entry; every time the model loses a target. Limit of this
evidence: kills inside the network read are not separate points, because nothing is on disk
before the verified bytes are written.

The matrices run in `node --test tests/tuf/*.test.js` (about one minute), skipped
on Windows, where a process cannot SIGKILL itself in the same way. Every trace also
passes a drift guard: each role-file replacement must show create, write, fsync,
rename and the directory fsync, and a marker removal its directory fsync, so a hook
that stops seeing a step kind fails the run instead of silently shrinking it.

The matrix found two defects, both fixed with it:

- **K5:** `atomicWriteFile` removes its temp in `finally`, which a killed process
  never reaches. Every kill between `create` and `rename` left a
  `.<role>.json.tmp-<pid>-<n>` file that nothing ever removed. `refreshClient()`
  now starts with `sweepStaleTempFiles()`: exact client temp names of trusted-state
  files only, only for a pid that is not running (ESRCH; EPERM counts as running),
  only regular files checked without following links. The removed names are
  returned as `staleTempsRemoved`. Liveness is judged in the reader's pid
  namespace: in a directory shared between containers a live writer elsewhere can
  look dead, and its refresh then fails closed at its rename (ENOENT).
- **K2:** a refresh killed between `timestamp.json` and `snapshot.json` was refused
  by the read-back with the verifier's `METADATA_HASH`, a pin mismatch, instead of
  the documented `PERSISTED_STATE_UNVERIFIED`. The read-back now reports one code
  for "not one verifiable chain" and keeps the verifier's code as `details.cause`.

Mutants that the matrices must catch (mutation study, `env: BROWSER_TUF_KILL_MATRIX`):
`client-write-in-place` (truncate and rewrite instead of rename; K1),
`client-stale-temps-kept` (K5), `client-readback-leaks-verifier-code` (K2, caught by
the kill matrix only), and three that only a power cut can expose:
`client-write-without-file-fsync` (empty role file, K1),
`client-write-without-directory-fsync` (committed state lost after return, K6) and
`client-marker-removal-not-durable` (reset marker back after return, K6). The
power-loss matrix catches these three through its contract; the kill matrix catches
them only through its drift guard (a step kind is missing), never through K1-K5,
which is the reason the model exists. Two more can only be seen when a call FAILS
(`env: BROWSER_TUF_IO_MATRIX`): `client-fsync-retried-after-failure` (fsyncgate)
and `client-directory-fsync-error-swallowed`. The I/O error matrix kills both
with I1, at the first file fsync and the first directory fsync.
