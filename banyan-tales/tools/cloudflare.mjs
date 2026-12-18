// Cloudflare Workers AI picture maker (FLUX.2 klein, free daily allowance), shared by scenes.mjs and daily.mjs.
// Key file: CLOUDFLARE_FILE env var, default secrets/cloudflare.txt (ACCOUNT_ID=…, API_TOKEN=…).
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const MODEL = '@cf/black-forest-labs/flux-2-klein-4b';

// Same line as channel-kit.md "Visual style".
export const STYLE =
  'High-quality 3D animated feature film style, adorable characters with big expressive sparkling eyes, soft rounded shapes, glossy vibrant colours, warm cinematic lighting, Indian setting, friendly and non-scary, for children aged 3-8, no text, no letters, no watermark.';

let creds;
function readCreds() {
  const file = process.env.CLOUDFLARE_FILE || path.join(ROOT, 'secrets', 'cloudflare.txt');
  creds ??= Object.fromEntries(
    fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.match(/^\s*([A-Z_]+)\s*=\s*(\S+)/)).filter(Boolean).map((m) => [m[1], m[2]]),
  );
  return creds;
}

// images: [{name, file}] reference pictures (max 4, each under 512 px). Returns the PNG as a Buffer.
// Throws an Error with .status (429 = the free daily allowance is used up; 3030-style flags come back as 400).
export async function klein({prompt, width, height, images = [], seed = null}) {
  const {ACCOUNT_ID, API_TOKEN} = readCreds();
  const form = new FormData();
  form.append('prompt', prompt);
  form.append('width', String(width));
  form.append('height', String(height));
  if (seed) form.append('seed', String(seed));
  images.slice(0, 4).forEach((img, i) => form.append(`input_image_${i}`, new Blob([fs.readFileSync(img.file)], {type: 'image/png'}), `${img.name}.png`));
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/ai/run/${MODEL}`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${API_TOKEN}`},
    body: form,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.result?.image) {
    const e = new Error(`Cloudflare ${res.status}: ${JSON.stringify(json.errors || json).slice(0, 200)}`);
    e.status = res.status;
    throw e;
  }
  return Buffer.from(json.result.image, 'base64');
}
