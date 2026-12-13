// Writes vectors/edge-vectors.json with node:crypto, independently of the
// Worker's WebCrypto code, so the Worker's tests and every app's tests check
// the same bytes: the link key, signed link tokens and the admin hello.

import { createHash, createHmac } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// Low entropy on purpose: a test value, not a secret.
const edgeKey = 'edge_test-vector-key-0000000000000000000000000000';
const linkKey = createHmac('sha256', edgeKey).update('aktar-edge-link-key-v1').digest();

function sign(k, x) {
  const json = JSON.stringify({ k, x });
  const p = b64u(Buffer.from(json, 'utf8'));
  const sig = b64u(createHmac('sha256', linkKey).update('aktar-edge-link-v1:' + p).digest().subarray(0, 16));
  return { json, payload: p, sig, token: `${p}.${sig}` };
}

const links = [
  { key: '2026/12/x7Kp2.png', expires: 1798761600 },
  { key: 'docs/Rapor Ekim 2026.pdf', expires: 1830297600 },
  { key: 'tmp/30d/ğüşİöç/日本語 file.txt', expires: 4102444800 },
].map(({ key, expires }) => {
  const s = sign(key, expires);
  const name = key.split('/').pop();
  return {
    key,
    expires,
    json: s.json,
    payload: s.payload,
    sig: s.sig,
    token: s.token,
    url: `https://files.example.com/_aktar/s/${s.token}/${encodeURIComponent(name)}`,
  };
});

// Worker and D1 database name for a bucket: "aktar-edge-" + the bucket name
// lowercased, every run of characters other than a-z, 0-9 turned into one
// hyphen, cut to 63 characters in total, no hyphen at the end.
function workerName(bucket) {
  const slug = bucket.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '');
  return ('aktar-edge-' + slug).slice(0, 63).replace(/-+$/, '');
}

const manifest = JSON.parse(readFileSync(`${root}dist/aktar-edge.json`, 'utf8'));

// The multipart body the apps send to PUT /accounts/{id}/workers/scripts/{name}
// (see docs/aktar-edge.md "Uploading the Worker"), for a fixed boundary.
const boundary = 'aktar-edge-boundary-7d1f9c';
const metadata = {
  main_module: 'aktar-edge.mjs',
  compatibility_date: manifest.compatibilityDate,
  bindings: [
    { type: 'd1', name: 'DB', id: '11111111-2222-3333-4444-555555555555' },
    { type: 'r2_bucket', name: 'BUCKET', bucket_name: 'aktar' },
    { type: 'secret_text', name: 'EDGE_KEY', text: edgeKey },
  ],
};
const script = 'export default { fetch() { return new Response("ok"); } };\n';
const body =
  `--${boundary}\r\n` +
  `Content-Disposition: form-data; name="metadata"\r\n` +
  `Content-Type: application/json\r\n\r\n` +
  `${JSON.stringify(metadata)}\r\n` +
  `--${boundary}\r\n` +
  `Content-Disposition: form-data; name="aktar-edge.mjs"; filename="aktar-edge.mjs"\r\n` +
  `Content-Type: application/javascript+module\r\n\r\n` +
  `${script}\r\n` +
  `--${boundary}--\r\n`;

const vectors = {
  comment: 'Aktar Edge test vectors. Written by scripts/vectors.mjs in the edge repository; copy as is.',
  worker: { version: manifest.version, schema: manifest.schema, sha256: manifest.sha256, bytes: manifest.bytes, compatibilityDate: manifest.compatibilityDate },
  edgeKey,
  linkKeyHex: linkKey.toString('hex'),
  links,
  upload: { boundary, metadata, script, bodySha256: createHash('sha256').update(body, 'utf8').digest('hex') },
  names: ['aktar', 'my.files-2026', 'a-very-long-bucket-name-that-goes-on-and-on-for-sixty-chars', 'x--y'].map((bucket) => ({ bucket, worker: workerName(bucket), database: workerName(bucket) })),
  limitedKeys: [
    { random: 'Q2xd8LmP0aZk3VbN7rT1yW', name: 'report.pdf', key: 'aktar-limited/Q2xd8LmP0aZk3VbN7rT1yW/report.pdf' },
    { random: 'b7Hc2Jk9LmN4pQ6rS8tU0v', name: 'Ekran Görüntüsü 1.png', key: 'aktar-limited/b7Hc2Jk9LmN4pQ6rS8tU0v/Ekran Görüntüsü 1.png' },
  ],
};
writeFileSync(`${root}vectors/edge-vectors.json`, JSON.stringify(vectors, null, 2) + '\n');
console.log('vectors/edge-vectors.json written');
