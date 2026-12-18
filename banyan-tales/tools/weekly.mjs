// Banyan Tales weekly collection: the last 7 daily one-minute stories joined into one long horizontal video
// (each vertical story centred on a blurred copy of itself, a chapter per story), scheduled for Sunday 10:00.
// Story channels get most of their views from long videos watched on TVs; this reuses the week's Shorts at no cost.
//   node tools/weekly.mjs               build and schedule it if 7 stories are waiting
//   node tools/weekly.mjs --no-upload   build only
//
// It shares daily/log.json with daily.mjs, so it holds the Banyan port lock too (waiting up to 60 min for a daily run).
// The collection is a job in that log ({type:'collection', dir, week, stories, status}) saved before building: a run that
// stops halfway is resumed by the next one (same folder, same upload) instead of starting a second collection.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {PORTS, withLock} from './agent-lib.mjs';
import {recoverUploads, upload} from './youtube.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DAILY_LOG = path.join(ROOT, 'daily', 'log.json');
const TOKENS = path.join(ROOT, 'secrets', 'youtube-tokens.json');
const CHANNEL_ID = 'UCKwmc22we9AzcGQmiJX9DNw';
const STORIES = 7;
const PUBLISH_HOUR = 10; // local time, Sunday morning
const PLAYLIST = 'Story Collections';
const noUpload = process.argv.includes('--no-upload');

const log = (m) => console.log(`[${new Date().toLocaleString('en-IN')}] ${m}`);
const ff = (args) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], {windowsHide: true, maxBuffer: 1 << 26});
const dur = (f) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString().trim());
const stamp = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const readLog = () => JSON.parse(fs.readFileSync(DAILY_LOG, 'utf8'));
// Read-modify-write under the lock, written atomically, so an entry daily.mjs added is never lost.
function updateLog(fn) {
  const entries = readLog();
  const result = fn(entries);
  fs.writeFileSync(`${DAILY_LOG}.tmp`, JSON.stringify(entries, null, 2));
  fs.renameSync(`${DAILY_LOG}.tmp`, DAILY_LOG);
  return result;
}
const episodeOf = (e) => (e.type === 'collection' ? path.join(ROOT, e.dir) : path.join(ROOT, e.dir, 'short'));

function build(job, picks) {
  const dir = path.join(ROOT, job.dir);
  const out = path.join(dir, 'output');
  const work = path.join(dir, 'work');
  fs.mkdirSync(out, {recursive: true});
  fs.mkdirSync(work, {recursive: true});
  log(`collection ${job.week}: ${picks.map((e) => e.story).join(', ')}`);

  // 1. Each Short into a 1920x1080 frame (same codec settings for every part, so they can be joined without re-encoding).
  const parts = picks.map((e, i) => {
    const part = path.join(work, `part_${i}.mp4`);
    ff(['-i', path.join(ROOT, e.dir, 'short', 'output', 'short.mp4'), '-filter_complex',
      '[0:v]split[a][b];[a]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,boxblur=40:2,eq=brightness=-0.12[bg];[b]scale=-2:1080[fg];[bg][fg]overlay=(W-w)/2:0,fps=30,format=yuv420p[v]',
      '-map', '[v]', '-map', '0:a', '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', part]);
    log(`part ${i + 1}/${picks.length}: ${e.story}`);
    return part;
  });
  fs.writeFileSync(path.join(work, 'parts.txt'), parts.map((p) => `file '${p.replaceAll('\\', '/')}'`).join('\n'));
  const tmp = path.join(work, 'collection.tmp.mp4');
  ff(['-f', 'concat', '-safe', '0', '-i', path.join(work, 'parts.txt'), '-c', 'copy', '-movflags', '+faststart', tmp]);

  // 2. Chapters (YouTube needs the first at 0:00 and at least 3 of 10 s or more) and the upload text.
  let t = 0;
  const chapters = picks.map((e, i) => {
    const line = `${stamp(t)} ${e.story}`;
    t += dur(parts[i]);
    return line;
  });
  const stories = picks.map((e) => JSON.parse(fs.readFileSync(path.join(ROOT, e.dir, 'story.json'), 'utf8')));
  const sources = [...new Set(stories.map((s) => s.source))];
  let title = `${STORIES} Moral Stories for Kids 🌳 | ${picks[0].story} & More | Indian Stories in English`;
  if (title.length > 100) title = `${STORIES} Moral Stories for Kids 🌳 | Indian Stories in English | Banyan Tales`;
  const description = `${STORIES} classic Indian stories for children in one video, told by Banyan Dada, the kind old talking banyan tree: ${picks.map((e) => e.story).join(', ')}.

Stories in this video:
${chapters.join('\n')}

Lessons:
${stories.map((s) => `⭐ ${s.story}: ${s.lesson}`).join('\n')}

A new one-minute story every day on Banyan Tales. Retold from ${sources.join(', ')} (public domain). Pictures and voices are made with AI tools.

#KidsStories #MoralStories #Panchatantra`;
  const tags = [...new Set(['moral stories for kids', 'kids stories in english', 'panchatantra stories', 'bedtime stories', 'indian stories for kids', 'banyan tales', ...stories.flatMap((s) => s.tags.slice(0, 2))])].join(', ');
  const block = (h, body) => `## ${h}\n\`\`\`\n${body}\n\`\`\`\n`;
  fs.writeFileSync(path.join(out, 'upload.md'), `# Upload pack · collection ${job.week}\n\n${block('Title', title)}\n${block('Description', description)}\n${block('Tags', tags)}\n${block('Playlist', PLAYLIST)}`);
  fs.renameSync(tmp, path.join(out, 'collection.mp4')); // last: collection.mp4 exists only once everything is ready
  log(`built ${path.join(out, 'collection.mp4')} (${stamp(t)})`);
}

// The coming Sunday 10:00 (today if it's Sunday before 10:00, else in an hour).
function nextSunday() {
  const at = new Date();
  at.setDate(at.getDate() + ((7 - at.getDay()) % 7));
  at.setHours(PUBLISH_HOUR, 0, 0, 0);
  if (at - Date.now() < 30 * 60 * 1000) at.setTime(Date.now() + 60 * 60 * 1000);
  return at.toISOString();
}

// Puts changed entries (matched by dir) into the current log.
const saveEntries = (changed) => updateLog((entries) => {
  for (const c of changed) {
    const i = entries.findIndex((e) => e.dir === c.dir);
    if (i >= 0) entries[i] = c;
    else entries.push(c);
  }
});
// The stories of every scheduled collection are used up (also after a recovered upload).
const markUsed = () => updateLog((entries) => {
  for (const job of entries.filter((e) => e.type === 'collection' && e.status === 'scheduled'))
    for (const e of entries) if (job.stories.includes(e.dir) && !e.collection) e.collection = job.week;
});

async function main() {
  if (!noUpload) {
    // Finish any unfinished upload first, including a collection whose upload was cut off.
    const {recovered, errors} = await recoverUploads(readLog(), episodeOf, {tokens: TOKENS, channelId: CHANNEL_ID, log});
    if (recovered.length) saveEntries(recovered);
    for (const e of errors) log(`recovery: ${e}`);
    if (errors.length) process.exitCode = 1;
    markUsed();
  }
  const entries = readLog();
  let job = entries.find((e) => e.type === 'collection' && e.status !== 'scheduled');
  if (job) log(`resuming collection ${job.week}`);
  else {
    // Stories already public and not in an earlier collection, oldest first.
    const waiting = entries.filter((e) => e.type !== 'collection' && e.status === 'scheduled' && !e.collection && new Date(e.publishAt) < new Date());
    if (waiting.length < STORIES) return log(`${waiting.length} new stories so far; the collection waits for ${STORIES}`);
    const picks = waiting.slice(0, STORIES);
    const week = picks.at(-1).date;
    job = {type: 'collection', dir: `weekly/${week}`, week, stories: picks.map((e) => e.dir), status: 'building', startedAt: new Date().toISOString()};
    saveEntries([job]);
  }
  const picks = job.stories.map((d) => entries.find((e) => e.dir === d));
  if (picks.some((e) => !e)) throw new Error(`collection ${job.week}: a story is missing from the log`);
  const dir = path.join(ROOT, job.dir);
  const out = path.join(dir, 'output');
  const has = (f) => fs.existsSync(path.join(out, f));
  // Once an upload has started the collection is frozen: it is never rebuilt.
  if (!has('youtube.json') && !has('upload-attempt.json') && !(has('collection.mp4') && has('upload.md'))) build(job, picks);
  if (noUpload) return;

  let receipt = has('youtube.json') ? JSON.parse(fs.readFileSync(path.join(out, 'youtube.json'), 'utf8')) : null;
  if (!receipt) {
    if (!job.publishAt || new Date(job.publishAt) - Date.now() < 30 * 60 * 1000) {
      job.publishAt = nextSunday();
      saveEntries([job]);
    }
    receipt = await upload(dir, job.publishAt, {tokens: TOKENS, channelId: CHANNEL_ID, log});
  }
  if (receipt.complete === false) log('some upload steps failed for now; the next run finishes them');
  // The job is done and its stories are used, in one write.
  updateLog((all) => {
    const j = all.find((e) => e.dir === job.dir);
    Object.assign(j, {status: 'scheduled', url: receipt.url, publishAt: job.publishAt || receipt.publishAt}, receipt.alreadyPublic && {alreadyPublic: true});
    for (const e of all) if (j.stories.includes(e.dir)) e.collection = j.week;
  });
  log(`scheduled: ${receipt.url} (live ${new Date(job.publishAt || receipt.publishAt).toLocaleString('en-IN')})`);
}

await withLock(PORTS.banyan, main, {waitMinutes: 60});
