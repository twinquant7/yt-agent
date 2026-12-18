// Tests for tools/insights.mjs against a fake YouTube client (no network).
//   node --test tests/insights.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {insightsText, refreshInsights} from '../tools/insights.mjs';

const NOW = new Date('2026-12-14T12:00:00Z').getTime();
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
function fakeYt(videos) {
  return {
    channels: {list: async () => ({data: {items: [{contentDetails: {relatedPlaylists: {uploads: 'UU1'}}}]}})},
    playlistItems: {list: async () => ({data: {items: videos.map((v) => ({contentDetails: {videoId: v.id}}))}})},
    videos: {list: async ({id}) => ({data: {items: videos.filter((v) => id.includes(v.id)).map((v) => ({id: v.id, snippet: {title: v.title, publishedAt: v.at}, statistics: {viewCount: String(v.views)}, status: {privacyStatus: v.privacy || 'public'}}))}})},
  };
}

test('ranks public Shorts and long videos at least 2 days old; newer, private and scheduled ones are left out', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ins-')), 'insights.json');
  const vids = [
    ...Array.from({length: 7}, (_, i) => ({id: `s${i}`, title: `Short ${i} #Shorts`, views: i * 100, at: ago(72)})),
    {id: 'new', title: 'Fresh one #Shorts', views: 9999, at: ago(10)},
    {id: 'priv', title: 'Private one #Shorts', views: 5000, at: ago(100), privacy: 'private'},
    {id: 'L1', title: 'Life Inside Mars', views: 30, at: ago(80)},
  ];
  const d = await refreshInsights(fakeYt(vids), file, NOW);
  assert.deepEqual(d.shorts.best.map((v) => v.title), ['Short 6', 'Short 5', 'Short 4', 'Short 3', 'Short 2']);
  assert.deepEqual(d.shorts.worst.map((v) => v.title), ['Short 1', 'Short 0']); // 7 ranked: the worst list never repeats the best 5
  assert.deepEqual(d.longs.best, [{title: 'Life Inside Mars', views: 30}]);
  const text = insightsText(file);
  assert.match(text, /"Short 6" \(600 views\)/);
  assert.match(text, /fewest views: "Short 1"/);
  assert.doesNotMatch(text, /Long videos/); // under 50 views a long video says nothing yet
  assert.doesNotMatch(text, /Fresh one|Private one/);
});

test('no file or no ranked Shorts -> no prompt lines', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ins-'));
  assert.equal(insightsText(path.join(dir, 'missing.json')), '');
  const file = path.join(dir, 'insights.json');
  await refreshInsights(fakeYt([{id: 'n', title: 'New #Shorts', views: 5, at: ago(1)}]), file, NOW);
  assert.equal(insightsText(file), '');
});

test('long videos alone (50+ views) still give prompt lines; a broken or odd file gives none and does not throw', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ins-'));
  const file = path.join(dir, 'insights.json');
  await refreshInsights(fakeYt([{id: 'L', title: 'Life Inside Apollo 13', views: 80, at: ago(72)}]), file, NOW);
  assert.match(insightsText(file), /Long videos with the most views: "Life Inside Apollo 13" \(80 views\)/);
  fs.writeFileSync(file, '{"shorts": {"be');
  assert.equal(insightsText(file), '');
  fs.writeFileSync(file, JSON.stringify({shorts: 'x', longs: {best: [{title: 1}]}}));
  assert.equal(insightsText(file), '');
});

test('reads every page of uploads (no cap)', async () => {
  const vids = Array.from({length: 260}, (_, i) => ({id: `v${i}`, title: `S${i} #Shorts`, views: i, at: ago(72)}));
  const yt = fakeYt(vids);
  yt.playlistItems.list = async ({pageToken}) => {
    const start = Number(pageToken || 0);
    return {data: {items: vids.slice(start, start + 50).map((v) => ({contentDetails: {videoId: v.id}})), nextPageToken: start + 50 < vids.length ? String(start + 50) : undefined}};
  };
  const d = await refreshInsights(yt, path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ins-')), 'i.json'), NOW);
  assert.equal(d.shorts.best[0].title, 'S259');
  assert.equal(d.shorts.worst.at(-1).title, 'S0');
});
