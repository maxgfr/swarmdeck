/* The list of torrents remembered in this browser: one IndexedDB database, one record per torrent.
 *
 * The app was Phone Torrent once, and kept the list in a database of that name. Its records come along
 * in the very transaction that makes this one: either the new database is there with all of them, or it
 * is not there at all and the next start tries again. The old one goes only after that, and nothing that
 * could not be read is ever taken for an empty list.
 */

export const LIST_STORE = 'torrents';

/** The records of the database `name`, or null when there is none of ours: never makes one by asking. Throws when it is there and cannot be read. */
function recordsOf(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    let none = false;
    // Asked to be made: there was none. Called off, so none is made.
    req.onupgradeneeded = () => {
      none = true;
      req.transaction.abort();
    };
    req.onerror = (event) => {
      event?.preventDefault?.();
      if (none) resolve(null);
      else reject(req.error);
    };
    req.onsuccess = () => {
      const db = req.result;
      const done = (settle, value) => { db.close(); settle(value); };
      if (!db.objectStoreNames.contains(LIST_STORE)) {
        done(resolve, null);
        return;
      }
      try {
        const tx = db.transaction(LIST_STORE, 'readonly');
        const all = tx.objectStore(LIST_STORE).getAll();
        all.onsuccess = () => done(resolve, all.result || []);
        all.onerror = () => done(reject, all.error);
        tx.onabort = () => done(reject, tx.error);
      } catch (err) {
        done(reject, err);
      }
    };
  });
}

/** The database `name`, made with these records when it is not there; without any to give (undefined), it is not made, and null comes back. */
function openWith(name, records) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    let missing = false;
    let failure = null;
    req.onupgradeneeded = () => {
      if (!records) {
        missing = true;
        req.transaction.abort();
        return;
      }
      try {
        const store = req.result.createObjectStore(LIST_STORE, { keyPath: 'infoHash' });
        for (const record of records) store.put(record);
      } catch (err) {
        failure = err;
        req.transaction.abort();
      }
    };
    req.onerror = (event) => {
      event?.preventDefault?.();
      if (missing) resolve(null);
      else reject(failure || req.error);
    };
    req.onsuccess = () => resolve(req.result);
  });
}

/** The list's database, open; the first time, with what the database `oldName` remembered. Throws, and leaves both as they were, when either cannot be read or written. */
export async function openTorrentDb(name, oldName) {
  const db = await openWith(name);
  if (db) return db;
  const old = await recordsOf(oldName);
  const made = await openWith(name, old || []);
  if (old) {
    try { indexedDB.deleteDatabase(oldName); } catch { /* it stays, and is not read again */ }
  }
  return made;
}
