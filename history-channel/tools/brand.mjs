// One-time channel setup through the YouTube API (the history sign-in): description, keywords, banner and watermark from
// brand/. The profile picture and the handle cannot be set through the API: those are done in YouTube Studio.
//   node tools/brand.mjs            (after node tools/daily.mjs --sign-in)
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {BANYAN, ROOT, readJson} from './media.mjs';

const TOKENS = path.join(BANYAN, 'secrets', 'youtube-tokens-history.json');
const BRAND = path.join(ROOT, 'brand');
const {youtube} = await import(pathToFileURL(path.join(BANYAN, 'tools', 'youtube.mjs')));
const yt = youtube(TOKENS);

const want = readJson(path.join(ROOT, 'config.json'))?.channelId;
const me = (await yt.channels.list({part: ['snippet', 'brandingSettings'], mine: true})).data.items?.[0];
if (!want || me?.id !== want) throw new Error(`signed in to ${me?.id} (${me?.snippet?.title}), expected ${want}; nothing changed`);

const text = fs.readFileSync(path.join(BRAND, 'channel-text.md'), 'utf8');
const section = (name) => text.split(`## ${name}`)[1].split('\n## ')[0].trim();
const description = section('Description').replace(/[<>]/g, '');
const keywords = section('Keywords (Studio > Settings > Channel > Keywords)').split(',').map((k) => k.trim()).filter(Boolean)
  .map((k) => (k.includes(' ') ? `"${k}"` : k)).join(' ');

console.log('uploading banner...');
const banner = await yt.channelBanners.insert({media: {mimeType: 'image/jpeg', body: fs.createReadStream(path.join(BRAND, 'banner-2560x1440.jpg'))}});
const bs = me.brandingSettings || {};
await yt.channels.update({part: ['brandingSettings'], requestBody: {id: me.id, brandingSettings: {
  ...bs,
  channel: {...(bs.channel || {}), description, keywords},
  image: {bannerExternalUrl: banner.data.url},
}}});
console.log('description, keywords and banner set');

await yt.watermarks.set({
  channelId: me.id,
  requestBody: {timing: {type: 'offsetFromStart', offsetMs: '0'}, position: {type: 'corner', cornerPosition: 'topRight'}},
  media: {mimeType: 'image/png', body: fs.createReadStream(path.join(BRAND, 'watermark-150.png'))},
});
console.log('watermark set (whole video, top right)');

const after = (await yt.channels.list({part: ['brandingSettings'], id: [me.id]})).data.items[0].brandingSettings;
console.log(`check: description ${after.channel?.description?.length || 0} chars, keywords "${(after.channel?.keywords || '').slice(0, 60)}...", banner ${after.image?.bannerExternalUrl ? 'set' : 'not shown yet'}`);
