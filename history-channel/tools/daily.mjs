// History For Real channel agent: keeps the posting schedule full, all free.
//   long videos Tue/Sat 15:00 UTC, one Short a day at 13:00 UTC (each new long video's script carries 4 Short scripts).
//   The space channel has priority: every run goes through deadline.mjs guarded() (space lock, hard stop before space runs).
//
//   node tools/daily.mjs                 finish unfinished uploads, then fill every open slot in the next 72 h (Task Scheduler runs this)
//   node tools/daily.mjs --dry-run       show the next 14 slots and what fills them; builds nothing
//   node tools/daily.mjs --approve <dir> owner approved this item: give it a slot (the next free one if its own is too close) and upload it
//   node tools/daily.mjs --sign-in       one-time: sign in to the History For Real channel and record its id in config.json
//
// Until config.json says "autoPublish": true, items are built but not uploaded: they wait as ready-for-review (at most 3 at a time).
// State: log.json {items, missed} (atomic writes), last-run.json (summary for the toast). One run at a time (port locks).
//
// Item states: building -> built | ready-for-review | approved -> uploading -> scheduled; failed (retried, abandoned after 3 tries);
// upload-unresolved (could not tell whether an earlier upload went through; retried every run, owner gets a toast).
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {BANYAN, ROOT, claudeOnce, log as logLine, readJson, writeJson} from './media.mjs';
import {makeLong} from './make.mjs';
import {makeShort} from './short.mjs';
import {insightsText, refreshInsights} from './insights.mjs';
import {guarded} from './deadline.mjs';

export const MIN_LEAD = 100 * 60e3, HORIZON = 72 * 3600e3, BUDGET = 150 * 60e3;
const APPROVE_MIN_BUDGET = 15 * 60e3;
export const MAX_UNREVIEWED = 3, MAX_ATTEMPTS = 3, MAX_UNPUBLISHED_LONGS = 2;
const LONG_DAYS = [2, 6]; // Tue, Sat (UTC)
const LONG_HOUR = 15; // 15:00 UTC (8:30 pm IST, US morning)
// One Short a day at 13:00 UTC (6:30 pm IST): the laptop and Claude usage are shared with the space channel.
const SHORT_HOURS = [13];
const EARLY_LONG_MARGIN = 70 * 60e3; // a long video takes about an hour to build
// The owner's other channels: a sign-in to one of them is refused (their tokens must never upload history videos).
// Banyan Tales' channel (UCKwmc22we9AzcGQmiJX9DNw) became History For Real on 2026-12-14 (its kids videos made private).
export const OTHER_CHANNELS = {UCIG5mPvXWQoxdPBCz3gKu5A: 'Space For Real'};

// Every slot from..to (ms), oldest first.
export function slotsBetween(from, to) {
  const out = [];
  const day = new Date(from);
  day.setUTCHours(0, 0, 0, 0);
  for (; day.getTime() <= to; day.setUTCDate(day.getUTCDate() + 1)) {
    const at = (h) => new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h));
    const candidates = SHORT_HOURS.map((h) => ({type: 'short', at: at(h)}));
    if (LONG_DAYS.includes(day.getUTCDay())) candidates.push({type: 'long', at: at(LONG_HOUR)});
    for (const c of candidates) if (c.at.getTime() >= from && c.at.getTime() <= to) out.push({type: c.type, slot: c.at.toISOString()});
  }
  return out;
}

class OutOfTime extends Error {}

// deps: makeLong(topicOrDir, {checkpoint}) -> {dir, script}; makeShort(longDir, n, {checkpoint}) -> dir;
// upload(dir, publishAt, {tokens, channelId, log}) -> receipt; UploadUnresolved, UploadRejected (its error classes); nextTopic(items) -> topic.
export function createAgent({root, now = Date.now, makeLong, makeShort, upload, UploadUnresolved, UploadRejected, nextTopic, tokens, log = console.log, budget = BUDGET}) {
  const LOG = path.join(root, 'log.json');
  const started = now();
  const config = () => readJson(path.join(root, 'config.json'), {autoPublish: false});
  const state = () => readJson(LOG, {items: [], missed: []});
  const save = (s) => writeJson(LOG, s);
  const rel = (d) => path.relative(root, d).replaceAll('\\', '/');
  const output = (it, f) => path.join(root, it.dir, 'output', f);
  const name = (it) => it.title || it.topic || it.id;
  const leadOk = (slot) => new Date(slot).getTime() >= now() + MIN_LEAD;
  const outOfTime = (margin = 0) => now() - started > budget - margin;
  const checkpoint = (stage) => {
    if (outOfTime()) throw new OutOfTime(`time budget used up before the ${stage} step`);
  };
  const approved = (it) => it.reviewed === 'approved';
  const mayUpload = (it) => config().autoPublish || approved(it);
  // Where a built item waits while it has no upload: approved, or (autoPublish) built, or ready-for-review.
  const idle = (it) => (approved(it) ? 'approved' : config().autoPublish ? 'built' : 'ready-for-review');
  const holder = (s, slot) => s.items.find((it) => it.slot === slot && it.status !== 'abandoned');
  // Rendered (or being rendered) items the owner has not approved. Capacity is taken when the item is created, before rendering.
  const awaitingReview = (s) => s.items.filter((it) => !approved(it) && ['building', 'failed', 'built', 'ready-for-review'].includes(it.status)).length;
  const roomForReview = (s) => config().autoPublish || awaitingReview(s) < MAX_UNREVIEWED;
  const unpublishedLongs = (s) => s.items.filter((it) => it.type === 'long' && !['scheduled', 'abandoned'].includes(it.status)).length;

  function release(s, it, why) {
    log(`slot ${it.slot} ${why}; "${name(it)}" goes back to the pool`);
    s.missed.push(it.slot);
    it.slot = null;
  }
  // A reservation holds only while its slot is at least MIN_LEAD away; then that slot is missed and the item returns to the pool.
  function releaseExpired(s) {
    for (const it of s.items)
      if (it.slot && ['building', 'failed', 'built', 'ready-for-review', 'approved'].includes(it.status) && !leadOk(it.slot)) release(s, it, 'is too close or past');
  }

  // Short scripts not yet used, oldest long video first. Only long videos whose build finished (script fact-checked) count.
  function shortQueue(s) {
    const out = [];
    for (const it of s.items.filter((i) => i.type === 'long' && ['built', 'ready-for-review', 'approved', 'uploading', 'scheduled', 'upload-unresolved'].includes(i.status))) {
      const script = readJson(path.join(root, it.dir, 'script.json'));
      for (let n = 1; n <= (script?.shorts?.length || 0); n++)
        if (!s.items.some((x) => x.type === 'short' && x.parent === it.dir && x.n === n)) out.push({parent: it.dir, n, title: script.shorts[n - 1].title});
    }
    return out;
  }

  function newItem(s, type, extra) {
    const it = {id: `${type}-${now()}-${s.items.length}`, type, status: 'building', slot: null, attempts: 0, createdAt: new Date(now()).toISOString(), ...extra};
    s.items.push(it);
    save(s);
    return it;
  }
  async function newLong(s) {
    if (unpublishedLongs(s) >= MAX_UNPUBLISHED_LONGS) {
      log(`${MAX_UNPUBLISHED_LONGS} long videos are already built and waiting; not making another`);
      return null;
    }
    return newItem(s, 'long', {topic: await nextTopic(s.items)});
  }

  async function build(s, it) {
    it.status = 'building';
    it.attempts = (it.attempts || 0) + 1;
    save(s);
    try {
      if (it.type === 'long') {
        const {dir, script} = await makeLong(it.dir ? path.join(root, it.dir) : it.topic, {checkpoint});
        Object.assign(it, {dir: rel(dir), title: script.title});
      } else {
        it.dir = rel(await makeShort(path.join(root, it.parent), it.n, {checkpoint}));
      }
    } catch (e) {
      if (e instanceof OutOfTime) {
        it.attempts--; // not a failure: the next run continues where this one stopped
      } else {
        it.status = 'failed';
        it.error = e.message;
        if (it.attempts >= MAX_ATTEMPTS) {
          log(`"${name(it)}" failed ${it.attempts} times; giving up on it`);
          if (it.slot) release(s, it, 'lost its item'); // recorded as missed
          it.status = 'abandoned';
        }
      }
      save(s);
      throw e;
    }
    it.status = idle(it);
    it.error = null;
    save(s);
  }

  // Records what the uploader reported.
  function settle(s, it, r) {
    it.url = r.url;
    if (!r.complete) {
      Object.assign(it, {status: 'uploading', error: 'some upload steps failed for now; the next run retries them'});
    } else if (r.alreadyPublic) {
      Object.assign(it, {status: 'scheduled', alreadyPublic: true, publishAt: r.publishAt || null, error: null});
    } else if (r.publishAt && new Date(r.publishAt).getTime() > now()) {
      Object.assign(it, {status: 'scheduled', slot: r.publishAt, publishAt: r.publishAt, error: null});
    } else {
      // On YouTube as a private video without a slot: it waits in the pool, and its next slot only moves the publish time.
      if (it.slot) release(s, it, 'could not be kept');
      Object.assign(it, {status: idle(it), error: null});
    }
    save(s);
  }

  async function doUpload(s, it, slot) {
    if (slot && !leadOk(slot)) {
      release(s, it, 'is too close to upload for');
      it.status = idle(it);
      save(s);
      return;
    }
    const {channelId} = config();
    if (!channelId) throw new Error('the History For Real channel is not signed in yet: run node tools/daily.mjs --sign-in');
    it.status = 'uploading';
    save(s);
    try {
      settle(s, it, await upload(path.join(root, it.dir), slot, {tokens, channelId, log}));
    } catch (e) {
      if (UploadRejected && e instanceof UploadRejected) {
        // The same video and text would be refused on every run: give up on this item and free its slot for another.
        if (it.slot) release(s, it, 'lost its item (YouTube refused it)');
        Object.assign(it, {status: 'abandoned', error: e.message});
        save(s);
        throw new Error(it.error);
      }
      const attempted = fs.existsSync(output(it, 'upload-attempt.json')) || fs.existsSync(output(it, 'youtube.json'));
      it.status = UploadUnresolved && e instanceof UploadUnresolved ? 'upload-unresolved' : attempted ? 'uploading' : idle(it);
      it.error = it.status === 'upload-unresolved' ? `could not tell whether an earlier upload went through (${e.message}); check YouTube Studio` : e.message;
      save(s);
      throw new Error(it.error);
    }
    if (it.status === 'scheduled') log(`scheduled: ${name(it)} -> ${it.alreadyPublic ? 'already public' : it.publishAt} ${it.url}`);
  }

  // Every item with an unfinished upload (incomplete receipt, or an attempt without a receipt) is finished first, whatever its slot.
  async function recover(s, summary) {
    for (const it of s.items.filter((i) => i.dir && i.status !== 'abandoned')) {
      const receipt = readJson(output(it, 'youtube.json'));
      const pending = receipt ? receipt.complete === false : fs.existsSync(output(it, 'upload-attempt.json'));
      if (!pending) {
        // The run that uploaded it stopped before writing the log.
        if (['uploading', 'upload-unresolved'].includes(it.status)) receipt ? settle(s, it, receipt) : Object.assign(it, {status: idle(it)});
        continue;
      }
      checkpoint('upload'); // out of time: the rest stays pending for the next run
      log(`finishing the unfinished upload of "${name(it)}"`);
      try {
        await doUpload(s, it, it.slot && leadOk(it.slot) ? it.slot : null);
        summary.recovered.push(`${name(it)}: ${it.status}`);
      } catch (e) {
        summary.errors.push(`${name(it)}: ${e.message}`);
      }
    }
    save(s);
  }

  // A free item of this type: finished ones first (approved; with autoPublish also built/ready), then unfinished builds.
  function pick(s, type) {
    const free = s.items.filter((x) => x.type === type && !x.slot);
    return free.find((x) => x.status === 'approved' || (config().autoPublish && ['built', 'ready-for-review'].includes(x.status)))
      || free.find((x) => ['building', 'failed'].includes(x.status));
  }

  const unfinishedLong = (s) => s.items.find((x) => x.type === 'long' && !x.slot && ['building', 'failed'].includes(x.status));

  async function create(s, type) {
    if (!roomForReview(s)) {
      log(`${MAX_UNREVIEWED} items already wait for review; not building more`);
      return null;
    }
    if (type === 'long') return newLong(s);
    if (!shortQueue(s).length) {
      const long = unfinishedLong(s) || (await newLong(s));
      if (!long) return null;
      log('no Short scripts left: making the next long video early to refill them');
      await build(s, long);
      if (!shortQueue(s).length) throw new Error(`"${name(long)}" brought no Short scripts`);
      if (!roomForReview(s)) return null;
    }
    const [q] = shortQueue(s);
    return newItem(s, 'short', {parent: q.parent, n: q.n, title: q.title});
  }

  async function fillSlot(s, {type, slot}, summary) {
    let it = holder(s, slot);
    if (it && ['scheduled', 'uploading', 'upload-unresolved'].includes(it.status)) return;
    if (it?.status === 'ready-for-review' && !mayUpload(it)) return;
    if (!it) {
      it = pick(s, type) || (await create(s, type));
      if (!it) return;
      if (!leadOk(slot)) return log(`slot ${slot} came too close while preparing; "${name(it)}" stays in the pool`);
      it.slot = slot;
      save(s);
    }
    if (['building', 'failed'].includes(it.status)) await build(s, it);
    if (mayUpload(it)) {
      checkpoint('upload');
      await doUpload(s, it, it.slot);
      if (it.status === 'scheduled') summary.scheduled.push(`${name(it)} (${it.publishAt})`);
    } else {
      it.status = 'ready-for-review';
      save(s);
      summary.ready.push(`${name(it)}: ${it.dir}`);
      log(`ready for review: ${name(it)} (${it.dir}); approve with: node tools/daily.mjs --approve ${it.dir}`);
    }
  }

  async function run() {
    const s = state();
    const summary = {scheduled: [], ready: [], recovered: [], errors: []};
    const tried = new Set();
    try {
      await recover(s, summary);
      for (;;) {
        checkpoint('next slot');
        releaseExpired(s);
        save(s);
        // Recomputed after every item: building takes long enough for the clock to matter.
        const next = slotsBetween(now() + MIN_LEAD, now() + HORIZON).find((x) => !tried.has(x.slot));
        if (!next) break;
        tried.add(next.slot);
        try {
          await fillSlot(s, next, summary);
        } catch (e) {
          if (e instanceof OutOfTime) throw e;
          log(`slot ${next.slot} (${next.type}): FAILED ${e.message}`);
          summary.errors.push(`${next.type} ${next.slot}: ${e.message}`);
        }
      }
      // Keep at least 3 Short scripts in hand: make the next long video early when there is time and room.
      if (shortQueue(s).length < 3 && !outOfTime(EARLY_LONG_MARGIN) && roomForReview(s)) {
        const long = unfinishedLong(s) || (await newLong(s));
        if (long) {
          try {
            await build(s, long);
            summary.ready.push(`${name(long)} (made early, no slot yet)`);
          } catch (e) {
            if (e instanceof OutOfTime) throw e;
            summary.errors.push(`early long video: ${e.message}`);
          }
        }
      }
    } catch (e) {
      if (!(e instanceof OutOfTime)) throw e;
      log(`${e.message}; the next run continues`);
    }
    writeJson(path.join(root, 'last-run.json'), {at: new Date(now()).toISOString(), ...summary});
    log(`run done: ${summary.scheduled.length} scheduled, ${summary.ready.length} ready for review, ${summary.recovered.length} recovered, ${summary.errors.length} errors`);
    return summary;
  }

  function nextFreeSlot(s, type) {
    return slotsBetween(now() + MIN_LEAD, now() + 21 * 24 * 3600e3).find((x) => x.type === type && !holder(s, x.slot))?.slot;
  }

  async function approve(dirArg) {
    const s = state();
    releaseExpired(s);
    const want = rel(path.resolve(root, dirArg));
    const it = s.items.find((x) => x.dir === want);
    if (!it) throw new Error(`no item with dir ${want}`);
    if (it.status === 'scheduled') return log(`already scheduled: ${it.url} (${it.publishAt})`), it;
    if (!['ready-for-review', 'built', 'approved'].includes(it.status)) throw new Error(`"${name(it)}" is ${it.status}; it can be approved once it is built`);
    it.reviewed = 'approved';
    it.slot ||= nextFreeSlot(s, it.type);
    if (!it.slot) throw new Error('no free slot in the next 3 weeks');
    it.status = 'approved';
    save(s);
    log(`approved "${name(it)}" for ${it.slot}`);
    await doUpload(s, it, it.slot);
    return it;
  }

  function dryRun() {
    const s = state();
    const q = shortQueue(s);
    let qi = 0;
    const lines = [`autoPublish: ${config().autoPublish}; channel: ${config().channelId || 'not signed in'}; waiting for review: ${awaitingReview(s)}/${MAX_UNREVIEWED}; Short scripts in hand: ${q.length}; unpublished long videos: ${unpublishedLongs(s)}/${MAX_UNPUBLISHED_LONGS}`];
    const pool = s.items.filter((x) => !x.slot && x.status === 'approved');
    for (const {type, slot} of slotsBetween(now(), now() + 14 * 24 * 3600e3).slice(0, 14)) {
      const it = holder(s, slot);
      const local = new Date(slot).toLocaleString('en-IN', {timeZone: 'Asia/Kolkata', weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit'});
      const fromPool = !it && pool.findIndex((x) => x.type === type);
      const what = it ? `${it.status}: ${name(it)}`
        : !leadOk(slot) ? '(too close, skipped)'
        : fromPool >= 0 ? `(approved: ${name(pool.splice(fromPool, 1)[0])})`
        : type === 'long' ? '(new long video, topic picked at build time)'
        : q[qi] ? `(Short: ${q[qi++].title})` : '(Short: needs the next long video first)';
      lines.push(`${local.padEnd(24)} ${type.padEnd(5)} ${what}`);
    }
    return lines;
  }

  return {run, approve, dryRun, state, shortQueue, awaitingReview, unpublishedLongs};
}

// The topic Claude's scored list supports: a highest-scoring candidate. Claude's own pick is kept only when it is one of the
// tied best; a reply without any valid scored candidate is refused (never an unscored topic).
export function chooseTopic({topic, candidates}) {
  const valid = (candidates || []).filter((c) => typeof c?.topic === 'string' && c.topic.trim() && Number.isFinite(c.total));
  if (!valid.length) throw new Error('topic picker returned no valid scored candidates');
  const best = Math.max(...valid.map((c) => c.total));
  const top = valid.filter((c) => c.total === best);
  const norm = (t) => String(t || '').trim().toLowerCase();
  return (top.find((c) => norm(c.topic) === norm(topic)) || top[0]).topic.trim();
}

// topics.json: hand-picked topics (from the most-viewed history videos on YouTube), used in order before asking Claude.
async function nextTopic(items) {
  const queueFile = path.join(ROOT, 'topics.json');
  const used = new Set(items.map((i) => i.topic));
  const queued = fs.existsSync(queueFile) ? readJson(queueFile).find((t) => !used.has(t)) : undefined;
  if (queued) return queued;
  const past = items.filter((i) => i.type === 'long').map((i) => i.title || i.topic);
  const reply = await claudeOnce(`Find the next video topic for "History For Real", a faceless history documentary channel for a general audience (10-12 minute videos made only from public-domain archive film, photographs and paintings). The topic must carry 10 minutes: a true story told through the ordinary people who lived it, like the hugely popular "Life Inside..." and "Would you survive..." documentaries (what people ate, where they slept, what went wrong, how they coped).
Topics already made (never repeat or closely overlap): ${JSON.stringify(past)}
Topic families that get millions of views in this niche: life inside a machine or place (a WWII submarine, a tank, a lighthouse, a castle), would you survive a day in a past era, famous disasters retold by the people on board, expeditions and survival stories, great building projects, everyday jobs that no longer exist, myths turned around.
Rules: family friendly (no topic whose story depends on graphic violence, torture or gore; no modern politics or recent wars). The archives must have good material for it: prefer events from about 1850 to 1970 (photographs and film exist), or earlier eras that paintings and drawings show well. Phrase it as a title a viewer would click: "Life Inside...", "Would You Survive...", "The Last Day of...".
These videos do best as a real time span people lived through, with the number up front ("60 Days Under the Sea", "497 Days Without Touching Land", "Two Hours and 40 Minutes: The Titanic's Last Night"): whenever a true story of that kind fits, prefer it. The number must be the real, checkable figure from the sources, never rounded up for drama.
How to choose (the idea matters more than anything else in the video): first write 20 clearly different candidate topics that follow the rules above. Score each from 1 to 5 on five things: original (not a copy of a famous video), explainable to anyone in one sentence, timeless (works the same in ten years), a real story with a character and stakes, and fun to watch. Return all 20 with their total, then choose the one with the highest total (on a tie, the one with the stronger story).
${insightsText(path.join(ROOT, 'insights.json'))}`, {
    system: 'You are the producer of a successful history YouTube channel.',
    schema: {type: 'object', additionalProperties: false, required: ['candidates', 'topic', 'why'], properties: {
      candidates: {type: 'array', minItems: 15, items: {type: 'object', additionalProperties: false, required: ['topic', 'total'], properties: {topic: {type: 'string'}, total: {type: 'number'}}}},
      topic: {type: 'string'}, why: {type: 'string'},
    }},
  });
  logLine(`topic shortlist: ${[...(reply.candidates || [])].sort((a, b) => b.total - a.total).slice(0, 3).map((c) => `${c.topic} (${c.total})`).join(' | ')}`);
  return chooseTopic(reply);
}

// One-time sign-in into a temporary token file. The token replaces youtube-tokens-history.json only after the channel is checked:
// never one of the owner's other channels, and the same channel as config.json says once one was recorded.
// auth(tmpTokens) runs the browser sign-in; whoAmI(tmpTokens) -> {id, snippet: {title}}.
export async function signIn({root, tokens, auth, whoAmI}) {
  const tmp = `${tokens}.signing-in-${process.pid}.json`;
  fs.rmSync(tmp, {force: true});
  try {
    await auth(tmp);
    const me = await whoAmI(tmp);
    if (!me) throw new Error('that Google account has no channel');
    if (OTHER_CHANNELS[me.id]) throw new Error(`that is the ${OTHER_CHANNELS[me.id]} channel; run --sign-in again and pick History For Real`);
    const file = path.join(root, 'config.json');
    const config = readJson(file, {autoPublish: false});
    if (config.channelId && config.channelId !== me.id) throw new Error(`that is "${me.snippet.title}" (${me.id}), not the recorded channel ${config.channelId}; pick that one`);
    // Token and config change together: the old token is kept aside and put back if the config cannot be written.
    const backup = `${tokens}.before-sign-in`;
    const hadToken = fs.existsSync(tokens);
    if (hadToken) fs.copyFileSync(tokens, backup);
    try {
      fs.renameSync(tmp, tokens);
      writeJson(file, {...config, channelId: me.id, channelTitle: me.snippet.title});
    } catch (e) {
      if (hadToken) fs.copyFileSync(backup, tokens);
      else fs.rmSync(tokens, {force: true});
      throw e;
    } finally {
      fs.rmSync(backup, {force: true});
    }
    return me;
  } finally {
    fs.rmSync(tmp, {force: true});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const TOKENS = path.join(BANYAN, 'secrets', 'youtube-tokens-history.json');
  const YT = path.join(BANYAN, 'tools', 'youtube.mjs');
  const yt = await import(pathToFileURL(YT));
  const agentFor = (budget) => createAgent({root: ROOT, makeLong, makeShort, upload: yt.upload, UploadUnresolved: yt.UploadUnresolved, UploadRejected: yt.UploadRejected, nextTopic, tokens: TOKENS, log: logLine, budget});
  const [flag, arg] = process.argv.slice(2);
  if (flag === '--dry-run') console.log(agentFor(0).dryRun().join('\n'));
  else if (flag === '--approve') {
    // An upload takes several minutes; with less budget than that, the item stays approved and the next run uploads it.
    await guarded('approve', ({budget}) => (budget < APPROVE_MIN_BUDGET ? logLine(`approve: only ${Math.round(budget / 60e3)} min before the space run; run --approve again later`) : agentFor(budget).approve(arg)));
  }
  else if (flag === '--sign-in') {
    const me = await signIn({
      root: ROOT, tokens: TOKENS,
      auth: async (tmp) => {
        const r = spawnSync(process.execPath, [YT, 'auth'], {stdio: 'inherit', env: {...process.env, YOUTUBE_TOKENS: tmp}});
        if (r.status !== 0) throw new Error('sign-in did not finish');
      },
      whoAmI: async (tmp) => (await yt.youtube(tmp).channels.list({part: ['snippet'], mine: true})).data.items?.[0],
    });
    console.log(`signed in: ${me.snippet.title} (${me.id})`);
  } else {
    await guarded('daily run', async ({budget}) => {
      // View counts feed the script and topic prompts; without them (network, quota, over 60 s) the run goes on with the last saved ones.
      try {
        await Promise.race([
          refreshInsights(yt.youtube(TOKENS), path.join(ROOT, 'insights.json')),
          new Promise((_, reject) => setTimeout(() => reject(new Error('took over 60 s')), 60e3).unref()),
        ]);
      } catch (e) {
        logLine(`view counts unavailable (${e.message}); using the last saved ones`);
      }
      const summary = await agentFor(budget).run();
      if (summary.errors.length) process.exitCode = 1;
    });
  }
}
