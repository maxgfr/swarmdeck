/* What a browser, a server or a service does wrong, and what the page makes of it: a storage that
 * fails to answer, a cache that never does, a deploy under an open app. No torrent moves here, so
 * these are quick; the transfers themselves are in e2e.mjs.
 *
 * Every check runs, and the names of the ones that failed are printed at the end.
 * BROWSER=webkit and CHROMIUM_PATH work as they do for e2e.mjs.
 */
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { startServer } from './serve.mjs';
import { makeTorrent } from './torrents.mjs';

const BROWSER = process.env.BROWSER === 'webkit' ? 'webkit' : 'chromium';
const WATCHDOG_MS = 4 * 60 * 1000;
setTimeout(() => {
  console.error(`WATCHDOG: these checks exceeded ${WATCHDOG_MS / 60000} minutes`);
  process.exit(2);
}, WATCHDOG_MS).unref();

/** What the static server answers instead of the file, by path: a function given (req, res). */
const answers = new Map();
const site = await startServer();
const [serveFile] = site.server.listeners('request');
site.server.removeAllListeners('request');
site.server.on('request', (req, res) => {
  const answer = answers.get(req.url.split('?')[0]);
  if (answer) answer(req, res);
  else serveFile(req, res);
});

const browser = await (BROWSER === 'webkit' ? webkit.launch() : chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  // Nothing here may reach another machine.
  args: ['--use-mock-keychain', '--password-store=basic', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
}));

/** No tracker answers at this address (it is the static server's), and there is no STUN server to ask. */
const QUIET = { trackers: [site.url.replace('http', 'ws')], trackerList: false, metadataSources: [], rtcConfig: { iceServers: [] } };

/** A page of the app with a browser of its own, ready; `prepare` runs first, on a page of the origin that is not the app. */
async function openApp({ context: options = {}, settings = QUIET, init, prepare } = {}) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  await page.goto(`${site.url}icon.svg`);
  await page.evaluate((s) => localStorage.setItem('swarmdeck:settings', JSON.stringify(s)), settings);
  const prepared = prepare ? await page.evaluate(prepare) : undefined;
  if (init) await page.addInitScript(init);
  await page.goto(site.url);
  await ready(page);
  return { context, page, prepared };
}

async function ready(page) {
  await page.waitForFunction(() => window.__swarmdeck?.client);
  await page.evaluate(() => window.__swarmdeck.started);
}

const failed = [];
async function check(name, run) {
  const contexts = [];
  const open = async (options) => {
    const opened = await openApp(options);
    contexts.push(opened.context);
    return opened;
  };
  try {
    await run(open);
    console.log('•', name);
  } catch (err) {
    failed.push(name);
    console.error(`✗ ${name}\n${err.stack || err}`);
  } finally {
    answers.clear();
    for (const context of contexts) await context.close().catch(() => {});
  }
}

/* ---------- storage ---------- */

const KEPT = '9999999999999999999999999999999999999999';

/** A database of torrents with one in it, paused: `name` is the database's. Runs in the page. */
const rememberOne = `async (name) => {
  await new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('torrents', { keyPath: 'infoHash' });
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction('torrents', 'readwrite');
      tx.objectStore('torrents').put({
        infoHash: '${KEPT}', source: { type: 'magnet', uri: 'magnet:?xt=urn:btih:${KEPT}&dn=remembered' },
        torrentFile: null, deselected: [], paused: true, cloud: null, reach: null, webSeeds: [], addedAt: 1,
      });
      tx.oncomplete = () => { req.result.close(); resolve(); };
    };
  });
}`;

/** One piece of that torrent on disk; false where a page cannot write to OPFS. Runs in the page. */
const storeOnePiece = `async () => {
  try {
    const home = await (await navigator.storage.getDirectory()).getDirectoryHandle('swarmdeck', { create: true });
    const dir = await home.getDirectoryHandle('remembered - 99999999', { create: true });
    const w = await (await dir.getFileHandle('0', { create: true })).createWritable();
    await w.write('piece 0');
    await w.close();
    return true;
  } catch {
    return false;
  }
}`;

const stores = (page) => page.evaluate(async () => {
  const home = await (await navigator.storage.getDirectory()).getDirectoryHandle('swarmdeck');
  const names = [];
  for await (const name of home.keys()) names.push(name);
  return names;
});

const names = (page) => page.evaluate(() => [...window.__swarmdeck.views.keys()].map((t) => t.name));

await check('a list of torrents that cannot be read deletes no download', async (open) => {
  const { page, prepared } = await open({
    prepare: `(async () => { await (${rememberOne})('swarmdeck'); return (${storeOnePiece})(); })()`,
    // The storage fails this once, the way a browser reports it: by the request's error event.
    init: () => {
      const real = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (name, ...rest) {
        if (name !== 'swarmdeck' || localStorage.getItem('test:storage-back')) return real.call(this, name, ...rest);
        const request = { error: new DOMException('Internal error opening backing store', 'UnknownError') };
        setTimeout(() => request.onerror?.(new Event('error')));
        return request;
      };
    },
  });
  if (!prepared) return; // no OPFS writes from a page in this browser build
  assert.deepEqual(await stores(page), ['remembered - 99999999'], 'its pieces are still there');
  assert.match(await page.textContent('#toasts'), /could not be read/, 'and the page says the list could not be read');
  await page.evaluate(() => localStorage.setItem('test:storage-back', '1'));
  await page.reload();
  await ready(page);
  assert.deepEqual(await names(page), ['remembered'], 'the torrent is back once the storage answers');
  assert.deepEqual(await stores(page), ['remembered - 99999999'], 'with its pieces');
});

await check('a directory of another page of the origin is never deleted, whatever it looks like', async (open) => {
  const { page, prepared } = await open({
    // Named and filled as a torrent's store is, at the root every page of the origin shares.
    prepare: `(async () => {
      try {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Other app - deadbeef', { create: true });
        const w = await (await dir.getFileHandle('0', { create: true })).createWritable();
        await w.write('theirs');
        await w.close();
        return true;
      } catch {
        return false;
      }
    })()`,
  });
  if (!prepared) return; // no OPFS writes from a page in this browser build
  const theirs = () => page.evaluate(async () => (await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle('Other app - deadbeef')).getFileHandle('0')).getFile()).text());
  assert.equal(await theirs(), 'theirs', 'after a start with an empty list');
  await page.click('#settings-btn');
  await page.waitForFunction(() => document.querySelector('#storage-info').textContent.includes('"Other app - deadbeef"'), null, { timeout: 15000 });
  await page.click('#mode-expert');
  page.once('dialog', (d) => d.accept());
  await page.click('#clear-storage-btn');
  await page.waitForFunction(() => /data deleted/.test(document.querySelector('#toasts').textContent), null, { timeout: 15000 });
  assert.equal(await theirs(), 'theirs', 'after Delete all');
});

await check('a list of Phone Torrent that cannot be read deletes nothing', async (open) => {
  const { page, prepared } = await open({
    prepare: `(async () => { await (${rememberOne})('phone-torrent'); return (${storeOnePiece})(); })()`,
    init: () => {
      const real = IDBObjectStore.prototype.getAll;
      IDBObjectStore.prototype.getAll = function (...args) {
        if (this.transaction.db.name !== 'phone-torrent' || localStorage.getItem('test:storage-back')) return real.apply(this, args);
        const request = { error: new DOMException('Internal error', 'UnknownError') };
        setTimeout(() => request.onerror?.(new Event('error')));
        return request;
      };
    },
  });
  if (prepared) assert.deepEqual(await stores(page), ['remembered - 99999999'], 'its pieces are still there');
  assert.match(await page.textContent('#toasts'), prepared ? /could not be read/ : /^/, 'and the page says the list could not be read');
  await page.evaluate(() => localStorage.setItem('test:storage-back', '1'));
  await page.reload();
  await ready(page);
  assert.deepEqual(await names(page), ['remembered'], 'the torrent comes along once the storage answers');
  if (prepared) assert.deepEqual(await stores(page), ['remembered - 99999999'], 'with its pieces');
});

await check('the list of Phone Torrent stays until it has been copied', async (open) => {
  const { page } = await open({
    prepare: `(${rememberOne})('phone-torrent')`,
    init: () => {
      const real = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === 'torrents' && !localStorage.getItem('test:storage-back')) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        return real.apply(this, args);
      };
    },
  });
  await page.evaluate(() => localStorage.setItem('test:storage-back', '1'));
  await page.reload();
  await ready(page);
  assert.deepEqual(await names(page), ['remembered'], 'copied at the next start');
});

await check('Delete all while the app starts leaves no torrent to come back', async (open) => {
  const { page } = await open({ prepare: `(${rememberOne})('swarmdeck')` });
  // The list of torrents is read, and the rest of the start waits: a worker slow to come.
  await page.addInitScript(() => {
    if (!navigator.serviceWorker) return;
    const real = navigator.serviceWorker.register;
    const wait = new Promise((resolve) => { window.goOn = resolve; });
    navigator.serviceWorker.register = async function (...args) {
      await wait;
      return real.apply(this, args);
    };
  });
  await page.reload();
  await page.waitForFunction(() => window.__swarmdeck?.client);
  await page.waitForTimeout(1000);
  await page.click('#settings-btn');
  page.once('dialog', (d) => d.accept());
  await page.click('#clear-storage-btn');
  await page.waitForFunction(() => /data deleted/.test(document.querySelector('#toasts').textContent), null, { timeout: 15000 });
  await page.evaluate(() => { window.goOn(); return window.__swarmdeck.started; });
  assert.deepEqual(await names(page), []);
  await page.reload();
  await page.waitForFunction(() => window.__swarmdeck?.client);
  await page.evaluate(() => { window.goOn(); return window.__swarmdeck.started; });
  assert.deepEqual(await names(page), [], 'nor at the next start');
});

await check('Delete all does not say it is done when the list of torrents is still there', async (open) => {
  const { page } = await open({
    prepare: `(${rememberOne})('swarmdeck')`,
    init: () => {
      const real = IDBObjectStore.prototype.clear;
      IDBObjectStore.prototype.clear = function (...args) {
        if (this.name === 'torrents' && !localStorage.getItem('test:storage-back')) throw new DOMException('Internal error', 'UnknownError');
        return real.apply(this, args);
      };
    },
  });
  const deleteAll = async () => {
    await page.evaluate(() => { document.querySelector('#toasts').textContent = ''; });
    page.once('dialog', (d) => d.accept());
    await page.click('#clear-storage-btn');
    await page.waitForFunction(() => /delete/i.test(document.querySelector('#toasts').textContent), null, { timeout: 15000 });
    return page.textContent('#toasts');
  };
  assert.deepEqual(await names(page), ['remembered']);
  await page.click('#settings-btn');
  const said = await deleteAll();
  assert.match(said, /Could not delete everything.*the list of torrents/);
  assert.doesNotMatch(said, /data deleted/);
  await page.evaluate(() => localStorage.setItem('test:storage-back', '1'));
  assert.match(await deleteAll(), /All stored torrent data deleted/);
  await page.reload();
  await ready(page);
  assert.deepEqual(await names(page), [], 'and then nothing comes back');
});

/* ---------- what a service answers ---------- */

await check('a cloud service cannot put a script in a link', async (open) => {
  const json = (body) => (req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'success', data: body }));
  const magnet = { id: 1, filename: 'release', size: 20, statusCode: 4, status: 'Ready' };
  answers.set('/v4/user', json({ user: { username: 'someone' } }));
  answers.set('/v4.1/magnet/status', json({ magnets: [magnet] }));
  answers.set('/v4/magnet/files', json({ magnets: [{ id: 1, files: [{ n: 'good.mp4', s: 10, l: 'good' }, { n: 'bad.mp4', s: 10, l: 'bad' }] }] }));
  answers.set('/v4/link/unlock', (req, res) => {
    const link = new URL(req.url, site.url).searchParams.get('link') === 'good' ? 'https://files.example/good.mp4' : 'javascript:document.title="taken"';
    json({ link })(req, res);
  });
  const { page } = await open();
  const links = await page.evaluate(async (base) => {
    const { alldebrid, realdebrid } = window.__swarmdeck.CLOUD_PROVIDERS;
    const ctx = { base, key: 'k', json: async (url) => (await fetch(url)).json() };
    const { files } = await alldebrid.status(ctx, 1);
    const stored = { url: 'javascript:1' };
    return {
      files: files.map((f) => ({ name: f.name, href: alldebrid.fileLink(ctx, 1, f), error: f.error })),
      stored: [alldebrid.fileLink(ctx, 1, stored), realdebrid.fileLink(ctx, 1, stored)],
    };
  }, site.url.replace(/\/$/, ''));
  assert.deepEqual(links.files, [
    { name: 'good.mp4', href: 'https://files.example/good.mp4', error: undefined },
    { name: 'bad.mp4', href: '', error: 'the service gave an address that is not a web link' },
  ]);
  assert.deepEqual(links.stored, ['', ''], 'nor from what an earlier version stored');
});

await check('a file the service gave no link for is listed, and asked for again', async (open) => {
  const json = (body) => (req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'success', data: body }));
  answers.set('/v4.1/magnet/status', json({ magnets: [{ id: 1, filename: 'release', size: 20, statusCode: 4, status: 'Ready' }] }));
  answers.set('/v4/magnet/files', json({ magnets: [{ id: 1, files: [{ n: 'one.mp4', s: 10, l: 'one' }, { n: 'two.mp4', s: 10, l: 'two' }] }] }));
  let given = ['one'];
  answers.set('/v4/link/unlock', (req, res) => {
    const link = new URL(req.url, site.url).searchParams.get('link');
    json(given.includes(link) ? { link: `https://files.example/${link}.mp4` } : { link: '' })(req, res);
  });
  const { page } = await open();
  const look = () => page.evaluate(async (base) => {
    const { alldebrid } = window.__swarmdeck.CLOUD_PROVIDERS;
    const ctx = { base, key: 'k', json: async (url) => (await fetch(url)).json() };
    return alldebrid.status(ctx, 1).then(({ files }) => files.map((f) => [f.name, f.url, f.error]), (err) => ({ message: err.message, again: err.transient }));
  }, site.url.replace(/\/$/, ''));
  assert.deepEqual(await look(), [
    ['one.mp4', 'https://files.example/one.mp4', undefined],
    ['two.mp4', '', 'the service gave no link for it'],
  ]);
  given = ['one', 'two'];
  assert.deepEqual((await look()).map((f) => f[1]), ['https://files.example/one.mp4', 'https://files.example/two.mp4'], 'the next look finds it');
  given = [];
  await page.evaluate(() => window.__swarmdeck.CLOUD_PROVIDERS.alldebrid.links.clear());
  assert.deepEqual(await look(), { message: 'the service gave no link for it', again: true }, 'and none at all does not end the card');
});

await check('a maintenance page is not taken for a key accepted, nor for an empty account', async (open) => {
  let body = '<html><body><h1>Down for maintenance</h1></body></html>';
  answers.set('/v1/api/user/me', (req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(body));
  answers.set('/v1/api/torrents/mylist', (req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(body));
  const { page } = await open();
  await page.click('#settings-btn');
  await page.selectOption('#cloud-provider', 'torbox');
  await page.fill('#cloud-key', 'a-key-of-nobody');
  await page.evaluate((url) => { document.querySelector('#cloud-base').value = url; }, site.url.replace(/\/$/, ''));
  const test = async () => {
    await page.click('#cloud-test-btn');
    await page.waitForFunction(() => !document.querySelector('#cloud-test-btn').disabled, null, { timeout: 15000 });
    return page.textContent('#cloud-info');
  };
  assert.match(await test(), /^Could not check the key: .*something else than its API/);
  const listed = await page.evaluate((base) => {
    const { cloudCtx, CLOUD_PROVIDERS } = window.__swarmdeck;
    const ctx = cloudCtx({ provider: 'torbox', base, key: 'k' });
    return CLOUD_PROVIDERS.torbox.list(ctx).then((rows) => rows.length, (err) => ({ again: err.transient }));
  }, site.url.replace(/\/$/, ''));
  assert.deepEqual(listed, { again: true }, 'the library is asked for again, not shown empty');
  body = '{"success":true,"data":null}';
  assert.match(await test(), /^Could not check the key: .*did not say whose key/, 'nor an answer that names no account');
  body = '{"success":true,"data":{"email":"someone@example.com"}}';
  assert.match(await test(), /^Key accepted \(someone@example\.com\)/);
});

await check('a metadata cache that never answers leaves the turn to the next one', async (open) => {
  const { buf, infoHash } = makeTorrent(Buffer.from('some bytes'), { name: 'found.bin' });
  answers.set('/silent', () => {});
  answers.set('/cache', (req, res) => res.writeHead(200).end(buf));
  const { page } = await open({
    settings: { ...QUIET, metadataSources: [`${site.url}silent?{infohash}`, `${site.url}cache?{infohash}`] },
    // The wait is shortened here; without one there is nothing to shorten.
    init: () => { const real = AbortSignal.timeout.bind(AbortSignal); AbortSignal.timeout = (ms) => real(Math.min(ms, 300)); },
  });
  const found = await page.evaluate((hash) => {
    const attempts = [];
    return Promise.race([
      window.__swarmdeck.fetchMetadataFallback(hash, (url, err) => attempts.push(err ? err.message : 'ok')).then((bytes) => ({ size: bytes?.length, attempts })),
      new Promise((resolve) => setTimeout(() => resolve({ waited: true, attempts }), 5000)),
    ]);
  }, infoHash);
  assert.deepEqual(found, { size: buf.length, attempts: ['no answer in time', 'ok'] });
});

await check('a remote file whose name has a bare % can be shared', async (open) => {
  answers.set('/100%.bin', (req, res) => res.writeHead(200).end('a hundred per cent'));
  const { page } = await open();
  await page.click('#tab-btn-seed');
  await page.fill('#seed-url-input', `${site.url}100%.bin`);
  await page.press('#seed-url-input', 'Enter');
  // The card is there first, without a name, while the file is being read.
  await page.waitForFunction(() => [...window.__swarmdeck.views.keys()].some((t) => t.name) || document.querySelector('#toasts .error'), null, { timeout: 15000 });
  assert.deepEqual(await names(page), ['100%.bin']);
});

/* ---------- the first visit ---------- */

await check('the code that seals keys is only fetched for someone who has one', async (open) => {
  // Without the service worker, which keeps every file for later: what the page itself asks for.
  const { context, page } = await open({ context: { serviceWorkers: 'block' } });
  const asked = [];
  context.on('request', (request) => asked.push(new URL(request.url()).pathname));
  const sealing = '/vendor/llm-connect-sealed-store.js';
  await page.reload();
  await ready(page);
  assert.ok(asked.includes('/app.js'), 'the requests are seen');
  assert.equal(asked.includes(sealing), false, 'not fetched when there is no key');

  await page.click('#settings-btn');
  await page.selectOption('#cloud-provider', 'torbox');
  await page.fill('#cloud-key', 'a-key-of-nobody');
  await page.click('#settings-dialog button[value="save"]');
  await page.waitForFunction(() => localStorage.getItem('swarmdeck:keys-written'), null, { timeout: 15000 });
  assert.ok(asked.includes(sealing), 'fetched to seal one');
  await page.reload();
  await ready(page);
  await page.click('#settings-btn');
  assert.equal(await page.inputValue('#cloud-key'), 'a-key-of-nobody', 'and to read it at the next visit');
});

/* ---------- sharing ---------- */

await check('a private torrent without a tracker of its own is not announced to the public ones', async (open) => {
  const { page } = await open({ settings: { ...QUIET, createOptions: { private: true } } });
  await page.click('#tab-btn-seed');
  await page.setInputFiles('#seed-file-input', [{ name: 'secret.txt', mimeType: 'text/plain', buffer: Buffer.from('secret') }]);
  await page.waitForFunction(() => document.querySelector('.torrent') || /none is written/.test(document.querySelector('#toasts').textContent), null, { timeout: 15000 });
  assert.match(await page.textContent('#toasts'), /private torrent is announced to its own trackers only/);
  assert.equal(await page.evaluate(() => window.__swarmdeck.client.torrents.length), 0, 'nothing is shared');
});

/* ---------- playing ---------- */

await check('a file plays while it downloads, and a seek reads from there', async (open) => {
  // Eight seconds of a quiet tone, and a slow web seed: a third of a second for each of its 32 pieces.
  const rate = 32000;
  const samples = Buffer.alloc(rate * 8 * 2);
  for (let i = 0; i < samples.length / 2; i++) samples.writeInt16LE(Math.round(500 * Math.sin(i / 12)), i * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + samples.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  [1, 1].forEach((v, i) => head.writeUInt16LE(v, 20 + i * 2));
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  [2, 16].forEach((v, i) => head.writeUInt16LE(v, 32 + i * 2));
  head.write('data', 36);
  head.writeUInt32LE(samples.length, 40);
  const body = Buffer.concat([head, samples]);
  answers.set('/tone.wav', async (req, res) => {
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '') || [];
    if (from === undefined) return res.writeHead(200, { 'Content-Length': body.length }).end(req.method === 'HEAD' ? undefined : body);
    const end = Math.min(Number(to), body.length - 1);
    await new Promise((r) => setTimeout(r, 300));
    return res.writeHead(206, { 'Content-Range': `bytes ${from}-${end}/${body.length}`, 'Content-Length': end - from + 1 }).end(body.subarray(Number(from), end + 1));
  });
  const { page } = await open();
  if (!(await page.evaluate(() => Boolean(navigator.serviceWorker?.controller)))) return; // no worker in this browser build
  const { buf } = makeTorrent(body, { name: 'tone.wav', urlList: [`${site.url}tone.wav`] });
  await page.setInputFiles('#torrent-file-input', { name: 'tone.torrent', mimeType: 'application/x-bittorrent', buffer: buf });
  const play = page.getByRole('button', { name: 'Play tone.wav' });
  await play.click();
  const past = (seconds) => page.waitForFunction((t) => {
    const audio = document.querySelector('.file-player audio');
    if (audio?.paused) audio.play().catch(() => {});
    return audio?.currentTime > t;
  }, seconds, { timeout: 30000 });
  await past(0.1);
  assert.equal(await page.evaluate(() => [...window.__swarmdeck.views.keys()][0].files[0].done), false, 'before all of it is here');
  assert.equal(Math.round(await page.evaluate(() => document.querySelector('.file-player audio').duration)), 8);
  await page.evaluate(() => { document.querySelector('.file-player audio').currentTime = 5; });
  await past(5.2);
  assert.equal(await play.isVisible(), false, 'the player took the place of the button');
});

await check('a page the worker does not serve offers no Play button', async (open) => {
  const { page } = await open();
  if (!(await page.evaluate(() => Boolean(navigator.serviceWorker?.controller)))) return; // no worker in this browser build
  // What a hard reload (Shift+Reload) leaves: the worker is active, and this page goes past it.
  await page.evaluate(() => Object.defineProperty(navigator.serviceWorker, 'controller', { value: null, configurable: true }));
  const { buf } = makeTorrent(Buffer.alloc(40000, 1), { name: 'clip.mp4', urlList: [`${site.url}none.mp4`] });
  await page.setInputFiles('#torrent-file-input', { name: 'clip.torrent', mimeType: 'application/x-bittorrent', buffer: buf });
  await page.getByRole('button', { name: 'Save clip.mp4' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Play clip.mp4' }).count(), 0);
});

await check('a range of a played file given up does not end the keep-alive of the others', async (open) => {
  const { page } = await open({
    init: () => {
      // The keep-alive is the only timer of saver.js that comes back every ten seconds.
      window.beating = new Set();
      const { setInterval: every, clearInterval: stop } = window;
      window.setInterval = (fn, ms, ...rest) => {
        const id = every(fn, ms, ...rest);
        if (ms === 10000 && String(fn).includes('keepalive')) window.beating.add(id);
        return id;
      };
      window.clearInterval = (id) => { window.beating.delete(id); stop(id); };
    },
  });
  if (!(await page.evaluate(() => window.__swarmdeck.saver.canPlay()))) return; // no worker in this browser build
  const beats = await page.evaluate(async () => {
    const settled = () => new Promise((resolve) => setTimeout(resolve, 100));
    const seen = [];
    // As sw.js asks for a range, of a file whose bytes have not come yet.
    window.__swarmdeck.saver.playUrl({ id: 'waiting', name: 'a.mp4', type: 'video/mp4', size: 100, stream: () => new ReadableStream({}) });
    const ask = async (range, pull = true) => {
      const { port1, port2 } = new MessageChannel();
      port1.start();
      navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'swarmdeck:request', id: 'waiting', range }, ports: [port2] }));
      if (pull) port1.postMessage('pull');
      await settled();
      return port1;
    };
    const first = await ask('bytes=0-');
    const second = await ask('bytes=50-');
    seen.push(window.beating.size);
    first.postMessage('cancel');
    await settled();
    seen.push(window.beating.size);
    second.postMessage('cancel');
    await settled();
    seen.push(window.beating.size);
    await ask('bytes=500-', false); // past the end: the worker answers 416, and asks for nothing
    seen.push(window.beating.size);
    return seen;
  });
  assert.deepEqual(beats, [1, 1, 0, 0]);
});

await check('public trackers are not offered to a batch with a private torrent in it', async (open) => {
  const { page } = await open();
  const batch = (files) => page.evaluate((list) => window.__swarmdeck.editor.openBatch(list.map((bytes) => ({ name: 'x.torrent', bytes: new Uint8Array(bytes) }))), files.map((f) => [...f.buf]));
  const set = (field, value) => page.selectOption(`.ed-op[data-field="${field}"]`, value);
  const offered = async () => {
    await page.evaluate(() => window.__swarmdeck.editor.update());
    return page.isEnabled('#ed-add-public');
  };
  const [one, two] = ['one', 'two'].map((name) => makeTorrent(Buffer.alloc(40000, 1), { name }));
  const closed = makeTorrent(Buffer.alloc(40000, 2), { name: 'closed', private: true });
  await batch([one, closed]);
  await set('trackers', 'add');
  assert.equal(await offered(), false, 'one of them stays private');
  await page.evaluate(() => { document.querySelector('.ed-op[data-field="private"]').closest('details').open = true; });
  await set('private', 'clear');
  assert.equal(await offered(), true, 'none is private any more');
  await set('private', 'keep');
  assert.equal(await offered(), false);
  await batch([one, two]);
  await set('trackers', 'add');
  assert.equal(await offered(), true, 'none is private');
});

/* ---------- settings ---------- */

await check('settings that could not be stored are not said to be saved', async (open) => {
  const { page } = await open({
    init: () => {
      const real = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if ((window.fullFor || []).includes(key)) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        return real.call(this, key, value);
      };
    },
  });
  /** What the app says once Save is pressed, `change` made and those keys refused. */
  const save = async (fullFor, change = '() => {}') => {
    await page.evaluate((keys) => { window.fullFor = keys; document.querySelector('#toasts').textContent = ''; }, fullFor);
    await page.click('#settings-btn');
    await page.evaluate(`(${change})()`);
    await page.click('#settings-dialog button[value="save"]');
    await page.waitForSelector('#toasts .toast');
    await page.waitForTimeout(300); // anything said after it
    return page.$$eval('#toasts .toast', (els) => els.map((el) => el.textContent));
  };
  const debug = "() => { document.querySelector('#debug-toggle').checked = true; }";
  const lost = ['Settings not saved: storage for this site is full or unavailable. They apply until this page reloads.'];
  assert.deepEqual(await save(['swarmdeck:settings']), lost);
  assert.deepEqual(await save(['swarmdeck:settings'], debug), lost, 'said again the next time, and no reload that would lose them');
  assert.deepEqual(await save(['debug'], debug), ['Settings saved, except debug logging: storage for this site is full or unavailable.']);
  assert.deepEqual(await save([]), ['Settings saved. Trackers apply to torrents added from now on.']);
});

/* ---------- fields and names ---------- */

await check('no field zooms the page in on an iPhone, and what has no text has a name', async (open) => {
  const { page } = await open();
  await page.click('#tab-btn-seed');
  // Several files are asked a name; left alone, Playwright cancels, and a cancelled name shares nothing.
  page.once('dialog', (d) => d.accept('Two files'));
  await page.setInputFiles('#seed-file-input', [{ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') }, { name: 'b.txt', mimeType: 'text/plain', buffer: Buffer.from('b') }]);
  await page.waitForSelector('.torrent .file');
  const seen = await page.evaluate(() => {
    // The rules only an iPhone applies, applied here in the same order.
    const sheet = [...document.styleSheets].find((s) => s.href?.endsWith('/styles.css'));
    const copy = document.createElement('style');
    copy.textContent = [...sheet.cssRules].flatMap((r) => (r.conditionText?.includes('-webkit-touch-callout') ? [...r.cssRules] : [r])).map((r) => r.cssText).join('\n');
    document.head.append(copy);
    sheet.disabled = true;
    const typed = 'select, textarea, input:not([type="checkbox"], [type="radio"], [type="file"], [type="range"], [type="color"], [type="hidden"])';
    const named = (el) => el?.getAttribute('aria-label') || document.getElementById(el?.getAttribute('aria-labelledby'))?.textContent;
    return {
      small: [...document.querySelectorAll(typed)].filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16).map((el) => el.id || el.outerHTML.slice(0, 80)),
      unnamed: [...document.querySelectorAll('dialog, [role="progressbar"]')].filter((el) => !named(el)).map((el) => el.id || el.className),
      saves: [...document.querySelectorAll('.torrent .file .save-btn')].map(named),
    };
  });
  assert.deepEqual(seen, { small: [], unnamed: [], saves: ['Save a.txt', 'Save b.txt'] });
});

await check('the buttons of the cloud library say which file they are for', async (open) => {
  const json = (data) => (req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: true, data }));
  answers.set('/v1/api/user/me', json({ email: 'someone@example.com' }));
  answers.set('/v1/api/queued/getqueued', json([]));
  answers.set('/v1/api/torrents/mylist', json([{ id: 1, name: 'release', size: 20, download_present: true, files: [{ id: 0, short_name: 'one.mp4', size: 10 }, { id: 1, short_name: 'two.mp4', size: 10 }] }]));
  const { page } = await open({ settings: { ...QUIET, cloud: { provider: 'torbox', apiKey: 'k', apiBase: site.url.replace(/\/$/, '') } } });
  await page.evaluate(() => window.__swarmdeck.refreshCloudLibrary());
  await page.evaluate(() => document.querySelector('.cloud-item-files-btn').click());
  await page.waitForSelector('.cloud-file', { state: 'attached' });
  const named = await page.$$eval('.cloud-item button:not(.cloud-link-copy), .cloud-item a, .cloud-item input', (els) => els.map((el) => el.getAttribute('aria-label')));
  assert.deepEqual(named, [
    'Files release', 'Delete release',
    'Play one.mp4', 'Save one.mp4', 'Link one.mp4', 'Link to one.mp4',
    'Play two.mp4', 'Save two.mp4', 'Link two.mp4', 'Link to two.mp4',
  ]);
});

/* ---------- a deploy ---------- */

await check('a file changed by a deploy is not taken from the HTTP cache', async (open) => {
  let deploy = 'one';
  // As GitHub Pages serves it: kept ten minutes, with an ETag to ask again by.
  answers.set('/styles.css', (req, res) => {
    const etag = `"${deploy}"`;
    if (req.headers['if-none-match'] === etag) res.writeHead(304, { ETag: etag, 'Cache-Control': 'max-age=600' }).end();
    else res.writeHead(200, { 'Content-Type': 'text/css', ETag: etag, 'Cache-Control': 'max-age=600' }).end(`/* deploy ${deploy} */`);
  });
  const { page } = await open();
  await page.evaluate(() => navigator.serviceWorker?.ready);
  await page.reload();
  await ready(page);
  if (!(await page.evaluate(() => Boolean(navigator.serviceWorker?.controller)))) return; // no worker in this browser build
  const css = () => page.evaluate(async () => (await fetch('./styles.css')).text());
  assert.equal(await css(), '/* deploy one */');
  deploy = 'two';
  assert.equal(await css(), '/* deploy two */', 'the new file, not the one the browser may keep');
});

/* ---------- the end ---------- */

await browser.close();
site.server.closeAllConnections();
site.server.close();
if (failed.length) {
  console.error(`\n${failed.length} of these checks failed (${BROWSER}):\n${failed.map((n) => `  - ${n}`).join('\n')}`);
  process.exit(1);
}
console.log(`\nAll of these checks passed (${BROWSER}).`);
process.exit(0);
