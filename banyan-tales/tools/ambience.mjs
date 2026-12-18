// Background sound for the channels' videos: a quiet bed that matches what is on screen (sea, wind, rain, engines, distant
// rumble, space hum) and a soft whoosh where the scene changes. Everything is made sample by sample from a seeded random
// generator: free, no rights questions, and the same script always gives the same file (render caching stays valid).
import fs from 'node:fs';

export const AMBIENCE_VERSION = 1;
export const AMBIENCE_SEED = 1;
export const RATE = 48000;
const PEAK = 10 ** (-18 / 20); // the bed never peaks above -18 dBFS
const RMS = 10 ** (-30 / 20); // every sound's average level
const WHOOSH_PEAK = 10 ** (-22 / 20);
const XFADE = 1.0, WHOOSH = 0.7, WHOOSH_LEAD = 0.35, WHOOSH_GAP = 8;

// Whole words only, checked in this order: the first kind that matches wins. Every word also matches its plural, -ing and
// -ed forms, with or without a doubled last letter (ship -> ships, shipping; launch -> launches, launching).
const WORDS = [
  ['rumble', 'battle bomb explosion artillery gunfire launch liftoff rocket eruption volcano earthquake'],
  ['engine', 'engine machine machinery factory factories train locomotive submarine motor turbine propeller'],
  ['rain', 'rain storm monsoon thunder'],
  ['wind', 'wind blizzard snow ice antarctic antarctica arctic polar desert mountain frozen'],
  ['waves', 'sea ocean ship boat wave iceberg lifeboat deck harbor harbour shore beach sail'],
  ['space', 'space orbit station planet star galaxy galaxies moon mars astronaut spacecraft'],
];
const forms = (w) => `${w}(?:${w.at(-1)}?(?:s|es|ing|ed))?`;
const RULES = WORDS.map(([kind, words]) => [kind, new RegExp(`\\b(?:${words.split(' ').map(forms).join('|')})\\b`)]);
export const KINDS = [...RULES.map(([k]) => k), 'none'];
export function soundFor(text) {
  const t = String(text || '').toLowerCase();
  return RULES.find(([, re]) => re.test(t))?.[0] || 'none';
}

// mulberry32: small, fast, seeded.
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const onePole = (fc) => 1 - Math.exp((-2 * Math.PI * fc) / RATE);

// Each generator fills n samples at any level; toRms() sets the level afterwards.
const GEN = {
  waves(n, r) {
    const out = new Float32Array(n);
    let brown = 0, lp = 0;
    const a = onePole(450);
    // Swells: a new swell every 6-9 s, each a smooth rise and fall.
    let next = 0, period = 7, phase0 = 0;
    for (let i = 0; i < n; i++) {
      const t = i / RATE;
      if (t >= next) {
        phase0 = next;
        period = 6 + 3 * r();
        next += period;
      }
      brown = (brown + 0.02 * (r() * 2 - 1)) * 0.998;
      lp += a * (brown - lp);
      const p = (t - phase0) / period;
      const swell = 0.25 + 0.75 * Math.sin(Math.PI * p) ** 2;
      out[i] = lp * swell * 6;
    }
    return out;
  },
  wind(n, r) {
    const out = new Float32Array(n);
    let b0 = 0, b1 = 0, b2 = 0, lpLo = 0, lpHi = 0;
    for (let i = 0; i < n; i++) {
      const t = i / RATE;
      const w = r() * 2 - 1;
      // Pink-ish noise (Paul Kellet's economy filter).
      b0 = 0.99765 * b0 + w * 0.099046;
      b1 = 0.963 * b1 + w * 0.2965164;
      b2 = 0.57 * b2 + w * 1.0526913;
      const pink = (b0 + b1 + b2 + w * 0.1848) * 0.2;
      const centre = 600 + 300 * Math.sin(2 * Math.PI * t / 13) * Math.sin(2 * Math.PI * t / 5.3);
      lpHi += onePole(centre * 1.6) * (pink - lpHi);
      lpLo += onePole(centre * 0.6) * (pink - lpLo);
      const gust = 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(2 * Math.PI * t / 9.7) * Math.sin(2 * Math.PI * t / 3.1));
      out[i] = (lpHi - lpLo) * gust * 3;
    }
    return out;
  },
  rain(n, r) {
    const out = new Float32Array(n);
    let lp = 0, drop = 0;
    const a = onePole(1500);
    for (let i = 0; i < n; i++) {
      const w = r() * 2 - 1;
      lp += a * (w - lp);
      const hiss = (w - lp) * 0.35;
      if (r() < 30 / RATE) drop = 0.6 + 0.4 * r();
      drop *= 0.995;
      out[i] = hiss + drop * (r() * 2 - 1) * 0.5;
    }
    return out;
  },
  engine(n, r) {
    const out = new Float32Array(n);
    let brown = 0, lp = 0;
    const a = onePole(180);
    for (let i = 0; i < n; i++) {
      const t = i / RATE;
      brown = (brown + 0.02 * (r() * 2 - 1)) * 0.998;
      lp += a * (brown - lp);
      const flutter = 1 + 0.08 * Math.sin(2 * Math.PI * 7.5 * t);
      const hum = Math.sin(2 * Math.PI * 50 * t) + 0.6 * Math.sin(2 * Math.PI * 100 * t) + 0.3 * Math.sin(2 * Math.PI * 150 * t);
      out[i] = (0.35 * hum + lp * 4) * flutter * 0.6;
    }
    return out;
  },
  rumble(n, r) {
    const out = new Float32Array(n);
    let brown = 0, lp = 0, boom = 0, nextBoom = 2 + 4 * r();
    const a = onePole(110);
    for (let i = 0; i < n; i++) {
      const t = i / RATE;
      brown = (brown + 0.03 * (r() * 2 - 1)) * 0.999;
      lp += a * (brown - lp);
      if (t >= nextBoom) {
        boom = 1;
        nextBoom = t + 3 + 6 * r();
      }
      boom *= 0.99993; // ~1.5 s decay
      out[i] = lp * (6 + 10 * boom);
    }
    return out;
  },
  space(n, r) {
    const out = new Float32Array(n);
    let brown = 0, lp = 0;
    const a = onePole(70);
    for (let i = 0; i < n; i++) {
      const t = i / RATE;
      brown = (brown + 0.02 * (r() * 2 - 1)) * 0.999;
      lp += a * (brown - lp);
      out[i] = lp * 8 + 0.25 * Math.sin(2 * Math.PI * 40 * t) * (0.7 + 0.3 * Math.sin(2 * Math.PI * t / 11));
    }
    return out;
  },
};
export const generate = (kind, n, seed) => GEN[kind](n, rng(seed));
export function toRms(pcm, target) {
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
  const rms = Math.sqrt(sum / (pcm.length || 1));
  if (rms > 0) for (let i = 0; i < pcm.length; i++) pcm[i] *= target / rms;
  return pcm;
}

// A soft whoosh: noise through a low-pass whose cutoff sweeps up and back down, with a smooth envelope.
export function whoosh(seed) {
  const n = Math.round(WHOOSH * RATE);
  const out = new Float32Array(n);
  const r = rng(seed);
  let lp = 0;
  for (let i = 0; i < n; i++) {
    const p = i / n;
    const fc = 300 + 2500 * Math.sin(Math.PI * p) ** 2;
    lp += onePole(fc) * (r() * 2 - 1 - lp);
    out[i] = lp * Math.sin(Math.PI * p) ** 2;
  }
  // Peak 1 (scaled to WHOOSH_PEAK when placed).
  const m = out.reduce((x, v) => Math.max(x, Math.abs(v)), 0);
  if (m > 0) for (let i = 0; i < n; i++) out[i] /= m;
  return out;
}

// Mono 16-bit PCM WAV.
export function writeWav(file, pcm) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + pcm.length * 2, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(pcm.length * 2, 40);
  const data = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) data[i] = Math.round(Math.max(-1, Math.min(1, pcm[i])) * 32767);
  fs.writeFileSync(file, Buffer.concat([head, Buffer.from(data.buffer)]));
}

// The bed for a whole video. kinds[i] is segment i's sound; lens[i] its length in seconds; tail is added to the last one.
// Changes of sound cross-fade over XFADE; a whoosh marks a change only if it starts >= WHOOSH_GAP s after the previous one
// (changes inside that cooldown only cross-fade). 'none' has no bed; a fade or whoosh may reach a little into it at its edges.
// Returns {pcm, whooshes, share, total} (share: seconds per kind).
export function ambience(kinds, lens, {tail = 1.5, seed = 1} = {}) {
  const starts = [];
  let at = 0;
  for (const l of lens) starts.push(at), (at += l);
  const total = at + tail;
  const n = Math.round(total * RATE);
  const pcm = new Float32Array(n);
  const beds = {};
  // Every sound at the same loudness (RMS), so a quiet one is not drowned by a loud one in the same video.
  for (const k of new Set(kinds)) if (k !== 'none') beds[k] = toRms(generate(k, n, seed + KINDS.indexOf(k) * 7919), RMS);
  // Runs of the same kind play as one stretch; each run fades in and out over XFADE (centred on its edges) so changes cross-fade.
  const runs = [];
  for (const [i, k] of kinds.entries()) {
    if (runs.length && runs.at(-1).kind === k) runs.at(-1).end = i === kinds.length - 1 ? total : starts[i] + lens[i];
    else runs.push({kind: k, start: starts[i], end: i === kinds.length - 1 ? total : starts[i] + lens[i]});
  }
  const share = {};
  for (const [j, run] of runs.entries()) {
    share[run.kind] = (share[run.kind] || 0) + (run.end - run.start);
    if (run.kind === 'none') continue;
    const fadeIn = j === 0 ? 0 : XFADE / 2, fadeOut = j === runs.length - 1 ? 0 : XFADE / 2;
    const from = Math.max(0, Math.floor((run.start - fadeIn) * RATE)), to = Math.min(n, Math.ceil((run.end + fadeOut) * RATE));
    const bed = beds[run.kind];
    for (let i = from; i < to; i++) {
      const t = i / RATE;
      const gIn = fadeIn ? Math.min(1, Math.max(0, (t - (run.start - fadeIn)) / (2 * fadeIn))) : 1;
      const gOut = fadeOut ? Math.min(1, Math.max(0, (run.end + fadeOut - t) / (2 * fadeOut))) : 1;
      pcm[i] += bed[i] * Math.min(gIn, gOut);
    }
  }
  const whooshes = [];
  let last = -Infinity;
  for (const run of runs.slice(1)) {
    const t0 = run.start - WHOOSH_LEAD;
    if (t0 < 0 || t0 - last < WHOOSH_GAP) continue;
    const w = whoosh(seed + whooshes.length + 1);
    const from = Math.round(t0 * RATE);
    for (let i = 0; i < w.length && from + i < n; i++) pcm[from + i] += w[i] * WHOOSH_PEAK;
    whooshes.push(t0);
    last = t0;
  }
  // Soft limiter: booms and whooshes are rounded off below PEAK instead of clipping.
  for (let i = 0; i < n; i++) pcm[i] = PEAK * Math.tanh(pcm[i] / PEAK);
  return {pcm, whooshes, share, total};
}

// What is on screen decides the sound, never the narration ("they won't feel rain" is not a rainy scene).
export const kindsFor = (segments) => segments.map((s) => soundFor(`${s.visual || ''} ${s.search || ''}`));

// segments: [{visual, search}], lens: seconds per segment. Writes the WAV and returns what was chosen.
export function ambienceTrack(file, kinds, lens, {tail = 1.5, seed = AMBIENCE_SEED} = {}) {
  const {pcm, whooshes, share, total} = ambience(kinds, lens, {tail, seed});
  writeWav(file, pcm);
  return {whooshes, share, total};
}
