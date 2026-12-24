/* The .torrent workshop's own logic, without a browser.
 *
 * lib/bencode.js and lib/torrent-meta.js are plain modules: they are read here as Node reads them,
 * against .torrent files built by test/torrents.mjs — a bencoder of its own, so a mistake in one is
 * not repeated in the other.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { decode, encode, infoHashOf, Raw, text } from '../lib/bencode.js';
import {
  readTorrent, applyEdits, applyBatch, identityChanges, parseTiers, formatTiers, parseMagnet, toMagnet,
  autoPieceLength, ruleFor, describeRule, ruleProblems, createTorrent, excludeTest, relativePath, withPaths, commonFolder,
} from '../lib/torrent-meta.js';
import { normalizePreset, normalizePresets, presetSummary } from '../lib/presets.js';
import { hashInline } from '../lib/torrent-hash.js';
import { matchFiles, checkTorrent, describeCheck } from '../lib/torrent-check.js';
import * as createOptions from '../lib/create-options.js';
import { createSummary, creationOptions, creationProblems, normalizeCreate } from '../lib/create-options.js';
import { FILTERS, SORTS, rowMatches, sortRows, rangeKeys, loadListPrefs, saveListPrefs } from '../lib/torrent-list.js';
import { grabEntries, filesFromEntries, droppedText, draggingFiles } from '../lib/drop.js';
import { byteRange, mediaType } from '../lib/media.js';
import { safeSegment, existing, writeToFolder } from '../lib/folder-save.js';
import { hasKeys, keysOf, sameKeys, wantsTurnCredential, withKeys, withoutKeys } from '../lib/cloud-keys.js';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { openSecrets, SECRETS_DB } from '../lib/secrets.js';
import createTorrentPackage from 'create-torrent';
import { bencode, makeTorrent } from './torrents.mjs';

const log = (...a) => console.log('•', ...a);
const body = (n, seed = 1) => {
  const out = Buffer.alloc(n);
  let x = seed;
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; out[i] = x >> 16; }
  return out;
};
const u8 = (b) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

/* ---------- bencode ---------- */
{
  const fixture = makeTorrent(body(50000), { name: 'clip.bin', trackers: ['wss://a.example', 'udp://b.example:1337'], urlList: ['https://mirror.example/clip.bin'] });
  const bytes = u8(fixture.buf);
  assert.deepEqual(encode(decode(bytes)), bytes, 'decode then encode gives the bytes back');
  assert.equal(await infoHashOf(bytes), fixture.infoHash, 'the info hash is the SHA-1 of the info bytes');

  // Kept as they are: an integer past 2^53, a name that is not UTF-8, key order as written.
  const big = decode(new TextEncoder().encode('i12345678901234567890e'));
  assert.equal(big, 12345678901234567890n);
  assert.deepEqual(encode(big), new TextEncoder().encode('i12345678901234567890e'));
  const latin = decode(Uint8Array.from([0x33, 0x3a, 0xe9, 0x74, 0xe9]));
  assert.deepEqual(latin, Uint8Array.from([0xe9, 0x74, 0xe9]));
  assert.equal(text(latin), 'été', 'a byte string that is not UTF-8 reads one character per byte');
  const unsorted = decode(new TextEncoder().encode('d1:bi1e1:ai2ee'));
  assert.deepEqual([...unsorted.keys()], ['b', 'a'], 'keys in the order the file has them');
  assert.deepEqual(new TextDecoder().decode(encode(unsorted)), 'd1:ai2e1:bi1ee', 'and sorted when written');
  assert.deepEqual(encode({ x: new Raw(new TextEncoder().encode('i7e')) }), new TextEncoder().encode('d1:xi7ee'), 'a Raw value is written as it is');
  // A 64 MB .torrent is mostly its piece hashes: read in place, not copied.
  const inPlace = new TextEncoder().encode('d6:pieces4:abcde');
  assert.equal(decode(inPlace).get('pieces').buffer, inPlace.buffer, 'byte strings are views of the bytes read');
  for (const bad of ['d1:ai1e1:ai2ee', 'l', 'i1', '5:abc', 'd1:ai1ee extra', 'i1.5e']) {
    assert.throws(() => decode(new TextEncoder().encode(bad)), /not valid bencode/, `refused: ${bad}`);
  }
  log('bencode: byte-exact round trip, big integers, non-UTF-8 names, key order, and malformed input refused');
}

/* ---------- reading and editing a .torrent ---------- */
{
  const fixture = makeTorrent(body(70000, 3), {
    name: 'release.mkv',
    trackers: ['wss://one.example', 'https://two.example/announce'],
    urlList: ['https://seed.example/release.mkv'],
    extra: { comment: 'hello', 'created by': 'someone', 'creation date': 1700000000, 'x-custom': 'kept' },
  });
  const model = await readTorrent(u8(fixture.buf));
  assert.equal(model.infoHash, fixture.infoHash);
  const f = model.fields;
  assert.equal(f.name, 'release.mkv');
  assert.deepEqual(f.trackers, [['wss://one.example'], ['https://two.example/announce']]);
  assert.deepEqual(f.webSeeds, ['https://seed.example/release.mkv']);
  assert.equal(f.comment, 'hello');
  assert.equal(f.createdBy, 'someone');
  assert.equal(f.creationDate, 1700000000);
  assert.equal(f.pieceLength, 16384);
  assert.equal(f.pieceCount, 5);
  assert.equal(f.lastPieceLength, 70000 - 4 * 16384);
  assert.equal(f.totalLength, 70000);
  assert.deepEqual(f.files, [{ path: 'release.mkv', length: 70000 }]);
  assert.deepEqual(model.unknownKeys, { root: ['x-custom'], info: [] });

  assert.deepEqual(applyEdits(model, {}), model.bytes, 'no edits: the same bytes');
  assert.deepEqual(applyEdits(model, { ...f, creationDate: 'keep' }), model.bytes, 'every field set to what it says: the same bytes');

  // Outside info: the same torrent.
  const outside = applyEdits(model, {
    trackers: [['wss://new.example', 'wss://other.example'], ['udp://third.example:6969']],
    webSeeds: [],
    comment: 'changed',
    createdBy: '',
    creationDate: 'remove',
  });
  assert.equal(await infoHashOf(outside), fixture.infoHash, 'trackers, web seeds, comment, created by and date leave the info hash');
  const edited = await readTorrent(outside);
  assert.deepEqual(edited.fields.trackers, [['wss://new.example', 'wss://other.example'], ['udp://third.example:6969']]);
  assert.deepEqual(edited.fields.webSeeds, []);
  assert.equal(edited.fields.comment, 'changed');
  assert.equal(edited.fields.createdBy, '');
  assert.equal(edited.fields.creationDate, null);
  assert.equal(text(edited.root.get('x-custom')), 'kept', 'a key this editor does not know is kept');
  const now = applyEdits(model, { creationDate: 'now' }, { now: 1800000000123 });
  assert.equal((await readTorrent(now)).fields.creationDate, 1800000000);

  // An info dictionary written by a client that does not sort its keys: decoded and written again,
  // its bytes would change, and its hash with them. Copied as it is, they do not.
  const s = (v) => `${v.length}:${v}`;
  const careless = new TextEncoder().encode(`d${s('announce')}${s('wss://x.example')}${s('info')}d${s('name')}${s('a')}${s('length')}i1e${s('piece length')}i16384e${s('pieces')}${s('a'.repeat(20))}ee`);
  const carelessModel = await readTorrent(careless);
  assert.equal(await infoHashOf(applyEdits(carelessModel, { trackers: [['wss://y.example']], comment: 'c' })), carelessModel.infoHash, 'info bytes are copied, not written again');

  // One tracker: announce alone; none: neither key.
  const single = decode(applyEdits(model, { trackers: [['wss://only.example']] }));
  assert.equal(text(single.get('announce')), 'wss://only.example');
  assert.equal(single.has('announce-list'), false);
  const none = decode(applyEdits(model, { trackers: [] }));
  assert.equal(none.has('announce') || none.has('announce-list'), false);
  log('edits outside info keep the info hash, unknown keys and the tiers of trackers');

  // Inside info: a different torrent, each field on its own.
  const hashes = new Set([fixture.infoHash]);
  for (const edits of [{ name: 'renamed.mkv' }, { private: true }, { source: 'PTP' }, { entropy: 'abc123' }]) {
    assert.deepEqual(identityChanges(model, edits), Object.keys(edits));
    const out = applyEdits(model, edits);
    const hash = await infoHashOf(out);
    assert.ok(!hashes.has(hash), `${Object.keys(edits)[0]} makes a new info hash`);
    hashes.add(hash);
    const back = await readTorrent(out);
    assert.equal(back.fields[Object.keys(edits)[0]], Object.values(edits)[0]);
    assert.equal(back.fields.pieceCount, f.pieceCount, 'and keeps the pieces');
  }
  // The private flag off again, and the source emptied: the original torrent once more.
  const priv = await readTorrent(applyEdits(model, { private: true, source: 'X' }));
  assert.equal(await infoHashOf(applyEdits(priv, { private: false, source: '' })), fixture.infoHash);
  assert.throws(() => applyEdits(model, { name: '  ' }), /needs a name/);

  // A v2 or hybrid torrent: what is inside info is not changed here.
  const hybrid = makeTorrent(body(20000, 5), { name: 'hybrid.bin' });
  const hybridInfo = decode(u8(hybrid.buf));
  hybridInfo.get('info').set('meta version', 2);
  const hybridModel = await readTorrent(encode(hybridInfo));
  assert.equal(hybridModel.identityLocked, true);
  assert.throws(() => applyEdits(hybridModel, { source: 'X' }), /v2 or hybrid/);
  assert.equal(await infoHashOf(applyEdits(hybridModel, { comment: 'fine' })), hybridModel.infoHash, 'its trackers and comment still change');
  log('name, private, source and entropy each make a new torrent; v2 and hybrid torrents keep theirs');
}

/* ---------- multi-file torrents ---------- */
{
  const pieces = createHash('sha1').update(Buffer.alloc(16384)).digest();
  const multi = bencode({ info: { name: 'album', 'piece length': 16384, pieces, files: [{ length: 10000, path: ['cd1', 'a.flac'] }, { length: 6384, path: ['b.flac'] }], 'x-info-extra': 1 } });
  const model = await readTorrent(u8(multi));
  assert.deepEqual(model.fields.files, [{ path: 'cd1/a.flac', length: 10000 }, { path: 'b.flac', length: 6384 }]);
  assert.equal(model.fields.totalLength, 16384);
  assert.deepEqual(model.unknownKeys.info, ['x-info-extra']);
  const renamed = await readTorrent(applyEdits(model, { name: 'Album (2024)' }));
  assert.equal(renamed.fields.name, 'Album (2024)');
  assert.deepEqual(renamed.fields.files, model.fields.files, 'renaming the folder leaves the files');
  assert.equal(renamed.info.get('x-info-extra'), 1, 'and keeps what else info has');
  log('multi-file torrents: paths, sizes, and a rename of the folder');
}

/* ---------- trackers as text, one tier per paragraph ---------- */
{
  assert.deepEqual(parseTiers('wss://a\n wss://b \n\n\nudp://c\nwss://a\n\n'), [['wss://a', 'wss://b'], ['udp://c']]);
  assert.equal(formatTiers([['wss://a', 'wss://b'], ['udp://c']]), 'wss://a\nwss://b\n\nudp://c');
  assert.deepEqual(parseTiers(formatTiers([['x'], ['y', 'z']])), [['x'], ['y', 'z']]);
  assert.deepEqual(parseTiers(''), []);
  log('trackers as text: a blank line between tiers, duplicates dropped');
}

/* ---------- magnet links ---------- */
{
  const hash = 'c9e15763f722f23e98a29decdfae341b98d53056';
  const m = parseMagnet(`magnet:?xt=urn:btih:${hash.toUpperCase()}&dn=Some+Name%20(2020)&tr=wss%3A%2F%2Fa.example&tr.1=udp://b.example:80&ws=https%3A%2F%2Fw.example%2Ff&xs=https://x.example/t.torrent&x.pe=1.2.3.4:5`);
  assert.equal(m.infoHash, hash);
  assert.equal(m.name, 'Some Name (2020)');
  assert.deepEqual(m.trackers, ['wss://a.example', 'udp://b.example:80']);
  assert.deepEqual(m.webSeeds, ['https://w.example/f']);
  assert.deepEqual(m.xs, ['https://x.example/t.torrent']);
  assert.deepEqual(m.rest, [['x.pe', '1.2.3.4:5']]);
  const back = parseMagnet(toMagnet(m));
  assert.deepEqual(back, m, 'written and read again, a magnet says the same');
  assert.equal(toMagnet({ infoHash: hash, name: 'a&b', trackers: [['wss://t']] }), `magnet:?xt=urn:btih:${hash}&dn=a%26b&tr=wss%3A%2F%2Ft`);
  assert.equal(parseMagnet('magnet:?xt=urn:btih:ZHQVOY7XELZD5GFCTXWN7LRUDOMNKMCW').infoHash, hash, 'a base32 info hash is read as hex');
  assert.throws(() => parseMagnet('magnet:?dn=x'), /no v1 info hash/);
  log('magnets: dn, tr, ws and xs read and written, other parameters kept, base32 hashes read');
}

/* ---------- piece sizes and tracker rules ---------- */
{
  const KiB = 1024;
  const MiB = 1024 * KiB;
  const GiB = 1024 * MiB;
  // What WebTorrent's own seed makes (create-torrent and piece-length): what sharing has always used.
  const webtorrent = (bytes) => Math.min(Math.max(16384, 1 << Math.log2(bytes < 1024 ? 1 : bytes / 1024) + 0.5 | 0), 4 * MiB);
  for (const size of [1, 5000, 3 * MiB + 123, 700 * MiB, 3 * GiB, 40 * GiB]) {
    assert.equal(autoPieceLength(size), webtorrent(size), `auto for ${size} bytes is what WebTorrent made`);
  }
  assert.equal(autoPieceLength(50 * MiB, { mode: 'mkbrr' }), 32 * KiB);
  assert.equal(autoPieceLength(1.5 * GiB, { mode: 'mkbrr' }), MiB);
  assert.equal(autoPieceLength(200 * GiB, { mode: 'mkbrr' }), 16 * MiB, 'mkbrr caps its own table at 16 MiB');
  assert.equal(autoPieceLength(GiB, { mode: 'target', targetCount: 1000 }), 2 * MiB);
  assert.equal(autoPieceLength(40 * GiB, { mode: 'mkbrr', max: 4 * MiB }), 4 * MiB, 'never past the maximum asked');
  assert.equal(autoPieceLength(100, { mode: 'target', targetCount: 1000 }), 16 * KiB, 'never under 16 KiB');

  const ptp = ruleFor('https://please.passthepopcorn.me:2710/abcdef/announce');
  assert.equal(ptp.label, 'PTP');
  assert.equal(describeRule(ptp), 'PTP: source PTP, pieces ≤ 16 MiB');
  assert.equal(autoPieceLength(100 * MiB, { rule: ptp }), 128 * KiB, 'auto takes the tracker\'s own table');
  assert.equal(autoPieceLength(100 * GiB, { rule: ptp }), 16 * MiB);
  assert.equal(autoPieceLength(100 * GiB, { rule: ruleFor('https://tracker.morethantv.me/x/announce') }), 8 * MiB, 'and its largest piece');
  assert.equal(ruleFor('wss://tracker.openwebtorrent.com'), null);
  assert.equal(ruleFor(''), null);
  const ggn = ruleFor('https://tracker.gazellegames.net/passkey/announce');
  assert.deepEqual(ruleProblems(ggn, { torrentSize: 2 * MiB, pieceLength: 128 * MiB }), [
    'GGn takes .torrent files up to 1 MiB; this one is 2 MiB.',
    'GGn takes pieces up to 64 MiB; these are 128 MiB.',
  ]);
  assert.deepEqual(ruleProblems(ggn, { torrentSize: 1000, pieceLength: MiB }), []);
  log('piece sizes: WebTorrent\'s rule by default, mkbrr\'s table, a piece count, and the trackers\' own rules');
}

/* ---------- several .torrent files at once ---------- */
{
  const a = await readTorrent(u8(makeTorrent(body(30000, 7), { name: 'a.bin', trackers: ['wss://keep.example'] }).buf));
  const b = await readTorrent(u8(makeTorrent(body(30000, 8), { name: 'b.bin', extra: { comment: 'x' }, urlList: ['https://w.example/b'] }).buf));
  const added = applyBatch([a, b], { trackers: { op: 'add', value: [['wss://keep.example'], ['wss://new.example']] }, webSeeds: { op: 'clear' }, comment: { op: 'keep' } });
  assert.deepEqual((await readTorrent(added[0].bytes)).fields.trackers, [['wss://keep.example'], ['wss://new.example']], 'add appends what each lacks');
  assert.deepEqual((await readTorrent(added[1].bytes)).fields.trackers, [['wss://keep.example'], ['wss://new.example']], 'and all of it to a file without trackers');
  assert.deepEqual((await readTorrent(added[1].bytes)).fields.webSeeds, []);
  assert.deepEqual(added.map((r) => r.newHash), [false, false]);
  for (const r of added) assert.equal(await infoHashOf(r.bytes), r.model.infoHash, 'keep the info hash');

  const set = applyBatch([a, b], { trackers: { op: 'set', value: [['wss://only.example']] }, source: { op: 'set', value: 'GGn' }, comment: { op: 'set', value: 'hi' } });
  for (const r of set) {
    const back = await readTorrent(r.bytes);
    assert.deepEqual(back.fields.trackers, [['wss://only.example']]);
    assert.equal(back.fields.source, 'GGn');
    assert.equal(back.fields.comment, 'hi');
    assert.equal(r.newHash, true);
    assert.notEqual(back.infoHash, r.model.infoHash, 'a source makes a new torrent of each');
  }
  const cleared = applyBatch([a, b], { trackers: { op: 'clear' }, comment: { op: 'clear' }, creationDate: { op: 'clear' } });
  assert.deepEqual((await readTorrent(cleared[0].bytes)).fields.trackers, []);
  assert.equal((await readTorrent(cleared[1].bytes)).fields.comment, '');
  log('batch: keep, set, clear and add, each file told whether its info hash changed');
}

/* ---------- presets ---------- */
{
  const p = normalizePreset({ name: '  PTP  ', trackers: [['https://please.passthepopcorn.me/key/announce']], source: 'PTP', private: 1, maxPiece: 2 ** 24, junk: true });
  assert.deepEqual(Object.keys(p).sort(), ['comment', 'id', 'maxPiece', 'name', 'private', 'source', 'trackers', 'webSeeds']);
  assert.equal(p.name, 'PTP');
  assert.equal(p.private, true);
  assert.equal(presetSummary(p), '1 tracker · source PTP · private · pieces ≤ 16 MiB');
  assert.equal(normalizePreset({ maxPiece: 12345 }).maxPiece, 0, 'a piece limit that is not one on offer is none');
  assert.equal(normalizePreset({}).name, 'Preset');
  assert.deepEqual(normalizePresets('nonsense'), []);
  assert.deepEqual(normalizePreset({ trackers: ['wss://a', ['wss://b', '']] }).trackers, [['wss://a'], ['wss://b']], 'a tier written as a bare address is one tier');
  log('presets: whatever was stored read as a preset, and summed up in a line');
}

/* ---------- hashing pieces ---------- */
{
  const a = body(40000, 21);
  const b = body(9000, 22);
  const whole = Buffer.concat([a, b]);
  const len = 16384;
  const want = [];
  for (let off = 0; off < whole.length; off += len) want.push(createHash('sha1').update(whole.subarray(off, off + len)).digest());
  const { hashes, absent } = await hashInline([{ blob: new Blob([a]), length: a.length }, { blob: new Blob([b]), length: b.length }], len);
  assert.deepEqual(Buffer.from(hashes), Buffer.concat(want), 'pieces run on from one file into the next');
  assert.deepEqual([...absent], [0, 0, 0]);
  // A file missing, and one shorter than the torrent says: the pieces they would fill are absent.
  const gone = await hashInline([{ blob: new Blob([a]), length: a.length }, { blob: null, length: b.length }], len);
  assert.deepEqual([...gone.absent], [0, 0, 1], 'a missing file: the piece it shares with the one before');
  assert.deepEqual(Buffer.from(gone.hashes.subarray(0, 40)), Buffer.concat(want.slice(0, 2)));
  const short = await hashInline([{ blob: new Blob([a.subarray(0, 20000)]), length: a.length }, { blob: new Blob([b]), length: b.length }], len);
  assert.deepEqual([...short.absent], [0, 1, 1], 'a short file: the pieces past its end');
  let seen = 0;
  await hashInline([{ blob: new Blob([whole]), length: whole.length }], len, { onProgress: (done) => { seen = done; } });
  assert.equal(seen, whole.length, 'progress ends at the whole length');
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(hashInline([{ blob: new Blob([whole]), length: whole.length }], len, { signal: stop.signal }), /stopped/);
  log('hashing: pieces across files, a missing file and a short one marked absent, progress, and a stop');
}

/* ---------- making a torrent ---------- */
{
  const hash = (parts, len, o) => hashInline(parts, len, o);
  const content = body(70000, 31);
  const made = await createTorrent([new File([content], 'file.bin')], { pieceLength: 16384, hash, creationDate: 1700000000 });
  assert.equal(made.infoHash, makeTorrent(content, { name: 'file.bin' }).infoHash, 'the same info hash as a .torrent made by hand from the same bytes');
  assert.equal(await infoHashOf(made.bytes), made.infoHash);

  // What WebTorrent's own seed made (create-torrent): the same info, file for file — a folder they all
  // share as the name, system files left out, and its piece size.
  const file = (data, path) => Object.assign(new File([data], path.split('/').pop()), { fullPath: path });
  const picked = () => [file(body(30000, 41), 'Album/cd1/one.flac'), file(body(500, 42), 'Album/.DS_Store'), file(body(20000, 43), 'Album/two.flac'), file(body(10, 44), 'Album/Thumbs.db')];
  const theirs = await new Promise((resolve, reject) => createTorrentPackage(picked(), { announce: ['wss://t.example'], createdBy: 'WebTorrent/0208' }, (err, buf) => (err ? reject(err) : resolve(new Uint8Array(buf)))));
  const ours = await createTorrent(picked(), { trackers: [['wss://t.example']], createdBy: 'WebTorrent/0208', hash });
  assert.equal(ours.infoHash, await infoHashOf(theirs), 'the same torrent WebTorrent makes of the same files');
  const back = await readTorrent(ours.bytes);
  assert.equal(back.fields.name, 'Album');
  assert.deepEqual(back.fields.files.map((f) => f.path), ['cd1/one.flac', 'two.flac', 'Thumbs.db'], '.DS_Store left out, Thumbs.db kept, as create-torrent does');
  assert.deepEqual(back.fields.trackers, (await readTorrent(theirs)).fields.trackers);
  assert.equal(back.fields.createdBy, 'WebTorrent/0208');
  assert.deepEqual(ours.files.map((f) => f.name), ['one.flac', 'two.flac', 'Thumbs.db'], 'and the files to seed, in the torrent\'s order');

  // Every option, written where it goes.
  const full = await createTorrent(picked(), {
    name: 'Renamed', exclude: '*.db', trackers: [['https://tracker.passthepopcorn.me/k/announce'], ['udp://b.example:80']], webSeeds: ['https://w.example/'],
    private: true, source: 'PTP', comment: 'made here', createdBy: '', creationDate: null, entropy: 'ab12', pieceMode: 'mkbrr', hash,
  });
  const fb = await readTorrent(full.bytes);
  assert.equal(fb.fields.name, 'Renamed');
  assert.deepEqual(fb.fields.files.map((f) => f.path), ['cd1/one.flac', 'two.flac'], 'an exclusion leaves its files out');
  assert.equal(fb.fields.private, true);
  assert.equal(fb.fields.source, 'PTP');
  assert.equal(fb.fields.entropy, 'ab12');
  assert.equal(fb.fields.comment, 'made here');
  assert.equal(fb.fields.createdBy, '');
  assert.equal(fb.fields.creationDate, null, 'no date when asked for none');
  assert.deepEqual(fb.fields.trackers, [['https://tracker.passthepopcorn.me/k/announce'], ['udp://b.example:80']]);
  assert.deepEqual(fb.fields.webSeeds, ['https://w.example/']);
  assert.equal(fb.fields.pieceLength, 64 * 1024, 'PTP\'s own table for 50 KB');
  // One file left of a folder: it keeps its name in the folder, not the folder's name as its own.
  for (const [beside, exclude] of [['Pack/notes.nfo', '*.nfo'], ['Pack/.DS_Store', '']]) {
    const pack = [file(body(20000, 45), 'Pack/clip.mkv'), file(body(10, 46), beside)];
    const left = await readTorrent((await createTorrent(pack, { exclude, hash })).bytes);
    assert.equal(left.fields.name, 'Pack');
    assert.deepEqual(left.fields.files.map((f) => f.path), ['clip.mkv'], `${beside} left out, the other keeps its name`);
    assert.deepEqual((await checkTorrent(left, pack, { hash })).missingFiles, [], 'and the folder it was made of is it');
  }
  // A folder with one file is the same torrent whether a .DS_Store sits in it or not.
  const lone = file(body(20000, 45), 'Pack/clip.mkv');
  const [bare, beside] = await Promise.all([[lone], [lone, file(body(10, 46), 'Pack/.DS_Store')]].map((f) => createTorrent(f, { hash })));
  assert.equal(bare.infoHash, beside.infoHash, 'a system file does not change the info hash');
  assert.equal(bare.name, 'Pack');
  assert.equal((await readTorrent((await createTorrent([file(body(20000, 45), 'clip.mkv')], { hash })).bytes)).fields.name, 'clip.mkv', 'a bare file is still one');
  await assert.rejects(createTorrent([file(body(5, 1), 'x/.DS_Store')], { hash }), /nothing to make a torrent of/);
  assert.equal(excludeTest('*.nfo, Thumbs.db')('Movie.NFO'), true);
  assert.equal(excludeTest('*.nfo, Thumbs.db')('movie.mkv'), false);
  assert.equal(excludeTest('')('anything'), false);
  log('making a torrent: the info hash WebTorrent makes of the same files, and every option where it goes');
}

/* ---------- the Seed & share tab's options ---------- */
{
  assert.equal(createSummary({}), 'Auto pieces · public · app trackers', 'folded, the defaults in one line');
  assert.equal(createSummary({ pieceMode: 'fixed', pieceSize: 2 ** 20, private: true, trackers: 'udp://a\n\nudp://b', source: 'X', onlyTorrent: true }), '1 MiB pieces · private · 2 trackers · source X · .torrent only');
  const defaults = creationOptions({}, { appTrackers: ['wss://one', 'wss://two'], createdBy: 'WebTorrent/0208', now: 1700000000000 });
  assert.deepEqual(defaults, {
    trackers: [['wss://one'], ['wss://two']], webSeeds: [], private: false, source: '', comment: '', createdBy: 'WebTorrent/0208',
    creationDate: 1700000000, pieceMode: 'auto', pieceLength: 0, targetCount: 1000, maxPiece: 0, exclude: '',
  }, 'left alone: the app\'s trackers, a tier each, as sharing always wrote them');
  const ruled = creationOptions({ trackers: 'https://tracker.passthepopcorn.me/k/announce', noDate: true, noCreatedBy: true }, { createdBy: 'x' });
  assert.equal(ruled.source, 'PTP', 'the tracker\'s rule gives the source it expects');
  assert.equal(ruled.creationDate, null);
  assert.equal(ruled.createdBy, '');
  assert.equal(creationOptions({ trackers: 'https://tracker.passthepopcorn.me/k/announce', source: 'mine' }).source, 'mine', 'unless one is set');
  const alone = { private: true };
  assert.deepEqual(creationOptions(alone, { appTrackers: ['wss://public'] }).trackers, [], 'the app\'s public trackers never stand in for a private torrent\'s own');
  assert.match(createOptions.creationRefusal(alone), /private/i, 'which is not made without one');
  assert.match(creationProblems(alone).join(), /none is written/, 'and said next to the options');
  assert.equal(createSummary(alone), 'Auto pieces · private · no tracker yet');
  assert.equal(createOptions.creationRefusal({ private: true, trackers: 'wss://mine' }), '');
  assert.equal(createOptions.creationRefusal({}), '');
  assert.deepEqual(normalizeCreate({ pieceMode: 'nonsense', pieceSize: 3, targetCount: -5 }), { ...normalizeCreate({}), targetCount: 1 });
  log('Seed & share options: one line for the defaults, the app\'s trackers when none are written, the rule\'s source');
}

/* ---------- checking files against a torrent ---------- */
{
  const one = body(30000, 51);
  const two = body(25000, 52);
  const pieceLength = 16384;
  const all = Buffer.concat([one, two]);
  const pieces = [];
  for (let off = 0; off < all.length; off += pieceLength) pieces.push(createHash('sha1').update(all.subarray(off, off + pieceLength)).digest());
  const model = await readTorrent(u8(bencode({ info: { name: 'pair', 'piece length': pieceLength, pieces: Buffer.concat(pieces), files: [{ length: one.length, path: ['one.bin'] }, { length: two.length, path: ['sub', 'two.bin'] }] } })));
  const picked = (files) => files.map(([path, data]) => Object.assign(new File([data], path.split('/').pop()), { webkitRelativePath: path }));
  const hash = hashInline;

  // Matched by their place in the folder picked, by their path, or by their name alone.
  const byFolder = matchFiles(model.fields, picked([['pair/one.bin', one], ['pair/sub/two.bin', two], ['pair/extra.txt', 'x']]));
  assert.deepEqual(byFolder.map((f) => f?.name), ['one.bin', 'two.bin']);
  assert.deepEqual(matchFiles(model.fields, [new File([two], 'two.bin'), new File([one], 'one.bin')]).map((f) => f?.name), ['one.bin', 'two.bin'], 'by name, in any order');
  const lone = await readTorrent(u8(makeTorrent(one, { name: 'clip.mkv' }).buf));
  assert.equal(matchFiles(lone.fields, [new File([one], 'renamed.mkv')])[0]?.name, 'renamed.mkv', 'one file for a one-file torrent, whatever its name');
  // The same name in two folders: one missing is the one said missing, not swapped with the one there.
  const discs = { name: 'Set', files: ['cover.jpg', 'CD1/cover.jpg', 'CD2/cover.jpg'].map((path) => ({ path, length: 1 })) };
  const found = (paths) => matchFiles(discs, picked(paths.map((path) => [path, 'x']))).map((f) => f?.webkitRelativePath ?? null);
  assert.deepEqual(found(['Set/cover.jpg', 'Set/CD2/cover.jpg']), ['Set/cover.jpg', null, 'Set/CD2/cover.jpg']);
  assert.deepEqual(found(['Set/CD2/cover.jpg']), [null, null, 'Set/CD2/cover.jpg']);
  assert.deepEqual(found(['Renamed/cover.jpg', 'Renamed/CD1/cover.jpg', 'Renamed/CD2/cover.jpg']), ['Renamed/cover.jpg', 'Renamed/CD1/cover.jpg', 'Renamed/CD2/cover.jpg'], 'in a folder of another name too');
  assert.deepEqual(matchFiles(discs, [new File(['1'], 'cover.jpg'), new File(['2'], 'cover.jpg')]), [null, null, null], 'two picked without their folders say neither');

  const whole = await checkTorrent(model, picked([['pair/one.bin', one], ['pair/sub/two.bin', two]]), { hash });
  assert.deepEqual({ ...whole, files: undefined }, { pieces: 4, good: 4, bad: 0, missing: 0, percent: 100, missingFiles: [], wrongSizes: [], files: undefined });

  const corrupt = Buffer.from(two);
  corrupt[20000] ^= 0xff;
  const damaged = await checkTorrent(model, picked([['pair/one.bin', one], ['pair/sub/two.bin', corrupt]]), { hash });
  assert.equal(damaged.bad, 1, 'one byte changed: one bad piece');
  assert.equal(damaged.good, 3);
  assert.equal(damaged.percent, 75);

  const gone = await checkTorrent(model, picked([['pair/one.bin', one]]), { hash });
  assert.deepEqual(gone.missingFiles, ['sub/two.bin']);
  assert.equal(gone.missing, 3, 'a missing file: every piece that needs it');
  assert.equal(gone.good, 1);

  const short = await checkTorrent(model, picked([['pair/one.bin', one.subarray(0, 20000)], ['pair/sub/two.bin', two]]), { hash });
  assert.deepEqual(short.wrongSizes, [{ path: 'one.bin', size: 20000, length: 30000 }]);
  assert.ok(short.missing > 0 && short.good > 0, 'a short file: its missing end is missing pieces, the rest still checked');

  const v2only = await readTorrent(u8(bencode({ info: { name: 'x', 'piece length': pieceLength, 'meta version': 2, 'file tree': { x: { '': { length: 5 } } } } })));
  await assert.rejects(checkTorrent(v2only, [new File(['hello'], 'x')], { hash }), /BitTorrent v2/);
  log('checking files: matched by folder, path or name; whole, a byte changed, a file missing, a file short');

  // Every piece good is not "ready to seed" while a file is missing (an empty one has no piece) or
  // has another size (a longer one is read only as far as the torrent goes).
  const withEmpty = await readTorrent(u8(bencode({ info: { name: 'pair', 'piece length': pieceLength, pieces: Buffer.concat(pieces), files: [{ length: one.length, path: ['one.bin'] }, { length: two.length, path: ['sub', 'two.bin'] }, { length: 0, path: ['empty.txt'] }] } })));
  const noEmpty = await checkTorrent(withEmpty, picked([['pair/one.bin', one], ['pair/sub/two.bin', two]]), { hash });
  assert.equal(noEmpty.good, noEmpty.pieces);
  assert.deepEqual(noEmpty.missingFiles, ['empty.txt']);
  assert.doesNotMatch(describeCheck(noEmpty), /ready to seed/, 'a file missing is not ready to seed');
  const longer = await checkTorrent(model, picked([['pair/one.bin', one], ['pair/sub/two.bin', Buffer.concat([two, Buffer.from('tail')])]]), { hash });
  assert.equal(longer.good, longer.pieces);
  assert.doesNotMatch(describeCheck(longer), /ready to seed/, 'nor a file of another size');
  assert.match(describeCheck(whole), /ready to seed/);

  // Hashes for the first pieces only, or for more than there are, or cut short: nothing is checked against them.
  const listing = (hashes) => readTorrent(u8(bencode({ info: { name: 'pair', 'piece length': pieceLength, pieces: hashes, files: [{ length: one.length, path: ['one.bin'] }, { length: two.length, path: ['sub', 'two.bin'] }] } })));
  const every = Buffer.concat(pieces);
  for (const hashes of [every.subarray(0, 20), Buffer.alloc(0), Buffer.concat([every, every.subarray(0, 20)]), every.subarray(0, -1)]) {
    await assert.rejects(listing(hashes).then((m) => checkTorrent(m, picked([['pair/one.bin', one], ['pair/sub/two.bin', two]]), { hash })), /damaged/, `${hashes.length} bytes of hashes`);
  }
}

/* ---------- warnings when making a torrent ---------- */
{
  const ptp = 'https://tracker.passthepopcorn.me/k/announce';
  assert.deepEqual(creationProblems({ trackers: ptp, pieceMode: 'fixed', pieceSize: 64 * 2 ** 20 }), ['PTP takes pieces up to 16 MiB; these are 64 MiB.']);
  assert.deepEqual(creationProblems({ pieceMode: 'fixed', pieceSize: 8 * 2 ** 20, maxPiece: 4 * 2 ** 20 }), ['The piece size, 8 MiB, is over the largest set, 4 MiB.']);
  assert.deepEqual(creationProblems({ trackers: ptp }), [], 'Auto keeps to the rule by itself');
  log('making a torrent: a fixed piece size over a tracker\'s largest, or over the one set, said');
}

/* ---------- the list of torrents: search, filter, sort, Shift-click, and what is remembered ---------- */
{
  const rows = [
    { key: 'a1', name: 'The.Show.S01E01.mkv', size: 300, progress: 0.5, down: 10, up: 0, addedAt: 3, paused: false, complete: false, seeding: false, problem: false },
    { key: 'b2', name: 'holiday photos', size: 900, progress: 1, down: 0, up: 5, addedAt: 1, paused: false, complete: true, seeding: true, problem: false },
    { key: 'c3', name: 'the.show.s01e02.mkv', size: 300, progress: 0.2, down: 0, up: 0, addedAt: 2, paused: true, complete: false, seeding: false, problem: false },
    { key: 'd4', name: 'private release', size: 50, progress: 0, down: 0, up: 0, addedAt: 4, paused: false, complete: false, seeding: false, problem: true },
  ];
  const keys = (list) => list.map((r) => r.key);
  const matching = (opts) => keys(rows.filter((r) => rowMatches(r, opts)));
  assert.deepEqual(matching({ query: 'show s01' }), ['a1', 'c3'], 'every word, anywhere in the name, case ignored');
  assert.deepEqual(matching({ query: 'B2' }), ['b2'], 'or the info hash');
  assert.deepEqual(matching({ filter: 'downloading' }), ['a1', 'd4'], 'downloading: not paused, not finished, not a seed');
  assert.deepEqual(matching({ filter: 'seeding' }), ['b2']);
  assert.deepEqual(matching({ filter: 'paused' }), ['c3']);
  assert.deepEqual(matching({ filter: 'done' }), ['b2'], 'a finished download still sharing is done and seeding');
  assert.deepEqual(matching({ filter: 'problem' }), ['d4']);
  assert.deepEqual(matching({ filter: 'paused', query: 'holiday' }), [], 'the filter and the search both');
  assert.deepEqual(matching({ filter: 'nonsense' }), keys(rows), 'a filter it does not know is all');

  assert.deepEqual(keys(sortRows(rows)), ['d4', 'a1', 'c3', 'b2'], 'newest first by default');
  assert.deepEqual(keys(sortRows(rows, { sort: 'name', dir: 'asc' })), ['b2', 'd4', 'a1', 'c3'], 'names as people read them, case ignored');
  assert.deepEqual(keys(sortRows(rows, { sort: 'size', dir: 'desc' })), ['b2', 'a1', 'c3', 'd4'], 'the same size keeps the order it came in');
  assert.deepEqual(keys(sortRows(rows, { sort: 'size', dir: 'asc' })), ['d4', 'a1', 'c3', 'b2'], 'either way');
  assert.deepEqual(keys(sortRows(rows, { sort: 'progress' })), ['b2', 'a1', 'c3', 'd4']);
  assert.deepEqual(keys(sortRows(rows, { sort: 'speed' })), ['a1', 'b2', 'c3', 'd4'], 'speed is down and up together; ties stay put');
  assert.deepEqual(keys(sortRows([{ key: 'x', name: 'ep10' }, { key: 'y', name: 'ep9' }], { sort: 'name', dir: 'asc' })), ['y', 'x'], 'ep9 before ep10');
  assert.notEqual(sortRows(rows), rows, 'a new array, the rows given left as they were');

  const order = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(rangeKeys(order, 'b', 'd'), ['b', 'c', 'd']);
  assert.deepEqual(rangeKeys(order, 'd', 'b'), ['b', 'c', 'd'], 'upwards too, in the order listed');
  assert.deepEqual(rangeKeys(order, 'gone', 'c'), ['c'], 'from a row no longer listed: the one clicked');
  assert.deepEqual(rangeKeys(order, 'a', 'gone'), [], 'to one not listed: nothing');

  const memory = () => {
    const kept = new Map();
    return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), kept };
  };
  const store = memory();
  assert.deepEqual(loadListPrefs(store), { filter: 'all', sort: 'added', dir: 'desc', view: 'cards' }, 'nothing saved: the defaults');
  saveListPrefs({ filter: 'seeding', sort: 'name', dir: 'asc', view: 'table', query: 'not kept' }, store);
  assert.deepEqual(loadListPrefs(store), { filter: 'seeding', sort: 'name', dir: 'asc', view: 'table' }, 'saved and read back, the search left out');
  assert.deepEqual(JSON.parse(store.kept.get('swarmdeck:list')), { filter: 'seeding', sort: 'name', dir: 'asc', view: 'table' }, 'under the storage names the app keeps');
  store.setItem('swarmdeck:list', JSON.stringify({ filter: 'x', sort: 'y', dir: 'sideways', view: 'tiles' }));
  assert.deepEqual(loadListPrefs(store), { filter: 'all', sort: 'added', dir: 'desc', view: 'cards' }, 'what it does not know: the defaults');
  store.setItem('swarmdeck:list', '{not json');
  assert.deepEqual(loadListPrefs(store).filter, 'all', 'nor what is not JSON');
  const throwing = { getItem() { throw new Error('SecurityError'); }, setItem() { throw new Error('QuotaExceededError'); } };
  assert.deepEqual(loadListPrefs(throwing), { filter: 'all', sort: 'added', dir: 'desc', view: 'cards' }, 'storage that throws: the defaults');
  assert.doesNotThrow(() => saveListPrefs({ filter: 'done' }, throwing), 'and saving to it is only skipped');
  assert.ok(FILTERS.some((f) => f.key === 'problem') && SORTS.every((s) => s.dir === 'asc' || s.dir === 'desc'));
  log('the list: search and filters, a stable sort each way, Shift-click ranges, and its settings even where storage throws');
}

/* ---------- what is dropped: folders opened all the way down, and the paths they give ---------- */
{
  // Entries as a browser hands them over: a folder's reader gives its children a batch at a time (the
  // real ones, about a hundred), then an empty batch for the end.
  const fileEntry = (fullPath, body = 'x') => ({
    isFile: true, isDirectory: false, fullPath, name: fullPath.split('/').pop(),
    file: (ok) => ok(new File([body], fullPath.split('/').pop())),
  });
  const dirEntry = (fullPath, children, batch = 2) => ({
    isFile: false, isDirectory: true, fullPath, name: fullPath.split('/').pop(),
    createReader() {
      let at = 0;
      return { readEntries(ok) { const next = children.slice(at, at + batch); at += batch; setTimeout(() => ok(next)); } };
    },
  });
  const photos = dirEntry('/Photos', [
    fileEntry('/Photos/a.jpg'), fileEntry('/Photos/b.jpg'), fileEntry('/Photos/c.jpg'),
    dirEntry('/Photos/2024', [fileEntry('/Photos/2024/d.jpg'), dirEntry('/Photos/2024/empty', [])]),
    fileEntry('/Photos/e.jpg'),
  ]);
  const files = await filesFromEntries([photos]);
  assert.deepEqual(files.map((f) => f.fullPath), ['Photos/a.jpg', 'Photos/b.jpg', 'Photos/c.jpg', 'Photos/2024/d.jpg', 'Photos/e.jpg'], 'every batch read, folders opened, an empty one giving nothing');
  assert.deepEqual(files.map((f) => relativePath(f)), files.map((f) => f.fullPath));
  assert.equal(commonFolder(files), 'Photos', 'one folder dropped: its name');
  assert.deepEqual(await filesFromEntries([dirEntry('/empty', [])]), [], 'an empty folder: nothing');
  const loose = await filesFromEntries([fileEntry('/one.txt'), fileEntry('/two.txt')]);
  assert.deepEqual(loose.map((f) => relativePath(f)), ['one.txt', 'two.txt'], 'loose files: their names');
  assert.equal(commonFolder(loose), '', 'and no folder in common');
  assert.equal(commonFolder([...files, ...loose]), '', 'nor a folder and loose files');
  assert.equal(commonFolder([]), '');

  // Sent to another open copy, a File loses where it was: put back, the same torrent is made there.
  const bare = files.map((f) => new File([f], f.name));
  assert.deepEqual(bare.map((f) => relativePath(f)), ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.jpg'], 'what arrives in the other copy');
  const back = withPaths(bare, files.map((f) => relativePath(f)));
  assert.deepEqual(back.map((f) => relativePath(f)), files.map((f) => f.fullPath), 'and the paths put back');
  assert.deepEqual(withPaths(loose, ['one.txt', undefined]).map((f) => relativePath(f)), ['one.txt', 'two.txt'], 'no path: as it was');
  const made = await createTorrent(files, { hash: hashInline, creationDate: 0 });
  const remade = await createTorrent(back, { hash: hashInline, creationDate: 0 });
  assert.equal(remade.infoHash, made.infoHash, 'the same info hash');
  assert.equal(made.name, 'Photos');

  assert.equal(droppedText({ getData: (t) => ({ 'text/uri-list': '# a comment\nmagnet:?xt=urn:btih:abc\nhttps://x', 'text/plain': 'plain' }[t] || '') }), 'magnet:?xt=urn:btih:abc', 'a link: the first of the list');
  assert.equal(droppedText({ getData: (t) => (t === 'text/plain' ? '  some text ' : '') }), 'some text', 'or the text');
  assert.equal(droppedText({ getData() { throw new Error('protected'); } }), '', 'or nothing, when it cannot be read');
  assert.equal(draggingFiles({ types: ['Files', 'text/uri-list'] }), true);
  assert.equal(draggingFiles({ types: ['text/plain'] }), false);
  assert.deepEqual(grabEntries({ items: [{ kind: 'file', webkitGetAsEntry: () => photos }], files: [] }).entries, [photos], 'entries, when every file has one');
  assert.equal(grabEntries({ items: [{ kind: 'file' }], files: [new File(['x'], 'x')] }).entries, null, 'none without webkitGetAsEntry: the files instead');
  log('dropped folders read all the way down, paths kept and put back after crossing to another copy, the same info hash');
}

/* ---------- saving into a folder: names any system takes, nothing left cut short ---------- */
{
  assert.equal(safeSegment('a/b:c*?.mkv'), 'a_b_c_.mkv', 'separators and what Windows refuses');
  assert.equal(safeSegment('..'), '_', 'never the folder above');
  assert.equal(safeSegment('name. '), 'name', 'no trailing dot or space');
  assert.equal(safeSegment(''), '_');
  // A folder handle with what the app asks of one, in memory.
  const missing = () => Object.assign(new Error('not there'), { name: 'NotFoundError' });
  const folder = () => {
    const dirs = new Map();
    const files = new Map();
    return {
      files,
      dirs,
      async getDirectoryHandle(n, { create } = {}) { if (!dirs.has(n)) { if (!create) throw missing(); dirs.set(n, folder()); } return dirs.get(n); },
      async getFileHandle(n, { create } = {}) {
        if (!files.has(n)) { if (!create) throw missing(); files.set(n, Buffer.alloc(0)); }
        return { createWritable: async () => { const chunks = []; return { write: async (c) => { chunks.push(Buffer.from(c)); }, close: async () => { files.set(n, Buffer.concat(chunks)); }, abort: async () => {} }; } };
      },
      async removeEntry(n) { files.delete(n); dirs.delete(n); },
    };
  };
  const streamOf = (...parts) => () => new Blob(parts).stream();
  const root = folder();
  const items = [
    { path: ['Show', 'S01', 'e1.mkv'], size: 5, stream: streamOf('hello') },
    { path: ['Show', 'notes.txt'], size: 2, stream: streamOf('ok') },
  ];
  assert.deepEqual(await existing(root, items), [], 'nothing there yet');
  const done = [];
  await writeToFolder(root, items, { onFile: (item, i) => done.push(i) });
  assert.deepEqual(done, [0, 1]);
  const show = root.dirs.get('Show');
  assert.equal(String(show.dirs.get('S01').files.get('e1.mkv')), 'hello', 'the folders made, the bytes written');
  assert.deepEqual((await existing(root, items)).map((i) => i.path.join('/')), ['Show/S01/e1.mkv', 'Show/notes.txt'], 'and then both there');
  await assert.rejects(writeToFolder(root, [{ path: ['Show', 'cut.bin'], size: 10, stream: streamOf('short') }]), /ended early/, 'a stream short of its size throws');
  assert.equal(show.files.has('cut.bin'), false, 'and leaves no file cut short behind');
  await assert.rejects(writeToFolder(root, [{ path: ['Show', 'notes.txt'], size: 10, stream: streamOf('short') }]), /ended early/);
  assert.equal(String(show.files.get('notes.txt')), 'ok', 'one that was there stays as it was');
  // Names that come out the same: every file is kept, and only those that change get a number.
  const crowded = folder();
  const alike = [['a?.txt'], ['a_.txt'], ['a:.txt'], ['Read.me'], ['READ.ME'], ['sub', 'x'], ['sub'], ['s*b', 'x'], ['s_b', 'x']].map((path) => ({ path, size: 1 + path.join('/').length, stream: streamOf(`=${path.join('/')}`) }));
  const numbered = await writeToFolder(crowded, alike);
  const kept = (dir) => Object.fromEntries([...[...dir.files].map(([n, b]) => [n, String(b)]), ...[...dir.dirs].map(([n, d]) => [n, kept(d)])].sort());
  assert.deepEqual(kept(crowded), {
    'READ (2).ME': '=READ.ME', 'Read.me': '=Read.me', 'a_ (2).txt': '=a?.txt', 'a_ (3).txt': '=a:.txt', 'a_.txt': '=a_.txt',
    'sub (2)': '=sub', s_b: { 'x (2)': '=s*b/x', x: '=s_b/x' }, sub: { x: '=sub/x' },
  });
  assert.equal(numbered, 5, 'how many got a number');
  assert.equal((await existing(crowded, alike)).length, alike.length, 'and each is found again under its own');
  log('saving into a folder: safe names, no two the same, folders made, a short stream refused and nothing left cut short');
}

/* ---------- playing a file: its type, and the bytes a player asks for ---------- */
{
  assert.equal(mediaType('Film.MKV'), 'video/x-matroska');
  assert.equal(mediaType('a/b/song.flac'), 'audio/flac');
  for (const name of ['notes.txt', 'mp4', 'film.mp4.exe', 'x.constructor', '']) assert.equal(mediaType(name), '', name);

  const all = { start: 0, end: 99, partial: false };
  assert.deepEqual(byteRange('', 100), all);
  assert.deepEqual(byteRange('bytes=0-', 100), { start: 0, end: 99, partial: true });
  assert.deepEqual(byteRange('bytes=10-19', 100), { start: 10, end: 19, partial: true });
  assert.deepEqual(byteRange('bytes=90-500', 100), { start: 90, end: 99, partial: true }, 'cut at the end of the file');
  assert.deepEqual(byteRange('bytes=-30', 100), { start: 70, end: 99, partial: true }, 'the last bytes');
  assert.deepEqual(byteRange('bytes=-500', 100), { start: 0, end: 99, partial: true });
  assert.equal(byteRange('bytes=100-', 100), null, 'nothing there');
  for (const header of ['bytes=20-10', 'bytes=0-1,5-6', 'bytes=-', 'lines=1-2']) assert.deepEqual(byteRange(header, 100), all, `${header}: ignored`);
  log('playing: types by name, and one range of bytes at a time');
}

/* ---------- the cloud services' keys and TURN credentials: never in clear in the settings, sealed at rest ---------- */
{
  const settings = {
    trackers: ['wss://t'],
    cloud: { provider: 'torbox', apiKey: 'TORBOX-KEY', apiBase: '', viaProxy: false, accounts: { torbox: { apiKey: 'TORBOX-KEY', apiBase: '' }, putio: { apiKey: 'PUTIO-TOKEN', apiBase: 'https://p' } } },
  };
  const keys = keysOf(settings);
  assert.deepEqual(keys, { apiKey: 'TORBOX-KEY', accounts: { torbox: 'TORBOX-KEY', putio: 'PUTIO-TOKEN' }, turn: {} });
  assert.equal(hasKeys(keys), true);
  const clear = withoutKeys(settings);
  assert.equal(/TORBOX-KEY|PUTIO-TOKEN/.test(JSON.stringify(clear)), false, 'what is written in clear has no key');
  assert.equal(clear.cloud.accounts.putio.apiBase, 'https://p', 'and keeps everything else');
  assert.equal(hasKeys(keysOf(clear)), false);
  assert.deepEqual(withKeys(clear, keys), settings, 'the keys put back where they were');
  assert.equal(sameKeys(keys, { accounts: { putio: 'PUTIO-TOKEN', torbox: 'TORBOX-KEY' }, apiKey: 'TORBOX-KEY' }), true, 'in any order');
  assert.equal(sameKeys(keys, { apiKey: 'TORBOX-KEY', accounts: {} }), false);

  // TURN servers' credentials, by server: the order of the list may change, the username and urls stay.
  const turnServer = { urls: 'turn:turn.example:3478', username: 'me', credential: 'TURN-PASS' };
  const rtc = { ...settings, rtcConfig: { iceServers: [{ urls: 'stun:stun.example' }, turnServer] } };
  const rtcKeys = keysOf(rtc);
  assert.deepEqual(Object.values(rtcKeys.turn), ['TURN-PASS']);
  const rtcClear = withoutKeys(rtc);
  assert.equal(JSON.stringify(rtcClear).includes('TURN-PASS'), false, 'no TURN credential in what is written in clear');
  assert.deepEqual(rtcClear.rtcConfig.iceServers[1], { urls: 'turn:turn.example:3478', username: 'me' }, 'and the server otherwise as it was');
  assert.equal(wantsTurnCredential(rtcClear), true, 'a server whose credential is to be read back');
  assert.equal(wantsTurnCredential(rtc), false);
  assert.equal(wantsTurnCredential(settings), false, 'no TURN server, nothing to wait for');
  assert.deepEqual(withKeys(rtcClear, rtcKeys), rtc, 'the credential put back on its server');
  const reordered = { ...rtcClear, rtcConfig: { iceServers: [...rtcClear.rtcConfig.iceServers].reverse() } };
  assert.equal(withKeys(reordered, rtcKeys).rtcConfig.iceServers[0].credential, 'TURN-PASS', 'whatever its place in the list');
  assert.equal(sameKeys(rtcKeys, keys), false, 'a credential is a change of the keys');
  assert.equal(hasKeys({ turn: { x: 'y' } }), true);

  // The sealed store (llm-connect's sealedStore), on an IndexedDB of its own.
  globalThis.indexedDB = new IDBFactory();
  const rawRecords = (name, store) => new Promise((resolve) => {
    const r = indexedDB.open(name);
    r.onsuccess = () => {
      const all = r.result.transaction(store, 'readonly').objectStore(store).getAll();
      all.onsuccess = () => { resolve(all.result); r.result.close(); };
    };
  });
  const dbNames = async () => (await indexedDB.databases()).map((d) => d.name).sort();
  const box = openSecrets();
  assert.equal(await box.read(), null, 'nothing there yet');
  assert.equal(await box.write(rtcKeys), true, 'stored');
  assert.deepEqual(await box.read(), rtcKeys, 'read back');
  const raw = await rawRecords(SECRETS_DB, 'kv');
  const key = raw.find((v) => v instanceof Uint8Array && v.length === 33);
  assert.ok(key && key[0] === 3, 'a versioned PQBox data key');
  const sealed = raw.find((v) => v instanceof Uint8Array && v.length > 33);
  assert.ok(sealed && sealed[0] === 3 && Buffer.from(sealed.subarray(1,4)).toString() === 'PQB');
  assert.equal(/TORBOX-KEY|PUTIO-TOKEN|TURN-PASS/.test(Buffer.from(sealed).toString('latin1')), false, 'the keys only as ciphertext');
  // Another tab, another connection: the same key, the same keys.
  assert.deepEqual(await openSecrets().read(), rtcKeys);

  // Keys sealed by an earlier version's own code, in swarmdeck-keys: moved over, then that database dropped.
  globalThis.indexedDB = new IDBFactory();
  {
    const old = await new Promise((resolve, reject) => {
      const r = indexedDB.open('swarmdeck-keys', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('box');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const oldKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, oldKey, new TextEncoder().encode(JSON.stringify(keys)));
    await new Promise((resolve, reject) => {
      const tx = old.transaction('box', 'readwrite');
      tx.objectStore('box').put(oldKey, 'aes-gcm-key');
      tx.objectStore('box').put({ iv, data }, 'cloud');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    old.close();
  }
  assert.deepEqual(await openSecrets().read(), keys, 'the keys an earlier version sealed, read');
  for (let i = 0; i < 20 && (await dbNames()).includes('swarmdeck-keys'); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await dbNames(), [SECRETS_DB], 'moved into the sealed store, the old database dropped');
  assert.deepEqual(await openSecrets().read(), keys, 'and read from there next time');

  // A storage that refuses the write: it says so, and nothing is written anywhere.
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function () { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); };
  try {
    assert.equal(await openSecrets().write({ apiKey: 'NEW-KEY', accounts: {}, turn: {} }), false, 'a write the storage refused is not said to be stored');
  } finally {
    IDBObjectStore.prototype.put = put;
  }
  assert.deepEqual(await openSecrets().read(), keys, 'and the keys stored before are still there');
  // No storage at all: it says so.
  delete globalThis.indexedDB;
  await assert.rejects(openSecrets().read());
  assert.equal(await openSecrets().write(keys), false);
  log('cloud keys and TURN credentials: taken out of the settings, sealed with PQBox, moved from the old box');
}

/* ---------- reproducible PQBox bundle ---------- */
{
  const { execFileSync } = await import('node:child_process');
  execFileSync(process.execPath, ['scripts/vendor-secrets.mjs', '--check'], { cwd: new URL('..', import.meta.url) });
  log('vendor/llm-connect-sealed-store.js matches the locked packages');
}

console.log('\nAll .torrent workshop checks passed.');
