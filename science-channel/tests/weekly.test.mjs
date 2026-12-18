// Tests for Banyan's weekly collection job (banyan-tales/tools/weekly.mjs), run as a real process inside a temp copy of the
// Banyan folder layout with a fake lock module and a fake uploader. ffmpeg makes tiny real Shorts; nothing is uploaded.
//   node --test tests/weekly.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {execFileSync} from 'node:child_process';

const WEEKLY = process.env.WEEKLY || 'C:/Users/nithi/banyan-tales/tools/weekly.mjs';
const day = (n) => new Date(Date.now() + n * 24 * 3600e3);
const write = (f, d) => (fs.mkdirSync(path.dirname(f), {recursive: true}), fs.writeFileSync(f, typeof d === 'string' ? d : JSON.stringify(d, null, 2)));
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

const sample = path.join(os.tmpdir(), 'weekly-test-short.mp4');
if (!fs.existsSync(sample))
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=540x960:d=1', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
    '-t', '1', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', sample]);

function banyan() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'banyan-'));
  fs.mkdirSync(path.join(root, 'tools'));
  fs.copyFileSync(WEEKLY, path.join(root, 'tools', 'weekly.mjs'));
  write(path.join(root, 'tools', 'agent-lib.mjs'), 'export const PORTS = {banyan: 0};\nexport async function withLock(port, fn) { return fn(); }\n');
  write(path.join(root, 'tools', 'youtube.mjs'), `import fs from 'node:fs';
import path from 'node:path';
const LOG = path.join(import.meta.dirname, '..', 'uploads.json');
export async function upload(dir, at) {
  const u = fs.existsSync(LOG) ? JSON.parse(fs.readFileSync(LOG, 'utf8')) : [];
  u.push({dir: path.basename(dir), at});
  fs.writeFileSync(LOG, JSON.stringify(u));
  const r = {id: 'c' + u.length, url: 'https://youtu.be/c' + u.length, publishAt: at, complete: true};
  fs.writeFileSync(path.join(dir, 'output', 'youtube.json'), JSON.stringify(r));
  return r;
}
export async function recoverUploads() { return {recovered: [], errors: []}; }
`);
  return root;
}
function story(root, n, publishAt, extra = {}) {
  const date = publishAt.toISOString().slice(0, 10);
  const dir = `daily/${date}-story-${n}`;
  fs.mkdirSync(path.join(root, dir, 'short', 'output'), {recursive: true});
  fs.copyFileSync(sample, path.join(root, dir, 'short', 'output', 'short.mp4'));
  write(path.join(root, dir, 'story.json'), {story: `Story ${n}`, source: 'Panchatantra', lesson: 'Be kind.', tags: ['a', 'b']});
  return {date, dir, story: `Story ${n}`, status: 'scheduled', publishAt: publishAt.toISOString(), url: `u${n}`, ...extra};
}
const run = (root) => execFileSync(process.execPath, [path.join(root, 'tools', 'weekly.mjs')], {cwd: root, encoding: 'utf8', windowsHide: true});
const uploads = (root) => (fs.existsSync(path.join(root, 'uploads.json')) ? read(path.join(root, 'uploads.json')) : []);

test('eligibility: six scheduled stories + one recovered alreadyPublic story -> one collection of seven; collection jobs and future stories are not picked', async () => {
  const root = banyan();
  const entries = [1, 2, 3, 4, 5, 6].map((n) => story(root, n, day(n - 9)));
  entries.push(story(root, 7, day(-2), {alreadyPublic: true}));
  entries.push(story(root, 8, day(1))); // not public yet
  entries.push({type: 'collection', dir: 'weekly/old', week: 'old', stories: [], status: 'scheduled', publishAt: day(-10).toISOString()});
  write(path.join(root, 'daily', 'log.json'), entries);
  run(root);
  const log = read(path.join(root, 'daily', 'log.json'));
  const jobs = log.filter((e) => e.type === 'collection' && e.dir !== 'weekly/old');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].stories.length, 7);
  assert.ok(jobs[0].stories.includes(entries[6].dir));
  assert.ok(!jobs[0].stories.includes(entries[7].dir));
  assert.equal(jobs[0].status, 'scheduled');
  assert.equal(uploads(root).length, 1);
  assert.equal(log.filter((e) => e.collection === jobs[0].week).length, 7);
  assert.ok(fs.statSync(path.join(root, jobs[0].dir, 'output', 'collection.mp4')).size > 1000);
});

test('job resume: crash after the collection upload started, more stories added -> same job and folder, no rebuild, no second collection', async () => {
  const root = banyan();
  const first = [1, 2, 3, 4, 5, 6, 7].map((n) => story(root, n, day(n - 15)));
  const more = [8, 9, 10, 11, 12, 13, 14].map((n) => story(root, n, day(n - 16)));
  const job = {type: 'collection', dir: `weekly/${first[6].date}`, week: first[6].date, stories: first.map((e) => e.dir), status: 'building', publishAt: day(2).toISOString()};
  write(path.join(root, job.dir, 'output', 'collection.mp4'), 'built earlier');
  write(path.join(root, job.dir, 'output', 'upload.md'), '## Title\n```\nX\n```\n');
  write(path.join(root, job.dir, 'output', 'upload-attempt.json'), {key: 'k1', startedAt: day(-0.1).toISOString()});
  write(path.join(root, 'daily', 'log.json'), [...first, job, ...more]);
  run(root);
  const log = read(path.join(root, 'daily', 'log.json'));
  assert.deepEqual(uploads(root).map((u) => u.dir), [first[6].date]);
  assert.equal(uploads(root)[0].at, job.publishAt);
  assert.equal(fs.readFileSync(path.join(root, job.dir, 'output', 'collection.mp4'), 'utf8'), 'built earlier');
  assert.equal(log.filter((e) => e.type === 'collection').length, 1);
  assert.equal(log.find((e) => e.type === 'collection').status, 'scheduled');
  assert.ok(first.every((s) => log.find((e) => e.dir === s.dir).collection === job.week));
  assert.ok(more.every((s) => !log.find((e) => e.dir === s.dir).collection));
});

test('fewer than seven waiting stories -> nothing built, log unchanged', async () => {
  const root = banyan();
  const entries = [1, 2, 3].map((n) => story(root, n, day(-n)));
  write(path.join(root, 'daily', 'log.json'), entries);
  const out = run(root);
  assert.match(out, /3 new stories so far/);
  assert.deepEqual(read(path.join(root, 'daily', 'log.json')), entries);
  assert.equal(uploads(root).length, 0);
});
