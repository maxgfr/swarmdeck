/* Where the torrents' pieces go in the browser's private storage (OPFS).
 *
 * Every project page of maxgfr.github.io shares one origin, so one OPFS root: the pieces go in a
 * directory of the app's own, `swarmdeck/`, never among other sites' files. Earlier versions kept each
 * torrent's store at the root, with nothing in it to say whose it is, and another site may name and
 * fill a directory the same way. So only the store of a torrent the app's own list remembers is taken
 * for its own there, and moved in; any other stays as it is, an orphan of ours among them.
 */

export const OPFS_HOME = 'swarmdeck';

/** A torrent's store, as WebTorrent names it: "<torrent name> - <first 8 hex of info hash>". */
export const STORE_DIR_RE = / - ([a-f0-9]{8})$/;

/** How the stores of these remembered torrents end their names: the first 8 hex of each info hash. */
export const storeHashes = (records) => new Set(records.map((r) => String(r.infoHash).slice(0, 8)));

/** Whether `dir` holds nothing but pieces (files named by their index), as one of WebTorrent's stores does. */
export async function isPieceStore(dir) {
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind !== 'file' || !/^\d+$/.test(name)) return false;
  }
  return true;
}

/** The directories at the root that look like a torrent's store: { name, hash, dir } each. */
async function rootStores(root) {
  const found = [];
  for await (const [name, handle] of root.entries()) {
    const m = handle.kind === 'directory' && name.match(STORE_DIR_RE);
    if (m) found.push({ name, hash: m[1], dir: handle });
  }
  const stores = [];
  for (const store of found) if (await isPieceStore(store.dir).catch(() => false)) stores.push(store);
  return stores;
}

async function exists(dir, name) {
  try {
    await dir.getDirectoryHandle(name);
    return true;
  } catch {
    return false;
  }
}

/** One store moved from the root into `home`: in place where the browser can, else copied piece by piece. */
async function moveStore(root, home, name, dir) {
  if (typeof dir.move === 'function') {
    try {
      await dir.move(home);
      return true;
    } catch { /* copied instead */ }
  }
  try {
    const target = await home.getDirectoryHandle(name, { create: true });
    for await (const [piece, handle] of dir.entries()) {
      const writable = await (await target.getFileHandle(piece, { create: true })).createWritable();
      await writable.write(await handle.getFile());
      await writable.close();
    }
  } catch {
    // Half a copy is no store: it goes, and the old one stays for the next start to try again.
    await home.removeEntry(name, { recursive: true }).catch(() => {});
    return false;
  }
  await root.removeEntry(name, { recursive: true }).catch(() => {});
  return true;
}

/**
 * The stores an earlier version left at the root, moved into `home`: those of torrents still in the
 * list (`known`, see storeHashes), and no other.
 */
export async function adoptRootStores(root, home, known) {
  for (const { name, hash, dir } of await rootStores(root)) {
    if (!known.has(hash)) continue;
    if (await exists(home, name)) await root.removeEntry(name, { recursive: true }).catch(() => {});
    else await moveStore(root, home, name, dir);
  }
}

/** Delete the stores of these torrents (`known`) still at the root, when their data is to go. */
export async function dropRootStores(root, known) {
  for (const { name, hash } of await rootStores(root)) {
    if (known.has(hash)) await root.removeEntry(name, { recursive: true });
  }
}

/** The names of the stores at the root that no torrent of the list (`known`) accounts for: ours from an earlier version, or another site's. */
export async function unclaimedStores(root, known) {
  return (await rootStores(root)).filter(({ hash }) => !known.has(hash)).map(({ name }) => name);
}
