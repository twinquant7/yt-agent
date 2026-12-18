// Free AI voices for an episode (Kokoro, runs on this PC). One file per spoken line, numbered like the recording sheet.
//   node tools/voices.mjs episodes/01-monkey-and-crocodile [--only 3,10] [--force]
// Writes <episode>/voices-ai/NN-role.wav. Real recordings in <episode>/voices/ always win over these when the video is built.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {env, RawAudio} from '@huggingface/transformers';
import {KokoroTTS} from 'kokoro-js';
import {fileBase, parseLines, speechParts} from './lines.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
// pitch > 1 = higher (rubberband keeps the speed): the children are adult voices raised to sound younger.
const CAST = {
  DADA: {voice: 'am_michael', speed: 0.88, pitch: 0.93},
  CROCODILE: {voice: 'am_fenrir', speed: 0.85, pitch: 0.86},
  MONKEY: {voice: 'am_puck', speed: 1.08, pitch: 1.12},
  'MRS CROCODILE': {voice: 'bf_emma', speed: 0.95, pitch: 1.0},
  ANU: {voice: 'af_heart', speed: 1.04, pitch: 1.2},
  CHIKU: {voice: 'af_nicole', speed: 1.08, pitch: 1.3},
  // Voice types for the daily one-minute stories (lines.mjs ROLES).
  HERO: {voice: 'am_puck', speed: 1.08, pitch: 1.12},
  BIG: {voice: 'am_fenrir', speed: 0.85, pitch: 0.86},
  LADY: {voice: 'bf_emma', speed: 0.95, pitch: 1.0},
  GIRL: {voice: 'af_heart', speed: 1.04, pitch: 1.2},
  BOY: {voice: 'af_nicole', speed: 1.08, pitch: 1.3},
  OLD: {voice: 'bm_george', speed: 0.9, pitch: 0.95},
  NARRATOR: {voice: 'af_bella', speed: 0.95, pitch: 1.0},
};

const [episodeArg, ...flags] = process.argv.slice(2);
const only = flags.includes('--only') ? flags[flags.indexOf('--only') + 1].split(',').map(Number) : null;
const force = flags.includes('--force');
const episode = path.resolve(ROOT, episodeArg);
const outDir = path.join(episode, 'voices-ai');
fs.mkdirSync(outDir, {recursive: true});

env.cacheDir = path.join(ROOT, 'tools', 'kokoro-model');
const tts = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {dtype: 'q8', device: 'cpu'});
const RATE = 24000;

async function speak(text, role) {
  const {voice, speed} = CAST[role];
  const chunks = [];
  for (const part of speechParts(text)) {
    if (part.pause) chunks.push(new Float32Array(Math.round(part.pause * RATE)));
    else chunks.push((await tts.generate(part.say, {voice, speed})).audio);
  }
  const all = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  chunks.reduce((o, c) => (all.set(c, o), o + c.length), 0);
  return all;
}

const ff = (args) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], {windowsHide: true});

for (const line of parseLines(path.join(episode, 'script.md'))) {
  if (only && !only.includes(line.n)) continue;
  const out = path.join(outDir, `${fileBase(line)}.wav`);
  if (fs.existsSync(out) && !force) continue;
  const roles = line.role === 'ANU & CHIKU' ? ['ANU', 'CHIKU'] : [line.role];
  const raws = [];
  for (const role of roles) {
    const raw = path.join(outDir, `_${line.n}-${role}.raw.wav`);
    await new RawAudio(await speak(line.text, role), RATE).save(raw);
    const shifted = raw.replace('.raw.wav', '.wav');
    ff(['-i', raw, '-af', `rubberband=pitch=${CAST[role].pitch}`, '-ar', '48000', '-ac', '1', shifted]);
    fs.rmSync(raw);
    raws.push(shifted);
  }
  // Two characters speaking together are mixed; then every line gets the same loudness.
  const mix = raws.length > 1 ? ['-filter_complex', `amix=inputs=${raws.length}:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11`] : ['-af', 'loudnorm=I=-16:TP=-1.5:LRA=11'];
  ff([...raws.flatMap((r) => ['-i', r]), ...mix, '-ar', '48000', '-ac', '1', out]);
  raws.forEach((r) => fs.rmSync(r));
  console.log(`line ${line.n} (${line.role}): ${path.basename(out)}`);
}
