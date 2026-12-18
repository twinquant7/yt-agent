// Upload an episode to the Banyan Tales channel (or another channel: set YOUTUBE_TOKENS).
//   node tools/youtube.mjs auth                       one-time Google sign-in (pick the channel)
//   node tools/youtube.mjs check <episode dir>        shows the title, description, tags and settings it would upload
//   node tools/youtube.mjs upload <episode dir> [--at <ISO time>]   uploads PRIVATE (or scheduled to go public at --at),
//                                                     with thumbnail, subtitles, playlist; safe to run again (resumes, never uploads twice)
//   node tools/youtube.mjs reschedule <episode dir> --at <ISO time>  moves an uploaded, still private video to a new publish time
//   node tools/youtube.mjs publish <episode dir>      makes the uploaded video public
// Text comes from <episode>/output/upload.md: Title / Description / Tags code blocks, optional Playlist, PlaylistDescription,
// Audience (kids = made for kids, the default; general = not made for kids) and Category (default 27, Education).
//
// Never uploading twice: before the first upload, output/upload-attempt.json gets a fixed key, sent as the hidden tag ref-<key>.
// The receipt output/youtube.json is written the moment YouTube returns the video id (complete:false), then updated as the
// thumbnail, subtitles and playlist steps finish (complete:true). A rerun with a receipt only finishes missing steps. A rerun
// with an attempt but no receipt (crash during the upload) looks for the tagged video on the channel before uploading again.
// Exit code 3 = it cannot tell whether an earlier upload went through (UPLOAD UNRESOLVED); the owner has to look in Studio.
import {spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {google} from 'googleapis';

const ROOT = path.resolve(import.meta.dirname, '..');
const SECRETS = path.join(ROOT, 'secrets');
// YOUTUBE_TOKENS picks another channel's sign-in (Kind Tails uses secrets/youtube-tokens-kind-tails.json).
const TOKENS = process.env.YOUTUBE_TOKENS ? path.resolve(process.env.YOUTUBE_TOKENS) : path.join(SECRETS, 'youtube-tokens.json');
const PORT = 8080;
const SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.force-ssl'];
const DEFAULT_PLAYLIST = 'Panchatantra Stories';
const DEFAULT_PLAYLIST_DESCRIPTION = 'Classic Indian stories for children, told by Banyan Dada.';
const MAX_PAGES = 10;

export class UploadUnresolved extends Error {}
// YouTube refused the video's details (title, description, tags...): the same upload would be refused again, so it is not retried.
// invalidPublishAt is not one of them: a slot can pass while a big video uploads, and the retry then uploads it without that time.
export class UploadRejected extends Error {}
const METADATA_REASONS = new Set(['invalidTitle', 'invalidDescription', 'invalidTags', 'invalidCategoryId', 'invalidVideoMetadata', 'invalidRecordingDetails', 'invalidFilename', 'mediaBodyRequired']);
const reasonsOf = (e) => [...(e.errors || []), ...(e.response?.data?.error?.errors || [])].map((x) => x?.reason).filter(Boolean);

function client() {
  const raw = JSON.parse(fs.readFileSync(path.join(SECRETS, 'client_secret.json'), 'utf8'));
  const c = raw.installed || raw.web;
  return new google.auth.OAuth2(c.client_id, c.client_secret, `http://127.0.0.1:${PORT}`);
}

// tokens: the channel's sign-in file. Callers that import this module pass it explicitly; the CLI uses YOUTUBE_TOKENS.
export function youtube(tokens = TOKENS) {
  if (!fs.existsSync(tokens)) throw new Error(`Not signed in (${tokens} missing). Run: node tools/youtube.mjs auth`);
  const auth = client();
  auth.setCredentials(JSON.parse(fs.readFileSync(tokens, 'utf8')));
  auth.on('tokens', (t) => fs.writeFileSync(tokens, JSON.stringify({...JSON.parse(fs.readFileSync(tokens, 'utf8')), ...t}, null, 2)));
  return google.youtube({version: 'v3', auth});
}

async function signIn() {
  const auth = client();
  const state = crypto.randomBytes(16).toString('hex');
  const {codeVerifier, codeChallenge} = await auth.generateCodeVerifierAsync();
  const url = auth.generateAuthUrl({access_type: 'offline', prompt: 'consent', scope: SCOPES, state, code_challenge: codeChallenge, code_challenge_method: 'S256'});
  const tokens = await new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const q = new URL(req.url, `http://127.0.0.1:${PORT}`).searchParams;
      if (!q.get('code') && !q.get('error')) return res.end();
      try {
        if (q.get('error')) throw new Error(`Google sign-in refused: ${q.get('error')}`);
        if (q.get('state') !== state) throw new Error('State mismatch, sign-in aborted');
        const {tokens: t} = await auth.getToken({code: q.get('code'), codeVerifier});
        res.end('Signed in. You can close this tab.');
        resolve(t);
      } catch (e) {
        res.statusCode = 400;
        res.end(e.message);
        reject(e);
      } finally {
        server.close();
      }
    });
    server.listen(PORT, '127.0.0.1', () => {
      console.log(`Opening Google sign-in. If the browser does not open, paste this URL:\n${url}\n`);
      spawn('rundll32', ['url.dll,FileProtocolHandler', url], {detached: true, stdio: 'ignore'}).unref();
    });
    server.on('error', reject);
  });
  fs.writeFileSync(TOKENS, JSON.stringify(tokens, null, 2));
  const me = await youtube().channels.list({part: ['snippet'], mine: true});
  const ch = me.data.items?.[0];
  console.log(ch ? `Signed in to channel: ${ch.snippet.title} (${ch.id})` : 'Signed in, but this account has no channel');
}

const readJson = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null);
function writeJson(f, data) {
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, f);
}

export function pack(episode) {
  const md = fs.readFileSync(path.join(episode, 'output', 'upload.md'), 'utf8');
  const block = (heading) => md.match(new RegExp(`## ${heading}\\s*\\n\`\`\`\\n([\\s\\S]*?)\\n\`\`\``))?.[1].trim();
  const audience = block('Audience') || 'kids';
  if (!['kids', 'general'].includes(audience)) throw new Error(`upload.md Audience must be kids or general, not "${audience}"`);
  const p = {
    title: block('Title'), description: block('Description'), tags: block('Tags')?.split(',').map((t) => t.trim()).filter(Boolean) || [],
    playlist: block('Playlist') || DEFAULT_PLAYLIST, playlistDescription: block('PlaylistDescription') || DEFAULT_PLAYLIST_DESCRIPTION,
    madeForKids: audience === 'kids', categoryId: block('Category') || '27',
  };
  if (!p.title || !p.description) throw new Error('upload.md is missing the Title or Description block');
  return p;
}

// Finds the video carrying tag ref-<key> among the channel's uploads, newest first, back to startedAt - 1 h.
// Returns its id, or null when it is proven that no such video exists. Throws UploadUnresolved when that cannot be proven.
export async function findTagged(yt, key, startedAt) {
  const boundary = new Date(startedAt).getTime() - 60 * 60 * 1000;
  try {
    const ch = (await yt.channels.list({part: ['contentDetails'], mine: true})).data.items?.[0];
    const uploads = ch?.contentDetails?.relatedPlaylists?.uploads;
    if (!uploads) return null; // a channel without an uploads playlist has no videos
    let pageToken;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = (await yt.playlistItems.list({part: ['snippet', 'contentDetails'], playlistId: uploads, maxResults: 50, pageToken})).data;
      const items = res.items || [];
      const ids = items.map((it) => it.contentDetails.videoId);
      if (ids.length) {
        const videos = (await yt.videos.list({part: ['snippet'], id: ids, maxResults: 50})).data.items || [];
        const hit = videos.find((v) => (v.snippet.tags || []).includes(`ref-${key}`));
        if (hit) return hit.id;
      }
      if (items.some((it) => new Date(it.snippet.publishedAt).getTime() < boundary)) return null; // reached uploads older than the attempt
      if (!res.nextPageToken) return null; // reached the end of the channel's uploads
      pageToken = res.nextPageToken;
    }
  } catch (e) {
    throw new UploadUnresolved(`could not check the channel's uploads: ${e.message}`);
  }
  throw new UploadUnresolved(`more than ${MAX_PAGES * 50} uploads since the earlier attempt; could not find out whether it went through`);
}

// Fingerprint of exactly what gets uploaded: the video, its text and its thumbnail.
export function mediaHash(episode) {
  const out = path.join(episode, 'output');
  const h = crypto.createHash('sha256');
  for (const f of fs.readdirSync(out).filter((f) => /\.(mp4|srt)$/.test(f) || f === 'upload.md' || f === 'thumbnail.jpg').sort()) {
    h.update(f);
    h.update(fs.readFileSync(path.join(out, f)));
  }
  return h.digest('hex').slice(0, 24);
}

// 429, 5xx and network errors are worth retrying on a later run; other 4xx (e.g. thumbnails not allowed yet) are final.
const httpStatus = (e) => Number(e.code || e.status || e.response?.status || 0);
const transient = (e) => {
  const c = httpStatus(e);
  return !c || c === 429 || c >= 500;
};
const MAX_STEP_TRIES = 5;
const stepDone = (v) => v === 'ok' || String(v).startsWith('terminal');

// Makes sure a private video is scheduled for publishAt (re-reads to confirm). A video that is already public is left alone.
async function ensureSchedule(yt, result, publishAt, log) {
  const v = (await yt.videos.list({part: ['status'], id: [result.id]})).data.items?.[0];
  if (!v) throw new Error(`video ${result.id} not found on the channel`);
  if (v.status.privacyStatus === 'public') {
    result.alreadyPublic = true;
    return;
  }
  if (!publishAt) return;
  if (new Date(v.status.publishAt || 0).getTime() === new Date(publishAt).getTime()) {
    result.publishAt = publishAt; // already right on YouTube (e.g. a crash after the update): record it
    return;
  }
  await yt.videos.update({part: ['status'], requestBody: {id: result.id, status: {...v.status, privacyStatus: 'private', publishAt}}});
  const after = (await yt.videos.list({part: ['status'], id: [result.id]})).data.items[0].status;
  if (new Date(after.publishAt).getTime() !== new Date(publishAt).getTime()) throw new Error(`YouTube kept publishAt ${after.publishAt}, not ${publishAt}`);
  result.publishAt = publishAt;
  log(`schedule set to ${publishAt}`);
}

// channelId: the channel this upload must go to; nothing is changed if the signed-in channel is a different one.
// insert: false = only finish or adopt an earlier upload, never upload a new video (returns null when there is none).
export async function upload(episode, publishAt, {tokens, channelId, yt, log = console.log, insert = true} = {}) {
  yt ||= youtube(tokens);
  const out = path.join(episode, 'output');
  const p = pack(episode);
  const receiptFile = path.join(out, 'youtube.json');
  const attemptFile = path.join(out, 'upload-attempt.json');
  const me = (await yt.channels.list({part: ['snippet'], mine: true})).data.items?.[0];
  if (!me) throw new Error('the signed-in account has no channel');
  if (channelId && me.id !== channelId) throw new Error(`signed in to channel ${me.id} (${me.snippet.title}), expected ${channelId}; nothing uploaded`);
  const hashNow = mediaHash(episode);
  let result = readJson(receiptFile);
  const earlier = result || readJson(attemptFile);
  if (earlier?.mediaHash && earlier.mediaHash !== hashNow) throw new Error('uploaded media changed since the upload started; make a new revision instead of reusing this one');
  if (result && result.complete !== false) {
    if (publishAt) await ensureSchedule(yt, result, publishAt, log), writeJson(receiptFile, result);
    log(`already uploaded: ${result.url}`);
    return result;
  }
  // The one .mp4 in output/ (episode.mp4 for a story, short.mp4 for a Short); thumbnail and subtitles are optional.
  const mp4s = fs.readdirSync(out).filter((f) => f.endsWith('.mp4'));
  if (mp4s.length !== 1) throw new Error(`expected exactly one .mp4 in ${out}, found ${mp4s.length}`);
  const video = path.join(out, mp4s[0]);
  const thumb = path.join(out, 'thumbnail.jpg');
  const srt = fs.readdirSync(out).find((f) => f.endsWith('.srt'));
  const status = {privacyStatus: 'private', ...(publishAt && {publishAt}), selfDeclaredMadeForKids: p.madeForKids, containsSyntheticMedia: false};

  if (!result) {
    let attempt = readJson(attemptFile);
    let id = null;
    let adopted = false;
    if (!attempt && !insert) return null;
    if (attempt) {
      log('an earlier upload attempt did not finish; checking the channel for it');
      id = await findTagged(yt, attempt.key, attempt.startedAt);
      adopted = Boolean(id);
      if (id) log(`found the earlier upload: https://www.youtube.com/watch?v=${id}`);
    } else {
      attempt = {key: crypto.randomBytes(6).toString('hex'), startedAt: new Date().toISOString(), mediaHash: hashNow};
      writeJson(attemptFile, attempt);
    }
    log(`channel: ${me.snippet.title}`);
    if (!id && !insert) {
      log('the earlier attempt never reached YouTube; not uploading it now');
      return null;
    }
    if (!id) {
      let res;
      try {
        res = await yt.videos.insert({
          part: ['snippet', 'status'],
          requestBody: {snippet: {title: p.title, description: p.description, tags: [...p.tags, `ref-${attempt.key}`], categoryId: p.categoryId, defaultLanguage: 'en', defaultAudioLanguage: 'en'}, status},
          media: {body: fs.createReadStream(video)},
        });
      } catch (e) {
        const refused = reasonsOf(e).filter((r) => METADATA_REASONS.has(r));
        if (refused.length) throw new UploadRejected(`YouTube refused the video details (${refused.join(', ')}): ${e.message}`);
        throw e;
      }
      id = res.data.id;
    }
    result = {id, url: `https://www.youtube.com/watch?v=${id}`, key: attempt.key, mediaHash: hashNow, channel: me.snippet.title, publishAt: publishAt || null, steps: {upload: 'ok'}, complete: false};
    writeJson(receiptFile, result); // from here on, a rerun never uploads again
    if (adopted) await ensureSchedule(yt, result, publishAt, log);
    writeJson(receiptFile, result);
    log(`uploaded (${result.alreadyPublic ? 'already public' : publishAt ? `goes public ${publishAt}` : 'private'}): ${result.url}`);
  } else {
    log(`resuming the unfinished steps of ${result.url}`);
    await ensureSchedule(yt, result, publishAt, log);
    writeJson(receiptFile, result);
  }

  const id = result.id;
  const wanted = ['thumbnail', 'subtitles', 'playlist'].filter((n) => (n === 'thumbnail' ? fs.existsSync(thumb) : n === 'subtitles' ? Boolean(srt) : true));
  const step = async (name, fn) => {
    if (stepDone(result.steps[name])) return; // finished (or failed for good) in an earlier run
    try {
      await fn();
      result.steps[name] = 'ok';
      log(`${name}: ok`);
    } catch (e) {
      const tries = (result.tries?.[name] || 0) + 1;
      result.tries = {...result.tries, [name]: tries};
      result.steps[name] = transient(e) && tries < MAX_STEP_TRIES ? `pending: ${e.message}` : `terminal: ${e.message}`;
      log(`${name}: FAILED ${e.message} (${result.steps[name].split(':')[0]})`);
    }
    writeJson(receiptFile, result);
  };
  if (fs.existsSync(thumb)) await step('thumbnail', () => yt.thumbnails.set({videoId: id, media: {mimeType: 'image/jpeg', body: fs.createReadStream(thumb)}}));
  if (srt) await step('subtitles', () =>
    yt.captions.insert({
      part: ['snippet'],
      requestBody: {snippet: {videoId: id, language: 'en', name: 'English'}},
      media: {mimeType: 'application/x-subrip', body: fs.createReadStream(path.join(out, srt))},
    }),
  );
  await step('playlist', async () => {
    const lists = (await yt.playlists.list({part: ['snippet'], mine: true, maxResults: 50})).data.items || [];
    let list = lists.find((l) => l.snippet.title === p.playlist);
    if (!list) list = (await yt.playlists.insert({part: ['snippet', 'status'], requestBody: {snippet: {title: p.playlist, description: p.playlistDescription}, status: {privacyStatus: 'public'}}})).data;
    await yt.playlistItems.insert({part: ['snippet'], requestBody: {snippet: {playlistId: list.id, resourceId: {kind: 'youtube#video', videoId: id}}}});
  });
  result.complete = wanted.every((n) => stepDone(result.steps[n]));
  writeJson(receiptFile, result);
  if (!result.complete) log('some steps will be retried on the next run');
  return result;
}

// Moves an uploaded, still private video to a new publish time (used when an approved item gets a later slot).
// Recovery pass for the kids agents: finishes uploads that a crashed or failed run left behind (an incomplete receipt, or an
// attempt without a receipt), whatever their slot. entries: daily-log entries {dir, publishAt, status, url}; episodeOf(entry) is the
// folder upload() takes. A slot that is too close or past is never given a new upload: the earlier one is only finished or adopted.
// Recovered entries become 'scheduled' (plus alreadyPublic when YouTube already shows them). Returns {recovered, errors}.
export async function recoverUploads(entries, episodeOf, {tokens, channelId, yt, log = console.log, minLeadMs = 10 * 60e3}) {
  const recovered = [], errors = [];
  for (const e of entries.filter((x) => x.dir)) {
    const out = path.join(episodeOf(e), 'output');
    const receipt = readJson(path.join(out, 'youtube.json'));
    if (receipt ? receipt.complete !== false : !fs.existsSync(path.join(out, 'upload-attempt.json'))) continue;
    const future = e.publishAt && new Date(e.publishAt).getTime() - Date.now() >= minLeadMs ? e.publishAt : null;
    log(`finishing the unfinished upload of ${e.dir}`);
    try {
      const r = await upload(episodeOf(e), future, {tokens, channelId, yt, log, insert: Boolean(future)});
      if (!r) continue;
      Object.assign(e, {status: 'scheduled', url: r.url}, r.alreadyPublic && {alreadyPublic: true});
      delete e.error;
      recovered.push(e);
    } catch (err) {
      errors.push(`${e.dir}: ${err instanceof UploadUnresolved ? 'UPLOAD UNRESOLVED, check YouTube Studio: ' : ''}${err.message}`);
    }
  }
  return {recovered, errors};
}

export async function reschedule(episode, publishAt, {tokens, yt, log = console.log} = {}) {
  yt ||= youtube(tokens);
  const receiptFile = path.join(episode, 'output', 'youtube.json');
  const result = readJson(receiptFile);
  if (!result) throw new Error('not uploaded yet');
  const v = (await yt.videos.list({part: ['status'], id: [result.id]})).data.items?.[0];
  if (!v) throw new Error(`video ${result.id} not found on the channel`);
  if (v.status.privacyStatus !== 'private') throw new Error(`video is ${v.status.privacyStatus}; only private videos can be rescheduled`);
  await yt.videos.update({part: ['status'], requestBody: {id: result.id, status: {...v.status, privacyStatus: 'private', publishAt}}});
  const after = (await yt.videos.list({part: ['status'], id: [result.id]})).data.items[0].status;
  if (new Date(after.publishAt).getTime() !== new Date(publishAt).getTime()) throw new Error(`YouTube kept publishAt ${after.publishAt}`);
  writeJson(receiptFile, {...result, publishAt});
  log(`rescheduled to ${publishAt}: ${result.url}`);
}

async function publish(episode) {
  const file = path.join(episode, 'output', 'youtube.json');
  const {id, url} = JSON.parse(fs.readFileSync(file, 'utf8'));
  const yt = youtube();
  const v = (await yt.videos.list({part: ['status', 'processingDetails'], id: [id]})).data.items[0];
  // Keeps the audience the video was uploaded with.
  const forKids = v.status.selfDeclaredMadeForKids ?? v.status.madeForKids ?? true;
  await yt.videos.update({part: ['status'], requestBody: {id, status: {...v.status, privacyStatus: 'public', selfDeclaredMadeForKids: forKids}}});
  const after = (await yt.videos.list({part: ['status'], id: [id]})).data.items[0].status;
  console.log(`now ${after.privacyStatus}, made for kids: ${after.madeForKids}: ${url}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, arg, ...flags] = process.argv.slice(2);
  const at = flags.includes('--at') ? new Date(flags[flags.indexOf('--at') + 1]).toISOString() : null;
  const episode = arg && path.resolve(ROOT, arg);
  const commands = {
    auth: signIn,
    check: () => console.log(JSON.stringify(pack(episode), null, 2)), // shows exactly what upload would send
    upload: () => upload(episode, at),
    reschedule: () => (at ? reschedule(episode, at) : Promise.reject(new Error('reschedule needs --at'))),
    publish: () => publish(episode),
  };
  if (!commands[cmd]) {
    console.log('usage: node tools/youtube.mjs auth | check <episode> | upload <episode> [--at <ISO time>] | reschedule <episode> --at <ISO time> | publish <episode>');
    process.exit(1);
  }
  try {
    await commands[cmd]();
  } catch (e) {
    if (e instanceof UploadUnresolved) {
      console.error(`UPLOAD UNRESOLVED: ${e.message}`);
      process.exit(3);
    }
    throw e;
  }
}
