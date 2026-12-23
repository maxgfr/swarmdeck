/* Saving a torrent's files straight into a folder of the computer, as they are in the torrent.
 *
 * Only where the browser lets a page write into a folder the user picked (the File System Access API:
 * Chrome and Edge on a computer). Everywhere else the files are saved one at a time, or zipped, as
 * before. Each file is written as it is read, so a film is never held in memory whole.
 */
import { endedEarly } from '../saver.js';

/** Whether this browser can be asked for a folder to write into. */
export const canPickFolder = () => typeof globalThis.showDirectoryPicker === 'function';

/**
 * Ask for the folder. It has to be the first thing a click does: the browser shows the picker only
 * while that click still counts, and anything awaited before it uses that up.
 */
export function pickFolder() {
  return globalThis.showDirectoryPicker({ id: 'save', mode: 'readwrite', startIn: 'downloads' });
}

/**
 * A name a folder on any system takes. A torrent's paths are whatever its maker typed: a "/" or a ":"
 * in one, or a name that is only dots, would be refused, or worse, go somewhere else.
 */
export function safeSegment(name) {
  const cleaned = String(name ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/[. ]+$/, '');
  return !cleaned || cleaned === '.' || cleaned === '..' ? '_' : cleaned;
}

/** What two paths have in common when a folder on some system takes them for one: Windows and macOS ignore case, and macOS how an accent is written. */
const pathKey = (parts) => parts.join('/').normalize('NFC').toLowerCase();

/**
 * Where each item goes: its path in names any system takes, and no two the same. Two that come out
 * alike ("a?.txt" and "a_.txt", or "Read.me" and "READ.ME") would write over one another: the later one
 * gets a number, "a_ (2).txt", as does a file named as a folder is.
 */
export function targetPaths(items) {
  const paths = items.map((item) => item.path.map(safeSegment));
  const taken = new Set(paths.flatMap((p) => p.slice(0, -1).map((_, i) => pathKey(p.slice(0, i + 1)))));
  // Those whose name is left as it is come first: it is the changed one that gets a number.
  const changed = (i) => Number(paths[i].join('/') !== items[i].path.join('/'));
  const order = items.map((_, i) => i).sort((a, b) => changed(a) - changed(b) || a - b);
  for (const i of order) {
    const folder = paths[i].slice(0, -1);
    const name = paths[i][paths[i].length - 1];
    const [, stem, ext] = name.match(/^(.+?)(\.[^.]*)?$/s);
    let n = 1;
    while (taken.has(pathKey(paths[i]))) {
      n += 1;
      paths[i] = [...folder, `${stem} (${n})${ext || ''}`];
    }
    taken.add(pathKey(paths[i]));
  }
  return paths;
}

const isMissing = (err) => err && (err.name === 'NotFoundError' || err.name === 'TypeMismatchError');

/** The folder at this path (see targetPaths) under `dir`, made if asked to; null when it is not there. */
async function folderAt(dir, parts, create) {
  let at = dir;
  for (const part of parts) {
    try {
      at = await at.getDirectoryHandle(part, { create });
    } catch (err) {
      if (!create && isMissing(err)) return null;
      throw err;
    }
  }
  return at;
}

/** The items (each { path: [...folders, name] }) that would replace a file already in `dir`. */
export async function existing(dir, items) {
  const found = [];
  const paths = targetPaths(items);
  for (const [index, item] of items.entries()) {
    const path = paths[index];
    const folder = await folderAt(dir, path.slice(0, -1), false);
    if (!folder) continue;
    try {
      await folder.getFileHandle(path[path.length - 1]);
      found.push(item);
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
  }
  return found;
}

/**
 * Write each item ({ path, size, stream: () => ReadableStream }) into `dir`, its folders made as
 * needed. A stream that ends short of its size (the torrent was removed meanwhile, or another open copy
 * of the app took it over) throws, and the file is not left behind cut short: a new one goes, and one
 * that was there before stays as it was. `onFile(item, index)` is told as each one is done. Resolves
 * with how many got a number in their name, not to write over another one (targetPaths).
 */
export async function writeToFolder(dir, items, { onFile } = {}) {
  const paths = targetPaths(items);
  for (const [index, item] of items.entries()) {
    const path = paths[index];
    const folder = await folderAt(dir, path.slice(0, -1), true);
    const name = path[path.length - 1];
    let isNew = false;
    try {
      await folder.getFileHandle(name);
    } catch (err) {
      if (!isMissing(err)) throw err;
      isNew = true;
    }
    const handle = await folder.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    const reader = item.stream().getReader();
    let written = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        await writable.write(value);
        written += value.byteLength;
      }
      if (Number.isFinite(item.size) && written !== item.size) throw endedEarly();
      await writable.close();
    } catch (err) {
      reader.cancel().catch(() => {});
      await writable.abort().catch(() => {});
      if (isNew) await folder.removeEntry(name).catch(() => {});
      throw err;
    }
    onFile?.(item, index);
  }
  return items.filter((item, i) => paths[i][paths[i].length - 1] !== safeSegment(item.path[item.path.length - 1])).length;
}
