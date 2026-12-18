// One vertical Short (1080x1920, 30-50 s) from a Short script that a long video's script.json carries.
//
//   node tools/short.mjs videos/<slug> <n>      (n = 1 to 4)
//
// Writes videos/<slug>/shorts/<n>/: voice/, pictures/, work/, output/{short.mp4, upload.md}. Steps whose inputs changed are rebuilt.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {ROOT, credits, hashtags, log, makeVoice, pictures, readJson, render, writeUploadMd} from './media.mjs';
import {PLAYLIST, assertNotUploaded, scriptHash} from './make.mjs';

const W = 1080, H = 1920;
export const LAYOUT = {
  W, H, longChars: 60, smallSize: 58, capWords: 3, // captions a few words at a time, big, like top Shorts
  hook: null, endLine: 'Full video on the channel',
  styles: [
    'Style: Cap,Arial Black,96,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,9,4,2,70,70,600,1',
    'Style: Hook,Arial Black,78,&H00202020,&H00202020,&H004DE1FF,&H004DE1FF,0,0,0,0,100,100,0,0,3,22,0,8,80,80,230,1',
    'Style: End,Arial,60,&H00FFFFFF,&H00FFFFFF,&H00000000,&H90000000,1,0,0,0,100,100,0,0,3,14,0,8,80,80,330,1',
  ],
};

export async function makeShort(longDir, n, {checkpoint = () => {}} = {}) {
  const script = readJson(path.join(longDir, 'script.json'));
  const s = script?.shorts?.[n - 1];
  if (!s) throw new Error(`no Short ${n} in ${longDir}/script.json`);
  const facts = readJson(path.join(longDir, 'facts.json'));
  if (facts?.scriptHash !== scriptHash(script)) throw new Error(`${longDir}/script.json has not passed the fact check in its current wording; run make.mjs on it first`);
  const dir = path.join(longDir, 'shorts', String(n));
  fs.mkdirSync(dir, {recursive: true});
  assertNotUploaded(dir);
  await checkpoint('voice');
  const timing = await makeVoice(dir, s.segments);
  const speech = timing.reduce((a, t) => a + t.len, 0);
  log(`short ${n} voice: ${speech.toFixed(1)} s`);
  // Aim 30-40 s (75-90 words); hard limits: at least 23 s finished (the tail adds 1.5 s; the fact check can trim a script a little
  // below its word target, and a retry would only repeat the same cached voice), never 60 s or more.
  if (speech < 22 || speech > 57) throw new Error(`Short ${n} narration is ${speech.toFixed(1)} s; a Short must be 23 to 59 s`);
  await checkpoint('visuals');
  const picks = await pictures(dir, s.segments, timing, {shot: 4.5, fallbackSearch: script.segments[0].search});
  await checkpoint('render');
  await render(dir, s.segments, timing, picks, {...LAYOUT, hook: s.hook.toUpperCase()}, 'short', {maxDuration: 59.5});
  // The picture credits get what the rest of the description leaves of 4,800 bytes (YouTube's limit is 5,000).
  const head = `${s.segments[0].text}

Full video: "${script.title}" on the channel.

Sources:
${[...new Set(facts.claims.filter((c) => c.where === `short${n}` && c.verdict === 'supported').map((c) => c.source))].slice(0, 3).map((u) => `- ${u}`).join('\n')}

Film and photographs: public-domain archives. No archive endorses this channel.
Picture credits:
`;
  const foot = `

Narration: AI voice. Music: original.
#Shorts ${hashtags(script.segments.map((x) => x.search))}`;
  writeUploadMd(dir, {
    title: `${s.title} #Shorts`,
    description: `${head}${credits(picks, 4800 - Buffer.byteLength(head + foot))}${foot}`,
    tags: [...script.tags.slice(0, 10), 'shorts'], playlist: `${PLAYLIST} Shorts`, playlistDescription: 'One true story from history in under a minute.',
  });
  log(`done: ${path.join(dir, 'output', 'short.mp4')}`);
  return dir;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dirArg, nArg] = process.argv.slice(2);
  if (!dirArg || !nArg) {
    console.log('usage: node tools/short.mjs videos/<slug> <n>');
    process.exit(1);
  }
  const {guarded, budgetCheckpoint} = await import('./deadline.mjs');
  await guarded('short', ({budget}) => makeShort(path.resolve(ROOT, dirArg), Number(nArg), {checkpoint: budgetCheckpoint(budget)}));
}
