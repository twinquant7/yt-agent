// What has worked on this channel so far: view counts of its own videos (YouTube Data API, the uploader's existing sign-in),
// saved to insights.json each run and turned into a few prompt lines so new Shorts and topics lean toward what got views.
import fs from 'node:fs';
import {log, readJson, writeJson} from './media.mjs';

const MIN_AGE = 48 * 3600e3; // a video needs two days before its views say anything

// yt: a googleapis youtube client. Returns {at, shorts: {best, worst}, longs: {best, worst}}, each a list of {title, views}.
export async function refreshInsights(yt, file, now = Date.now()) {
  const ch = (await yt.channels.list({part: ['contentDetails'], mine: true})).data.items?.[0];
  const ids = [];
  let pageToken;
  do {
    const r = (await yt.playlistItems.list({part: ['contentDetails'], playlistId: ch.contentDetails.relatedPlaylists.uploads, maxResults: 50, pageToken})).data;
    ids.push(...r.items.map((i) => i.contentDetails.videoId));
    pageToken = r.nextPageToken;
  } while (pageToken);
  const vids = [];
  for (let i = 0; i < ids.length; i += 50) vids.push(...(await yt.videos.list({part: ['snippet', 'statistics', 'status'], id: ids.slice(i, i + 50)})).data.items);
  const live = vids
    .filter((v) => v.status.privacyStatus === 'public' && now - new Date(v.status.publishAt || v.snippet.publishedAt).getTime() >= MIN_AGE)
    .map((v) => ({title: v.snippet.title.replace(/\s*#Shorts\b/i, '').trim(), views: Number(v.statistics.viewCount || 0), short: /#Shorts\b/i.test(v.snippet.title)}));
  const rank = (list) => {
    const sorted = [...list].sort((a, b) => b.views - a.views).map(({title, views}) => ({title, views}));
    return {best: sorted.slice(0, 5), worst: sorted.slice(Math.max(5, sorted.length - 3))}; // never in both lists
  };
  const data = {at: new Date(now).toISOString(), shorts: rank(live.filter((v) => v.short)), longs: rank(live.filter((v) => !v.short))};
  writeJson(file, data);
  return data;
}

// Prompt lines from insights.json, or '' when there is nothing to learn from yet (long videos count once one has 50 views).
// An unreadable file only costs the hint, never a build.
export function insightsText(file) {
  let d;
  try {
    d = fs.existsSync(file) ? readJson(file) : null;
  } catch (e) {
    log(`insights.json unreadable (${e.message}); writing without view counts`);
    return '';
  }
  const list = (x) => (Array.isArray(x) ? x.filter((v) => v && typeof v.title === 'string' && Number.isFinite(v.views)) : []);
  const shortsBest = list(d?.shorts?.best), shortsWorst = list(d?.shorts?.worst), longsBest = list(d?.longs?.best);
  const line = (l) => l.map((v) => `"${v.title}" (${v.views} views)`).join('; ');
  const lines = [
    ...(shortsBest.length ? [`- Shorts with the most views: ${line(shortsBest)}`] : []),
    ...(shortsWorst.length ? [`- Shorts with the fewest views: ${line(shortsWorst)}`] : []),
    ...(longsBest.some((v) => v.views >= 50) ? [`- Long videos with the most views: ${line(longsBest)}`] : []),
  ];
  if (!lines.length) return '';
  return `What this channel's viewers chose so far (views two or more days after publishing):
${lines.join('\n')}
Lean toward what the most-viewed ones have in common (subject, angle, how the title is phrased) and away from the least-viewed, without copying their topics.`;
}
