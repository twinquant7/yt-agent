// Banyan Tales daily one-minute story Short, fully automatic (run by Task Scheduler through run.ps1):
//   1. Claude picks a public-domain Indian tale not told yet and writes a ~1 minute script (Dada narrates, characters speak).
//   2. A reference picture per character, then 4 story scenes (Cloudflare klein, free), plus a Banyan Dada closing picture.
//   3. Kokoro voices (voices.mjs), the vertical video (short.mjs), then upload scheduled for 17:00 that day (youtube.mjs).
//
//   node tools/daily.mjs               make and schedule the next story that isn't made yet (today's 17:00, else tomorrow's)
//   node tools/daily.mjs --no-upload   build it but don't upload (a test)
//
// Each story lives in daily/<date>-<slug>/; daily/log.json records every run. A failed run is resumed by the next run.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {klein, STYLE} from './cloudflare.mjs';
import {checkPicture, claudeOnce as askClaude, localDate, log, PORTS, withLock, withRetries} from './agent-lib.mjs';
import {recoverUploads, upload} from './youtube.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DAILY = path.join(ROOT, 'daily');
const LOG = path.join(DAILY, 'log.json');
const PUBLISH_TIME = [17, 0]; // local time (IST): after school in India, morning in the US
const MIN_LEAD_MS = 75 * 60 * 1000; // a run needs about 30 min; don't aim at a slot closer than this
const PLAYLIST = '1-Minute Stories';
const VOICES = ['HERO', 'BIG', 'LADY', 'GIRL', 'BOY', 'OLD'];
const noUpload = process.argv.includes('--no-upload');
const TOKENS = path.join(ROOT, 'secrets', 'youtube-tokens.json');
const CHANNEL_ID = 'UCKwmc22we9AzcGQmiJX9DNw'; // uploads refuse to go anywhere else

const readLog = () => (fs.existsSync(LOG) ? JSON.parse(fs.readFileSync(LOG, 'utf8')) : []);
const writeLog = (entries) => {
  fs.writeFileSync(`${LOG}.tmp`, JSON.stringify(entries, null, 2));
  fs.renameSync(`${LOG}.tmp`, LOG); // atomic: a crash never leaves half a log
};
const node = (...args) => execFileSync(process.execPath, args, {cwd: ROOT, stdio: 'inherit', windowsHide: true});

// ---------- Claude writes the story ----------

const SYSTEM = `You write one-minute story videos for "Banyan Tales", a YouTube channel of classic Indian stories for children aged 3-8, told by Banyan Dada, a kind, funny old talking banyan tree.

STORY
- Retell ONE real traditional, public-domain Indian tale: Panchatantra, Jataka tales, Hitopadesha, Akbar-Birbal, Tenali Raman, or a well-known regional Indian folk tale. Never a modern or copyrighted story or character.
- Completely child-safe: no death, blood, eating or killing, weapons, punishment or truly scary moments. Soften traditional endings (the bully runs away embarrassed, the greedy one learns the lesson). Kindness and cleverness win.
- Simple English: short sentences, words a 5-year-old knows, warm and a little funny, with sound words kids love (splash! whoosh!).

SCRIPT (90 to 110 spoken words in total, about one minute)
- Scene 1 starts with Banyan Dada's hook: a short question or surprise that makes a child want to know what happens (at most 12 words). Example: "Can a tiny rabbit trick a GIANT lion?"
- Dada narrates most of the story; the characters say 2 to 4 short lines in their own voice (each line under 15 words).
- Exactly 4 story scenes in order, each with 1 to 3 lines.
- closing: 1 or 2 Dada lines: the lesson in one simple sentence, then a question to the child watching (e.g. "What would YOU do?").
- No stage directions or brackets in the text.

CHARACTERS: 1 to 3 (not Dada). Animals are best; people must be Indian villagers, children, kings or wise men in traditional clothes. "look" is for a picture generator: species or person, and for a person the age written out ("a grown man of about 40", "an old man", "a girl of about 8"), body colour, one or two clothing or accessory details, friendly expression. Give every character a different voice type.

SCENES: "picture" describes one image: the setting, what the characters are doing and their feelings. At most 2 characters per picture (the picture maker mixes up a third), and only those listed in "chars" may appear. Always say how big each character is next to the other (e.g. "the HUGE elephant, many times bigger than the tiny sparrow"). Nothing scary, no text or signs in the picture.

TITLES: write 5 different title options and score each honestly from 1 to 10 for curiosity (would a parent or child stop scrolling to find out what happens?) and clarity (instantly understandable, simple words). Each under 55 characters, a question or surprise that never gives away the ending, 1 or 2 emoji, no hashtags. Curiosity and surprise only: never fear, outrage or controversy.`;

const line = {type: 'object', additionalProperties: false, required: ['speaker', 'text'], properties: {speaker: {type: 'string', description: 'DADA or a character id'}, text: {type: 'string'}}};
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['story', 'source', 'lesson', 'titleOptions', 'description', 'tags', 'characters', 'scenes', 'closing'],
  properties: {
    story: {type: 'string', description: 'traditional name of the tale'},
    source: {type: 'string'},
    lesson: {type: 'string'},
    titleOptions: {
      type: 'array', minItems: 5, maxItems: 5,
      items: {type: 'object', additionalProperties: false, required: ['title', 'curiosity', 'clarity'], properties: {title: {type: 'string'}, curiosity: {type: 'integer', minimum: 1, maximum: 10}, clarity: {type: 'integer', minimum: 1, maximum: 10}}},
    },
    description: {type: 'string', description: '2-3 short sentences about the story, no spoiler'},
    tags: {type: 'array', items: {type: 'string'}, minItems: 4, maxItems: 8},
    characters: {
      type: 'array', minItems: 1, maxItems: 3,
      items: {
        type: 'object', additionalProperties: false, required: ['id', 'name', 'look', 'voice'],
        properties: {id: {type: 'string', pattern: '^[a-z]+(-[a-z]+)?$'}, name: {type: 'string'}, look: {type: 'string'}, voice: {type: 'string', enum: VOICES}},
      },
    },
    scenes: {
      type: 'array', minItems: 4, maxItems: 4,
      items: {
        type: 'object', additionalProperties: false, required: ['picture', 'chars', 'lines'],
        properties: {picture: {type: 'string'}, chars: {type: 'array', items: {type: 'string'}, minItems: 1, maxItems: 2}, lines: {type: 'array', items: line, minItems: 1, maxItems: 3}},
      },
    },
    closing: {type: 'array', items: line, minItems: 1, maxItems: 2},
  },
};

const claudeOnce = (prompt) => askClaude(prompt, {system: SYSTEM, schema: SCHEMA});

// Claude sometimes labels a line with the character's name ("AKBAR") instead of its id ("akbar"): map those back.
function normaliseSpeakers(s) {
  const key = (t) => t.toLowerCase().replace(/[^a-z]/g, '');
  const ids = Object.fromEntries(s.characters.flatMap((c) => [[key(c.id), c.id], [key(c.name), c.id], [key(c.name.split(' ')[0]), c.id]]));
  for (const l of [...s.scenes.flatMap((sc) => sc.lines), ...s.closing]) l.speaker = key(l.speaker) === 'dada' ? 'DADA' : ids[key(l.speaker)] ?? l.speaker;
  for (const sc of s.scenes) sc.chars = sc.chars.map((c) => ids[key(c)] ?? c);
  return s;
}

// Problems a schema can't catch; an empty list means the story is usable.
function storyProblems(s) {
  const ids = new Set(s.characters.map((c) => c.id));
  const problems = [];
  if (new Set(s.characters.map((c) => c.voice)).size !== s.characters.length) problems.push('two characters share a voice type');
  for (const [i, sc] of s.scenes.entries()) {
    for (const c of sc.chars) if (!ids.has(c)) problems.push(`scene ${i + 1} shows unknown character "${c}"`);
    for (const l of sc.lines) if (l.speaker !== 'DADA' && !ids.has(l.speaker)) problems.push(`scene ${i + 1} line spoken by unknown "${l.speaker}"`);
  }
  if (s.closing.some((l) => l.speaker !== 'DADA')) problems.push('closing lines must be spoken by DADA');
  const words = [...s.scenes.flatMap((sc) => sc.lines), ...s.closing].map((l) => l.text).join(' ').split(/\s+/).length;
  if (words < 70 || words > 140) problems.push(`${words} spoken words; it must be 90-110`);
  return problems;
}

// The best-scoring title option, plus search words (kids' story searches name the source) and #Shorts.
function withTitle(story) {
  const best = story.titleOptions.toSorted((a, b) => b.curiosity + b.clarity - (a.curiosity + a.clarity))[0].title.replace(/#\S+/g, '').trim();
  const full = `${best} | ${story.source} Story for Kids #Shorts`;
  story.title = full.length <= 100 ? full : `${best} #Shorts`;
  return story;
}

async function writeStory(entries) {
  const told = entries.filter((e) => e.story).map((e) => e.story);
  const reserved = fs.readFileSync(path.join(ROOT, 'stories.md'), 'utf8').match(/\| \d+ \| \*\*(.+?)\*\*/g)?.map((m) => m.replace(/^\| \d+ \| \*\*|\*\*$/g, '')) || [];
  let prompt = `Write today's one-minute story.
Already told on the channel (never repeat these tales): ${told.length ? told.join('; ') : 'none yet'}.
Saved for the long weekly episodes (don't use): ${reserved.join('; ')}.
Recent sources: ${entries.slice(-4).map((e) => e.source).filter(Boolean).join(', ') || 'none'}; prefer a different source and different animals today.`;
  for (let attempt = 1; ; attempt++) {
    const story = await claudeOnce(prompt).catch(async (e) => {
      if (attempt > 1) throw e;
      await new Promise((r) => setTimeout(r, 30_000));
      return claudeOnce(prompt);
    });
    const problems = storyProblems(normaliseSpeakers(story));
    if (!problems.length) return withTitle(story);
    if (attempt === 2) throw new Error(`story not usable: ${problems.join('; ')}`);
    log(`story needs fixing: ${problems.join('; ')}`);
    prompt += `\n\nYour last attempt had these problems, avoid them: ${problems.join('; ')}.`;
  }
}

// ---------- pictures ----------

async function characterRefs(story, dir) {
  const refs = {};
  for (const c of story.characters) {
    const file = path.join(dir, 'refs', `${c.id}.png`);
    refs[c.id] = path.relative(ROOT, file).replaceAll('\\', '/');
    if (fs.existsSync(file)) continue;
    fs.mkdirSync(path.dirname(file), {recursive: true});
    const png = await withRetries(`reference picture for ${c.name}`, (seed) =>
      klein({prompt: `Character design reference of ${c.name}: ${c.look}. One single character only, true to the age given (grown-ups have adult height and proportions, not childlike ones), full body, standing, three-quarter view, centred, on a plain soft pastel background. ${STYLE}`, width: 512, height: 512, seed}),
    );
    const raw = file.replace(/\.png$/, '.raw.png');
    fs.writeFileSync(raw, png);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', raw, '-vf', 'scale=480:480', file], {windowsHide: true}); // references must be under 512 px
    fs.rmSync(raw);
    log(`reference picture: ${c.name}`);
  }
  return refs;
}

async function scenePictures(story, dir, refs) {
  const short = path.join(dir, 'short');
  const name = Object.fromEntries(story.characters.map((c) => [c.id, c.name]));
  const scenes = story.scenes.map((sc, i) => ({
    n: i + 1,
    cast: `ONLY ${sc.chars.map((c) => name[c]).join(' and ')}. Exactly one of each, no other characters or people`,
    prompt: `${sc.picture}. Tall vertical composition, the characters large in frame`,
    chars: sc.chars,
  }));
  fs.writeFileSync(path.join(short, 'scenes.json'), JSON.stringify({width: 768, height: 1344, refs, scenes}, null, 2));
  const file = (n) => path.join(short, 'scenes', `${String(n).padStart(2, '0')}.png`);
  const missing = () => scenes.filter((s) => !fs.existsSync(file(s.n))).map((s) => s.n);
  const reroll = (ns) => node('tools/scenes.mjs', short, '--only', ns.join(','), '--force', '--seed', String(1000 + Math.floor(Math.random() * 90000)));
  node('tools/scenes.mjs', short);
  for (let i = 0; i < 2 && missing().length; i++) reroll(missing());
  if (missing().length) throw new Error(`scene pictures failed: ${missing().join(', ')}`);
  // Nobody checks before it goes live, so Claude looks at every picture; a wrong one is drawn again (twice at most).
  const look = Object.fromEntries(story.characters.map((c) => [c.id, `${c.name} (${c.look})`]));
  for (const s of scenes) {
    for (let attempt = 0; ; attempt++) {
      const verdict = await checkPicture(file(s.n), s.chars.map((c) => look[c]));
      if (verdict.ok) break;
      if (attempt === 2) {
        if (!verdict.safe) throw new Error(`scene ${s.n} picture still not suitable for children: ${verdict.problem}`);
        log(`scene ${s.n}: keeping it after 2 redraws (${verdict.problem})`);
        break;
      }
      log(`scene ${s.n}: ${verdict.problem}; drawing it again`);
      reroll([s.n]);
      if (!fs.existsSync(file(s.n))) throw new Error(`scene ${s.n} could not be redrawn`);
    }
  }
  // Closing: Banyan Dada with the children, taking turns through the pictures in brand/closing/.
  const pool = fs.readdirSync(path.join(ROOT, 'brand', 'closing')).filter((f) => f.endsWith('.png')).sort();
  const day = Math.floor(Date.now() / 86_400_000);
  fs.copyFileSync(path.join(ROOT, 'brand', 'closing', pool[day % pool.length]), path.join(short, 'scenes', '05.png'));
}

// ---------- script, voices, video, upload ----------

function writeScriptFiles(story, dir) {
  const voice = Object.fromEntries(story.characters.map((c) => [c.id, c.voice]));
  const role = (l) => (l.speaker === 'DADA' ? 'DADA' : voice[l.speaker]);
  const blocks = [...story.scenes.map((sc) => sc.lines), story.closing];
  let n = 0;
  const segments = blocks.map((lines, i) => ({image: `${String(i + 1).padStart(2, '0')}.png`, lines: lines.map(() => ++n)}));
  const md = [`# ${story.story} (daily one-minute story)`, '', `**Source:** ${story.source} · **Lesson:** ${story.lesson}`, ''];
  blocks.forEach((lines, i) => md.push(`### SCENE ${i + 1}`, ...lines.map((l) => `**${role(l)}:** ${l.text.replace(/[()]/g, '')}`), ''));
  fs.writeFileSync(path.join(dir, 'script.md'), md.join('\n'));
  fs.writeFileSync(path.join(dir, 'short', 'short.json'), JSON.stringify({segments, endCard: 'A new story every day!'}, null, 2));
}

function writeUploadPack(story, dir) {
  const description = `${story.description}

⭐ Lesson: ${story.lesson}

A new one-minute story every day on Banyan Tales: classic Indian stories for children, told by Banyan Dada. Retold from ${story.source} (public domain). Pictures and voices are made with AI tools.

#Shorts #KidsStories #MoralStories`;
  const tags = [...new Set([...story.tags, 'moral stories for kids', 'kids stories', 'banyan tales', 'shorts'])].join(', ');
  const block = (h, body) => `## ${h}\n\`\`\`\n${body}\n\`\`\`\n`;
  fs.mkdirSync(path.join(dir, 'short', 'output'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'short', 'output', 'upload.md'),
    `# Upload pack · ${story.story}\n\n${block('Title', story.title)}\n${block('Description', description)}\n${block('Tags', tags)}\n${block('Playlist', PLAYLIST)}`);
}

// ---------- the run ----------

// An upload whose outcome is still unknown (attempt file, no receipt) keeps its slot blocked and its files untouched: no new
// story is made for that slot until the recovery pass settles it (adopts the earlier upload or proves it never happened).
const uploadPending = (e) => e.dir && e.type !== 'collection' && fs.existsSync(path.join(episodeOf(e), 'output', 'upload-attempt.json')) && !fs.existsSync(path.join(episodeOf(e), 'output', 'youtube.json'));

function nextSlot(entries) {
  const done = new Set(entries.filter((e) => e.status === 'scheduled' || uploadPending(e)).map((e) => e.date));
  for (let d = 0; d <= 1; d++) {
    const slot = new Date();
    slot.setDate(slot.getDate() + d);
    slot.setHours(...PUBLISH_TIME, 0, 0);
    if (slot - Date.now() >= MIN_LEAD_MS && !done.has(localDate(slot))) return slot;
  }
  return null;
}

// The folder upload() takes: a daily story's short/, or a weekly collection's own folder (weekly.mjs keeps its job in this log too).
const episodeOf = (e) => (e.type === 'collection' ? path.join(ROOT, e.dir) : path.join(ROOT, e.dir, 'short'));

async function run() {
  const entries = readLog();
  if (!noUpload) {
    // First finish any upload an earlier run left unfinished (never uploads a second copy).
    const {recovered, errors} = await recoverUploads(entries, episodeOf, {tokens: TOKENS, channelId: CHANNEL_ID, log});
    if (recovered.length) writeLog(entries);
    for (const e of errors) log(`recovery: ${e}`);
    if (errors.length) process.exitCode = 1;
  }
  const slot = nextSlot(entries);
  if (!slot) return log('today and tomorrow already have a story scheduled; nothing to do');
  const date = localDate(slot);

  // Resume an unfinished run for the same day (pictures and voices already made are kept), at most twice.
  let entry = entries.findLast((e) => e.date === date && e.status !== 'scheduled');
  if (!entry || (entry.status === 'failed' && entry.attempts >= 3) || !fs.existsSync(path.join(ROOT, entry.dir ?? '', 'story.json'))) {
    entry = {date, publishAt: slot.toISOString(), status: 'writing', attempts: 0, startedAt: new Date().toISOString()};
    entries.push(entry);
  }
  entry.attempts++;
  entry.publishAt = slot.toISOString();
  entry.status = 'making';
  delete entry.error;
  writeLog(entries);
  log(`--- story for ${date} (goes live ${slot.toLocaleString('en-IN')}), attempt ${entry.attempts} ---`);

  try {
    let story;
    if (entry.dir) {
      story = JSON.parse(fs.readFileSync(path.join(ROOT, entry.dir, 'story.json'), 'utf8'));
      log(`resuming "${story.story}"`);
    } else {
      story = await writeStory(entries);
      const slug = story.story.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
      entry.dir = path.relative(ROOT, path.join(DAILY, `${date}-${slug}`)).replaceAll('\\', '/');
      Object.assign(entry, {story: story.story, source: story.source, title: story.title});
      fs.mkdirSync(path.join(ROOT, entry.dir, 'short'), {recursive: true});
      fs.writeFileSync(path.join(ROOT, entry.dir, 'story.json'), JSON.stringify(story, null, 2));
      writeLog(entries);
      log(`story: "${story.story}" (${story.source}) → ${story.title}`);
    }
    const dir = path.join(ROOT, entry.dir);
    const refs = await characterRefs(story, dir);
    await scenePictures(story, dir, refs);
    writeScriptFiles(story, dir);
    node('tools/voices.mjs', dir);
    node('tools/short.mjs', dir);
    writeUploadPack(story, dir);
    if (noUpload) {
      entry.status = 'built';
      return log(`built (not uploaded): ${path.join(dir, 'short', 'output', 'short.mp4')}`);
    }
    // A receipt means the video is on YouTube with this slot (the recovery pass above finishes any missing steps).
    const result = path.join(dir, 'short', 'output', 'youtube.json');
    let receipt = fs.existsSync(result) ? JSON.parse(fs.readFileSync(result, 'utf8')) : null;
    if (!receipt) {
      if (new Date(entry.publishAt) - Date.now() < 10 * 60 * 1000) throw new Error('too late for this slot; the next run makes the next one');
      receipt = await upload(path.join(dir, 'short'), entry.publishAt, {tokens: TOKENS, channelId: CHANNEL_ID, log});
    }
    if (receipt.complete === false) log('some upload steps failed for now; the next run finishes them');
    entry.url = receipt.url;
    if (receipt.alreadyPublic) entry.alreadyPublic = true;
    entry.status = 'scheduled';
    log(`scheduled: ${entry.url} (live ${new Date(entry.publishAt).toLocaleString('en-IN')})`);
  } catch (e) {
    entry.status = 'failed';
    entry.error = e.message.slice(0, 500);
    log(`error: ${entry.error}`);
    process.exitCode = 1;
  } finally {
    writeLog(entries);
  }
}

fs.mkdirSync(DAILY, {recursive: true});
await withLock(PORTS.banyan, run);
