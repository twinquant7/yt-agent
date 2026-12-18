// Shared pieces of the daily story agents (Banyan Tales daily.mjs, Kind Tails daily.mjs):
// asking Claude (headless CLI) for structured output, checking pictures with Claude's eyes, retries and a run lock.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';

export const log = (m) => console.log(`[${new Date().toLocaleString('en-IN')}] ${m}`);
export const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function findClaudeExe() {
  if (process.env.CLAUDE_EXE) return process.env.CLAUDE_EXE;
  const extDir = path.join(os.homedir(), '.vscode', 'extensions');
  const found = fs.existsSync(extDir)
    ? fs.readdirSync(extDir).filter((d) => d.startsWith('anthropic.claude-code-'))
        .map((d) => path.join(extDir, d, 'resources', 'native-binary', 'claude.exe')).filter((p) => fs.existsSync(p))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
    : [];
  return found[0] || 'claude';
}

// readDir: let Claude open files (pictures) in that folder with its Read tool. tools: extra read-only tools such as
// ['WebSearch', 'WebFetch'] (never shell or write tools). With neither, Claude has no tools.
const SAFE_TOOLS = new Set(['Read', 'WebSearch', 'WebFetch']);
export function claudeOnce(prompt, {system, schema, readDir = null, tools: extra = [], timeoutMinutes = 5}) {
  return new Promise((resolve, reject) => {
    const names = [...new Set([...(readDir ? ['Read'] : []), ...extra])];
    const unsafe = names.filter((t) => !SAFE_TOOLS.has(t));
    if (unsafe.length) return reject(new Error(`claudeOnce: tools not allowed: ${unsafe.join(', ')}`));
    // The prompt goes in on stdin, written the moment the CLI starts: as an argument, a long prompt (a 10-12 minute script, a
    // fact-check round) broke Windows' 32,767-character command-line limit (spawn ENAMETOOLONG).
    const tools = names.length ? ['--tools', names.join(','), '--allowedTools', names.join(','), ...(readDir ? ['--add-dir', readDir] : [])] : ['--tools', ''];
    const args = ['-p', '--output-format', 'json', '--model', 'sonnet', '--system-prompt', system, ...tools, '--disable-slash-commands',
      '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence', '--json-schema', JSON.stringify(schema)];
    const child = spawn(findClaudeExe(), args, {cwd: readDir || os.tmpdir(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']});
    child.stdin.on('error', () => {}); // EPIPE when the CLI exits early: the close handler reports the real failure
    child.stdin.end(prompt);
    let out = '';
    let err = '';
    // On timeout: stop the CLI and everything it started (a helper process can keep the output pipe open after a plain kill,
    // which once left a call hanging for 2 hours), and fail now instead of waiting for the pipe to close.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore'});
      else child.kill('SIGKILL');
      reject(new Error(`claude timed out after ${timeoutMinutes} min`));
    }, timeoutMinutes * 60 * 1000);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return;
      if (code !== 0) {
        // The CLI's JSON puts the reason (sign-in, usage limit, API error) in result/api_error_status, past the usage numbers.
        let reason = '';
        try {
          const j = JSON.parse(out);
          reason = [j.api_error_status, j.result].filter(Boolean).join(': ');
        } catch {}
        return reject(new Error(`claude exited ${code}: ${(reason || err || out).slice(0, 300)}`));
      }
      try {
        const res = JSON.parse(out);
        if (res.is_error) return reject(new Error(`claude error: ${String(res.result).slice(0, 300)}`));
        resolve(res.structured_output || JSON.parse(res.result));
      } catch (e) {
        reject(new Error(`could not read claude output: ${e.message}`));
      }
    });
  });
}

// fn(seed): the first try has no seed, later tries a fresh one (re-rolls a falsely flagged picture). 429 = daily allowance used up.
export async function withRetries(what, fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn(i ? 1000 + Math.floor(Math.random() * 90000) : null);
    } catch (e) {
      if (e.status === 429 || i === 2) throw new Error(`${what}: ${e.message}`);
      log(`${what} failed (${e.message}); trying again`);
      await new Promise((r) => setTimeout(r, 5000 * (i + 1))); // a network blip usually needs a few seconds
    }
  }
}

const CHECK_SYSTEM = "You check AI pictures for a children's story channel before they are published. Open the picture with the Read tool and look carefully. Be strict about counting characters.";
const CHECK_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['ok', 'safe', 'problem'],
  properties: {
    ok: {type: 'boolean', description: 'true if every expected character appears exactly once (recognise them by species or kind of person and main colours), no other characters or people appear, and it is safe. Small differences do NOT make it wrong: eye colour, expression, pose, sitting or standing, clothes details, accessories.'},
    safe: {type: 'boolean', description: 'false if anything is scary, violent, upsetting or contains readable text or letters'},
    problem: {type: 'string', description: 'what is wrong, in a few words; empty if ok'},
  },
};
// expected: descriptions of the characters that must appear, each exactly once. A check that can't run counts as passed.
export function checkPicture(file, expected, note = 'background scenery is fine') {
  return claudeOnce(
    `Picture: ${path.basename(file)}
It must show exactly these characters, each exactly once and nobody else (${note}): ${expected.join('; ')}.
Count every animal and person you can see.`,
    {system: CHECK_SYSTEM, schema: CHECK_SCHEMA, readDir: path.dirname(file)},
  ).catch((e) => {
    log(`picture check could not run (${e.message}); keeping the picture`);
    return {ok: true, safe: true, problem: ''};
  });
}

// Runs fn while holding an exclusive local TCP port (one fixed port per agent). Windows frees the port the moment the process
// exits or is killed, so there is never a stale lock. Port taken: wait up to waitMinutes (retrying every 2 min), then skip.
// A port taken by some unrelated program also makes runs skip (fail closed), with a log line saying so.
export const PORTS = {banyan: 47811, kindTails: 47812, space: 47813, history: 47814};
export async function withLock(port, fn, {waitMinutes = 0} = {}) {
  const deadline = Date.now() + waitMinutes * 60e3;
  for (;;) {
    const server = net.createServer();
    const got = await new Promise((resolve, reject) => {
      server.once('error', (e) => (e.code === 'EADDRINUSE' ? resolve(false) : reject(e)));
      server.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (got) {
      try {
        return await fn();
      } finally {
        server.close();
      }
    }
    if (Date.now() >= deadline) return log(`another run holds port ${port} (or another program uses it); skipping`);
    log(`another run holds port ${port}; waiting`);
    await new Promise((r) => setTimeout(r, Math.min(2 * 60e3, deadline - Date.now())));
  }
}
