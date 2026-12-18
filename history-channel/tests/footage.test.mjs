// Tests for tools/footage.mjs with a fake fetch (no network): the rights filter and collision-free file names.
//   node --test tests/footage.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {archiveSearch, commonsSearch, downloadImage, govEvidence, remoteMedia, safeName, search, setTiming, videoSource} from '../tools/footage.mjs';

// No real waiting in these tests; each test starts with an empty search cache.
test.beforeEach(() => setTiming({gap: 0, sleep: async () => {}, waits: [30e3, 60e3, 90e3, 120e3]}));

function fakeFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const body = routes.find(([host]) => String(url).includes(host))?.[1];
    if (!body) return {ok: false, status: 404, json: async () => ({})};
    return {ok: true, status: 200, json: async () => body};
  };
  return calls;
}
const page = (title, license, {width = 1920, mediatype = 'BITMAP', size = 5e6} = {}) => ({
  title,
  imageinfo: [{url: `https://upload.example/${title}`, thumburl: `https://thumb.example/${title}`, descriptionurl: `https://commons.example/${title}`, width, mediatype, size, duration: 42,
    extmetadata: {LicenseShortName: {value: license}, ObjectName: {value: title.replace('File:', '')}, ImageDescription: {value: '<b>A</b> photo'}}}],
});

test('Commons: only public domain / PD-* / CC0 / no restrictions pass; small pictures and the wrong media type are dropped', async () => {
  fakeFetch([['commons.wikimedia.org', {query: {pages: {
    1: page('File:Free.jpg', 'Public domain'),
    2: page('File:PdUs.jpg', 'PD-US'),
    3: page('File:Cc0.jpg', 'CC0'),
    4: page('File:NoRestr.jpg', 'No restrictions'),
    5: page('File:BySa.jpg', 'CC BY-SA 4.0'),
    6: page('File:By.jpg', 'CC BY 2.0'),
    7: page('File:Tiny.jpg', 'Public domain', {width: 400}),
    8: page('File:Film.webm', 'Public domain', {mediatype: 'VIDEO'}),
    9: page('File:Fair.jpg', 'Fair use'),
    10: page('File:Pdf.jpg', 'PDF'), // "pd" must be a whole word or "pd-"
    11: page('File:Huge.webm', 'Public domain', {mediatype: 'VIDEO', size: 3e9}),
    12: page('File:Unknown.webm', 'Public domain', {mediatype: 'VIDEO', size: 0}),
  }}}]]);
  const images = await commonsSearch('titanic', 'image');
  assert.deepEqual(images.map((i) => i.id).sort(), ['commons:File:Cc0.jpg', 'commons:File:Free.jpg', 'commons:File:NoRestr.jpg', 'commons:File:PdUs.jpg']);
  const free = images.find((i) => i.id === 'commons:File:Free.jpg');
  assert.equal(free.image, 'https://thumb.example/File:Free.jpg');
  assert.equal(free.source, 'Wikimedia Commons');
  assert.equal(free.pageUrl, 'https://commons.example/File:Free.jpg');
  assert.equal(free.credit, 'Free.jpg, Wikimedia Commons, Public domain');
  assert.equal(free.about, 'A photo');
  const videos = await commonsSearch('titanic', 'video');
  assert.deepEqual(videos.map((v) => [v.id, v.kind, v.duration]), [['commons:File:Film.webm', 'clip', 42]]);
});

test('Internet Archive: only US government collections are searched; donated commercial newsreels are dropped', async () => {
  const calls = fakeFetch([['archive.org/advancedsearch', {response: {docs: [
    {identifier: '428-npc-1', title: 'Submarine Life 1943', description: 'Navy training film'},
    {identifier: 'gov.dod.dimoc.7', title: 'Sea trials', licenseurl: 'http://creativecommons.org/publicdomain/zero/1.0/'},
    {identifier: 'gov.dod.dimoc.8', title: 'No mark'},
    {identifier: 'gov.archives.arc.9', title: 'Batch marked', licenseurl: 'http://creativecommons.org/publicdomain/zero/1.0/'},
    {identifier: '200-gift-3', title: 'Gift collection film'},
    {identifier: 'some-film', title: 'In the collection, no evidence'},
    {identifier: 'cbs-news-77', title: 'Evening news'},
    {identifier: 'newsreel-9', title: 'Weekly news', creator: 'Movietone News'},
    {identifier: 'newsreel-10', title: 'Pathé Gazette 1931'},
    {identifier: 'mt-mtt-737a', title: 'War Coverage, England Number 2', creator: 'National Archives'},
    {identifier: '111-film-2', title: 'Outtakes', description: 'From The March of Time series'},
  ]}}]]);
  const items = await archiveSearch('submarine');
  assert.deepEqual(items.map((i) => i.id), ['ia:gov.dod.dimoc.7']);
  assert.equal(items[0].rightsEvidence, 'US government film (DOD), marked public domain');
  assert.equal(items[0].license, 'Public domain (US government work)');
  assert.equal(items[0].pageUrl, 'https://archive.org/details/gov.dod.dimoc.7');
  assert.match(decodeURIComponent(calls[0]), /collection:\(FedFlix OR usnationalarchives\)/);
});

test('search: symbols stripped, empty words search nothing, a failing source does not lose the other', async () => {
  const calls = fakeFetch([['commons.wikimedia.org', {query: {pages: {1: page('File:Film.webm', 'Public domain', {mediatype: 'VIDEO'})}}}]]);
  assert.deepEqual(await search('  !!  '), []);
  assert.equal(calls.length, 0);
  const vids = await search('Titanic (1912)', 'video'); // archive.org gets a 404 from the fake: Commons still answers
  assert.deepEqual(vids.map((v) => v.id), ['commons:File:Film.webm']);
  assert.ok(calls.some((c) => c.includes('Titanic%201912') || c.includes('Titanic+1912') || decodeURIComponent(c).includes('Titanic 1912')));
});

test('safeName: ids that differ only in spaces, underscores or source never share a file name', () => {
  const names = ['commons:File:A B.jpg', 'commons:File:A_B.jpg', 'ia:A_B', 'commons:File:A B.png'].map(safeName);
  assert.equal(new Set(names).size, 4);
  for (const n of names) assert.match(n, /^[\w-]+-[0-9a-f]{10}$/);
  assert.equal(safeName('commons:File:A B.jpg'), safeName('commons:File:A B.jpg'));
});

test('videoSource: a film whose full record mentions copyright, restrictions or a commercial source is never used', async () => {
  for (const md of [{rights: 'Copyright Hearst'}, {description: 'Use restricted; contact the donor'}, {contributor: 'Fox Movietone News'}, {notes: 'Courtesy of a private collection'}, {'access-restricted-note': 'Restricted'}, {someOtherField: 'All rights reserved'}]) {
    fakeFetch([['archive.org/metadata', {metadata: {title: 'Film', licenseurl: 'http://creativecommons.org/publicdomain/zero/1.0/', ...md}, files: [{name: 'film.mp4', format: 'h.264', size: '1000'}]}]]);
    await assert.rejects(videoSource({id: 'ia:gov.dod.dimoc.1', iaId: 'gov.dod.dimoc.1'}), /rights limits or a commercial source/);
  }
});

test('videoSource: Internet Archive files of unknown size or over 2 GB are not used', async () => {
  fakeFetch([['archive.org/metadata', {metadata: {title: 'Navy film', licenseurl: 'http://creativecommons.org/publicdomain/zero/1.0/'}, files: [{name: 'a.mp4', format: 'h.264'}, {name: 'b.mp4', format: 'h.264', size: '3000000000'}]}]]);
  await assert.rejects(videoSource({id: 'ia:gov.dod.dimoc.1', iaId: 'gov.dod.dimoc.1'}), /no mp4 under 2 GB/);
  fakeFetch([['archive.org/metadata', {metadata: {title: 'Film'}, files: [{name: 'a.mp4', format: 'h.264', size: '1000'}]}]]);
  await assert.rejects(videoSource({id: 'ia:some-film', iaId: 'some-film'}), /no evidence it is a US government film/);
});

test('govEvidence: only a named federal agency own release with a public-domain mark; record groups and batch marks are not enough', () => {
  assert.equal(govEvidence('428-npc-2702'), null);
  assert.equal(govEvidence('428-npc-2702', 'http://creativecommons.org/publicdomain/zero/1.0/'), null);
  assert.equal(govEvidence('200-abc-1'), null);
  assert.equal(govEvidence('un-un-v36-r31'), null);
  assert.equal(govEvidence('mt-mtt-737a'), null);
  assert.equal(govEvidence('fc-fc-222'), null);
  assert.match(govEvidence('gov.dod.dimoc.25027', 'http://creativecommons.org/publicdomain/zero/1.0/'), /DOD/);
  assert.equal(govEvidence('gov.dod.dimoc.25027'), null);
  assert.equal(govEvidence('gov.archives.arc.38923', 'http://creativecommons.org/publicdomain/zero/1.0/'), null);
});

test('downloadImage: an oversized or endless response stops at 40 MB and leaves no file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-'));
  const out = path.join(dir, 'a.jpg');
  globalThis.fetch = async () => ({ok: true, status: 200, headers: new Headers({'content-length': String(50e6)}), body: []});
  await assert.rejects(downloadImage({id: 'x', image: 'https://x/a.jpg'}, out), /over 40 MB/);
  let sent = 0;
  async function* endless() {
    for (;;) {
      sent += 1e6;
      yield new Uint8Array(1e6);
    }
  }
  globalThis.fetch = async () => ({ok: true, status: 200, headers: new Headers(), body: endless()});
  await assert.rejects(downloadImage({id: 'x', image: 'https://x/a.jpg'}, out), /over 40 MB/);
  assert.ok(sent <= 42e6, `read ${sent} bytes`);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('Wikimedia 429: waits as long as Retry-After says (else the backoff), tries again, and gives up with status 429 after 4 waits', async () => {
  const waits = [];
  setTiming({gap: 0, sleep: async (ms) => waits.push(ms), waits: [30e3, 60e3, 90e3, 120e3]});
  let calls = 0;
  const ok = {query: {pages: {1: page('File:Free.jpg', 'Public domain')}}};
  globalThis.fetch = async () => (++calls <= 2
    ? {ok: false, status: 429, headers: new Headers(calls === 1 ? {'retry-after': '7'} : {}), json: async () => ({})}
    : {ok: true, status: 200, json: async () => ok});
  const found = await commonsSearch('titanic', 'image');
  assert.deepEqual(found.map((i) => i.id), ['commons:File:Free.jpg']);
  assert.deepEqual(waits, [7000, 60e3]); // Retry-After first, then the second backoff step
  waits.length = 0;
  calls = 0;
  globalThis.fetch = async () => (calls++, {ok: false, status: 429, headers: new Headers({'retry-after': '9999'}), json: async () => ({})});
  await assert.rejects(commonsSearch('lifeboat', 'image'), (e) => e.status === 429 && /429/.test(e.message));
  assert.equal(calls, 5);
  assert.deepEqual(waits, [180e3, 180e3, 180e3, 180e3]); // a huge Retry-After is capped
});

test('Wikimedia pacing: requests go out one at a time with the gap; the same search is not sent twice; other hosts are not paced', async () => {
  setTiming({gap: 60, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), waits: []});
  const times = [];
  globalThis.fetch = async (url) => (times.push([new URL(String(url)).host, Date.now()]), {ok: true, status: 200, json: async () => ({query: {pages: {}}, response: {docs: []}})});
  await Promise.all([commonsSearch('a', 'image'), commonsSearch('b', 'image'), commonsSearch('c', 'video'), archiveSearch('d')]);
  const wm = times.filter(([h]) => h === 'commons.wikimedia.org').map(([, t]) => t);
  assert.equal(wm.length, 3);
  for (let i = 1; i < wm.length; i++) assert.ok(wm[i] - wm[i - 1] >= 55, `gap ${wm[i] - wm[i - 1]} ms`);
  assert.equal(times.filter(([h]) => h === 'archive.org').length, 1);
  await commonsSearch('a', 'image'); // answered already in this run
  assert.equal(times.filter(([h]) => h === 'commons.wikimedia.org').length, 3);
});

test('Wikimedia downloads: a 429 waits and tries again; after every wait fails, Wikimedia is not asked again this run (other hosts are)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-'));
  const waits = [];
  setTiming({gap: 0, sleep: async (ms) => waits.push(ms), waits: [30e3, 60e3]});
  const picture = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=16x16', '-frames:v', '1', '-f', 'mjpeg', '-']);
  let calls = 0;
  globalThis.fetch = async () => (++calls === 1
    ? {ok: false, status: 429, headers: new Headers({'retry-after': '3'})}
    : {ok: true, status: 200, headers: new Headers(), body: [picture]});
  await downloadImage({id: 'a', image: 'https://upload.wikimedia.org/a.jpg'}, path.join(dir, 'a.jpg'));
  assert.ok(fs.existsSync(path.join(dir, 'a.jpg')));
  assert.deepEqual(waits, [3000]);
  calls = 0;
  globalThis.fetch = async () => (calls++, {ok: false, status: 429, headers: new Headers()});
  await assert.rejects(downloadImage({id: 'b', image: 'https://upload.wikimedia.org/b.jpg'}, path.join(dir, 'b.jpg')), (e) => e.status === 429 && /download b: .*429/.test(e.message));
  assert.equal(calls, 3); // first try + 2 waits
  await assert.rejects(downloadImage({id: 'c', image: 'https://upload.wikimedia.org/c.jpg'}, path.join(dir, 'c.jpg')), (e) => e.status === 429 && /not asked again/.test(e.message));
  await assert.rejects(commonsSearch('ship', 'image'), /not asked again/);
  assert.equal(calls, 3); // neither sent a request
  globalThis.fetch = async () => ({ok: true, status: 200, json: async () => ({response: {docs: []}})});
  assert.deepEqual(await archiveSearch('ship'), []); // archive.org is unaffected
  // A 404 is not a rate limit: no waiting, no block.
  setTiming({gap: 0, sleep: async (ms) => waits.push(ms), waits: [30e3]});
  waits.length = 0;
  globalThis.fetch = async () => ({ok: false, status: 404, headers: new Headers()});
  await assert.rejects(downloadImage({id: 'd', image: 'https://upload.wikimedia.org/d.jpg'}, path.join(dir, 'd.jpg')), (e) => e.status === 404);
  assert.deepEqual(waits, []);
  globalThis.fetch = async () => ({ok: true, status: 200, headers: new Headers(), body: [picture]});
  await downloadImage({id: 'e', image: 'https://upload.wikimedia.org/e.jpg'}, path.join(dir, 'e.jpg'));
});

test('remoteMedia: ffmpeg gets our User-Agent; "Server returned 429" waits and tries again; other errors are not retried', async () => {
  const waits = [];
  setTiming({gap: 0, sleep: async (ms) => waits.push(ms), waits: [30e3, 60e3]});
  const seen = [];
  let n = 0;
  const value = await remoteMedia('https://upload.wikimedia.org/f.webm', async (ua) => {
    seen.push(ua);
    if (++n === 1) throw Object.assign(new Error('Command failed: ffprobe'), {stderr: 'https://upload...: Server returned 429 Too Many Requests'});
    return 42;
  });
  assert.equal(value, 42);
  assert.equal(seen.length, 2);
  assert.equal(seen[0][0], '-user_agent');
  assert.match(seen[0][1], /^HistoryForReal\//);
  assert.deepEqual(waits, [30e3]);
  n = 0;
  await assert.rejects(remoteMedia('https://archive.org/f.mp4', async () => {
    n++;
    throw new Error('Command failed: ffmpeg: Invalid data found');
  }), /Invalid data/);
  assert.equal(n, 1);
  await assert.rejects(remoteMedia('https://upload.wikimedia.org/g.webm', async () => {
    throw Object.assign(new Error('Command failed'), {stderr: 'Server returned 429 Too Many Requests'});
  }), (e) => e.status === 429);
  await assert.rejects(remoteMedia('https://upload.wikimedia.org/h.webm', async () => 1), /not asked again/);
});
