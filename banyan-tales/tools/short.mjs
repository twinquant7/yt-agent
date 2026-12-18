// Builds an episode's vertical Short (1080x1920, under 60 s) from <episode>/short/short.json:
//   {"segments": [{"image": "01.png", "lines": [20], "hook": "Who will help her?"}, ...], "endCard": "Full story on Banyan Tales"}
// "hook" (optional): a big caption in a coloured box at the top while that picture is on screen.
// Pictures come from <episode>/short/scenes/, voices from the episode (recorded first, then AI). Big burned-in captions,
// because most Shorts are watched muted. Output: <episode>/short/output/short.mp4
//   node tools/short.mjs episodes/01-monkey-and-crocodile
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {parseLines, speechParts, voiceFile} from './lines.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const episode = path.resolve(ROOT, process.argv[2]);
const dir = path.join(episode, 'short');
const out = path.join(dir, 'output');
const work = path.join(out, 'work');
fs.mkdirSync(work, {recursive: true});
const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'short.json'), 'utf8'));

const FPS = 30;
const FADE = 0.4;
const LEAD = 0.4;
const GAP = 0.35;
const END_CARD = 2.6; // seconds the closing card stays after the last line

const ff = (args, cwd) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], {windowsHide: true, cwd, maxBuffer: 1 << 26});
const dur = (f) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString().trim());
const silence = (s, f) => ff(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', s.toFixed(3), f]);
const lines = Object.fromEntries(parseLines(path.join(episode, 'script.md')).map((l) => [l.n, l]));

// 1. Audio per segment + caption cues. Long lines are split into ~5-word captions timed by word count.
const cues = [];
const segs = [];
let t = 0;
for (const [i, seg] of cfg.segments.entries()) {
  const parts = [];
  let offset = 0;
  const add = (file, seconds) => {
    parts.push(file);
    offset += seconds;
  };
  silence(LEAD, path.join(work, `s${i}_lead.wav`));
  add(path.join(work, `s${i}_lead.wav`), LEAD);
  seg.lines.forEach((n, k) => {
    const norm = path.join(work, `line_${n}.wav`);
    ff(['-i', voiceFile(episode, lines[n]).file, '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11', '-ar', '48000', '-ac', '1', norm]);
    const d = dur(norm);
    const words = speechParts(lines[n].text).filter((p) => p.say).map((p) => p.say).join(' ').split(' ');
    const chunks = [];
    for (let w = 0; w < words.length; w += 5) chunks.push(words.slice(w, w + 5).join(' '));
    let c0 = t + offset;
    for (const chunk of chunks) {
      const len = (d * chunk.split(' ').length) / words.length;
      cues.push({start: c0, end: c0 + len, text: chunk});
      c0 += len;
    }
    add(norm, d);
    if (k < seg.lines.length - 1) {
      silence(GAP, path.join(work, `s${i}_gap${k}.wav`));
      add(path.join(work, `s${i}_gap${k}.wav`), GAP);
    }
  });
  const tail = i === cfg.segments.length - 1 ? END_CARD : GAP;
  silence(tail, path.join(work, `s${i}_tail.wav`));
  add(path.join(work, `s${i}_tail.wav`), tail);
  const audio = path.join(work, `seg_${i}.wav`);
  ff([...parts.flatMap((p) => ['-i', p]), '-filter_complex', `concat=n=${parts.length}:v=0:a=1`, audio]);
  segs.push({image: path.join(dir, 'scenes', seg.image), start: t, duration: dur(audio), audio, hook: seg.hook});
  t += segs.at(-1).duration;
}

// 2. Vertical clips with a slow zoom.
for (const [i, s] of segs.entries()) {
  const len = s.duration + (i < segs.length - 1 ? FADE : 0);
  const frames = Math.ceil(len * FPS);
  const z = i % 2 === 0 ? `1+0.10*on/${frames}` : `1.10-0.10*on/${frames}`;
  s.clip = path.join(work, `clip_${i}.mp4`);
  ff(['-loop', '1', '-i', s.image, '-t', len.toFixed(3), '-vf',
    `scale=2160:3840:force_original_aspect_ratio=increase,crop=2160:3840,zoompan=z='${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=1080x1920:fps=${FPS},format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-an', s.clip]);
}

// 3. Captions (ASS: big yellow words with a thick outline, above the Shorts buttons) + closing card.
const ts = (s) => {
  const cs = Math.round(s * 100);
  return `${Math.floor(cs / 360000)}:${String(Math.floor(cs / 6000) % 60).padStart(2, '0')}:${String(Math.floor(cs / 100) % 60).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};
const ass = [
  '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 1080', 'PlayResY: 1920', '',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
  'Style: Cap,Arial Black,76,&H0021D2FF,&H000000FF,&H00101010,&H80000000,1,0,0,0,100,100,0,0,1,7,2,2,60,60,430,1',
  'Style: Hook,Arial Black,70,&H00FFFFFF,&H000000FF,&H00A03CFF,&H00000000,1,0,0,0,100,100,0,0,3,22,0,8,90,90,170,1',
  'Style: End,Arial Black,84,&H00FFFFFF,&H000000FF,&H00101010,&H80000000,1,0,0,0,100,100,0,0,1,8,3,5,60,60,0,1',
  '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ...segs.filter((s) => s.hook).map((s) => `Dialogue: 2,${ts(s.start)},${ts(s.start + s.duration)},Hook,,0,0,0,,${s.hook.replace(/[{}]/g, '')}`),
  ...cues.map((c) => `Dialogue: 0,${ts(c.start)},${ts(c.end)},Cap,,0,0,0,,${c.text.replace(/[{}]/g, '')}`),
  `Dialogue: 1,${ts(t - END_CARD)},${ts(t)},End,,0,0,0,,${cfg.endCard}`,
].join('\n');
fs.writeFileSync(path.join(work, 'captions.ass'), ass);

// 4. Join: cross-fades, narration, captions burned in (relative path keeps the subtitles filter free of Windows escaping).
let chain = '';
let last = '[0:v]';
segs.slice(1).forEach((s, i) => {
  chain += `${last}[${i + 1}:v]xfade=transition=fade:duration=${FADE}:offset=${s.start.toFixed(3)}[v${i + 1}];`;
  last = `[v${i + 1}]`;
});
chain += `${last}subtitles=captions.ass[vout]`;
const narration = path.join(work, 'narration.wav');
ff([...segs.flatMap((s) => ['-i', s.audio]), '-filter_complex', `concat=n=${segs.length}:v=0:a=1`, narration]);
const mp4 = path.join(out, 'short.mp4');
ff([...segs.flatMap((s) => ['-i', path.basename(s.clip)]), '-i', 'narration.wav', '-filter_complex', chain, '-map', '[vout]', '-map', `${segs.length}:a`,
  '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-shortest', mp4], work);
console.log(`short: ${mp4} (${dur(mp4).toFixed(1)} s)`);
