// Builds the episode video: each scene picture with a slow zoom/pan, that scene's voice lines in order,
// soft cross-fades between scenes, plus an English subtitle file.
//   node tools/video.mjs episodes/01-monkey-and-crocodile
// Voices: a real recording in <episode>/voices/NN-*.* is used when present, otherwise <episode>/voices-ai/NN-role.wav.
// Output: <episode>/output/episode.mp4 and episode.en.srt
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {parseLines, speechParts, voiceFile} from './lines.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const episode = path.resolve(ROOT, process.argv[2]);
const out = path.join(episode, 'output');
const work = path.join(out, 'work');
fs.mkdirSync(work, {recursive: true});

const FPS = 30;
const FADE = 0.6; // cross-fade between scenes (s)
const LEAD = 0.7; // quiet before the first line of a scene
const GAP = 0.45; // between lines
const TAIL = 0.9; // after the last line of a scene
const NO_LINES = 5; // scenes without speech (title sting)

const ff = (args) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], {windowsHide: true, maxBuffer: 1 << 26});
const dur = (f) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString().trim());

const lines = parseLines(path.join(episode, 'script.md'));
const sceneCount = Math.max(...JSON.parse(fs.readFileSync(path.join(episode, 'scenes.json'), 'utf8')).scenes.map((s) => s.n));
const silence = (seconds, file) => ff(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', seconds.toFixed(3), file]);

// 1. Audio per scene, and the subtitle cues, on one timeline.
const scenes = [];
const cues = [];
let t = 0;
let recordedCount = 0;
for (let n = 1; n <= sceneCount; n++) {
  const own = lines.filter((l) => l.scene === n);
  const parts = [];
  let offset = 0;
  if (own.length) {
    silence(LEAD, path.join(work, `s${n}_lead.wav`));
    parts.push(path.join(work, `s${n}_lead.wav`));
    offset = LEAD;
    own.forEach((line, i) => {
      const v = voiceFile(episode, line);
      if (v.source === 'recorded') recordedCount++;
      const norm = path.join(work, `line_${line.n}.wav`);
      ff(['-i', v.file, '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', '-ar', '48000', '-ac', '1', norm]);
      const d = dur(norm);
      const text = speechParts(line.text).filter((p) => p.say).map((p) => p.say).join(' ');
      cues.push({start: t + offset, end: t + offset + d, text});
      parts.push(norm);
      offset += d;
      if (i < own.length - 1) {
        silence(GAP, path.join(work, `s${n}_gap${i}.wav`));
        parts.push(path.join(work, `s${n}_gap${i}.wav`));
        offset += GAP;
      }
    });
    silence(TAIL, path.join(work, `s${n}_tail.wav`));
    parts.push(path.join(work, `s${n}_tail.wav`));
    offset += TAIL;
  } else {
    silence(NO_LINES, path.join(work, `s${n}_only.wav`));
    parts.push(path.join(work, `s${n}_only.wav`));
    offset = NO_LINES;
  }
  const audio = path.join(work, `scene_${n}.wav`);
  ff([...parts.flatMap((p) => ['-i', p]), '-filter_complex', `concat=n=${parts.length}:v=0:a=1`, '-ar', '48000', '-ac', '1', audio]);
  const d = dur(audio);
  scenes.push({n, start: t, duration: d, audio});
  t += d;
}

// 2. One clip per scene: slow zoom in or out (alternating) with a gentle drift, 1920x1080.
// Each clip runs FADE seconds longer than its scene so the cross-fade overlaps the next scene's quiet lead-in.
for (const [i, s] of scenes.entries()) {
  const len = s.duration + (i < scenes.length - 1 ? FADE : 0);
  const frames = Math.ceil(len * FPS);
  const zoomIn = i % 2 === 0;
  const z = zoomIn ? `1+0.12*on/${frames}` : `1.12-0.12*on/${frames}`;
  const x = `iw/2-(iw/zoom/2)+${i % 4 < 2 ? '' : '-'}40*on/${frames}`;
  const img = path.join(episode, 'scenes', `${String(s.n).padStart(2, '0')}.png`);
  s.clip = path.join(work, `clip_${s.n}.mp4`);
  ff([
    '-loop', '1', '-i', img, '-t', len.toFixed(3),
    '-vf', `scale=3840:-2,zoompan=z='${z}':x='${x}':y='ih/2-(ih/zoom/2)':d=${frames}:s=1920x1080:fps=${FPS},format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-an', s.clip,
  ]);
  process.stdout.write(`scene ${s.n} `);
}

// 3. Cross-fade the clips, lay the narration under them.
const inputs = scenes.flatMap((s) => ['-i', s.clip]);
let chain = '';
let last = '[0:v]';
scenes.slice(1).forEach((s, i) => {
  const label = `[v${i + 1}]`;
  chain += `${last}[${i + 1}:v]xfade=transition=fade:duration=${FADE}:offset=${s.start.toFixed(3)}${label};`;
  last = label;
});
const narration = path.join(work, 'narration.wav');
ff([...scenes.flatMap((s) => ['-i', s.audio]), '-filter_complex', `concat=n=${scenes.length}:v=0:a=1`, narration]);
const mp4 = path.join(out, 'episode.mp4');
ff([...inputs, '-i', narration, '-filter_complex', chain.replace(/;$/, ''), '-map', last, '-map', `${scenes.length}:a`,
  '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-shortest', mp4]);

// 4. Subtitles.
const stamp = (s) => {
  const ms = Math.round(s * 1000);
  const p = (v, w = 2) => String(v).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
fs.writeFileSync(path.join(out, 'episode.en.srt'), cues.map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.end)}\n${c.text}\n`).join('\n'));

console.log(`\nvideo: ${mp4} (${dur(mp4).toFixed(1)} s, ${recordedCount} recorded + ${lines.length - recordedCount} AI voice lines)`);
