// Tests for the background sound bed (tools/ambience.mjs). No ffmpeg, no network.
//   node --test tests/ambience.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {RATE, ambience, ambienceTrack, kindsFor, soundFor, whoosh} from '../tools/ambience.mjs';

const PEAK = 10 ** (-18 / 20);
const maxAbs = (a, from = 0, to = a.length) => {
  let m = 0;
  for (let i = from; i < to; i++) m = Math.max(m, Math.abs(a[i]));
  return m;
};

test('soundFor: priority order, whole words only, nothing matched -> none', () => {
  assert.equal(soundFor('Rocket launch over the sea'), 'rumble'); // rumble beats waves
  assert.equal(soundFor('Submarine crew in the torpedo room under the ocean'), 'engine'); // engine beats waves
  assert.equal(soundFor('Storm over the ocean liner deck'), 'rain');
  assert.equal(soundFor('Expedition ship frozen in Antarctic ice'), 'wind'); // wind beats waves
  assert.equal(soundFor('Titanic lifeboat 1912'), 'waves');
  assert.equal(soundFor('Astronaut on the space station'), 'space');
  assert.equal(soundFor('Officer on the starboard side'), 'none'); // "starboard" is not "star"
  assert.equal(soundFor('A train-station clock'), 'engine'); // hyphen splits words
  assert.equal(soundFor('Portrait of Thomas Andrews'), 'none');
  // Every listed word in its plural, -ing and -ed forms (table), with the same priority.
  for (const [text, kind] of [
    ['launching over the sea', 'rumble'], ['bombing of the docks', 'rumble'], ['volcanoes', 'rumble'], ['rockets', 'rumble'],
    ['factory machinery', 'engine'], ['locomotives', 'engine'], ['submarines', 'engine'], ['propellers turning', 'engine'],
    ['raining', 'rain'], ['storms', 'rain'], ['snowing', 'wind'], ['deserts', 'wind'], ['mountains', 'wind'],
    ['shipping lanes', 'waves'], ['sailing', 'waves'], ['beaches', 'waves'], ['harbours', 'waves'], ['icebergs', 'waves'],
    ['moons', 'space'], ['orbiting', 'space'], ['planets', 'space'], ['galaxies', 'space'], ['stations', 'space'],
    ['starboard bow', 'none'], ['seashell', 'none'], ['mainship', 'none'],
  ]) assert.equal(soundFor(text), kind, text);
  assert.equal(soundFor('Bombing of the docks'), 'rumble');
  assert.equal(soundFor('Factory machinery'), 'engine');
  assert.equal(soundFor('Two lifeboats'), 'waves');
  assert.equal(soundFor(''), 'none');
  assert.equal(soundFor(undefined), 'none');
});

test('kindsFor: uses what is on screen (visual + search), never the narration', () => {
  const segs = [
    {text: "They won't feel rain or see rockets", visual: 'Sealed habitat door on Mars', search: 'Mars habitat'},
    {text: 'The sea was calm', visual: 'Portrait of the captain', search: 'captain portrait 1912'},
  ];
  assert.deepEqual(kindsFor(segs), ['space', 'none']);
});

test('every sound has the same average level (-30 dBFS) before limiting', () => {
  for (const k of ['waves', 'wind', 'rain', 'engine', 'rumble', 'space']) {
    const {pcm} = ambience([k], [20], {seed: 5, tail: 0});
    const rms = Math.sqrt(pcm.reduce((x, v) => x + v * v, 0) / pcm.length);
    const db = 20 * Math.log10(rms);
    assert.ok(db > -32 && db < -29.5, `${k}: ${db.toFixed(1)} dBFS`);
  }
});

test('ambience: exact length, deterministic, peak at most -18 dBFS, silence inside none', () => {
  const kinds = ['waves', 'none', 'space'], lens = [10, 10, 10];
  const a = ambience(kinds, lens, {seed: 1});
  const b = ambience(kinds, lens, {seed: 1});
  assert.equal(a.pcm.length, Math.round(31.5 * RATE));
  assert.equal(a.total, 31.5);
  assert.deepEqual(Buffer.from(a.pcm.buffer), Buffer.from(b.pcm.buffer));
  assert.ok(maxAbs(a.pcm) <= PEAK + 1e-6, `peak ${maxAbs(a.pcm)}`);
  assert.ok(maxAbs(a.pcm, 2 * RATE, 9 * RATE) > PEAK / 20, 'waves audible');
  assert.ok(maxAbs(a.pcm, 21 * RATE, 30 * RATE) > PEAK / 50, 'space audible');
  // 'none' from 10 s to 20 s: the fade may reach 0.5 s in, a whoosh 0.35 s before 20 s; the middle is silent.
  assert.equal(maxAbs(a.pcm, Math.round(10.6 * RATE), Math.round(19.5 * RATE)), 0);
  assert.notDeepEqual(Buffer.from(ambience(kinds, lens, {seed: 2}).pcm.buffer), Buffer.from(a.pcm.buffer));
  assert.deepEqual(a.share, {waves: 10, none: 10, space: 11.5});
});

test('ambience: a change of sound cross-fades (no jump at the boundary); the same sound continues across segments', () => {
  // Level in 50 ms windows across the change: it glides (no window more than twice or half the one before).
  const {pcm} = ambience(['waves', 'wind'], [10, 10], {seed: 3});
  const rms = (from) => Math.sqrt(pcm.subarray(from, from + RATE / 20).reduce((x, v) => x + v * v, 0) / (RATE / 20));
  const levels = [];
  for (let t = 9.2; t < 10.8; t += 0.05) levels.push(rms(Math.round(t * RATE)));
  for (let i = 1; i < levels.length; i++) assert.ok(levels[i] / levels[i - 1] < 2 && levels[i] / levels[i - 1] > 0.5, `step ${i}: ${levels[i - 1]} -> ${levels[i]}`);
  // Both sounds are at the same average level.
  const r1 = rms(5 * RATE), r2 = rms(15 * RATE);
  assert.ok(r1 > 0 && r2 > 0);
  const one = ambience(['waves', 'waves'], [10, 10], {seed: 3}), whole = ambience(['waves'], [20], {seed: 3});
  assert.deepEqual(Buffer.from(one.pcm.buffer), Buffer.from(whole.pcm.buffer));
  assert.deepEqual(one.whooshes, []);
});

test('whooshes: only at a change of sound, never within 8 s of the previous one, and into or out of none', () => {
  // Changes at 10 s and 12 s (2 s apart) -> one whoosh; 24 s (into none) and 40 s (out of none) -> one each;
  // same-kind boundaries (14 s, 30 s) -> none.
  const r = ambience(['waves', 'wind', 'space', 'space', 'none', 'none', 'waves'], [10, 2, 2, 10, 6, 10, 5], {seed: 1});
  assert.deepEqual(r.whooshes.map((t) => +t.toFixed(2)), [9.65, 23.65, 39.65]);
  // 'none' at both ends: whoosh into and out of it when the gap allows.
  const n = ambience(['none', 'rumble', 'none'], [9, 9, 9], {seed: 1});
  assert.deepEqual(n.whooshes.map((t) => +t.toFixed(2)), [8.65, 17.65]);
  // A whoosh never starts before 0 s.
  assert.deepEqual(ambience(['none', 'waves'], [0.2, 5], {seed: 1}).whooshes, []);
});

test('ambienceTrack: writes a 48 kHz mono 16-bit WAV of the right length', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amb-'));
  const f = path.join(dir, 'a.wav');
  const r = ambienceTrack(f, ['engine', 'rain'], [3, 3]);
  const buf = fs.readFileSync(f);
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.readUInt16LE(22), 1);
  assert.equal(buf.readUInt32LE(24), 48000);
  assert.equal(buf.readUInt16LE(34), 16);
  assert.equal(buf.readUInt32LE(40), Math.round(7.5 * RATE) * 2);
  assert.equal(r.total, 7.5);
});

test('no clicks: the largest sample-to-sample step at a change is no bigger than inside the steady sound on either side', () => {
  const maxStep = (pcm, from, to) => {
    let m = 0;
    for (let i = Math.max(1, from); i < to; i++) m = Math.max(m, Math.abs(pcm[i] - pcm[i - 1]));
    return m;
  };
  // A short first segment puts a whoosh at 1.65 s, so the tested change at 9.5 s falls inside the 8 s cooldown and is a
  // pure cross-fade (the whoosh is brighter than the beds and is checked on its own below).
  for (const [a, b] of [['waves', 'wind'], ['waves', 'none'], ['none', 'waves'], ['engine', 'rumble'], ['space', 'rain']]) {
    const pre = a === 'none' ? 'space' : 'none';
    const r = ambience([pre, a, b], [2, 7.5, 10], {seed: 4});
    assert.deepEqual(r.whooshes.map((t) => +t.toFixed(2)), [1.65]);
    const at = Math.round(9.5 * RATE);
    const steady = Math.max(maxStep(r.pcm, 3 * RATE, Math.round(8.5 * RATE)), maxStep(r.pcm, 11 * RATE, 19 * RATE));
    const boundary = maxStep(r.pcm, at - RATE, at + RATE);
    assert.ok(boundary <= steady * 1.25, `${a} -> ${b}: step ${boundary} at the change vs ${steady} steady`);
  }
  // The whoosh itself starts and ends at (near) zero, so it never clicks in or out.
  const w = whoosh(7);
  assert.ok(Math.abs(w[0]) < 1e-3 && Math.abs(w.at(-1)) < 1e-3, `edges ${w[0]} ${w.at(-1)}`);
  assert.ok(maxStep(w, 1, 200) < 0.01 && maxStep(w, w.length - 200, w.length) < 0.01);
});
