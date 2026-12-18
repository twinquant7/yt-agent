// Tests for the shared uploader's never-upload-twice logic, against a fake YouTube client (no network, no quota).
//   node --test tests/
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

const YT = process.env.UPLOADER || path.resolve(import.meta.dirname, '../../banyan-tales/tools/youtube.mjs');
const {upload, pack, findTagged, reschedule, UploadUnresolved, UploadRejected, mediaHash, recoverUploads} = await import(pathToFileURL(YT));

function episode({audience, receipt, attempt} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-test-'));
  const out = path.join(dir, 'output');
  fs.mkdirSync(out);
  const b = (n, v) => `## ${n}\n\`\`\`\n${v}\n\`\`\`\n\n`;
  fs.writeFileSync(path.join(out, 'upload.md'), b('Title', 'A title') + b('Description', 'Words') + b('Tags', 'a, b') + (audience ? b('Audience', audience) + b('Category', '28') : ''));
  fs.writeFileSync(path.join(out, 'video.mp4'), 'x');
  fs.writeFileSync(path.join(out, 'thumbnail.jpg'), 'x');
  if (receipt) fs.writeFileSync(path.join(out, 'youtube.json'), JSON.stringify(receipt));
  if (attempt) fs.writeFileSync(path.join(out, 'upload-attempt.json'), JSON.stringify(attempt));
  return dir;
}

// uploads: newest first [{id, tags, addedAt}]
function fakeYt({uploads = [], failThumb = false, failPaging = false, noUploadsList = false, channel = 'UCtest', failPlaylist = 0, publicIds = [], scheduled = {}} = {}) {
  const calls = [];
  const statuses = new Map();
  let n = 0;
  const yt = {
    calls,
    channels: {list: async ({part}) => ({data: {items: [{id: channel, snippet: {title: 'Test channel'}, contentDetails: noUploadsList ? {} : {relatedPlaylists: {uploads: 'UU1'}}}]}})},
    playlistItems: {
      list: async ({pageToken}) => {
        calls.push(['playlistItems.list', pageToken || 0]);
        if (failPaging) throw new Error('quota');
        const start = Number(pageToken || 0);
        const page = uploads.slice(start, start + 50);
        return {data: {items: page.map((u) => ({contentDetails: {videoId: u.id}, snippet: {publishedAt: u.addedAt}})), nextPageToken: start + 50 < uploads.length ? String(start + 50) : undefined}};
      },
      insert: async () => {
        calls.push(['playlistItems.insert']);
        if (failPlaylist && failPlaylist-- > 0) throw Object.assign(new Error('backend error'), {code: 503});
      },
    },
    videos: {
      list: async ({id, part}) => ({data: {items: id.map((i) => ({id: i, snippet: {tags: uploads.find((u) => u.id === i)?.tags || []}, status: statuses.get(i) || (publicIds.includes(i) ? {privacyStatus: 'public'} : {privacyStatus: 'private', publishAt: scheduled[i] || null})}))}}),
      insert: async ({requestBody}) => {
        calls.push(['videos.insert', requestBody]);
        const id = `new${++n}`;
        statuses.set(id, requestBody.status);
        return {data: {id}};
      },
      update: async ({requestBody}) => {
        calls.push(['videos.update', requestBody]);
        statuses.set(requestBody.id, requestBody.status);
      },
    },
    thumbnails: {set: async () => {
      calls.push(['thumbnails.set']);
      if (failThumb === 403) throw Object.assign(new Error('thumbnails not allowed'), {code: 403});
      if (failThumb) throw new Error('thumbnail boom');
    }},
    captions: {insert: async () => calls.push(['captions.insert'])},
    playlists: {list: async () => ({data: {items: [{id: 'PL1', snippet: {title: 'Panchatantra Stories'}}]}}), insert: async () => ({data: {id: 'PL2'}})},
  };
  return yt;
}
const quiet = {log: () => {}};
const inserts = (yt) => yt.calls.filter((c) => c[0] === 'videos.insert');
const receiptOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'output', 'youtube.json'), 'utf8'));
const hours = (h) => new Date(Date.now() + h * 3600e3).toISOString();

test('pack: kids defaults when Audience is absent; general audience reads category', () => {
  assert.deepEqual((({madeForKids, categoryId}) => ({madeForKids, categoryId}))(pack(episode())), {madeForKids: true, categoryId: '27'});
  assert.deepEqual((({madeForKids, categoryId}) => ({madeForKids, categoryId}))(pack(episode({audience: 'general'}))), {madeForKids: false, categoryId: '28'});
});

test('pack: real kids-channel upload.md files still parse as made for kids, category 27', () => {
  for (const root of ['C:/Users/nithi/banyan-tales/daily']) {
    const dirs = fs.readdirSync(root).map((d) => path.join(root, d)).filter((d) => fs.existsSync(path.join(d, 'output', 'upload.md')) || fs.existsSync(path.join(d, 'short', 'output', 'upload.md')));
    assert.ok(dirs.length > 0, `no upload.md under ${root}`);
    for (const d of dirs.slice(-3)) {
      const ep = fs.existsSync(path.join(d, 'output', 'upload.md')) ? d : path.join(d, 'short');
      const p = pack(ep);
      assert.equal(p.madeForKids, true, ep);
      assert.equal(p.categoryId, '27', ep);
    }
  }
});

test('fresh upload: tag ref-<key>, receipt complete, general audience sent as not made for kids', async () => {
  const dir = episode({audience: 'general'});
  const yt = fakeYt();
  await upload(dir, hours(5), {yt, ...quiet});
  const [, body] = inserts(yt)[0];
  const key = JSON.parse(fs.readFileSync(path.join(dir, 'output', 'upload-attempt.json'), 'utf8')).key;
  assert.ok(body.snippet.tags.includes(`ref-${key}`));
  assert.equal(body.status.selfDeclaredMadeForKids, false);
  assert.equal(body.snippet.categoryId, '28');
  assert.equal(receiptOf(dir).complete, true);
  assert.equal(receiptOf(dir).key, key);
});

test('failed thumbnail: receipt with id exists; rerun makes no insert', async () => {
  const dir = episode();
  const yt = fakeYt({failThumb: true});
  await upload(dir, null, {yt, ...quiet});
  assert.equal(receiptOf(dir).steps.thumbnail.startsWith('pending'), true);
  assert.equal(receiptOf(dir).complete, false);
  const yt2 = fakeYt();
  await upload(dir, null, {yt: yt2, ...quiet});
  assert.equal(inserts(yt2).length, 0);
});

test('incomplete receipt (crash after insert): rerun resumes only missing steps, no insert', async () => {
  const dir = episode({receipt: {id: 'v1', url: 'u', key: 'k', steps: {upload: 'ok', thumbnail: 'ok'}, complete: false}});
  const yt = fakeYt();
  await upload(dir, null, {yt, ...quiet});
  assert.equal(inserts(yt).length, 0);
  assert.deepEqual(yt.calls.map((c) => c[0]), ['playlistItems.insert']);
  assert.equal(receiptOf(dir).complete, true);
});

test('legacy receipt without complete counts as done', async () => {
  const dir = episode({receipt: {id: 'v1', url: 'u', steps: {upload: 'ok'}}});
  const yt = fakeYt();
  await upload(dir, null, {yt, ...quiet});
  assert.equal(yt.calls.length, 0);
});

test('reconcile: adopts the tagged video, not a same-title untagged one, and fixes its schedule', async () => {
  const startedAt = hours(-2);
  const dir = episode({attempt: {key: 'abc', startedAt}});
  const yt = fakeYt({uploads: [{id: 'same-title', tags: ['a'], addedAt: hours(-1)}, {id: 'tagged', tags: ['ref-abc'], addedAt: hours(-1.5)}, {id: 'old', tags: [], addedAt: hours(-30)}]});
  const at = hours(6);
  await upload(dir, at, {yt, ...quiet});
  assert.equal(inserts(yt).length, 0);
  assert.equal(receiptOf(dir).id, 'tagged');
  assert.equal(yt.calls.find((c) => c[0] === 'videos.update')[1].status.publishAt, at);
});

test('reconcile: exactly 50 newer uploads on page 1, tagged video first on page 2 -> adopted', async () => {
  const startedAt = hours(-100);
  const uploads = Array.from({length: 50}, (_, i) => ({id: `n${i}`, tags: [], addedAt: hours(-1 - i)}));
  uploads.push({id: 'tagged', tags: ['ref-k2'], addedAt: hours(-99)});
  const yt = fakeYt({uploads});
  assert.equal(await findTagged(yt, 'k2', startedAt), 'tagged');
});

test('reconcile: no tag, page 2 reaches uploads older than the attempt -> insert', async () => {
  const startedAt = hours(-60);
  const uploads = Array.from({length: 50}, (_, i) => ({id: `n${i}`, tags: [], addedAt: hours(-1 - i)}));
  uploads.push(...Array.from({length: 20}, (_, i) => ({id: `o${i}`, tags: [], addedAt: hours(-80 - i)})));
  const dir = episode({attempt: {key: 'zz', startedAt}});
  const yt = fakeYt({uploads});
  await upload(dir, null, {yt, ...quiet});
  assert.equal(inserts(yt).length, 1);
  assert.ok(inserts(yt)[0][1].snippet.tags.includes('ref-zz'), 'the retry keeps the same key');
});

test('reconcile: empty channel and exhausted recent playlist -> insert', async () => {
  const yt = fakeYt({uploads: []});
  assert.equal(await findTagged(yt, 'k', hours(-1)), null);
  const yt2 = fakeYt({uploads: Array.from({length: 30}, (_, i) => ({id: `n${i}`, tags: [], addedAt: hours(-0.1)}))});
  assert.equal(await findTagged(yt2, 'k', hours(-1)), null);
  assert.equal(await findTagged(fakeYt({noUploadsList: true}), 'k', hours(-1)), null);
});

test('reconcile: 10 full pages all newer, or a paging error -> unresolved, no insert', async () => {
  const uploads = Array.from({length: 520}, (_, i) => ({id: `n${i}`, tags: [], addedAt: hours(-0.5)}));
  const dir = episode({attempt: {key: 'q', startedAt: hours(-1)}});
  const yt = fakeYt({uploads});
  await assert.rejects(upload(dir, null, {yt, ...quiet}), UploadUnresolved);
  assert.equal(inserts(yt).length, 0);
  const yt2 = fakeYt({failPaging: true});
  await assert.rejects(upload(episode({attempt: {key: 'q', startedAt: hours(-1)}}), null, {yt: yt2, ...quiet}), UploadUnresolved);
  assert.equal(inserts(yt2).length, 0);
});

test('reschedule: moves a private video and updates the receipt', async () => {
  const dir = episode({receipt: {id: 'v9', url: 'u', steps: {upload: 'ok'}, complete: true, publishAt: hours(1)}});
  const yt = fakeYt();
  const at = new Date(Math.ceil(Date.now() / 3600e3 + 48) * 3600e3).toISOString();
  await reschedule(dir, at, {yt, ...quiet});
  assert.equal(receiptOf(dir).publishAt, at);
});

test('wrong channel: refused before any insert', async () => {
  const yt = fakeYt({channel: 'UCother'});
  await assert.rejects(upload(episode(), null, {yt, channelId: 'UCtest', ...quiet}), /expected UCtest/);
  assert.equal(inserts(yt).length, 0);
});

test('media changed after an attempt: refused, no insert, no adoption', async () => {
  const dir = episode({attempt: {key: 'm1', startedAt: hours(-1), mediaHash: 'not-the-same'}});
  const yt = fakeYt();
  await assert.rejects(upload(dir, null, {yt, ...quiet}), /media changed/);
  assert.equal(inserts(yt).length, 0);
});

test('transient playlist failure: complete false, next run retries and completes', async () => {
  const dir = episode();
  await upload(dir, null, {yt: fakeYt({failPlaylist: 1}), ...quiet});
  assert.equal(receiptOf(dir).complete, false);
  assert.match(receiptOf(dir).steps.playlist, /^pending/);
  const yt2 = fakeYt();
  await upload(dir, null, {yt: yt2, ...quiet});
  assert.equal(inserts(yt2).length, 0);
  assert.equal(receiptOf(dir).steps.playlist, 'ok');
  assert.equal(receiptOf(dir).complete, true);
});

test('403 thumbnail: terminal, upload counts as complete', async () => {
  const dir = episode();
  await upload(dir, null, {yt: fakeYt({failThumb: 403}), ...quiet});
  assert.match(receiptOf(dir).steps.thumbnail, /^terminal/);
  assert.equal(receiptOf(dir).complete, true);
});

test('incomplete receipt with a new slot: schedule moved and confirmed', async () => {
  const dir = episode();
  const h = mediaHash(dir);
  fs.writeFileSync(path.join(dir, 'output', 'youtube.json'), JSON.stringify({id: 'v5', url: 'u', key: 'k', mediaHash: h, publishAt: hours(1), steps: {upload: 'ok'}, complete: false}));
  const yt = fakeYt();
  const at = hours(50);
  await upload(dir, at, {yt, ...quiet});
  assert.equal(yt.calls.find((c) => c[0] === 'videos.update')[1].status.publishAt, at);
  assert.equal(receiptOf(dir).publishAt, at);
});

test('crash before receipt, tagged video already public: adopted as public, not rescheduled', async () => {
  const dir = episode({attempt: {key: 'pub', startedAt: hours(-30)}});
  const yt = fakeYt({uploads: [{id: 'live1', tags: ['ref-pub'], addedAt: hours(-29)}], publicIds: ['live1']});
  await upload(dir, hours(5), {yt, ...quiet});
  assert.equal(inserts(yt).length, 0);
  assert.equal(yt.calls.filter((c) => c[0] === 'videos.update').length, 0);
  assert.equal(receiptOf(dir).alreadyPublic, true);
});

// Recovery pass used by the kids agents (daily and weekly): entries are daily-log entries, episodeOf maps them to folders.
const entryFor = (dir, publishAt, extra = {}) => ({dir, publishAt, status: 'failed', ...extra});
const recover = (entries, yt) => recoverUploads(entries, (e) => e.dir, {yt, channelId: 'UCtest', log: () => {}});

test('recovery: incomplete receipt, slot already passed -> missing playlist step added, no insert, no reschedule', async () => {
  const dir = episode();
  fs.writeFileSync(path.join(dir, 'output', 'youtube.json'), JSON.stringify({id: 'old1', url: 'u1', key: 'k', mediaHash: mediaHash(dir), publishAt: hours(-5), steps: {upload: 'ok', thumbnail: 'ok'}, complete: false}));
  const yt = fakeYt({publicIds: ['old1']});
  const e = entryFor(dir, hours(-5), {status: 'scheduled'});
  const {recovered, errors} = await recover([e], yt);
  assert.deepEqual(errors, []);
  assert.equal(recovered.length, 1);
  assert.equal(inserts(yt).length, 0);
  assert.equal(yt.calls.filter((c) => c[0] === 'videos.update').length, 0);
  assert.equal(yt.calls.filter((c) => c[0] === 'playlistItems.insert').length, 1);
  assert.equal(receiptOf(dir).complete, true);
  assert.equal(e.status, 'scheduled');
});

test('recovery: legacy receipt without complete -> left alone, no API calls', async () => {
  const dir = episode({receipt: {id: 'leg', url: 'u'}});
  const yt = fakeYt();
  const {recovered} = await recover([entryFor(dir, hours(-30), {status: 'scheduled'})], yt);
  assert.equal(recovered.length, 0);
  assert.equal(yt.calls.length, 0);
});

test('recovery: attempt without receipt, slot passed, tagged video already public -> adopted as scheduled + alreadyPublic, no insert, no reschedule', async () => {
  const dir = episode({attempt: {key: 'kt1', startedAt: hours(-26)}});
  const yt = fakeYt({uploads: [{id: 'pub9', tags: ['ref-kt1'], addedAt: hours(-25)}], publicIds: ['pub9']});
  const e = entryFor(dir, hours(-20));
  await recover([e], yt);
  assert.equal(inserts(yt).length, 0);
  assert.equal(yt.calls.filter((c) => c[0] === 'videos.update').length, 0);
  assert.equal(e.status, 'scheduled');
  assert.equal(e.alreadyPublic, true);
});

test('recovery: attempt without receipt, slot passed, proven never uploaded -> no new upload for the past slot', async () => {
  const dir = episode({attempt: {key: 'gone', startedAt: hours(-26)}});
  const yt = fakeYt({uploads: [{id: 'other', tags: [], addedAt: hours(-40)}]});
  const e = entryFor(dir, hours(-20));
  const {recovered} = await recover([e], yt);
  assert.equal(recovered.length, 0);
  assert.equal(inserts(yt).length, 0);
  assert.equal(e.status, 'failed');
});

test('recovery: attempt without receipt, slot still ahead, never uploaded -> uploads it for its slot', async () => {
  const dir = episode({attempt: {key: 'soon', startedAt: hours(-1)}});
  const yt = fakeYt();
  const e = entryFor(dir, hours(3));
  await recover([e], yt);
  assert.equal(inserts(yt).length, 1);
  assert.equal(inserts(yt)[0][1].status.publishAt, e.publishAt);
  assert.equal(e.status, 'scheduled');
});

test('recovery: paging fails -> reported as unresolved, entry untouched, no insert', async () => {
  const dir = episode({attempt: {key: 'x', startedAt: hours(-2)}});
  const yt = fakeYt({failPaging: true});
  const e = entryFor(dir, hours(4));
  const {errors} = await recover([e], yt);
  assert.match(errors[0], /UPLOAD UNRESOLVED/);
  assert.equal(inserts(yt).length, 0);
  assert.equal(e.status, 'failed');
});

test('legacy complete receipt (no mediaHash) + new slot: schedule still moved and confirmed', async () => {
  const dir = episode({receipt: {id: 'leg2', url: 'u'}});
  const yt = fakeYt();
  const at = hours(30);
  await upload(dir, at, {yt, ...quiet});
  assert.equal(yt.calls.find((c) => c[0] === 'videos.update')[1].status.publishAt, at);
  assert.equal(receiptOf(dir).publishAt, at);
});

test('YouTube already shows the requested time (crash after the update): receipt records it, no second update', async () => {
  const at = hours(40);
  const dir = episode();
  fs.writeFileSync(path.join(dir, 'output', 'youtube.json'), JSON.stringify({id: 'v7', url: 'u', key: 'k', mediaHash: mediaHash(dir), publishAt: hours(2), steps: {upload: 'ok'}, complete: true}));
  const yt = fakeYt({scheduled: {v7: at}});
  await upload(dir, at, {yt, ...quiet});
  assert.equal(yt.calls.filter((c) => c[0] === 'videos.update').length, 0);
  assert.equal(receiptOf(dir).publishAt, at);
});

test('insert refused for its details (400 invalidDescription) -> UploadRejected; quota (403 quotaExceeded) or an expired publish time -> a plain error, retried later', async () => {
  const refuse = (code, reason) => async () => {
    throw Object.assign(new Error(reason), {code, errors: [{reason}]});
  };
  const yt = fakeYt();
  yt.videos.insert = refuse(400, 'invalidDescription');
  await assert.rejects(upload(episode(), hours(5), {yt, ...quiet}), (e) => e instanceof UploadRejected && /invalidDescription/.test(e.message));
  const yt2 = fakeYt();
  yt2.videos.insert = refuse(403, 'quotaExceeded');
  await assert.rejects(upload(episode(), hours(5), {yt: yt2, ...quiet}), (e) => !(e instanceof UploadRejected) && /quotaExceeded/.test(e.message));
  const yt3 = fakeYt();
  yt3.videos.insert = async () => {
    throw Object.assign(new Error('bad'), {response: {status: 400, data: {error: {errors: [{reason: 'invalidTitle'}]}}}});
  };
  await assert.rejects(upload(episode(), hours(5), {yt: yt3, ...quiet}), UploadRejected);
  // A publish time that passed during the upload is not the video's fault: a plain error, retried (then uploaded without that time).
  const yt4 = fakeYt();
  yt4.videos.insert = refuse(400, 'invalidPublishAt');
  await assert.rejects(upload(episode(), hours(5), {yt: yt4, ...quiet}), (e) => !(e instanceof UploadRejected) && /invalidPublishAt/.test(e.message));
});
