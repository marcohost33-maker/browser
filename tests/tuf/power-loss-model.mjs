// Power-loss states of one recorded refresh (BR64-04, the part a SIGKILL cannot show).
//
// A process kill keeps the kernel page cache, so it only tests the ORDER of the
// write protocol. What survives a power cut is decided by the persistence rules of
// the file system. This module follows the abstract persistence model of ALICE
// (Pillai et al., "All File Systems Are Not Created Equal", OSDI 2014): record the
// exact operations of one run, then construct every on-disk state a crash after
// each prefix of those operations may leave, under explicit rules:
//
//   P1 file data is durable only after fsync of that file (an inode never synced
//      has durable length 0); data written but not synced may or may not survive;
//   P2 a directory operation (create, rename, unlink) is atomic, but durable only
//      after fsync of its directory; until then ANY subset of the pending
//      operations may survive, applied in their original order (reordering);
//   P3 an fsync of a directory makes every operation before it IN that directory
//      durable. It says nothing about the entry of the directory itself, which is one
//      of its parent: a new directory whose parent was not synced can be lost with
//      everything in it, synced or not.
//
// This is deliberately stricter than ext4 data=ordered (which, for instance,
// orders data before a replacing rename): a protocol that is safe here does not rely
// on such file-system-specific guarantees. Not modelled: torn writes inside one
// write call, metadata other than directory entries (modes, times), devices that lie
// about flushes, and renames from one directory into another (refused).
//
// Input: the files below one directory before the run (all durable) and the operation
// record written by process-kill-worker.mjs (`opsLog`), with paths relative to that
// directory. A killed run and the one after it are one record: a kill loses nothing, so
// what the first left pending is still pending in the second. Output: deduplicated states.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';

const EMPTY = Buffer.alloc(0);
const MAX_VARIANTS_PER_PREFIX = 256;

function hashState({ files, directories }) {
  const hash = createHash('sha256');
  for (const name of directories) hash.update(name).update('/\0');
  for (const name of [...files.keys()].sort()) {
    hash.update(name).update('\0').update(files.get(name)).update('\0');
  }
  return hash.digest('hex');
}

/** Every subset of `items`, smallest first (bounded by the caller's cap). */
function* subsets(items) {
  const total = 2 ** items.length;
  for (let mask = 0; mask < total; mask += 1) {
    yield items.filter((_, index) => (mask & (2 ** index)) !== 0);
  }
}

function applyDirectoryOp(entries, op) {
  if (op.kind === 'bind') entries.set(op.name, op.node);
  else if (op.kind === 'rename') {
    if (!entries.has(op.from)) return; // its create was not among the survivors
    entries.set(op.to, entries.get(op.from));
    entries.delete(op.from);
  } else if (op.kind === 'unlink') entries.delete(op.name);
}

const newFile = (content = EMPTY) => ({ current: content, durable: content });
const newDirectory = () => ({ entries: new Map(), durableEntries: new Map(), pending: [] });

/** Everything a power cut may leave of `directory`, as { files, directories } below `path`. */
function* survivors(directory, path = '') {
  for (const surviving of subsets(directory.pending)) {
    const entries = new Map(directory.durableEntries);
    for (const op of surviving) applyDirectoryOp(entries, op);
    let variants = [{ files: new Map(), directories: [] }];
    for (const [name, node] of entries) {
      const at = `${path}${name}`;
      const choices = node.entries
        ? [...survivors(node, `${at}/`)].map((below) => ({ files: below.files, directories: [at, ...below.directories] }))
        : (node.current.equals(node.durable) ? [node.durable] : [node.durable, node.current])
          .map((content) => ({ files: new Map([[at, content]]), directories: [] }));
      variants = variants.flatMap((variant) => choices.map((choice) => ({
        files: new Map([...variant.files, ...choice.files]),
        directories: [...variant.directories, ...choice.directories],
      })));
    }
    yield* variants;
  }
}

/**
 * @param {Map<string, Buffer>} initialFiles  files before the run, by relative path
 * @param {Array<object>} ops                 operation record of the run
 * @param {string[]} [initialDirectories]     directories before the run that hold no file
 * @returns {{ states: Array<{ prefix: number, files: Map<string, Buffer>, directories: string[], hash: string }>,
 *            finalStates: Array<object>, opCount: number }}
 */
export function powerLossStates(initialFiles, ops, initialDirectories = []) {
  const root = newDirectory();
  const parts = (path) => {
    const normal = posix.normalize(path);
    if (normal === '..' || normal.startsWith('../') || posix.isAbsolute(normal)) throw new Error(`outside the model: ${path}`);
    return normal === '.' ? [] : normal.split('/');
  };
  const directoryAt = (names) => names.reduce((directory, name) => {
    const next = directory.entries.get(name);
    if (!next?.entries) throw new Error(`no directory ${names.join('/')}`);
    return next;
  }, root);
  const locate = (path) => {
    const names = parts(path);
    return { directory: directoryAt(names.slice(0, -1)), name: names.at(-1) };
  };
  const fileAt = (path) => {
    const { directory, name } = locate(path);
    return directory.entries.get(name);
  };
  const change = (directory, op) => {
    applyDirectoryOp(directory.entries, op);
    directory.pending.push(op);
  };
  const persist = (directory) => {
    directory.durableEntries = new Map(directory.entries);
    directory.pending = [];
  };
  const makeDirectories = (path, afterEach) => {
    let directory = root;
    for (const name of parts(path)) {
      if (!directory.entries.has(name)) {
        change(directory, { kind: 'bind', name, node: newDirectory() });
        afterEach?.(directory);
      }
      directory = directory.entries.get(name);
    }
    return directory;
  };

  for (const path of initialDirectories) makeDirectories(path, persist);
  for (const [path, content] of initialFiles) {
    const directory = makeDirectories(posix.dirname(path), persist);
    change(directory, { kind: 'bind', name: posix.basename(path), node: newFile(content) });
    persist(directory);
  }

  const byHash = new Map();
  const finalStates = [];
  const crashStatesAt = (prefix) => {
    let count = 0;
    for (const { files, directories } of survivors(root)) {
      count += 1;
      if (count > MAX_VARIANTS_PER_PREFIX) throw new Error(`more than ${MAX_VARIANTS_PER_PREFIX} crash states after op ${prefix}`);
      const state = { prefix, files, directories: directories.sort() };
      state.hash = hashState(state);
      if (!byHash.has(state.hash)) byHash.set(state.hash, state);
      if (prefix === ops.length) finalStates.push(state);
    }
  };

  crashStatesAt(0);
  ops.forEach((op, index) => {
    if (op.op === 'open-write') {
      const existing = fileAt(op.name);
      if (!op.exclusive && existing !== undefined) {
        existing.current = EMPTY; // truncate in place, same inode
      } else {
        const { directory, name } = locate(op.name);
        change(directory, { kind: 'bind', name, node: newFile() });
      }
    } else if (op.op === 'write') {
      fileAt(op.name).current = Buffer.from(op.data, 'base64');
    } else if (op.op === 'fsync') {
      const file = fileAt(op.name);
      file.durable = file.current;
    } else if (op.op === 'rename') {
      const [from, to] = [locate(op.from), locate(op.to)];
      if (from.directory !== to.directory) throw new Error(`rename between directories: ${op.from} -> ${op.to}`);
      change(from.directory, { kind: 'rename', from: from.name, to: to.name });
    } else if (op.op === 'unlink') {
      const { directory, name } = locate(op.name);
      change(directory, { kind: 'unlink', name });
    } else if (op.op === 'fsync-dir') {
      persist(directoryAt(parts(op.name)));
    } else if (op.op === 'mkdir') {
      makeDirectories(op.name);
    } else {
      throw new Error(`unknown operation ${op.op}`);
    }
    crashStatesAt(index + 1);
  });

  return { states: [...byHash.values()], finalStates, opCount: ops.length };
}
