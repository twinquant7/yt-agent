// Make an episode's scene pictures with Cloudflare Workers AI (FLUX.2 klein, free daily allowance),
// using one reference picture per character so the cast stays on-model.
//
//   node tools/scenes.mjs episodes/01-monkey-and-crocodile [--only 4,7] [--force] [--seed 5]
//
// Reads <episode>/scenes.json, writes <episode>/scenes/NN.png. Existing pictures are skipped unless --force.
import fs from 'node:fs';
import path from 'node:path';
import {klein, STYLE} from './cloudflare.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

const [episodeArg, ...flags] = process.argv.slice(2);
if (!episodeArg) {
  console.log('usage: node tools/scenes.mjs <episode dir> [--only 4,7] [--force] [--seed 5]');
  process.exit(1);
}
const only = flags.includes('--only') ? flags[flags.indexOf('--only') + 1].split(',').map(Number) : null;
const force = flags.includes('--force');
const seed = flags.includes('--seed') ? Number(flags[flags.indexOf('--seed') + 1]) : null;

const episode = path.resolve(ROOT, episodeArg);
const {refs, scenes, width = 1344, height = 768, style = STYLE} = JSON.parse(fs.readFileSync(path.join(episode, 'scenes.json'), 'utf8')); // 768x1344 for Shorts; style: another channel's look
const outDir = path.join(episode, 'scenes');
fs.mkdirSync(outDir, {recursive: true});

for (const s of scenes) {
  if (only && !only.includes(s.n)) continue;
  const file = path.join(outDir, `${String(s.n).padStart(2, '0')}.png`);
  if (fs.existsSync(file) && !force) {
    console.log(`scene ${s.n}: exists, skipped`);
    continue;
  }
  // One reference picture per character in the scene (max 4), so the model cannot copy anyone who is not in it.
  const chars = s.chars.slice(0, 4);
  const legend = chars.map((c, i) => `image ${i} is ${c.replace('-', ' ')}`).join(', ');
  const prompt = `${s.prompt}. Characters in this picture: ${s.cast}. Reference images: ${legend}. Draw each character exactly like their reference image (same face, colours, clothes and proportions), each appearing only once, posed and acting as described. Show a full, richly detailed background environment, never a plain or empty background. ${style}`;
  try {
    // A different seed re-rolls a scene that came out wrong or was falsely flagged.
    const png = await klein({prompt, width, height, seed: seed && seed + s.n, images: chars.map((c) => ({name: c, file: path.resolve(ROOT, refs[c])}))});
    fs.writeFileSync(file, png);
    console.log(`scene ${s.n}: saved ${path.relative(ROOT, file)}`);
  } catch (e) {
    console.log(`scene ${s.n}: FAILED ${e.message}`);
    if (e.status === 429) break; // daily free allowance used up: try again tomorrow
  }
}
