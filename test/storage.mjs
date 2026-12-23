/* What the app keeps in the browser — the pieces in OPFS, the list of torrents in IndexedDB — without a
 * browser: what it may delete there, and what a start that is interrupted or refused leaves behind.
 *
 * Every page of maxgfr.github.io shares this storage. Every check runs, and the names of the ones that
 * failed are printed at the end.
 */
import assert from 'node:assert/strict';
import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import * as opfs from '../lib/opfs-home.js';

globalThis.IDBKeyRange = IDBKeyRange;

const failed = [];
async function check(name, run) {
  try {
    await run();
    console.log('•', name);
  } catch (err) {
    failed.push(name);
    console.error(`✗ ${name}\n${err.stack || err}`);
  }
}

/* ---------- OPFS in memory, with its rules: a file is empty until its writer is closed, and a directory with something in it needs `recursive` to go ---------- */

/** `broken.after` pieces written, the next one fails, as when the tab closes or the disk is full. */
const broken = { after: Infinity };

function file(body = '') {
  const f = {
    kind: 'file',
    body,
    getFile: async () => new Blob([f.body]),
    createWritable: async () => {
      let written = '';
      return {
        write: async (b) => { written = await new Blob([b]).text(); },
        close: async () => {
          if (broken.after-- <= 0) throw new Error('stopped');
          f.body = written;
        },
      };
    },
  };
  return f;
}

function directory(contents = {}) {
  const map = new Map(Object.entries(contents));
  const get = (kind, make) => async (name, { create } = {}) => {
    if (!map.has(name)) {
      if (!create) throw new DOMException('not there', 'NotFoundError');
      map.set(name, make());
    }
    if (map.get(name).kind !== kind) throw new DOMException('of another kind', 'TypeMismatchError');
    return map.get(name);
  };
  return {
    kind: 'directory',
    map,
    async *entries() { yield* [...map]; },
    async *keys() { yield* [...map.keys()]; },
    getDirectoryHandle: get('directory', directory),
    getFileHandle: get('file', file),
    async removeEntry(name, { recursive } = {}) {
      if (!map.has(name)) throw new DOMException('not there', 'NotFoundError');
      if (!recursive && map.get(name).map?.size) throw new DOMException('not empty', 'InvalidModificationError');
      map.delete(name);
    },
  };
}

/** A torrent's store: its pieces, one file each. */
const store = (...pieces) => directory(Object.fromEntries(pieces.map((p, i) => [i, file(p)])));

/** What is in a directory, as plain objects of names and bodies. */
const tree = (dir) => Object.fromEntries([...dir.map].map(([name, e]) => [name, e.kind === 'file' ? e.body : tree(e)]).sort());

/** The origin's root, with the app's own directory in it. */
function origin(others, ours = {}) {
  const home = directory(ours);
  return { home, root: directory({ swarmdeck: home, ...others }) };
}

const LISTED = new Set(['aaaaaaaa', 'cccccccc']);

await check('only the store of a remembered torrent leaves the origin\'s root', async () => {
  for (const movable of [true, false]) {
    const film = store('p0', 'p1');
    const { root, home } = origin({
      'Film - aaaaaaaa': film,
      // Named and filled as a store is, and in no list of ours: another site's, for all this app knows.
      'Other app - deadbeef': store('theirs'),
      'Notes - dddddddd': directory({ 'todo.txt': file('x') }),
      recordings: directory(),
    });
    if (movable) film.move = async (to) => { to.map.set('Film - aaaaaaaa', film); root.map.delete('Film - aaaaaaaa'); };
    await opfs.adoptRootStores(root, home, LISTED);
    assert.deepEqual(tree(root), {
      swarmdeck: { 'Film - aaaaaaaa': { 0: 'p0', 1: 'p1' } },
      'Other app - deadbeef': { 0: 'theirs' },
      'Notes - dddddddd': { 'todo.txt': 'x' },
      recordings: {},
    }, movable ? 'moved' : 'copied');
  }
});

await check('with an empty list nothing at the origin\'s root is deleted', async () => {
  const { root, home } = origin({ 'Other app - deadbeef': store('theirs') });
  await opfs.adoptRootStores(root, home, new Set());
  assert.deepEqual(tree(root), { swarmdeck: {}, 'Other app - deadbeef': { 0: 'theirs' } });
});

await check('deleting everything takes only the remembered torrents\' stores from the root', async () => {
  const { root } = origin({ 'Film - aaaaaaaa': store('p0'), 'Other app - deadbeef': store('theirs'), 'Notes - cccccccc': directory({ 'todo.txt': file('x') }) });
  assert.deepEqual(await opfs.unclaimedStores(root, LISTED), ['Other app - deadbeef'], 'the page can name the one it leaves');
  await opfs.dropRootStores(root, LISTED);
  assert.deepEqual(Object.keys(tree(root)), ['Notes - cccccccc', 'Other app - deadbeef', 'swarmdeck']);
});

/* ---------- the end ---------- */

if (failed.length) {
  console.error(`\n${failed.length} of these checks failed:\n${failed.map((n) => `  - ${n}`).join('\n')}`);
  process.exit(1);
}
console.log('\nAll of these checks passed.');
