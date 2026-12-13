// Bundles src/ into dist/aktar-edge.mjs, the one file the apps upload to the
// user's account, and writes dist/aktar-edge.json (version, schema, SHA-256)
// that the apps' copies are checked against. `--check` fails when the
// committed dist/ doesn't match a fresh build.

import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(`${root}package.json`, 'utf8'));
const envSource = readFileSync(`${root}src/env.ts`, 'utf8');
const version = /export const VERSION = '([^']+)'/.exec(envSource)[1];
const schema = Number(/export const SCHEMA = (\d+)/.exec(readFileSync(`${root}src/schema.ts`, 'utf8'))[1]);
if (version !== pkg.version) {
  console.error(`src/env.ts VERSION ${version} and package.json ${pkg.version} differ`);
  process.exit(1);
}

const result = await build({
  entryPoints: [`${root}src/index.ts`],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  minify: false,
  legalComments: 'inline',
  write: false,
  banner: { js: `// Aktar Edge ${version} (schema ${schema}). MIT License. Source: https://github.com/getaktar/edge` },
});
const code = result.outputFiles[0].text;
const sha256 = createHash('sha256').update(code).digest('hex');
const manifest = JSON.stringify({ name: 'aktar-edge', version, schema, mainModule: 'aktar-edge.mjs', compatibilityDate: '2026-12-01', sha256, bytes: Buffer.byteLength(code) }, null, 2) + '\n';

if (process.argv.includes('--check')) {
  const same = existsSync(`${root}dist/aktar-edge.mjs`) && readFileSync(`${root}dist/aktar-edge.mjs`, 'utf8') === code && readFileSync(`${root}dist/aktar-edge.json`, 'utf8') === manifest;
  if (!same) {
    console.error('dist/ is out of date: run pnpm build and commit it');
    process.exit(1);
  }
  console.log(`dist/ matches (${version}, ${sha256.slice(0, 12)})`);
} else {
  writeFileSync(`${root}dist/aktar-edge.mjs`, code);
  writeFileSync(`${root}dist/aktar-edge.json`, manifest);
  console.log(`dist/aktar-edge.mjs ${version} ${Buffer.byteLength(code)} bytes sha256 ${sha256}`);
}
