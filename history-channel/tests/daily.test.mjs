// Scheduling tests for the History For Real agent (Shorts daily 13:00 UTC, long videos Tue/Sat 15:00 UTC) (tools/daily.mjs) with fake builders, a fake uploader and a fake clock. Nothing real is built or uploaded.
//   node --test tests/daily.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {chooseTopic, createAgent, slotsBetween, MIN_LEAD} from '../tools/daily.mjs';

class UploadUnresolved extends Error {}
const H = 3600e3;
const write = (f, d) => (fs.mkdirSync(path.dirname(f), {recursive: true}), fs.writeFileSync(f, JSON.stringify(d)));
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

// A temp channel folder plus fakes. opts.buildTime: ms the fake clock advances per build step.
function world({autoPublish = false, channelId = 'UCspace', start = '2026-12-05T05:30:00Z', buildTime = 0, budget, upload} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'history-'));
  write(path.join(root, 'config.json'), {autoPublish, ...(channelId && {channelId})});
  const clock = {t: new Date(start).getTime()};
  const uploads = [];
  let topics = 0;
  const step = async (checkpoint, stage) => {
    await checkpoint(stage);
    clock.t += buildTime;
  };
  const deps = {
    root, now: () => clock.t, log: () => {}, tokens: 'fake-tokens.json', UploadUnresolved, budget,
    nextTopic: async () => `Topic ${++topics}`,
    makeLong: async (topicOrDir, {checkpoint}) => {
      const dir = fs.existsSync(path.join(topicOrDir, 'script.json')) ? topicOrDir : path.join(root, 'videos', topicOrDir.toLowerCase().replace(/\W+/g, '-'));
      const title = path.basename(dir);
      for (const stage of ['script', 'voice', 'visuals', 'render']) {
        if (stage === 'voice') write(path.join(dir, 'script.json'), {title, shorts: [1, 2, 3, 4].map((n) => ({title: `${title} short ${n}`}))});
        await step(checkpoint, stage);
      }
      return {dir, script: {title}};
    },
    makeShort: async (longDir, n, {checkpoint}) => {
      for (const stage of ['voice', 'visuals', 'render']) await step(checkpoint, stage);
      const dir = path.join(longDir, 'shorts', String(n));
      fs.mkdirSync(dir, {recursive: true});
      return dir;
    },
    upload: upload || (async (dir, at, opts) => {
      uploads.push({dir, at, opts});
      const r = {id: `v${uploads.length}`, url: `https://youtu.be/v${uploads.length}`, publishAt: at, complete: true};
      write(path.join(dir, 'output', 'youtube.json'), r);
      return r;
    }),
  };
  return {root, clock, uploads, deps, agent: () => createAgent(deps), log: () => read(path.join(root, 'log.json'))};
}

test('bootstrap: empty channel, autoPublish off -> 1 long + 2 Shorts rendered, 2 Short scripts queued, 3 awaiting review, nothing uploaded', async () => {
  const w = world({start: '2026-12-06T05:30:00Z'}); // Sunday: Short slots Sun, Mon, Tue 13:00 come before Tuesday's long slot
  const a = w.agent();
  await a.run();
  const items = w.log().items;
  assert.deepEqual(items.map((i) => i.type).sort(), ['long', 'short', 'short']);
  assert.ok(items.every((i) => i.status === 'ready-for-review'), JSON.stringify(items));
  assert.equal(a.shortQueue(a.state()).length, 2);
  assert.equal(a.awaitingReview(a.state()), 3);
  assert.equal(w.uploads.length, 0);
  // A second run builds nothing more while 3 wait.
  await w.agent().run();
  assert.equal(w.log().items.length, 3);
});

test('expired approval: ready long video whose Tuesday slot is too close -> approve gives Saturday, Tuesday recorded as missed', async () => {
  const w = world({start: '2026-12-08T14:00:00Z'}); // Tuesday, 60 min before the 15:00 slot
  const dir = 'videos/black-holes';
  write(path.join(w.root, dir, 'script.json'), {title: 'Black holes', shorts: []});
  write(path.join(w.root, 'log.json'), {items: [{id: 'l1', type: 'long', status: 'ready-for-review', slot: '2026-12-08T15:00:00.000Z', dir, title: 'Black holes'}], missed: []});
  const it = await w.agent().approve(dir);
  assert.equal(w.uploads.length, 1);
  assert.equal(w.uploads[0].at, '2026-12-12T15:00:00.000Z');
  assert.equal(w.uploads[0].opts.channelId, 'UCspace');
  assert.equal(it.status, 'scheduled');
  const log = w.log();
  assert.deepEqual(log.missed, ['2026-12-08T15:00:00.000Z']);
  assert.equal(log.items[0].slot, '2026-12-12T15:00:00.000Z');
});

test('3 weeks of daily runs, autoPublish on: every slot gets its item, never more than 2 unpublished long videos', async () => {
  const w = world({autoPublish: true, buildTime: 60e3});
  const first = w.clock.t;
  for (let day = 0; day < 21; day++) {
    w.clock.t = first + day * 24 * H;
    const a = w.agent();
    await a.run();
    assert.ok(a.unpublishedLongs(a.state()) <= 2, `day ${day}: ${a.unpublishedLongs(a.state())} unpublished long videos`);
  }
  const scheduled = new Map(w.log().items.filter((i) => i.status === 'scheduled').map((i) => [i.publishAt, i]));
  const slots = slotsBetween(first + MIN_LEAD, first + 21 * 24 * H);
  const empty = slots.filter((s) => scheduled.get(s.slot)?.type !== s.type);
  assert.deepEqual(empty, []);
  assert.ok(slots.filter((s) => s.type === 'short').length >= 20); // 1 a day
  assert.ok(slots.filter((s) => s.type === 'long').length >= 5); // 2 a week
});

test('lead time rechecked before upload: a build that ends too close to its slot releases the slot, nothing uploaded for it', async () => {
  // Saturday 10:00 UTC; the 13:00 Short slot is 3 h away, but building the early long video + the Short takes 7 x 25 min.
  const w = world({autoPublish: true, start: '2026-12-05T10:00:00Z', buildTime: 25 * 60e3});
  await w.agent().run();
  const log = w.log();
  assert.ok(!w.uploads.some((u) => u.at === '2026-12-05T13:00:00.000Z'), JSON.stringify(w.uploads.map((u) => u.at)));
  assert.ok(log.missed.includes('2026-12-05T13:00:00.000Z') || !log.items.some((i) => i.slot === '2026-12-05T13:00:00.000Z'));
  const short = log.items.find((i) => i.type === 'short' && i.parent);
  assert.notEqual(short.slot, '2026-12-05T13:00:00.000Z');
});

test('not signed in: autoPublish on but no channel id -> built, no upload, clear error', async () => {
  const w = world({autoPublish: true, channelId: null});
  const summary = await w.agent().run();
  assert.equal(w.uploads.length, 0);
  assert.match(summary.errors.join(' '), /not signed in/);
  assert.ok(w.log().items.every((i) => i.status !== 'uploading'));
});

test('recovery: incomplete receipt and a slot already passed -> uploader resumes with no new slot; already public -> scheduled, alreadyPublic', async () => {
  const calls = [];
  const w = world({upload: async (dir, at) => {
    calls.push(at);
    return {id: 'v9', url: 'https://youtu.be/v9', publishAt: '2026-12-04T15:00:00.000Z', complete: true, alreadyPublic: true};
  }});
  const dir = 'videos/mars/shorts/1';
  write(path.join(w.root, dir, 'output', 'youtube.json'), {id: 'v9', complete: false, steps: {upload: 'ok'}});
  write(path.join(w.root, 'log.json'), {items: [{id: 's1', type: 'short', status: 'uploading', slot: '2026-12-04T15:00:00.000Z', dir, parent: 'videos/mars', n: 1, title: 'Mars 1'}], missed: []});
  await w.agent().run();
  assert.equal(calls[0], null);
  const it = w.log().items.find((i) => i.id === 's1');
  assert.equal(it.status, 'scheduled');
  assert.equal(it.alreadyPublic, true);
});

test('recovery: attempt without receipt that cannot be resolved -> upload-unresolved, slot stays held, no rebuild', async () => {
  const w = world({autoPublish: true, upload: async () => {
    throw new UploadUnresolved('paging failed');
  }});
  const dir = 'videos/moon/shorts/2';
  write(path.join(w.root, dir, 'output', 'upload-attempt.json'), {key: 'abc', startedAt: '2026-12-05T04:00:00Z'});
  write(path.join(w.root, 'log.json'), {items: [{id: 's2', type: 'short', status: 'uploading', slot: '2026-12-05T15:00:00.000Z', dir, parent: 'videos/moon', n: 2, title: 'Moon 2'}], missed: []});
  const summary = await w.agent().run();
  const it = w.log().items.find((i) => i.id === 's2');
  assert.equal(it.status, 'upload-unresolved');
  assert.equal(it.slot, '2026-12-05T15:00:00.000Z');
  assert.match(summary.errors.join(' '), /could not tell/);
  assert.equal(w.log().items.filter((i) => i.slot === '2026-12-05T15:00:00.000Z').length, 1);
});

test('time budget: run stops between build steps, the next run resumes the same item without counting a failure', async () => {
  const w = world({buildTime: 50 * 60e3, budget: 120 * 60e3}); // script, voice, visuals take 150 min: render must wait
  await w.agent().run();
  const long = w.log().items.find((i) => i.type === 'long');
  assert.equal(long.status, 'building');
  assert.equal(long.attempts, 0);
  await w.agent().run();
  const again = w.log().items.filter((i) => i.type === 'long');
  assert.equal(again.length, 1);
  assert.notEqual(again[0].status, 'failed');
});

test('dry run: 14 slots listed, nothing built', async () => {
  const w = world();
  const lines = w.agent().dryRun();
  assert.equal(lines.length, 15);
  assert.ok(!fs.existsSync(path.join(w.root, 'log.json')));
});

test('recovery respects the time budget: uploads stop when time is up, the rest stays pending', async () => {
  const calls = [];
  const w = world({budget: 10 * 60e3});
  w.deps.upload = async (dir, at) => {
    calls.push(dir);
    w.clock.t += 15 * 60e3; // a slow upload
    return {id: 'v', url: 'u', publishAt: at, complete: true};
  };
  const items = [1, 2].map((n) => {
    const dir = `videos/x/shorts/${n}`;
    write(path.join(w.root, dir, 'output', 'youtube.json'), {id: `v${n}`, complete: false, steps: {upload: 'ok'}});
    return {id: `s${n}`, type: 'short', status: 'uploading', slot: null, dir, parent: 'videos/x', n, title: `X ${n}`};
  });
  write(path.join(w.root, 'log.json'), {items, missed: []});
  await w.agent().run();
  assert.equal(calls.length, 1);
  assert.equal(w.log().items.find((i) => i.id === 's2').status, 'uploading');
});

class UploadRejected extends Error {}

test('YouTube refuses the video details: item abandoned, its slot freed and recorded as missed, run reports it', async () => {
  const w = world({autoPublish: true, upload: async () => {
    throw new UploadRejected('YouTube refused the video details (invalidDescription)');
  }});
  w.deps.UploadRejected = UploadRejected;
  const summary = await w.agent().run();
  const refused = w.log().items.filter((i) => i.status === 'abandoned' && /refused/.test(i.error));
  assert.ok(refused.length > 0, JSON.stringify(w.log().items));
  assert.ok(refused.every((i) => i.slot === null));
  assert.ok(w.log().missed.includes('2026-12-05T13:00:00.000Z'), JSON.stringify(w.log().missed));
  assert.match(summary.errors.join(' '), /refused/);
  assert.ok(!w.log().items.some((i) => i.status === 'uploading'));
});

test('a build that fails for the last allowed time is abandoned and its slot recorded as missed', async () => {
  const w = world({autoPublish: true, start: '2026-12-06T05:30:00Z'});
  w.deps.makeLong = async () => {
    throw new Error('boom');
  };
  const slot = '2026-12-08T15:00:00.000Z'; // Tuesday's long slot, inside the 72 h horizon from Sunday 05:30
  write(path.join(w.root, 'log.json'), {items: [{id: 'L1', type: 'long', status: 'failed', attempts: 2, slot, topic: 'Topic X'}], missed: []});
  await w.agent().run();
  const it = w.log().items.find((i) => i.id === 'L1');
  assert.equal(it.status, 'abandoned');
  assert.equal(it.slot, null);
  assert.ok(w.log().missed.includes(slot));
});

test('chooseTopic: the highest-scoring candidate wins; Claude\'s pick only breaks a tie; no valid scored candidate is refused', () => {
  const c = [{topic: 'A', total: 18}, {topic: 'B', total: 22}, {topic: 'C', total: 22}, {topic: 'D', total: 9}];
  assert.equal(chooseTopic({topic: 'A', candidates: c}), 'B'); // lower-scored pick -> best
  assert.equal(chooseTopic({topic: ' c ', candidates: c}), 'C'); // pick among the tied best is kept
  assert.equal(chooseTopic({topic: 'Something else', candidates: c}), 'B'); // unlisted pick -> best
  assert.equal(chooseTopic({topic: 'X', candidates: [{topic: '  ', total: 25}, {topic: 'E', total: Number.NaN}, {topic: 'F', total: 3}]}), 'F');
  assert.throws(() => chooseTopic({topic: 'X', candidates: [{topic: '', total: 20}, {topic: 'Y', total: Infinity}]}), /no valid scored candidates/);
  assert.throws(() => chooseTopic({topic: 'X', candidates: []}), /no valid scored candidates/);
});
