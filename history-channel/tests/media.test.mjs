// Tests for the upload text limits and the sentence splitter in tools/media.mjs (no network, no Claude, no ffmpeg).
//   node --test tests/media.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {checkVariety, shotFromLater, credits, hash, render, sentences, writeUploadMd} from '../tools/media.mjs';

const picks = (n) => [Array.from({length: n}, (_, i) => ({id: `commons:File:Photo ${i}.jpg`, title: `Photo ${i}`, credit: `Submarine crew photograph number ${i}, Wikimedia Commons, Public domain`}))];
const read = (dir) => fs.readFileSync(path.join(dir, 'output', 'upload.md'), 'utf8');
const block = (md, name) => md.match(new RegExp(`## ${name}\\s*\\n\`\`\`\\n([\\s\\S]*?)\\n\`\`\``))?.[1];

test('credits: all lines when they fit; with a budget, as many as fit plus an "and N more" notice, never over the budget', () => {
  assert.equal(credits(picks(3)).split('\n').length, 3);
  for (const budget of [0, 10, 80, 81, 500, 1234, 4000]) {
    const c = credits(picks(120), budget);
    const lines = c.split('\n');
    const kept = lines.length - 1;
    assert.equal(lines.at(-1), `- and ${120 - kept} more from public-domain archives (full list kept with the video)`);
    if (budget >= 80) assert.ok(Buffer.byteLength(c) <= budget, `${budget}: ${Buffer.byteLength(c)}`);
  }
  assert.equal(credits(picks(120), 0), '- and 120 more from public-domain archives (full list kept with the video)');
});

test('writeUploadMd: strips < and >, trims tags to 450 characters as the uploader reads them, refuses a long title or description', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-test-'));
  const tags = Array.from({length: 40}, (_, i) => `space fact number ${i}`);
  writeUploadMd(dir, {title: 'Life <Inside> Mars', description: 'A <b>bold</b> trip', tags, playlist: 'P', playlistDescription: 'D'});
  const md = read(dir);
  assert.equal(block(md, 'Title'), 'Life Inside Mars');
  assert.equal(block(md, 'Description'), 'A bbold/b trip');
  const kept = block(md, 'Tags').split(', ');
  assert.ok(kept.length < 40 && kept.length > 5);
  assert.ok(kept.reduce((n, t) => n + t.length + 2, 0) + kept.length - 1 <= 450);
  // A generated tag holding commas becomes several tags in the uploader: the limit is checked on what it will really send.
  const {pack} = await import(pathToFileURL(path.resolve(import.meta.dirname, '../../banyan-tales/tools/youtube.mjs')));
  writeUploadMd(dir, {title: 't', description: 'd', tags: Array.from({length: 30}, (_, i) => `mars rover ${i}, red <planet> ${i}, nasa mission ${i}`)});
  fs.writeFileSync(path.join(dir, 'output', 'video.mp4'), 'x');
  const sent = pack(dir).tags;
  assert.ok(sent.length > 3 && sent.every((x) => !/[<>,]/.test(x)));
  assert.ok(sent.reduce((n, x) => n + x.length + (x.includes(' ') ? 2 : 0), 0) + sent.length - 1 <= 450);
  assert.throws(() => writeUploadMd(dir, {title: 'x'.repeat(101), description: 'd', tags: []}), /title/);
  assert.throws(() => writeUploadMd(dir, {title: 't', description: 'é'.repeat(2501), tags: []}), /5,000/);
});

test('sentences: empty or blank text has none; normal text splits as before', () => {
  assert.deepEqual(sentences(''), []);
  assert.deepEqual(sentences('   '), []);
  assert.deepEqual(sentences('Mars is red. Is it cold? Yes!'), ['Mars is red.', 'Is it cold?', 'Yes!']);
});

test('credits: one line per distinct visual, its credit (source and license) when known, else its title', () => {
  const p = [[{id: 'a', title: 'A', credit: 'A, Wikimedia Commons, CC0'}, {id: 'b', title: 'B'}], [{id: 'a', title: 'A', credit: 'A, Wikimedia Commons, CC0'}]];
  assert.equal(credits(p), '- A, Wikimedia Commons, CC0\n- B');
});

// render(): which existing outputs are kept. None of these cases reaches ffmpeg except the last, which must get past the cache.
test('render: a video already sent to YouTube is never rendered again; renders from before the background sound are kept', async () => {
  const setup = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'render-'));
    fs.mkdirSync(path.join(dir, 'output'));
    fs.mkdirSync(path.join(dir, 'work'));
    return dir;
  };
  const segs = [{text: 'The ship sailed.', visual: 'Ocean liner at sea', search: 'ocean liner'}];
  const timing = [{len: 4, caps: []}];
  const pk = [[]];
  const layout = {W: 1280, H: 720, styles: [], longChars: 60, smallSize: 40};
  for (const marker of ['upload-attempt.json', 'youtube.json']) {
    const dir = setup();
    fs.writeFileSync(path.join(dir, 'output', 'video.mp4'), 'old');
    fs.writeFileSync(path.join(dir, 'output', marker), '{}');
    assert.equal(await render(dir, segs, timing, pk, layout, 'video'), path.join(dir, 'output', 'video.mp4'));
    assert.equal(fs.readFileSync(path.join(dir, 'output', 'video.mp4'), 'utf8'), 'old');
    fs.rmSync(path.join(dir, 'output', 'video.mp4'));
    await assert.rejects(render(dir, segs, timing, pk, layout, 'video'), /already sent to YouTube/);
  }
  // Stamp with the key from before the background sound: kept.
  const dir = setup();
  fs.writeFileSync(path.join(dir, 'output', 'video.mp4'), 'old');
  fs.writeFileSync(path.join(dir, 'work', 'render.json'), JSON.stringify({inputHash: hash(pk, timing, layout, 0.5, 'v3')}));
  assert.equal(await render(dir, segs, timing, pk, layout, 'video'), path.join(dir, 'output', 'video.mp4'));
  assert.equal(fs.readFileSync(path.join(dir, 'output', 'video.mp4'), 'utf8'), 'old');
  // Same pictures and timing, but the stamp was made when the on-screen sound was 'none' (now 'waves'): the old key no
  // longer matches, so it is a cache miss and the old file is removed before rendering. The same stamp with the current
  // sound is a hit.
  const keyFor = (kinds) => hash(pk, timing, layout, 0.5, 'v3', 1, kinds, 1);
  fs.writeFileSync(path.join(dir, 'work', 'render.json'), JSON.stringify({inputHash: keyFor(['waves'])}));
  assert.equal(await render(dir, segs, timing, pk, layout, 'video'), path.join(dir, 'output', 'video.mp4'));
  fs.writeFileSync(path.join(dir, 'work', 'render.json'), JSON.stringify({inputHash: keyFor(['none'])}));
  const f = path.join(dir, 'output', 'video.mp4');
  const stillOld = () => fs.existsSync(f) && fs.readFileSync(f).toString('utf8') === 'old';
  await render(dir, segs, timing, pk, layout, 'video').catch(() => {});
  assert.equal(stillOld(), false);
});

test('variety check: refuses a video where more than half the time keeps an earlier shot on screen', () => {
  const timing = [10, 10, 10, 10].map((len) => ({len}));
  assert.doesNotThrow(() => checkVariety([false, true, true, false], timing)); // exactly half: allowed
  assert.throws(() => checkVariety([false, true, true, true], timing), /too few different visuals: 75%/);
  // Time, not segment count: one long held segment is enough.
  assert.throws(() => checkVariety([false, true], [{len: 5}, {len: 20}]), /80%/);
  assert.doesNotThrow(() => checkVariety([false, false, false], timing.slice(0, 3)));
  // The WWII submarine video of 2026-12-16: 35 of 37 segments held the previous shot.
  assert.throws(() => checkVariety(Array.from({length: 37}, (_, i) => i > 1), Array.from({length: 37}, () => ({len: 15.8}))), /too few different visuals/);
});

test('an opening without a visual borrows the first shot of a later part', () => {
  const a = {id: 'a'}, b = {id: 'b'};
  assert.equal(shotFromLater([[], [null], [a, b], [b]], 0), a); // skips empty and rejected parts
  assert.equal(shotFromLater([[], [], []], 0), null); // nothing anywhere: the caller still fails the video
  assert.equal(shotFromLater([[a]], 0), null);
});
