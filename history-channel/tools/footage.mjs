// Free, rights-cleared archive footage for the history channel. Rights are checked before anything is offered:
//   - Wikimedia Commons: only files whose license is Public domain / PD-... / CC0 / "No restrictions" (pictures, paintings, film).
//   - Internet Archive: only the US government collections FedFlix and usnationalarchives, and inside them only films with
//     item-specific evidence of a federal author (govEvidence): being in the collection is not enough (it also holds donated
//     newsreels and gift films), and other items' public-domain marks are often wrong (a 2005 cartoon tape was marked PD).
// Every item: {id, kind: 'image'|'clip', title, about, source, license, pageUrl, credit, image | video | iaId, duration}.
// ids are namespaced by source ("commons:File:...", "ia:<identifier>"); safeName() turns them into collision-free file names.
import crypto from 'node:crypto';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';

const UA = {'User-Agent': 'HistoryForReal/1.0 (https://www.youtube.com/@historyforrealtv; YouTube documentary tool; uses public-domain archive media only)'};
const FREE = /^(public domain|pd\b|pd-|cc0|no restrictions)/i;
// (?![a-z]) rather than \b at the end: "Pathé" ends in a non-word character.
const COMMERCIAL = /\b(CBS|Movietone|Paramount|Path[eé]|Hearst|Metrotone|News of the Day|March of Time|Time Inc|Telenews|MGM|Warner|Columbia Pictures)(?![a-z])/i;
// Identifier prefixes of donated commercial newsreels in those collections: cbs-... (CBS), mt-mtt-... (March of Time).
const COMMERCIAL_ID = /^(cbs|mt)-/i;
// Affirmative evidence that an Archive film is a work of the US federal government, or null (then it is not used).
// Only "gov.<agency>...." items that a named federal agency published itself (e.g. gov.dod.dimoc: the Defense Department's own
// media centre) with a public-domain mark. Not enough on their own, so not used: National Archives record groups ("428-npc-...":
// a record group says whose files a film is in, not who made it), gov.archives.* (a batch-applied mark, gift films included),
// and newsreel prefixes. Item-level "Unrestricted" from the National Archives catalog API (needs a free key) can widen this later.
const AGENCIES = /^gov\.(dod|nasa|navy|army|usaf|usmc|uscg|noaa|nps|usda|usgs|doe|dot|faa|fema|cdc|nih|va|state|usia)\./i;
export function govEvidence(id, licenseurl) {
  const agency = String(id).match(AGENCIES)?.[1];
  if (agency && /publicdomain/i.test(String(licenseurl || ''))) return `US government film (${agency.toUpperCase()}), marked public domain`;
  return null;
}
// Words in an item's own metadata that mean someone still holds or limits the rights.
const RIGHTS_WARNING = /copyright|©|restrict|permission|courtesy of|all rights reserved/i;
const MAX_IMAGE_BYTES = 40e6, MAX_VIDEO_BYTES = 2e9, FETCH_TIMEOUT = 90e3;
const strip = (html = '') => String(html).replace(/<[^>]*>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();

// A readable part plus a hash of the whole id: "File:A B.jpg" and "File:A_B.jpg" never share a file.
export const safeName = (id) => `${id.replace(/^[a-z]+:(File:)?/, '').replace(/\.[a-z0-9]+$/i, '').replace(/[^\w-]+/g, '_').slice(0, 40)}-${crypto.createHash('sha256').update(id).digest('hex').slice(0, 10)}`;

// Wikimedia answers a burst of requests with 429 "too many requests" (one video makes ~100 searches and hundreds of downloads
// and film seeks). So every request to it (search, picture download, ffmpeg/ffprobe reading a film) goes out one at a time
// with a gap and our User-Agent, a 429 or 503 waits as long as the server asks (Retry-After, capped) and tries again, and a
// search already answered in this run is not sent twice. If Wikimedia still says 429 after every wait, it is not asked again
// this run (the run fails fast and the next run continues), instead of thousands of requests that keep the block going.
// Other hosts are not paced.
const timing = {gap: 1500, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), waits: [30e3, 60e3, 90e3, 120e3]};
const MAX_RETRY_AFTER = 180e3;
const paced = /(^|\.)wikimedia\.org$/i;
const searchCache = new Map();
let lastWikimedia = Promise.resolve(0);
let blocked = false;
// Test hook: shorter waits, an empty cache and no block.
export function setTiming(t) {
  Object.assign(timing, t);
  searchCache.clear();
  lastWikimedia = Promise.resolve(0);
  blocked = false;
}
async function pace(host) {
  if (!paced.test(host)) return;
  const turn = lastWikimedia.then(async (prev) => {
    const wait = prev + timing.gap - Date.now();
    if (wait > 0) await timing.sleep(wait);
    return Date.now();
  });
  lastWikimedia = turn.catch(() => Date.now());
  await turn;
}
const retryAfter = (res) => {
  const v = res.headers?.get?.('retry-after');
  if (!v) return null;
  const ms = /^\d+$/.test(v.trim()) ? Number(v) * 1000 : new Date(v).getTime() - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), MAX_RETRY_AFTER) : null;
};
// status set: withRetries (agent-lib) does not add its own retries on top of these for a 429.
const httpError = (msg, status) => Object.assign(new Error(msg), {status});
// One request, paced and retried. call() returns {value} when done, or {busy: true, wait, error} for a 429/503.
async function politely(url, call) {
  const host = new URL(url).host;
  const isPaced = paced.test(host);
  for (let attempt = 0; ; attempt++) {
    if (isPaced && blocked) throw httpError(`${host}: still 429 (too many requests) after every wait; not asked again this run`, 429);
    await pace(host);
    const r = await call();
    if (!r.busy) return r.value;
    if (attempt < timing.waits.length) {
      await timing.sleep(r.wait ?? timing.waits[attempt]);
      continue;
    }
    if (isPaced && r.error.status === 429) blocked = true;
    throw r.error;
  }
}
const fetchPolitely = (url) => politely(url, async () => {
  const res = await fetch(url, {headers: UA, signal: AbortSignal.timeout(FETCH_TIMEOUT)});
  if (res.ok) return {value: res};
  const error = httpError(`${new URL(url).host} ${res.status}`, res.status);
  if ([429, 503].includes(res.status)) return {busy: true, wait: retryAfter(res), error};
  throw error;
});
// ffmpeg/ffprobe reading a remote film: run(extraArgs) gets the input options (our User-Agent) to put before "-i url".
export const remoteMedia = (url, run) => politely(url, async () => {
  try {
    return {value: await run(['-user_agent', UA['User-Agent']])};
  } catch (e) {
    const m = `${e.stderr || ''} ${e.message}`.match(/Server returned (429|503)/);
    if (!m) throw e;
    return {busy: true, wait: null, error: Object.assign(e, {status: Number(m[1])})};
  }
});
async function getJson(url, {cache = false} = {}) {
  if (cache && searchCache.has(url)) return searchCache.get(url);
  const j = await (await fetchPolitely(url)).json();
  if (cache) searchCache.set(url, j);
  return j;
}

export async function commonsSearch(words, type) {
  const q = `${words} filetype:${type === 'video' ? 'video' : 'bitmap'}`;
  const j = await getJson(`https://commons.wikimedia.org/w/api.php?action=query&format=json&generator=search&gsrnamespace=6&gsrlimit=25&gsrsearch=${encodeURIComponent(q)}&prop=imageinfo&iiprop=url|size|extmetadata|mediatype&iiurlwidth=1920`, {cache: true});
  const out = [];
  for (const p of Object.values(j.query?.pages || {})) {
    const i = p.imageinfo?.[0];
    const m = i?.extmetadata || {};
    const license = strip(m.LicenseShortName?.value);
    if (!i || !FREE.test(license)) continue;
    const isVideo = i.mediatype === 'VIDEO';
    if (isVideo !== (type === 'video')) continue;
    if (!isVideo && i.width < 800) continue; // too small for a 1080p frame
    if (isVideo && !(Number(i.size) > 0 && Number(i.size) < MAX_VIDEO_BYTES)) continue; // unknown or over 2 GB
    const title = strip(m.ObjectName?.value) || p.title.replace(/^File:/, '').replace(/\.[a-z0-9]+$/i, '');
    out.push({
      id: `commons:${p.title}`, kind: isVideo ? 'clip' : 'image', title, about: strip(m.ImageDescription?.value).slice(0, 200),
      source: 'Wikimedia Commons', license, pageUrl: i.descriptionurl, credit: `${title}, Wikimedia Commons, ${license}`,
      ...(isVideo ? {video: i.url, duration: Number(i.duration) || null} : {image: i.thumburl || i.url}),
    });
  }
  return out;
}

export async function archiveSearch(words) {
  const q = `(${words}) AND mediatype:movies AND collection:(FedFlix OR usnationalarchives)`;
  const j = await getJson(`https://archive.org/advancedsearch.php?q=${encodeURIComponent(q)}&fl[]=identifier&fl[]=title&fl[]=description&fl[]=creator&fl[]=licenseurl&rows=150&output=json`, {cache: true});
  // Newsreels some companies gave to the National Archives can still be theirs: those are left out.
  const commercial = (d) => COMMERCIAL_ID.test(d.identifier) || COMMERCIAL.test([d.title, d.description, d.creator].flat().join(' '));
  return (j.response?.docs || []).filter((d) => !commercial(d) && govEvidence(d.identifier, d.licenseurl)).slice(0, 20).map((d) => {
    const title = strip([].concat(d.title)[0]) || d.identifier;
    return {
      rightsEvidence: govEvidence(d.identifier, d.licenseurl),
      id: `ia:${d.identifier}`, kind: 'clip', title, about: strip([].concat(d.description)[0]).slice(0, 200), iaId: d.identifier,
      source: 'Internet Archive (US government film)', license: 'Public domain (US government work)', pageUrl: `https://archive.org/details/${d.identifier}`,
      credit: `${title}, Internet Archive, public domain (US government work)`,
    };
  });
}

// Same call shape the media pipeline used for NASA: words and 'image' | 'video'.
export async function search(words, type = 'image') {
  const q = words.replace(/[^\w\s-]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!q) return [];
  if (type !== 'video') return commonsSearch(q, 'image');
  const [a, b] = await Promise.all([archiveSearch(q).catch(() => []), commonsSearch(q, 'video').catch(() => [])]);
  return [...a, ...b];
}

const probeDuration = (url) => remoteMedia(url, (ua) => Number(execFileSync('ffprobe', ['-v', 'error', ...ua, '-show_entries', 'format=duration', '-of', 'csv=p=0', url], {timeout: 60e3, windowsHide: true}).toString().trim()));

// {url, duration} of a film ffmpeg can read over HTTPS (range requests, so only the needed parts are fetched).
export async function videoSource(item) {
  let url = item.video;
  if (item.iaId) {
    const meta = await getJson(`https://archive.org/metadata/${encodeURIComponent(item.iaId)}`);
    // The full record is checked again before any frame is used: a rights note or a commercial source rules the film out.
    const md = meta.metadata || {};
    // Every field of the item record (not a chosen few) plus every file entry.
    const text = JSON.stringify([md, meta.files || []]);
    if (RIGHTS_WARNING.test(text) || COMMERCIAL.test(text)) throw new Error(`${item.iaId}: its record mentions rights limits or a commercial source; not used`);
    if (!govEvidence(item.iaId, md.licenseurl)) throw new Error(`${item.iaId}: no evidence it is a US government film; not used`);
    const mp4s = (meta.files || []).filter((f) => /\.mp4$/i.test(f.name) && Number(f.size) > 0 && Number(f.size) < MAX_VIDEO_BYTES); // unknown size: not used
    const f = mp4s.find((x) => /h\.264/i.test(x.format || '')) || mp4s.find((x) => /mpeg4/i.test(x.format || '')) || mp4s[0];
    if (!f) throw new Error(`no mp4 under ${MAX_VIDEO_BYTES / 1e9} GB in ${item.iaId}`);
    url = `https://archive.org/download/${encodeURIComponent(item.iaId)}/${f.name.split('/').map(encodeURIComponent).join('/')}`;
  }
  if (!url) throw new Error(`no video url for ${item.id}`);
  const duration = await probeDuration(url);
  if (!(duration > 0)) throw new Error(`could not read the length of ${item.id}`);
  return {url, duration};
}

// Saves item.image to out through a checked temp file (a broken or oversized download never lands).
export async function downloadImage(item, out) {
  if (!item.image) throw new Error(`no image url for ${item.id}`);
  const res = await fetchPolitely(item.image).catch((e) => {
    throw Object.assign(new Error(`download ${item.id}: ${e.message}`), {status: e.status});
  });
  if (Number(res.headers?.get?.('content-length')) > MAX_IMAGE_BYTES) throw new Error(`${item.id} is over ${MAX_IMAGE_BYTES / 1e6} MB`);
  const tmp = `${out}.tmp`;
  // Streamed to disk with a byte count, so an oversized or endless response stops at the limit instead of filling memory.
  const fd = fs.openSync(tmp, 'w');
  try {
    let bytes = 0;
    for await (const chunk of res.body) {
      bytes += chunk.length;
      if (bytes > MAX_IMAGE_BYTES) throw new Error(`${item.id} is over ${MAX_IMAGE_BYTES / 1e6} MB`);
      fs.writeSync(fd, chunk);
    }
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(tmp, {force: true});
    throw e;
  }
  fs.closeSync(fd);
  try {
    execFileSync('ffprobe', ['-v', 'error', tmp], {timeout: 60e3, windowsHide: true});
  } catch (e) {
    fs.rmSync(tmp, {force: true});
    throw new Error(`${item.id} is not a readable picture`);
  }
  fs.renameSync(tmp, out);
}
