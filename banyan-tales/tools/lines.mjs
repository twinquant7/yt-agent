// Reads an episode script.md into its spoken lines, numbered in story order (the same numbers as the recording sheet).
//   **DADA:** Long, long ago…   →  {n, scene, role: 'DADA', text}
import fs from 'node:fs';
import path from 'node:path';

export const ROLES = {
  DADA: 'Banyan Dada',
  ANU: 'Anu',
  CHIKU: 'Chiku',
  MONKEY: 'Moti (monkey)',
  CROCODILE: 'Magru (crocodile)',
  'MRS CROCODILE': 'Mrs Crocodile',
  'ANU & CHIKU': 'Anu & Chiku (together)',
  // Voice types for the daily one-minute stories, whose characters change every day.
  HERO: 'small quick hero (boy animal)',
  BIG: 'big slow deep-voiced animal',
  LADY: 'grown-up woman',
  GIRL: 'young girl',
  BOY: 'young boy',
  OLD: 'old man or king',
  // Storyteller of the world-stories channel (no Banyan Dada there).
  NARRATOR: 'storyteller',
};

export const fileBase = (line) => `${String(line.n).padStart(2, '0')}-${line.role.toLowerCase().replace(/[^a-z]+/g, '')}`;

export function parseLines(scriptFile) {
  const src = fs.readFileSync(scriptFile, 'utf8').split('\n## Short')[0]; // the Short plan at the end is not narration
  const lines = [];
  let scene = 0;
  for (const l of src.split('\n')) {
    const s = l.match(/^### SCENE (\d+)/);
    if (s) scene = Number(s[1]);
    const m = l.match(/^\*\*([A-Z &]+):\*\*\s*(.+)$/);
    if (m && ROLES[m[1]]) lines.push({n: lines.length + 1, scene, role: m[1], text: m[2].trim()});
  }
  return lines;
}

// Splits a line into speech and silences: "(pause 2 s)" → 2 s gap; other (acting notes) are dropped.
export function speechParts(text) {
  const parts = [];
  for (const piece of text.split(/(\(pause(?:\s*\d+(?:\.\d+)?\s*s)?\))/i)) {
    const p = piece.match(/^\(pause(?:\s*(\d+(?:\.\d+)?)\s*s)?\)$/i);
    if (p) parts.push({pause: Number(p[1] || 1)});
    else {
      const words = piece.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
      if (words) parts.push({say: words});
    }
  }
  return parts;
}

// The voice for a line: a real recording in <episode>/voices/NN-*.* wins, otherwise the AI voice from voices-ai/.
export function voiceFile(episode, line) {
  const prefix = `${String(line.n).padStart(2, '0')}-`;
  const real = path.join(episode, 'voices');
  const recorded = fs.existsSync(real) && fs.readdirSync(real).find((f) => f.startsWith(prefix) && !f.endsWith('.txt'));
  if (recorded) return {file: path.join(real, recorded), source: 'recorded'};
  const ai = path.join(episode, 'voices-ai', `${fileBase(line)}.wav`);
  if (!fs.existsSync(ai)) throw new Error(`no voice for line ${line.n} (${fileBase(line)}): record it or run tools/voices.mjs`);
  return {file: ai, source: 'ai'};
}
