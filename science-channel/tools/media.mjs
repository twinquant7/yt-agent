// Shared building blocks for the space channel's long videos (make.mjs) and Shorts (short.mjs):
// voice (Kokoro, one clip per sentence), NASA pictures (search, Claude picks, contact-sheet check), music made in code,
// captions, rendering, and safe file handling (temp file + check + rename; every step remembers the hash of its inputs).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {execFile, execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const BANYAN = path.resolve(ROOT, '../banyan-tales');
const require = createRequire(path.join(BANYAN, 'package.json'));
export const {claudeOnce, log, withRetries, localDate} = await import(pathToFileURL(path.join(BANYAN, 'tools/agent-lib.mjs')));
const {AMBIENCE_SEED, AMBIENCE_VERSION, ambienceTrack, kindsFor} = await import(pathToFileURL(path.join(BANYAN, 'tools/ambience.mjs')));

export const FPS = 30;
const FADE = 0.5;
export const VOICE = {voice: 'af_heart', speed: 1.0};

// timeout (ms): for reads from NASA's servers, so a stalled connection fails the step instead of hanging the run.
export const ff = (cwd, args, {timeout} = {}) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], {windowsHide: true, cwd, maxBuffer: 1 << 26, ...(timeout && {timeout})});
const ffAsync = (cwd, args, {timeout} = {}) => promisify(execFile)('ffmpeg', ['-y', '-loglevel', 'error', ...args], {windowsHide: true, cwd, maxBuffer: 1 << 26, ...(timeout && {timeout})});
export const dur = (f) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString().trim());
export const hash = (...parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);

// ---------- safe files ----------
export function writeJson(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  JSON.parse(fs.readFileSync(tmp, 'utf8'));
  fs.renameSync(tmp, file);
}
export const readJson = (file, fallback = null) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback);
// A cached step result is used only if it was made from the same inputs.
export function cached(file, inputHash) {
  const v = readJson(file);
  return v && v.inputHash === inputHash ? v : null;
}

function probe(f) {
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height', '-show_entries', 'format=duration', '-of', 'json', f]).toString());
  const v = j.streams.find((s) => s.codec_type === 'video');
  const a = j.streams.find((s) => s.codec_type === 'audio');
  return {duration: Number(j.format.duration), width: v?.width, height: v?.height, video: v?.codec_name, audio: a?.codec_name};
}
// Checks a finished render, then moves it into place; a bad file is deleted and never promoted.
export function promoteVideo(tmp, final, {width, height, expected, maxDuration = Infinity}) {
  const p = probe(tmp);
  const problems = [];
  if (p.width !== width || p.height !== height) problems.push(`size ${p.width}x${p.height}`);
  if (p.video !== 'h264' || p.audio !== 'aac') problems.push(`codecs ${p.video}/${p.audio}`);
  if (Math.abs(p.duration - expected) > 1) problems.push(`duration ${p.duration.toFixed(1)} s, expected ${expected.toFixed(1)} s`);
  if (p.duration > maxDuration) problems.push(`longer than ${maxDuration} s`);
  if (problems.length) {
    fs.rmSync(tmp, {force: true});
    throw new Error(`render check failed: ${problems.join(', ')}`);
  }
  fs.renameSync(tmp, final);
  return p;
}

// ---------- voice ----------
let tts = null;
async function loadTts() {
  if (tts) return tts;
  const {env} = require('@huggingface/transformers');
  const {KokoroTTS} = require('kokoro-js');
  env.cacheDir = path.join(BANYAN, 'tools', 'kokoro-model');
  tts = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {dtype: 'q8', device: 'cpu'});
  return tts;
}
// An empty segment (the fact check can delete its only sentence) has no sentences: it keeps only its short pause.
export const sentences = (text) => (text.match(/[^.!?]+[.!?]+["'”’]?|[^.!?]+$/g) || []).map((s) => s.trim()).filter(Boolean);

// One wav per segment in <dir>/voice/, plus timing.json with each sentence's start/end (captions follow the speech exactly).
export async function makeVoice(dir, segments) {
  const timingFile = path.join(dir, 'voice', 'timing.json');
  const inputHash = hash(segments.map((s) => s.text), VOICE);
  const have = cached(timingFile, inputHash);
  if (have) return have.segments;
  fs.mkdirSync(path.join(dir, 'voice'), {recursive: true});
  log('voice');
  const {RawAudio} = require('@huggingface/transformers');
  const t = await loadTts();
  const RATE = 24000, GAP = 0.18, SEG_GAP = 0.45;
  const out = [];
  for (const [i, seg] of segments.entries()) {
    const chunks = [];
    const caps = [];
    let at = 0;
    for (const s of sentences(seg.text)) {
      const a = (await t.generate(s, VOICE)).audio;
      caps.push({text: s, start: at, end: at + a.length / RATE});
      chunks.push(a, new Float32Array(Math.round(GAP * RATE)));
      at += a.length / RATE + GAP;
    }
    chunks.push(new Float32Array(Math.round(SEG_GAP * RATE)));
    const all = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
    chunks.reduce((o, c) => (all.set(c, o), o + c.length), 0);
    const raw = path.join(dir, 'voice', `${i}.raw.wav`);
    const wav = path.join(dir, 'voice', `${i}.wav`);
    await new RawAudio(all, RATE).save(raw);
    ff(dir, ['-i', raw, '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', '-ar', '48000', '-ac', '1', wav]);
    fs.rmSync(raw);
    out.push({len: dur(wav), caps});
  }
  writeJson(timingFile, {inputHash, segments: out});
  return out;
}

// ---------- NASA pictures ----------
export async function nasaSearch(words, type = 'image') {
  const q = words.replace(/[^\w\s-]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!q) return [];
  const res = await fetch(`https://images-api.nasa.gov/search?q=${encodeURIComponent(q)}&media_type=${type}&page_size=25`);
  if (!res.ok) throw new Error(`NASA search ${res.status}`);
  return (await res.json()).collection.items.map((it) => ({
    id: it.data[0].nasa_id, kind: type === 'video' ? 'clip' : 'image', title: it.data[0].title,
    about: (it.data[0].description || '').replace(/\s+/g, ' ').slice(0, 200), assets: it.href,
  }));
}
const https = (u) => encodeURI(decodeURI(u.replace('http://', 'https://')));
const assetList = async (item) => (await (await fetch(https(item.assets))).json()).map(https);
const safeName = (id) => id.replace(/[^\w-]/g, '_');

async function downloadImage(item, out) {
  const assets = await assetList(item);
  const orig = assets.find((u) => /~orig\.jpe?g$/i.test(u));
  const smaller = assets.find((u) => /~large\.jpe?g$/i.test(u)) || assets.find((u) => /~medium\.jpe?g$/i.test(u));
  // Some originals are giant mosaics (100+ MB): those use the smaller copy.
  const size = orig ? Number((await fetch(orig, {method: 'HEAD'})).headers.get('content-length') || 0) : 0;
  const pick = orig && size < 25e6 ? orig : smaller || orig;
  if (!pick) throw new Error(`no jpg for ${item.id}`);
  const res = await fetch(pick);
  if (!res.ok) throw new Error(`download ${item.id}: ${res.status}`);
  const tmp = `${out}.tmp`;
  fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
  execFileSync('ffprobe', ['-v', 'error', tmp]); // a broken download throws here
  fs.renameSync(tmp, out);
}

// The best video rendition to read from: large, else medium, else small (never the original), at most 300 MB.
// NASA serves byte ranges, so ffmpeg seeks to the frames it needs without downloading the whole file.
const MAX_VIDEO_BYTES = 300e6, REMOTE_TIMEOUT = 90e3;
async function videoSource(item) {
  const assets = await assetList(item);
  for (const r of ['large', 'medium', 'small']) {
    const url = assets.find((u) => u.toLowerCase().endsWith(`~${r}.mp4`));
    if (!url) continue;
    const size = Number((await fetch(url, {method: 'HEAD', signal: AbortSignal.timeout(30e3)})).headers.get('content-length') || 0);
    if (!size || size > MAX_VIDEO_BYTES) continue;
    const duration = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', url], {timeout: 60e3}).toString().trim());
    return {url, duration};
  }
  throw new Error(`no mp4 rendition under ${MAX_VIDEO_BYTES / 1e6} MB for ${item.id}`);
}
// 12 frames spread over the video, each labelled with its time, for Claude to find a clean stretch.
// Frames are read 6 at a time: each is a separate seek into NASA's file, and one by one they took minutes per video.
async function frameSheet(src, out) {
  const times = Array.from({length: 12}, (_, k) => ((k + 0.5) * src.duration) / 12);
  const dir = path.dirname(out);
  const grab = async (t, k) => {
    const f = `${out}.${k}.jpg`;
    await ffAsync(dir, ['-ss', t.toFixed(2), '-i', src.url, '-frames:v', '1', '-vf', `scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,drawtext=text='${Math.floor(t)}s':fontfile='C\\:/Windows/Fonts/arialbd.ttf':fontsize=30:fontcolor=yellow:borderw=3:x=8:y=6`, f], {timeout: REMOTE_TIMEOUT});
    return f;
  };
  const frames = [];
  for (let i = 0; i < times.length; i += 6) frames.push(...(await Promise.all(times.slice(i, i + 6).map((t, j) => grab(t, i + j)))));
  ff(dir, [...frames.flatMap((f) => ['-i', f]), '-filter_complex', `${frames.map((_, k) => `[${k}:v]`).join('')}xstack=inputs=12:layout=${frames.map((_, k) => `${(k % 4) * 320}_${Math.floor(k / 4) * 180}`).join('|')}[o]`, '-map', '[o]', '-frames:v', '1', out]);
  frames.forEach((f) => fs.rmSync(f, {force: true}));
}

const PICK_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['picks'],
  properties: {picks: {type: 'array', items: {type: 'object', additionalProperties: false, required: ['segment', 'ids'], properties: {segment: {type: 'integer'}, ids: {type: 'array', items: {type: 'string'}}}}}},
};
const CLIP_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['clips'],
  properties: {clips: {type: 'array', items: {type: 'object', additionalProperties: false, required: ['id', 'start'], properties: {id: {type: 'string'}, start: {type: 'number', description: 'start second of a clean stretch, or -1 if there is none'}}}}},
};
const SHEET_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['bad'],
  properties: {bad: {type: 'array', description: 'tile numbers that should be replaced', items: {type: 'object', additionalProperties: false, required: ['tile', 'why'], properties: {tile: {type: 'integer'}, why: {type: 'string'}}}}},
};
const CLIP_LEN = 8, MAX_VIDEOS = 18, MAX_CHECK_ROUNDS = 6;
const STOP = new Set(['the', 'a', 'an', 'of', 'on', 'in', 'and', 'to', 'from', 'with', 'illustration', 'animation', 'nasa', 'artist', 'concept', 'view', 'image']);
// The word (or always-paired words, like "black hole") most segment searches share, if at least a third of them do: "Mars" in
// "Mars dust devil", "Mars blue sunset"...
export function mainSubject(searches) {
  const count = new Map();
  const add = (k) => count.set(k, (count.get(k) || 0) + 1);
  for (const s of searches) {
    const w = s.toLowerCase().split(/\W+/).filter((x) => x.length > 2 && !STOP.has(x));
    for (const k of new Set([...w, ...w.slice(1).map((x, i) => `${w[i]} ${x}`)])) add(k);
  }
  const ranked = [...count.entries()].sort((a, b) => b[1] - a[1] || b[0].split(' ').length - a[0].split(' ').length);
  const [best] = ranked;
  return best && best[1] >= Math.max(2, searches.length / 3) ? best[0] : null;
}

// Hashtags for a description: YouTube shows the first 3 above the title and links each to a hashtag page. A few relevant ones
// help discovery; more than 15 make YouTube ignore them all. #space, the video's own subject (#mars, #blackhole), #nasa, #science.
export function hashtags(searches) {
  let subject = mainSubject(searches);
  // "station" alone is a poor tag: use the word pair it usually comes in ("space station" -> #spacestation).
  if (subject && !subject.includes(' ')) {
    const pairs = new Map();
    for (const q of searches) {
      const m = q.toLowerCase().match(new RegExp(`(\\w+) ${subject}\\b`));
      if (m) pairs.set(m[1], (pairs.get(m[1]) || 0) + 1);
    }
    const [prev, n] = [...pairs.entries()].sort((a, b) => b[1] - a[1])[0] || [];
    const total = searches.filter((q) => q.toLowerCase().includes(subject)).length;
    if (prev && n * 2 >= total) subject = `${prev} ${subject}`;
  }
  subject = subject?.replace(/\W+/g, '');
  return ['#space', ...(subject && subject !== 'space' ? [`#${subject}`] : []), '#nasa', '#science'].join(' ');
}

// Visuals for every segment: NASA video clips where one fits (moving footage), pictures for the rest.
// Up to 3 searches per kind, Claude picks from titles, finds a clean stretch in each chosen video, then contact-sheet checks
// that refill rejected or missing shots for up to 6 rounds. A check that cannot run fails the step (unchecked visuals are never published).
// A segment left empty keeps the previous visual on screen. Saved in pictures/picks.json.
export async function pictures(dir, segments, timing, {shot, fallbackSearch}) {
  const picDir = path.join(dir, 'pictures');
  fs.mkdirSync(picDir, {recursive: true});
  const picksFile = path.join(picDir, 'picks.json');
  const inputHash = hash(segments.map((s) => [s.text, s.search, s.visual]), timing.map((t) => Math.round(t.len)), shot, 'clips-v6');
  const have = cached(picksFile, inputHash);
  if (have) return have.picks;
  log('visuals: searching NASA');
  const byId = new Map();
  const candidates = [];
  const search = async (seg, type) => {
    const words = seg.search.split(/\s+/);
    let found = await withRetries('NASA search', () => nasaSearch(seg.search, type));
    if (found.length < 6) found = found.concat(await nasaSearch(words.slice(0, 2).join(' '), type));
    if (found.length < 6) found = found.concat(await nasaSearch(words.slice(-2).join(' '), type));
    return [...new Map(found.map((f) => [f.id, f])).values()];
  };
  for (const [i, seg] of segments.entries()) {
    const found = [...(await search(seg, 'video')).slice(0, 10), ...(await search(seg, 'image')).slice(0, 20)];
    for (const f of found) byId.set(f.id, f);
    candidates.push({segment: i, need: Math.max(1, Math.round(timing[i].len / shot)), says: seg.text, visual: seg.visual, options: found.map(({id, kind, title, about}) => ({id, kind, title, about}))});
  }
  // A wider pool about the video's main subject (the word most segment searches share, e.g. "Mars"): when the strict check
  // empties a segment's own results, it is refilled with checked footage of the same subject instead of holding one picture.
  const subject = mainSubject(segments.map((s) => s.search));
  const wide = [];
  if (subject) {
    // Plain "Mars" images are mostly a Mars, Pennsylvania festival; surface/landscape/panorama return real rover and orbiter pictures.
    for (const [words, type] of [[`${subject} animation`, 'video'], [subject, 'video'], [`${subject} surface`, 'image'], [`${subject} landscape`, 'image'], [`${subject} panorama`, 'image'], [`${subject} illustration`, 'image']])
      wide.push(...(await withRetries('NASA search', () => nasaSearch(words, type)).catch(() => [])));
  }
  const wideOptions = [...new Map(wide.filter((f) => !byId.has(f.id)).map((f) => [f.id, f])).values()];
  for (const f of wideOptions) byId.set(f.id, f);
  const widePool = {segment: -1, options: wideOptions.map(({id, kind, title, about}) => ({id, kind, title, about}))};
  // Claude reads the candidates from files, 12 segments per call: a 10-12 minute video's full list (~500 KB) was too much to
  // read in one 10-minute call. Later batches are told the ids already picked, so no id repeats.
  const PICK_BATCH = 12;
  const picks = [];
  for (let b = 0; b < candidates.length; b += PICK_BATCH) {
    const file = `candidates-${b / PICK_BATCH + 1}.json`;
    writeJson(path.join(picDir, file), candidates.slice(b, b + PICK_BATCH).map((c) => ({...c, options: c.options.map((o) => ({...o, about: o.about.slice(0, 120)}))})));
    const taken = [...new Set(picks.flatMap((p) => p.ids))];
    const res = await claudeOnce(`Choose visuals for each part of a space video from NASA image and video library search results.
Open ${file} with the Read tool: one entry per segment with what is said, the wanted visual, how many shots it needs and the search results (kind "clip" = a NASA video, "image" = a picture).
For every segment pick exactly "need" different ids (fewer only if nothing fits) that best show what is being said. Moving footage keeps viewers watching: in every segment where any video plausibly fits (launches, rovers, spacecraft, astronauts, and especially animations and visualisations of planets, stars, galaxies or black holes), use videos for at least half of the segment's shots. Avoid videos that are probably interviews, talks, press briefings or lectures.
Prefer striking space images, telescope pictures, illustrations and visualisations that a viewer instantly connects with the words. Avoid: a different place than the words (Earth, the Moon or the Space Station when the words are about Mars), lab, test or equipment photos, microscope textures, grey or abstract images, people at desks, meetings, press conferences, logos, posters, charts full of text, and anything unrelated.
Never use the same id twice in the whole video.${taken.length ? ` These ids are already used by earlier parts of the video, so never pick them: ${taken.join(', ')}` : ''}`, {system: 'You are a careful documentary picture editor.', schema: PICK_SCHEMA, readDir: picDir, timeoutMinutes: 10});
    picks.push(...res.picks);
  }

  // Videos: a frame sheet each, then one Claude call finds a clean stretch in every one of them.
  const sources = new Map();
  // The chosen videos, then unchosen video results as spares (a rejected clip is replaced by a checked spare before a picture).
  const chosenVideos = [...new Set(picks.flatMap((p) => p.ids))].filter((id) => byId.get(id)?.kind === 'clip');
  const spareVideos = [widePool, ...candidates].flatMap((c) => c.options.filter((o) => o.kind === 'clip').map((o) => o.id)).filter((id) => !chosenVideos.includes(id));
  const videoIds = [...new Set([...chosenVideos, ...spareVideos])].slice(0, MAX_VIDEOS);
  for (const id of videoIds) {
    try {
      const src = await withRetries(`NASA video ${id}`, () => videoSource(byId.get(id)));
      if (!(src.duration >= CLIP_LEN + 1)) throw new Error('too short');
      const sheet = path.join(picDir, `${safeName(id)}.frames.jpg`);
      if (!fs.existsSync(sheet)) await frameSheet(src, sheet); // made by an earlier attempt: reuse
      sources.set(id, src);
    } catch (e) {
      log(`skipping video ${id}: ${e.message}`);
    }
  }
  const starts = new Map();
  if (sources.size) {
    log(`visuals: finding clean stretches in ${sources.size} NASA videos`);
    // 4 sheets per call keeps each call short (one call reading 11 sheets once stalled).
    const ids = [...sources.keys()];
    for (let b = 0; b < ids.length; b += 4) {
      const batch = ids.slice(b, b + 4);
      const {clips} = await claudeOnce(`Each file below is a sheet of 12 frames from one NASA video, each frame labelled with its time in seconds:
${batch.map((id) => `- ${safeName(id)}.frames.jpg (${byId.get(id).title})`).join('\n')}
Open every file with the Read tool. For each video give the start second of a ${CLIP_LEN}-second stretch of clean footage: real space footage, launches, spacecraft, astronauts working or floating, rovers, animations or visualisations. The stretch must not contain a talking head or interview, a presenter, title cards, credits, logos, captions or other burned-in text. Choose a labelled frame that looks clean and whose next frame still shows the same clean scene. If no frame qualifies, give -1. Use the name before ".frames.jpg" as the id.`,
    {system: 'You are a documentary video editor.', schema: CLIP_SCHEMA, readDir: picDir, timeoutMinutes: 10});
      for (const c of clips) {
        const id = batch.find((k) => safeName(k) === c.id || k === c.id);
        if (id && c.start >= 0) starts.set(id, Math.max(0, Math.min(c.start, sources.get(id).duration - CLIP_LEN - 0.5)));
      }
    }
  }

  const used = new Set();
  async function get(id) {
    const item = byId.get(id);
    if (used.has(id) || !item) return null;
    try {
      if (item.kind === 'clip') {
        if (!starts.has(id)) return null;
        const out = path.join(picDir, `${safeName(id)}.clip.mp4`);
        if (!fs.existsSync(out)) {
          const tmp = `${out}.tmp.mp4`;
          ff(picDir, ['-ss', starts.get(id).toFixed(2), '-i', sources.get(id).url, '-t', String(CLIP_LEN), '-an', '-vf', 'scale=1920:1080:force_original_aspect_ratio=decrease,fps=30,format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', tmp], {timeout: REMOTE_TIMEOUT * 2});
          if (dur(tmp) < CLIP_LEN - 0.5) throw new Error('cut came out short');
          fs.renameSync(tmp, out);
        }
        // The checked still is 4 frames across the cut (2 x 2), so a logo or title card anywhere in it is seen.
        ff(picDir, ['-i', out, '-vf', `fps=4/${CLIP_LEN},scale=960:540:force_original_aspect_ratio=decrease,pad=960:540:(ow-iw)/2:(oh-ih)/2,tile=2x2`, '-frames:v', '1', `${out}.jpg`]);
        used.add(id);
        return {id, kind: 'clip', title: item.title, file: path.basename(out), still: `${path.basename(out)}.jpg`};
      }
      const out = path.join(picDir, `${safeName(id)}.jpg`);
      if (!fs.existsSync(out)) await downloadImage(item, out);
      used.add(id);
      return {id, kind: 'image', title: item.title, file: path.basename(out), still: path.basename(out)};
    } catch (e) {
      log(`skipping ${item.kind} ${id}: ${e.message}`);
      return null;
    }
  }
  // Next unused visual for a segment: its own results first (a video with a clean stretch, then a picture), then the unused
  // results of the other segments, which are about the same topic (a segment that runs out never shows one picture for 20 s).
  async function spareFor(c) {
    const others = candidates.filter((x) => x !== c);
    for (const pool of [[c], [widePool], others])
      for (const kind of ['clip', 'image'])
        for (const o of pool.flatMap((x) => x.options).filter((o) => o.kind === kind && !used.has(o.id) && (kind === 'image' || starts.has(o.id)))) {
          const f = await get(o.id);
          if (f) return f;
        }
    return null;
  }
  const chosen = [];
  for (const c of candidates) {
    const ids = picks.find((p) => p.segment === c.segment)?.ids || [];
    const files = [];
    for (const id of ids.length ? ids : c.options.filter((o) => o.kind === 'image').slice(0, 1).map((o) => o.id)) {
      const f = await get(id);
      if (f) files.push(f);
    }
    // A video without a clean stretch is replaced by another of the segment's checked videos, else its next unused picture.
    while (files.length < Math.min(c.need, ids.length)) {
      const f = await spareFor(c);
      if (!f) break;
      files.push(f);
    }
    chosen.push(files);
  }

  // At most 30 tiles per sheet and per Claude call: a 10-12 minute video has 100+ visuals, and one sheet of them all made an
  // ffmpeg command line near the Windows limit and tiles too small to judge.
  async function sheetCheck(tiles, name) {
    const SHEET_MAX = 30;
    if (tiles.length <= SHEET_MAX) return sheetBatch(tiles, name);
    const bad = [];
    for (let b = 0; b < tiles.length; b += SHEET_MAX) bad.push(...(await sheetBatch(tiles.slice(b, b + SHEET_MAX), name.replace(/\.jpg$/, `-${b / SHEET_MAX + 1}.jpg`))));
    return bad;
  }
  async function sheetBatch(tiles, name) {
    const cols = 6;
    const scaled = tiles.map((t, n) => `[${n}:v]scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,drawtext=text='${n + 1}${t.f.kind === 'clip' ? ' video' : ''}':fontfile='C\\:/Windows/Fonts/arialbd.ttf':fontsize=30:fontcolor=yellow:borderw=3:x=8:y=6[t${n}]`).join(';');
    const layout = tiles.map((_, n) => `${(n % cols) * 320}_${Math.floor(n / cols) * 180}`).join('|');
    const rows = Math.ceil(tiles.length / cols);
    const stack = tiles.length === 1 ? `[t0]copy[s]` : `${tiles.map((_, n) => `[t${n}]`).join('')}xstack=inputs=${tiles.length}:layout=${layout}:fill=black[s]`;
    ff(picDir, [...tiles.flatMap((t) => ['-i', t.f.still]), '-filter_complex', `${scaled};${stack};[s]pad=${cols * 320}:${rows * 180}[o]`, '-map', '[o]', '-frames:v', '1', name]);
    const list = tiles.map((t, n) => `${n + 1}: said while it is on screen: "${segments[t.seg].text}" / ${t.f.kind} "${t.f.title}"`).join('\n');
    const {bad} = await claudeOnce(`Open ${name} with the Read tool. It shows numbered visuals chosen for a space documentary ("video" tiles show 4 frames from across the video clip; judge the clip by all 4).
${list}
Be strict about quality and subject: viewers of every age judge this channel on pictures that fit the words. Like documentary B-roll, a clear picture or video of the right subject is fine even when it does not show the exact detail being said (for example any good footage of Mars, its surface or a rover on Mars while the words are about Mars). Replace a tile if it is:
- a different place or thing than the words (Earth, the Moon or the Space Station when the words are about Mars; a spacecraft or a person when the words are about weather, sky or rocks),
- a lab, test or equipment photo, a microscope or close-up texture, or anything that needs an expert to understand,
- grey, washed out, abstract, dark, blurry or broken,
- mostly text, a chart, a diagram with labels, a logo, title card or poster,
- a talking head, interview, presenter, or people at desks or in meetings.
When a tile is clear and shows the right subject, keep it.`,
    {system: 'You are a strict picture editor for a family space documentary channel.', schema: SHEET_SCHEMA, readDir: picDir, timeoutMinutes: 10});
    return bad.filter((b) => tiles[b.tile - 1]).map((b) => ({...tiles[b.tile - 1], why: b.why}));
  }
  // Check every visual; then, round after round, refill each segment that is short of its shots with checked spares
  // (own results, then the wide subject pool, then other segments' results) until all are full or nothing is left.
  let tiles = chosen.flatMap((files, seg) => files.map((f, k) => ({seg, k, f})));
  for (let round = 1; round <= MAX_CHECK_ROUNDS && tiles.length; round++) {
    const bad = await sheetCheck(tiles, round === 1 ? 'sheet.jpg' : `sheet${round}.jpg`);
    for (const t of bad) {
      log(`rejected ${t.f.kind} ${t.f.id}: ${t.why}`);
      chosen[t.seg][t.k] = null;
    }
    tiles = [];
    for (const [seg, c] of candidates.entries()) {
      chosen[seg] = chosen[seg].filter(Boolean);
      while (chosen[seg].length < c.need && round < MAX_CHECK_ROUNDS) {
        const f = await spareFor(c);
        if (!f) break;
        tiles.push({seg, k: chosen[seg].length, f});
        chosen[seg].push(f);
      }
    }
  }
  for (const [seg, c] of candidates.entries())
    if (chosen[seg].length < c.need) log(`segment ${seg + 1}: ${chosen[seg].length} of ${c.need} shots passed the check`);
  const result = [];
  const held = [];
  for (const [i, files] of chosen.entries()) {
    let ok = files.filter(Boolean);
    held.push(!ok.length && result.length > 0);
    if (!ok.length && result.length) ok = [result.at(-1).at(-1)]; // previous visual stays on screen
    if (!ok.length) {
      // Same check as every other visual: a fallback is used only if the sheet check passes it.
      for (const f of (await nasaSearch(fallbackSearch)).slice(0, 5)) {
        byId.set(f.id, f);
        const got = await get(f.id);
        if (!got) continue;
        const [flag] = await sheetCheck([{seg: i, k: 0, f: got}], 'sheet-fallback.jpg');
        if (flag) {
          log(`fallback ${got.id} rejected: ${flag.why}`);
          continue;
        }
        ok = [got];
        break;
      }
    }
    if (!ok.length) {
      // Still nothing for the opening: open on the first shot of a later part instead of failing the whole video (a Short's
      // fallback search is its first part's own search, so it rarely finds anything new). It counts as a repeat for checkVariety.
      const later = shotFromLater(chosen, i);
      if (later) {
        ok = [later];
        held[i] = true;
        log(`segment ${i + 1}: no visual of its own; opening on a later part's shot`);
      }
    }
    if (!ok.length) throw new Error(`no usable visual for the first part (searches: ${segments[i].search}, ${fallbackSearch})`);
    result.push(ok);
  }
  checkVariety(held, timing);
  writeJson(picksFile, {inputHash, picks: result});
  return result;
}

// Variety check: a segment with no visual of its own keeps the previous one on screen. When that covers more than half of the
// video (an archive blocked our downloads, or a thin topic), the video would show the same shot for minutes, so it is refused
// and the item fails this attempt instead of being made. held[i]: segment i shows the previous visual; timing[i].len: seconds.
export const MAX_HELD_SHARE = 0.5;
// The first shot of the first part after segment i that has one (chosen[j]: that part's shots, null for a rejected one), or null.
export const shotFromLater = (chosen, i) => chosen.slice(i + 1).flat().find(Boolean) || null;
export function checkVariety(held, timing) {
  const total = timing.reduce((n, t) => n + t.len, 0);
  const heldSeconds = timing.reduce((n, t, i) => n + (held[i] ? t.len : 0), 0);
  if (total > 0 && heldSeconds / total > MAX_HELD_SHARE)
    throw new Error(`too few different visuals: ${Math.round((100 * heldSeconds) / total)}% of the video would keep an earlier shot on screen (limit ${MAX_HELD_SHARE * 100}%); not making it`);
}

// ---------- music: a slow ambient pad (Am - F - C - G), made sample by sample ----------
export async function music(file, total) {
  const {RawAudio} = require('@huggingface/transformers');
  const RATE = 48000, BAR = 8;
  const chords = [[220, 261.63, 329.63], [174.61, 220, 261.63], [196, 261.63, 329.63], [196, 246.94, 293.66]];
  const pcm = new Float32Array(Math.ceil(total * RATE));
  for (let j = 0; j < pcm.length; j++) {
    const t = j / RATE;
    const bar = Math.floor(t / BAR);
    const inBar = t - bar * BAR;
    const env = Math.min(1, inBar / 2.5) * Math.min(1, (BAR - inBar) / 2.5) * 0.6 + 0.4 * Math.min(1, t / 3);
    let v = 0;
    for (const f of chords[bar % 4]) v += Math.sin(2 * Math.PI * f * t) + 0.3 * Math.sin(2 * Math.PI * f * 2.003 * t) + 0.5 * Math.sin(2 * Math.PI * f * 0.5 * t);
    pcm[j] = 0.06 * env * v * (0.85 + 0.15 * Math.sin(2 * Math.PI * 0.1 * t));
  }
  await new RawAudio(pcm, RATE).save(file);
  return file;
}

// ---------- captions ----------
export const assTime = (s) => {
  const cs = Math.max(0, Math.round(s * 100));
  return `${Math.floor(cs / 360000)}:${String(Math.floor(cs / 6000) % 60).padStart(2, '0')}:${String(Math.floor(cs / 100) % 60).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};
const assText = (s) => s.replace(/[{}\\]/g, '').replace(/\n/g, '\\N');

// ---------- render ----------
// Level of the background sound bed in the final mix (the bed itself peaks at -18 dBFS).
export const AMBIENCE_LEVEL = 0.35;
// layout: {W, H, styles, longChars, smallSize, hook?, endLine?}. Writes output/<name>.mp4 through a checked temp file.
export async function render(dir, segments, timing, picks, layout, name, {maxDuration} = {}) {
  const work = path.join(dir, 'work');
  const outDir = path.join(dir, 'output');
  fs.mkdirSync(work, {recursive: true});
  fs.mkdirSync(outDir, {recursive: true});
  const final = path.join(outDir, `${name}.mp4`);
  const stamp = path.join(work, 'render.json');
  // Background sound: chosen from what is on screen (banyan-tales/tools/ambience.mjs); part of the cache key.
  const kinds = kindsFor(segments);
  const inputHash = hash(picks, timing, layout, FADE, 'v3', AMBIENCE_VERSION, kinds, AMBIENCE_SEED);
  // A video already sent (or being sent) to YouTube is never rendered again: upload() refuses changed media.
  if (['upload-attempt.json', 'youtube.json'].some((f) => fs.existsSync(path.join(outDir, f)))) {
    if (fs.existsSync(final)) return final;
    throw new Error(`${outDir} was already sent to YouTube but ${name}.mp4 is missing; not rendering it again`);
  }
  // Renders made before the background sound (key without it) are kept as they are.
  if (fs.existsSync(final) && (cached(stamp, inputHash) || cached(stamp, hash(picks, timing, layout, FADE, 'v3')))) return final;
  fs.rmSync(final, {force: true});
  const {W, H} = layout;
  const tail = 1.5;
  const total = timing.reduce((n, t) => n + t.len, 0) + tail;

  // Shots: each picture or clip fits inside the frame over a blurred, darker copy of itself; pictures get a slow zoom (alternating
  // in/out), clips play at normal speed and hold their last frame if the shot is longer than the clip.
  log('render: shots');
  // A segment plays its clips first (each at most its real length), then its pictures for the rest of the time. Only a segment
  // with no picture holds a clip's last frame; frozen frames do not count as moving footage.
  const shots = [];
  for (const [i, t] of timing.entries()) {
    const segLen = t.len + (i === timing.length - 1 ? tail : 0);
    const vids = picks[i].filter((p) => p.kind === 'clip'), imgs = picks[i].filter((p) => p.kind !== 'clip');
    const clipLen = imgs.length ? Math.min(CLIP_LEN, segLen / picks[i].length) : segLen / vids.length;
    for (const p of vids) shots.push({file: p.file, kind: 'clip', len: clipLen, motion: Math.min(clipLen, CLIP_LEN)});
    for (const p of imgs) shots.push({file: p.file, kind: 'image', len: (segLen - clipLen * vids.length) / imgs.length, motion: 0});
  }
  const clips = [];
  for (const [k, s] of shots.entries()) {
    const len = s.len + (k < shots.length - 1 ? FADE : 0); // every shot overlaps the next by FADE
    const frames = Math.ceil(len * FPS);
    const z = k % 2 === 0 ? `1+0.10*on/${frames}` : `1.10-0.10*on/${frames}`;
    const clip = path.join(work, `shot${String(k).padStart(3, '0')}.mp4`);
    const fit = `[0:v]split[a][b];[a]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=30:3,eq=brightness=-0.15[bg];` +
      `[b]scale=${W}:${H}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2`;
    const motion = s.kind === 'clip'
      ? `,fps=${FPS},tpad=stop_mode=clone:stop_duration=${len.toFixed(2)},format=yuv420p`
      : `,scale=${W * 2}:${H * 2},zoompan=z='${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${W}x${H}:fps=${FPS},format=yuv420p`;
    ff(work, ['-i', path.join(dir, 'pictures', s.file), '-filter_complex', fit + motion,
      '-frames:v', String(frames), '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', clip]);
    clips.push({clip, len});
  }
  // Crossfades, joined in groups of 8 so ffmpeg never holds dozens of inputs at once.
  log('render: joining');
  const join = (items, out) => {
    if (items.length === 1) return fs.copyFileSync(items[0].clip, out), {clip: out, len: items[0].len};
    let filter = '';
    let last = '[0:v]';
    let offset = 0;
    for (let c = 1; c < items.length; c++) {
      offset += items[c - 1].len - FADE;
      const label = c === items.length - 1 ? '[v]' : `[x${c}]`;
      filter += `${last}[${c}:v]xfade=transition=fade:duration=${FADE}:offset=${offset.toFixed(3)}${label};`;
      last = label;
    }
    ff(work, [...items.flatMap((c) => ['-i', c.clip]), '-filter_complex', filter.slice(0, -1), '-map', '[v]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', out]);
    // A joined group still overlaps the next group by FADE (its last shot kept its extra FADE).
    return {clip: out, len: items.reduce((n, c) => n + c.len, 0) - FADE * (items.length - 1)};
  };
  const groups = [];
  for (let g = 0; g < clips.length; g += 8) groups.push(join(clips.slice(g, g + 8), path.join(work, `group${g / 8}.mp4`)));
  const joined = join(groups, path.join(work, 'joined.mp4'));

  // Voice track, captions, music.
  fs.writeFileSync(path.join(work, 'voice.txt'), timing.map((_, i) => `file '${path.join(dir, 'voice', `${i}.wav`).replaceAll('\\', '/')}'`).join('\n'));
  ff(work, ['-f', 'concat', '-safe', '0', '-i', 'voice.txt', '-ar', '48000', '-ac', '1', 'voice.wav']);
  const events = [];
  let start = 0;
  for (const t of timing) {
    // Each caption is one whole sentence, on screen exactly while its own voice clip plays; long ones get a smaller font.
    // With layout.capWords, a sentence is shown a few words at a time instead, each chunk timed by its share of the letters.
    for (const cap of t.caps) {
      if (!layout.capWords) {
        events.push(`Dialogue: 1,${assTime(start + cap.start)},${assTime(start + cap.end)},Cap,,0,0,0,,${cap.text.length > layout.longChars ? `{\\fs${layout.smallSize}}` : ''}${assText(cap.text)}`);
        continue;
      }
      const words = cap.text.split(/\s+/).filter(Boolean);
      const chunks = [];
      for (let w = 0; w < words.length; w += layout.capWords) chunks.push(words.slice(w, w + layout.capWords).join(' '));
      const letters = chunks.reduce((n, c) => n + c.length, 0);
      let at = start + cap.start;
      for (const c of chunks) {
        const end = at + ((cap.end - cap.start) * c.length) / letters;
        events.push(`Dialogue: 1,${assTime(at)},${assTime(end)},Cap,,0,0,0,,${assText(c)}`);
        at = end;
      }
    }
    start += t.len;
  }
  if (layout.hook) events.push(`Dialogue: 2,${assTime(0.2)},${assTime(3.2)},Hook,,0,0,0,,${assText(layout.hook)}`);
  if (layout.endLine) events.push(`Dialogue: 2,${assTime(total - 2.6)},${assTime(total)},End,,0,0,0,,${assText(layout.endLine)}`);
  fs.writeFileSync(path.join(work, 'captions.ass'), `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
${layout.styles.join('\n')}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`);
  await music(path.join(work, 'music.wav'), total);
  const sound = ambienceTrack(path.join(work, 'ambience.wav'), kinds, timing.map((t) => t.len), {tail, seed: AMBIENCE_SEED});
  const share = Object.entries(sound.share).sort((a, b) => b[1] - a[1]).map(([k, sec]) => `${k} ${Math.round((100 * sec) / total)}%`).join(', ');
  log(`render: sound ${share}; ${sound.whooshes.length} whooshes`);
  log('render: final mix');
  const tmp = path.join(work, `${name}.tmp.mp4`);
  ff(work, ['-i', joined.clip, '-i', 'voice.wav', '-i', 'music.wav', '-i', 'ambience.wav', '-filter_complex',
    `[0:v]ass=captions.ass,fade=t=in:d=0.6,fade=t=out:st=${(total - 1.2).toFixed(2)}:d=1.2[v];` +
    `[2:a]volume=0.5,afade=t=in:d=3,afade=t=out:st=${(total - 3).toFixed(2)}:d=3[m];` +
    `[3:a]volume=${AMBIENCE_LEVEL},afade=t=in:d=3,afade=t=out:st=${(total - 3).toFixed(2)}:d=3[b];` +
    `[1:a]apad[vo];[vo][m][b]amix=inputs=3:normalize=0:duration=longest,atrim=0:${total.toFixed(2)}[a]`,
    '-map', '[v]', '-map', '[a]', '-t', total.toFixed(2), '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', tmp]);
  promoteVideo(tmp, final, {width: W, height: H, expected: total, maxDuration});
  for (const c of [...clips, ...groups]) fs.rmSync(c.clip, {force: true});
  const clipSeconds = shots.reduce((n, x) => n + x.motion, 0);
  log(`render: ${clipSeconds.toFixed(0)} s of ${total.toFixed(0)} s is moving NASA footage`);
  writeJson(stamp, {inputHash, total, clipSeconds, pictureSeconds: total - clipSeconds, sound: {kinds, share: sound.share, whooshes: sound.whooshes}});
  return final;
}

// ---------- upload text in the uploader's format (banyan-tales/tools/youtube.mjs) ----------
// YouTube refuses a title over 100 characters, a description over 5,000 bytes, < or > in either, and tags over 500 characters
// in total (a tag with a space counts its quotes). Tags are trimmed to 450, leaving room for the uploader's ref-<key> tag; a title or
// description over the limit fails the build here instead of an upload that YouTube refuses on every run.
const tagLength = (tags) => tags.reduce((n, t) => n + t.length + (t.includes(' ') ? 2 : 0), 0) + Math.max(0, tags.length - 1);
export function writeUploadMd(dir, f) {
  const clean = (s) => s.replace(/[<>]/g, '');
  const title = clean(f.title), description = clean(f.description);
  if ([...title].length > 100) throw new Error(`title is ${[...title].length} characters; YouTube allows 100: ${title}`);
  if (Buffer.byteLength(description) > 5000) throw new Error(`description is ${Buffer.byteLength(description)} bytes; YouTube allows 5,000`);
  // Split and trimmed exactly as the uploader reads the Tags block (it splits on every comma), so the length is what YouTube gets.
  const tags = f.tags.flatMap((t) => clean(t).split(',')).map((t) => t.trim()).filter(Boolean);
  while (tags.length && tagLength(tags) > 450) tags.pop();
  const block = (name, value) => (value ? `## ${name}\n\`\`\`\n${value}\n\`\`\`\n\n` : '');
  const md = `# Upload pack · ${title}\n\n` + block('Title', title) + block('Description', description) + block('Tags', tags.join(', ')) +
    block('Playlist', f.playlist) + block('PlaylistDescription', f.playlistDescription) + block('Audience', 'general') + block('Category', '28');
  const file = path.join(dir, 'output', 'upload.md');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(`${file}.tmp`, md);
  fs.renameSync(`${file}.tmp`, file);
}

// One line per distinct visual. With maxBytes, lines are added while they and the "and N more" notice fit; if not even the notice
// fits, only the notice is returned (writeUploadMd's 5,000-byte check then decides).
export function credits(picks, maxBytes = Infinity) {
  const lines = [...new Map(picks.flat().map((p) => [p.id, p.title])).entries()].map(([id, title]) => `- ${title} (${id})`);
  const all = lines.join('\n');
  if (Buffer.byteLength(all) <= maxBytes) return all;
  const kept = [];
  let used = 0;
  for (const line of lines) {
    const notice = `- and ${lines.length - kept.length - 1} more from images.nasa.gov`;
    const add = Buffer.byteLength(line) + 1;
    if (used + add + Buffer.byteLength(notice) > maxBytes) break;
    kept.push(line);
    used += add;
  }
  return [...kept, `- and ${lines.length - kept.length} more from images.nasa.gov`].join('\n');
}
