// One long history documentary (16:9, 8-13 min), all free: script by Claude in 3 passes plus a sourced fact check,
// public-domain archive film and pictures (tools/footage.mjs), Kokoro voice, ambient music made in code, ffmpeg.
//
//   node tools/make.mjs "What would happen if you fell into a black hole?"   (new video)
//   node tools/make.mjs videos/<slug>                                         (resume: finished steps are reused)
// For test builds only: videos meant for the channel go through node tools/daily.mjs, which records them in log.json (needed
// for --approve). A test build of a queued topic is not wasted: the daily run resumes the same folder.
//
// Writes videos/<slug>/: script.json (long script + 5 Short scripts; older videos have 3), facts.json, voice/, pictures/, work/,
// output/{video.mp4, thumbnail.jpg, upload.md}. Steps whose inputs changed are rebuilt.
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {ROOT, claudeOnce, credits, ff, hash, hashtags, log, makeVoice, pictures, readJson, render, writeJson, writeUploadMd} from './media.mjs';
import {insightsText} from './insights.mjs';

export const PLAYLIST = 'History For Real';
// Narration length for a long video: 8 to 13 minutes (10-12 minute videos hold watch time and earn far more per view than Shorts;
// 8 minutes is YouTube's minimum for mid-roll ads). 9 minutes threw away fact-checked scripts of 8:23 and 8:54 on 2026-12-16.
const MIN_SPEECH = 480, MAX_SPEECH = 780;
const PLAYLIST_DESCRIPTION = 'True stories of real people in history, told with real archive film and photographs.';
const W = 1920, H = 1080;
const LAYOUT = {
  W, H, longChars: 90, smallSize: 48,
  styles: ['Style: Cap,Arial,58,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,1,0,0,0,100,100,0,0,1,4,2,2,160,160,70,1'],
};

// A general-audience channel (not made for kids), family friendly: hard history told honestly but never graphically.
const SYSTEM = `You write scripts for a faceless YouTube history documentary channel, "History For Real": true stories of ordinary people living through extraordinary moments, told with real archive film and photographs.
Facts must be accurate; never invent numbers, names, quotes or dialogue. A quote is only used when a source records those exact words, and is said as "he later wrote" or "she told a reporter".
Style: plain everyday words, short sentences, a warm and gripping documentary narrator. Put the viewer there: what people ate, where they slept, what they wore, what they heard and smelled, what went wrong and how they coped. Explain any old or technical word the moment you use it. Make numbers feel real with everyday comparisons.
Hard history (war, disaster, disease) is told honestly and with respect for the people who lived it, never graphically: no gore, no lingering on injuries or bodies, no glorifying violence, no taking sides in modern politics. Say when historians disagree or when a famous story is a myth.`;
const SEGMENT = {
  type: 'object', additionalProperties: false, required: ['text', 'search', 'visual'],
  properties: {
    text: {type: 'string', description: 'narration for this part'},
    visual: {type: 'string', description: 'what the viewer should see while this is said'},
    search: {type: 'string', description: '2-4 plain words to search public-domain archives (Wikimedia Commons, US government film) for that visual: the thing, place or people plus the era, e.g. "Titanic lifeboat 1912", "submarine crew torpedo room", "medieval peasants painting" (no symbols)'},
  },
};
// History Shorts post once a day and long videos twice a week, so each long video brings 4 Short scripts (8 a week for 7 slots).
const SHORTS_PER_LONG = 4;
const SCRIPT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['title', 'description', 'thumbText', 'tags', 'segments', 'shorts'],
  properties: {
    title: {type: 'string', description: 'YouTube title of at most 52 characters (longer titles get cut off on phones) built on a concrete number, a contradiction or what happens to YOU (e.g. "Life Inside a WWII Submarine: 60 Days Under the Sea", "Would You Survive One Day in a Medieval Village?", "The Titanic\'s Last Night, Told by Survivors"); honest, never clickbait the video does not deliver'},
    description: {type: 'string', description: '2-3 sentence YouTube description'},
    thumbText: {type: 'string', description: '2-4 punchy words for the thumbnail, capitals, e.g. "SPAGHETTIFIED?"'},
    tags: {type: 'array', items: {type: 'string'}, description: '8-15 search tags'},
    segments: {type: 'array', minItems: 25, maxItems: 50, items: SEGMENT},
    shorts: {
      type: 'array', minItems: 3, maxItems: SHORTS_PER_LONG, description: `exactly ${SHORTS_PER_LONG} stand-alone Shorts (keep the same number when returning a checked script), each built on ONE different surprising fact from this topic`,
      items: {
        type: 'object', additionalProperties: false, required: ['title', 'hook', 'segments'],
        properties: {
          title: {type: 'string', description: 'Short title under 60 characters that states the surprise itself with a number, a contradiction or a story (e.g. "Submarine Crews Showered Once a Month", "The Titanic Had Lifeboats for Half on Board"), not a vague question or flat label; end with ONE fitting emoji (🤯 😱 😳 ⏳ 😞 🧭); no hashtags'},
          hook: {type: 'string', description: 'on-screen hook for the first 3 seconds, at most 28 characters, no emoji: a contradiction or a surprising number (e.g. "One shower a month", "Lifeboats for half")'},
          segments: {type: 'array', minItems: 3, maxItems: 4, items: SEGMENT, description: '75-90 words in total; first sentence is the hook said aloud'},
        },
      },
    },
  },
};
const FACTS_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['claims', 'script'],
  properties: {
    claims: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['claim', 'where', 'verdict', 'source', 'excerpt', 'sourceDate'],
        properties: {
          claim: {type: 'string'},
          where: {type: 'string', enum: ['long', 'short1', 'short2', 'short3', 'short4'], description: 'which script the claim is in'},
          verdict: {type: 'string', enum: ['supported', 'unsupported', 'wrong']},
          source: {type: 'string', description: 'URL of the page that supports it (empty if none found)'},
          excerpt: {type: 'string', description: 'the sentence from that page that supports it'},
          sourceDate: {type: 'string', description: 'publication or update date of the source if shown, else "unknown"'},
        },
      },
    },
    script: SCRIPT_SCHEMA,
  },
};
const words = (segs) => segs.reduce((n, s) => n + s.text.split(/\s+/).length, 0);

async function draftScript(dir, topic) {
  log('script pass 1: braindump');
  const dump = await claudeOnce(`Topic: ${topic}
PASS 1, THE BRAINDUMP. Dump every useful raw idea without self-editing: 50-70 accurate, surprising facts and true stories of the people involved, details of daily life (food, sleep, clothes, smells, sounds, work, fears), comparisons that make numbers feel real, famous myths and what really happened, and 5 possible opening hooks.`, {
    system: SYSTEM,
    schema: {type: 'object', additionalProperties: false, required: ['facts', 'hooks'], properties: {facts: {type: 'array', items: {type: 'string'}}, hooks: {type: 'array', items: {type: 'string'}}}},
  });
  log('script pass 2: structure');
  const draft = await claudeOnce(`Topic: ${topic}
Raw notes:
${JSON.stringify(dump)}

PASS 2, THE STRUCTURE. Organise the best notes into a compelling 10-12 minute documentary script of 1650-1850 words:
Act 1 (first 30 seconds): a strong hook that makes the viewer need the answer, then a one-line promise of what they'll learn. No filler such as "stay with me" or "let's find out": every sentence adds a fact or a question.
Act 2: the journey in 4-6 chapters, each building on the last. Where the topic has people in it, tell it through real people and their days (what they eat, where they sleep, what goes wrong, what they miss), like the hugely popular "Life Inside..." documentaries. Raise the stakes as it goes. About every 90 seconds re-hook the viewer: open a question that gets answered later, or turn with "but here's the strange part".
Story first: YouTube is a storytelling contest, and viewers fall for characters, not lists of facts.
- Follow one main character the viewer can care about through the whole video: a real person from the notes (a crew member, a sailor, a passenger, an engineer), or for a machine its mission, without ever inventing what it "felt".
- Before writing, plan the feeling for each act and chapter (for example curiosity, then sympathy, then awe, then tension, then relief) and write every chapter toward its feeling.
- A fact goes in only where it moves the story forward or deepens the feeling of that moment; cut facts that are only interesting on their own (they can become Shorts).
Act 3: the payoff, one mind-blowing final fact, and a question for the comments.
Split it into parts of 30-60 words; for each say what should be on screen and give archive search words (real photographs, paintings or film of that thing, place and era; archives rarely have pictures of one named ordinary person, so describe the scene instead).
Also write exactly ${SHORTS_PER_LONG} stand-alone Shorts, each from a different surprising fact (75-90 words each, 3-4 parts, hook first). Each Short opens with a contradiction or a surprising number, ideally about what would happen to YOU back then ("On a World War Two submarine, you'd shower about once a month."), never a flat statement ("Submarines were important in the war."). Pick facts about daily life, the body and the senses first: those Shorts get the most views.
What the biggest history Shorts do, so do it too:
- The first sentence points at the subject on screen and holds the whole surprise: "This ship carried lifeboats for only half the people on board." / "These soldiers stopped fighting to play football on Christmas Day."
- Give it a story with stakes and a real person in it, or a myth turned around ("For a hundred years people believed... But here is what really happened.").
- Make the viewer picture it: "Imagine waking up here...", "Now picture the smell...".
- End on a picture in the mind or a "you" line, never "subscribe" or "like".
${insightsText(path.join(ROOT, 'insights.json'))}`, {system: SYSTEM, schema: SCRIPT_SCHEMA, timeoutMinutes: 15});
  log('script pass 3: trim and polish');
  const polished = await claudeOnce(`Draft:
${JSON.stringify(draft)}

PASS 3, THE TRIM AND POLISH. Cut the fluff and anything repeated; the long script must be 1500-1700 words in total (the fact check may still remove a few claims), each Short 75-90 words. Read it aloud in your head: short sentences, natural rhythm, contractions. Write every number in words ("four hundred million") and spell out units, years and abbreviations the way they are said ("nineteen twelve", "H M S"). Keep the hook in the first two sentences. Add small retention cues ("and this is where it gets weird"). Keep every fact accurate. Keep the same JSON shape; improve vague visuals and search words (the archives have period photographs, paintings, drawings, old maps and old film; nothing in colour before about 1940 except paintings).`, {system: SYSTEM, schema: SCRIPT_SCHEMA, timeoutMinutes: 15});
  writeJson(path.join(dir, 'script.draft.json'), polished);
  return factCheck(dir, polished);
}

// Fact check with web sources on the exact final wording of the long script and every Short. Claims without a source are removed
// (softening a claim would only create a new claim that needs a source, so it never converges); wrong claims are corrected.
// Changed wording is checked again, at most 3 rounds of corrections. Every round's report is kept (facts.round<n>.json).
// facts.json records the hash of the script it approved; voice is only made for a script whose hash matches.
export const scriptHash = (script) => hash(script);
const partsOf = (script) => ['long', ...script.shorts.map((_, i) => `short${i + 1}`)];
// A report counts only if it covers every part and backs every supported claim with a URL and the sentence read there.
function reportProblem(checked, script) {
  const count = (w) => checked.claims.filter((c) => c.where === w).length;
  if (count('long') < 3) return 'fewer than 3 claims listed for the long script';
  const missing = partsOf(script).slice(1).filter((w) => !count(w));
  if (missing.length) return `no claims listed for ${missing.join(', ')}`;
  const weak = checked.claims.filter((c) => c.verdict === 'supported' && (!/^https?:\/\/\S+$/.test(c.source) || (c.excerpt || '').trim().length < 20));
  if (weak.length) return `${weak.length} supported claim(s) without a source URL and excerpt`;
  return null;
}
async function factCheck(dir, script) {
  // Claims a page already confirmed are carried into later rounds, so each round only checks what is new or reworded
  // (re-checking everything from scratch made the checker randomly doubt a few different claims every round, never reaching zero).
  let verified = [];
  for (let round = 1; round <= 4; round++) {
    log(`script: fact check with web sources (round ${round})`);
    const carried = verified.length ? `
Already verified in an earlier round (claim, source page, sentence read there). Where the script still says the same thing, list it again as supported with that same source and excerpt, without searching again. Check only claims that are new or reworded:
${JSON.stringify(verified.map(({where, claim, source, excerpt}) => ({where, claim, source, excerpt})))}
` : '';
    const checked = await claudeOnce(`Fact-check this history video script and its ${script.shorts.length} Shorts before they are published.
${JSON.stringify(script)}
${carried}
1. List every factual claim (numbers, names, dates, places, quotes, "historians think" statements) from the long script and each Short (say where: ${partsOf(script).join(', ')}). Every part has claims: list them all.
2. For each, search the web and open a page that supports it. Prefer national archives and libraries (archives.gov, loc.gov, nationalarchives.gov.uk), museums (e.g. Smithsonian, Imperial War Museums, Royal Museums Greenwich), university pages, encyclopaedias such as Britannica, and government history offices (history.navy.mil, nps.gov); Wikipedia only as a last resort. Give the URL, the exact supporting sentence you read on that page, and the page date.
3. verdict, judged the way a careful history teacher would:
   - supported: a page you opened states the fact. Plain-language rounding counts as the same fact (38 percent = "about a third" or "nearly forty percent"; 14.5 years = "almost fifteen years"; 21.9 km = "about twenty-two kilometres"). Simple arithmetic or an everyday comparison that follows directly from a supported number is supported too (cite that number's page).
   - wrong: the claim really contradicts the source: a wrong name, date or event, or a number off by more than about 15 percent.
   - unsupported: you found no page that states it.
4. Return the script with every wrong claim rewritten using the source's own figure (in plain words), and every unsupported claim REMOVED: delete that sentence or clause and smooth the words around it. Do not soften an unsupported claim into "historians think" or "maybe": that is still a claim without a source. Do not add new claims. Keep the style and JSON shape (numbers stay written in words). If everything is supported, return the script unchanged.`, {
      system: 'You are a meticulous history fact-checker for a documentary channel. Only trust what you actually read on a source page.',
      schema: FACTS_SCHEMA, tools: ['WebSearch', 'WebFetch'], timeoutMinutes: 45,
    });
    writeJson(path.join(dir, `facts.round${round}.json`), checked);
    const problem = reportProblem(checked, script);
    if (problem) {
      log(`fact check round ${round} is incomplete (${problem}); checking again`);
      continue;
    }
    const bad = checked.claims.filter((c) => c.verdict !== 'supported');
    verified = checked.claims.filter((c) => c.verdict === 'supported');
    log(`fact check: ${checked.claims.length} claims, ${bad.length} not supported${bad.length ? `: ${bad.map((c) => `${c.where} "${c.claim.slice(0, 60)}"`).join('; ')}` : ''}`);
    const changed = scriptHash(checked.script) !== scriptHash(script);
    if (!bad.length && !changed) {
      writeJson(path.join(dir, 'facts.json'), {checkedAt: new Date().toISOString(), scriptHash: scriptHash(script), claims: checked.claims});
      writeJson(path.join(dir, 'script.json'), script);
      return script;
    }
    script = checked.script; // corrected wording: check it again
  }
  throw new Error('the fact check did not pass after 3 rounds of corrections (reports in facts.round*.json)');
}

async function writeScript(dir, topic) {
  const file = path.join(dir, 'script.json');
  if (fs.existsSync(file)) {
    const script = readJson(file);
    // An edited script (or one checked by older code) is checked again before anything is built from it.
    if (readJson(path.join(dir, 'facts.json'))?.scriptHash !== scriptHash(script)) return factCheck(dir, script);
    return script;
  }
  // A draft that was written but did not pass the fact check yet is checked again instead of writing a new one.
  const draft = readJson(path.join(dir, 'script.draft.json'));
  if (draft) return factCheck(dir, draft);
  return draftScript(dir, topic);
}

// Once uploaded, an item is frozen: a change must be a new item with its own folder and upload key.
export function assertNotUploaded(dir) {
  if (fs.existsSync(path.join(dir, 'output', 'youtube.json')) || fs.existsSync(path.join(dir, 'output', 'upload-attempt.json')))
    throw new Error(`${dir} was already uploaded (or an upload was attempted); it is frozen — make a new item instead`);
}

// Colour (average saturation, plus a little so grey photos are not all 0) times brightness of a picture: a phone feed rewards bright, colourful thumbnails.
// Remembered per file: the main thumbnail and the two A/B versions rank the same pictures.
const vividCache = new Map();
function vividness(file) {
  if (vividCache.has(file)) return vividCache.get(file);
  const out = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=160:-2,signalstats,metadata=print:file=-', '-frames:v', '1', '-f', 'null', '-'], {windowsHide: true}).toString('latin1');
  const get = (k) => Number(out.match(new RegExp(`${k}=([\\d.]+)`))?.[1] || 0);
  const v = (get('SATAVG') + 5) * Math.min(get('YAVG'), 140); // +5: black-and-white photos still rank by brightness
  vividCache.set(file, v);
  return v;
}
// The most vivid picture of the video (the first segment's picks win a tie), its colours lifted, the words on a dark band at
// the bottom only: darkening the whole picture made every thumbnail dull on a phone. rank 1, 2...: the next most vivid picture.
export function thumbnail(dir, picks, text, {rank = 0, out = path.resolve(dir, 'output', 'thumbnail.jpg')} = {}) {
  const files = [...new Set(picks.flat().filter((p) => p.kind === 'image').map((p) => p.file))];
  const scored = files.map((f) => {
    try {
      return {f, v: vividness(path.join(dir, 'pictures', f))};
    } catch {
      return {f, v: -1};
    }
  });
  const sorted = scored.sort((a, b) => b.v - a.v);
  const best = (sorted[rank] || sorted[0])?.f || picks[0][0].file;
  const pic = path.resolve(dir, 'pictures', best);
  const font = 'C\\:/Windows/Fonts/ariblk.ttf';
  const safe = text.toUpperCase().replace(/['\\:%]/g, '');
  // Arial Black capitals average about 0.75 of the font size wide (W and M more); 0.85 keeps even wide words inside 1,160 of 1,280 px.
  const size = Math.min(118, Math.floor(1160 / (Math.max(1, safe.length) * 0.85)));
  ff(path.join(dir, 'work'), ['-i', pic, '-vf',
    `scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,eq=contrast=1.2:saturation=1.45:brightness=0.04,` +
    `drawbox=x=0:y=ih-240:w=1280:h=240:color=black@0.45:t=fill,` +
    `drawtext=fontfile='${font}':text='${safe}':fontsize=${size}:fontcolor=#FFE14D:borderw=10:bordercolor=black:x=60:y=h-th-70`,
    '-frames:v', '1', '-q:v', '2', out]);
}

// Builds (or resumes) one long video. Returns {dir, script}. checkpoint(stage) runs before each stage (the daily agent stops there when its time is up).
export async function makeLong(topicOrDir, {checkpoint = () => {}} = {}) {
  const asDir = path.resolve(ROOT, topicOrDir);
  const isDir = fs.existsSync(path.join(asDir, 'topic.json'));
  const dir = isDir ? asDir : path.join(ROOT, 'videos', topicOrDir.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50));
  const topic = isDir ? readJson(path.join(dir, 'topic.json')).topic : topicOrDir;
  fs.mkdirSync(path.join(dir, 'work'), {recursive: true});
  if (!isDir) writeJson(path.join(dir, 'topic.json'), {topic});
  assertNotUploaded(dir);

  await checkpoint('script');
  const script = await writeScript(dir, topic);
  log(`script: "${script.title}", ${words(script.segments)} words, ${script.shorts.length} Shorts`);
  await checkpoint('voice');
  const timing = await makeVoice(dir, script.segments);
  const speech = timing.reduce((n, t) => n + t.len, 0);
  log(`voice: ${speech.toFixed(1)} s`);
  if (speech < MIN_SPEECH || speech > MAX_SPEECH) {
    // Out of the 8 to 13 minute range: set the script aside so the next attempt writes (and fact-checks) a new one.
    fs.renameSync(path.join(dir, 'script.json'), path.join(dir, `script.rejected-${Date.now()}.json`));
    fs.rmSync(path.join(dir, 'facts.json'), {force: true});
    fs.rmSync(path.join(dir, 'script.draft.json'), {force: true});
    throw new Error(`narration is ${speech.toFixed(0)} s; a long video must be ${MIN_SPEECH}-${MAX_SPEECH} s, the next attempt writes a new script`);
  }
  await checkpoint('visuals');
  const picks = await pictures(dir, script.segments, timing, {shot: 6, fallbackSearch: topic.split(/\s+/).slice(-3).join(' ')});
  await checkpoint('render');
  await render(dir, script.segments, timing, picks, LAYOUT, 'video', {maxDuration: MAX_SPEECH + 2});
  thumbnail(dir, picks, script.thumbText);
  const facts = readJson(path.join(dir, 'facts.json'), {claims: []});
  const sources = [...new Set(facts.claims.filter((c) => c.verdict === 'supported').map((c) => c.source))].slice(0, 3);
  // The description must stay under YouTube's 5,000 bytes: the picture credits get what the rest leaves of 4,800.
  const head = `${script.description}

Sources:
${sources.map((s) => `- ${s}`).join('\n')}

Film and photographs: public-domain archives (Wikimedia Commons, Internet Archive US government film). No archive endorses this channel.
Picture credits:
`;
  const foot = `

Narration: AI voice. Music: original.
${hashtags(script.segments.map((x) => x.search))}`;
  writeUploadMd(dir, {
    title: script.title,
    description: `${head}${credits(picks, 4800 - Buffer.byteLength(head + foot))}${foot}`,
    tags: script.tags, playlist: PLAYLIST, playlistDescription: PLAYLIST_DESCRIPTION,
  });
  try {
    await abKit(dir, picks, script);
  } catch (e) {
    log(`A/B test kit not made (${e.message}); the video is fine without it`);
  }
  log(`done: ${path.join(dir, 'output', 'video.mp4')}`);
  return {dir, script};
}

// Two more title + thumbnail versions for YouTube Studio's free "Test & compare" (desktop Studio, long videos only), in
// output/ab/ (the uploader only reads files directly in output/). Studio keeps the version with the most watch time.
export async function abKit(dir, picks, script) {
  const abDir = path.join(dir, 'output', 'ab');
  // Made from this exact title, thumbnail words and pictures; a rebuilt video gets a new kit (ab-test.md is written last).
  const inputHash = hash(script.title, script.thumbText, script.description, picks);
  if (fs.existsSync(path.join(abDir, 'ab-test.md')) && readJson(path.join(abDir, 'ab.json'))?.inputHash === inputHash) return;
  fs.rmSync(path.join(abDir, 'ab-test.md'), {force: true});
  const {variants} = await claudeOnce(`A history documentary is titled "${script.title}" with the thumbnail words "${script.thumbText}".
What it covers: ${script.description}
The fact-checked narration (the only facts you may use):
${script.segments.map((x) => x.text).join(' ')}
Write 2 alternative versions for a YouTube title and thumbnail test. Each must take a clearly different angle from the original and from each other (for example: a concrete number, a contradiction, what happens to YOU, a true story with a person in it). Titles at most 52 characters, never "for kids", no emoji. Every title must be true to what the video actually covers (use only facts stated in the narration above): no first-person stunts ("I spent...", "I tried..."), no events or numbers the video does not contain. Thumbnail words: 2-4 punchy words in capitals.`, {
    system: 'You are the producer of a successful history YouTube channel.',
    schema: {type: 'object', additionalProperties: false, required: ['variants'], properties: {variants: {type: 'array', minItems: 2, maxItems: 2, items: {type: 'object', additionalProperties: false, required: ['title', 'thumbText'], properties: {title: {type: 'string'}, thumbText: {type: 'string'}}}}}},
  });
  fs.mkdirSync(abDir, {recursive: true});
  variants.forEach((v, i) => thumbnail(dir, picks, v.thumbText, {rank: i + 1, out: path.join(abDir, `thumbnail-${i + 2}.jpg`)}));
  fs.copyFileSync(path.join(dir, 'output', 'thumbnail.jpg'), path.join(abDir, 'thumbnail-1.jpg'));
  const md = `# Title and thumbnail test: ${script.title}

In YouTube Studio on a computer: open the video, then "Test & compare" next to the thumbnail, then add these.

1. ${script.title} (thumbnail-1.jpg, already on the video)
${variants.map((v, i) => `${i + 2}. ${v.title} (thumbnail-${i + 2}.jpg)`).join('\n')}
`;
  writeJson(path.join(abDir, 'ab.json'), {inputHash, variants});
  fs.writeFileSync(path.join(abDir, 'ab-test.md.tmp'), md);
  fs.renameSync(path.join(abDir, 'ab-test.md.tmp'), path.join(abDir, 'ab-test.md'));
  log(`A/B test kit: ${path.join(abDir, 'ab-test.md')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = process.argv[2];
  if (!arg) {
    console.log('usage: node tools/make.mjs "<topic>" | videos/<slug>');
    process.exit(1);
  }
  // Same rules as the daily run: never while a space job runs, stopped before the next space run.
  const {guarded, budgetCheckpoint} = await import('./deadline.mjs');
  await guarded('make', ({budget}) => makeLong(arg, {checkpoint: budgetCheckpoint(budget)}));
}
