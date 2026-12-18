// Tests for the shared port lock (agent-lib withLock). Each test only starts and kills its own child processes.
//   node --test tests/lock.test.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import net from 'node:net';
import test from 'node:test';
import {spawn} from 'node:child_process';

const LIB = process.env.AGENT_LIB || path.resolve(import.meta.dirname, '../../banyan-tales/tools/agent-lib.mjs');
const child = (mode, port, wait = 0) => {
  const code = `const {withLock} = await import(${JSON.stringify('file:///' + LIB)});
await withLock(${port}, async () => { console.log('RAN START ' + Date.now()); ${mode === 'hold' ? 'await new Promise((r) => setTimeout(r, 3000));' : ''}${mode === 'hang' ? 'await new Promise(() => {});' : ''} console.log('END ' + Date.now()); }, {waitMinutes: ${wait}});`;
  const p = spawn(process.execPath, ['--input-type=module', '-e', code], {windowsHide: true});
  p.out = '';
  p.stdout.on('data', (d) => (p.out += d));
  p.stderr.on('data', (d) => (p.out += d));
  p.done = new Promise((r) => p.on('close', r));
  return p;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Two runs started together never overlap. Usually exactly one runs; on a busy PC the second may start after the first ended,
// and then running is correct, so the test checks the real rule: the run intervals never overlap.
test('two runs starting at once: never both inside the lock at the same time', async () => {
  const a = child('hold', 47891), b = child('hold', 47891);
  await Promise.all([a.done, b.done]);
  const span = (p) => (p.out.includes('RAN') ? [Number(p.out.match(/START (\d+)/)[1]), Number(p.out.match(/END (\d+)/)[1])] : null);
  const ran = [span(a), span(b)].filter(Boolean);
  assert.ok(ran.length >= 1, a.out + b.out);
  if (ran.length === 2) assert.ok(ran[0][1] <= ran[1][0] || ran[1][1] <= ran[0][0], `overlap: ${JSON.stringify(ran)}`);
});

test('holder killed: the next run gets the lock at once', async () => {
  const h = child('hang', 47892);
  await sleep(1500);
  h.kill(); // our own child only
  await h.done;
  const n = child('quick', 47892);
  await n.done;
  assert.ok(n.out.includes('RAN'), n.out);
});

test('port used by an unrelated program: run skips with a log line', async () => {
  const other = net.createServer().listen(47893, '127.0.0.1');
  await sleep(200);
  const n = child('quick', 47893);
  await n.done;
  other.close();
  assert.ok(!n.out.includes('RAN'));
  assert.match(n.out, /skipping/);
});

test('waiting run proceeds once the holder finishes', async () => {
  const h = child('hold', 47894);
  await sleep(800);
  const w = child('quick', 47894, 0.1); // waits up to 6 s; its retry comes after the holder ends
  await Promise.all([h.done, w.done]);
  assert.ok(h.out.includes('RAN') && w.out.includes('RAN'), h.out + w.out);
});
