// Runs the built Worker (dist/aktar-edge.mjs, the exact file the apps
// upload) in Miniflare with a local D1 database and R2 bucket.

import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const EDGE_KEY = 'edge_test-key-for-miniflare-00000000000000000000';
export const ORIGIN = 'https://files.example.com';

export interface Outbound {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

export interface Harness {
  mf: Miniflare;
  outbound: Outbound[];
  /** Answers for outbound fetches (siteverify, webhooks), by URL prefix. */
  replies: Map<string, () => Response>;
  fetch(path: string, init?: RequestInit & { headers?: Record<string, string> }): Promise<Response>;
  admin(path: string, init?: { method?: string; body?: unknown; key?: string }): Promise<Response>;
  put(key: string, body: string | Uint8Array, contentType?: string): Promise<void>;
  bucket(): Promise<R2Bucket>;
  db(): Promise<D1Database>;
  settle(): Promise<void>;
  /** With `controls`: makes D1 fail or answer late (ms), or moves the Worker's clock forward. Returns the D1 round trips so far. */
  control(change: { fail?: boolean; delay?: number; skip?: number }): Promise<number>;
  dispose(): Promise<void>;
}

export const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15';

// Around the built Worker: a D1 that can fail and a clock that can jump, so
// the tests can look at an isolate whose 30 second caches are old.
const CONTROLS = `
import edge from './aktar-edge.mjs';
const now = Date.now.bind(Date);
let skipped = 0, fail = false, delay = 0, calls = 0;
Date.now = () => now() + skipped;
const check = async () => {
  calls++;
  if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
  if (fail) throw new Error('D1_ERROR: over the daily limit');
};
const statement = (real) => ({
  real,
  bind: (...args) => statement(real.bind(...args)),
  first: async (...args) => (await check(), real.first(...args)),
  all: async () => (await check(), real.all()),
  run: async () => (await check(), real.run()),
});
const database = (real) => ({
  prepare: (sql) => statement(real.prepare(sql)),
  batch: async (list) => (await check(), real.batch(list.map((s) => s.real))),
});
export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/__control') {
      if (url.searchParams.has('fail')) fail = url.searchParams.get('fail') === 'true';
      if (url.searchParams.has('delay')) delay = Number(url.searchParams.get('delay'));
      skipped += Number(url.searchParams.get('skip') ?? 0);
      return new Response(String(calls));
    }
    return edge.fetch(request, { ...env, DB: database(env.DB) }, ctx);
  },
};`;

export async function start(options: { r2?: boolean; controls?: boolean } = {}): Promise<Harness> {
  const outbound: Outbound[] = [];
  const replies = new Map<string, () => Response>();
  // Miniflare 5 takes a new options shape; this harness keeps the v4 one.
  const worker = fileURLToPath(new URL('../dist/aktar-edge.mjs', import.meta.url));
  const script = options.controls
    ? {
        modules: [
          { type: 'ESModule' as const, path: 'controls.mjs', contents: CONTROLS },
          { type: 'ESModule' as const, path: 'aktar-edge.mjs', contents: readFileSync(worker, 'utf8') },
        ],
      }
    : { modules: true as const, scriptPath: worker };
  const mf = new Miniflare(convertV4MiniflareOptions({
    ...script,
    compatibilityDate: '2026-12-01',
    d1Databases: ['DB'],
    r2Buckets: options.r2 === false ? [] : ['BUCKET'],
    bindings: { EDGE_KEY },
    outboundService: async (request: Request) => {
      // A local stand-in server (the S3 origin tests) gets the real request.
      if (request.url.startsWith('http://127.0.0.1:')) {
        const init: Record<string, unknown> = { method: request.method, headers: Object.fromEntries(request.headers as never) };
        if (request.method !== 'GET' && request.method !== 'HEAD') init.body = await request.arrayBuffer();
        const answer = await fetch(request.url, init);
        return new Response(request.method === 'HEAD' ? null : await answer.arrayBuffer(), { status: answer.status, headers: answer.headers as never }) as never;
      }
      const headers: Record<string, string> = {};
      request.headers.forEach((value, name) => (headers[name] = value));
      outbound.push({ url: request.url, method: request.method, headers, body: await request.text() });
      for (const [prefix, reply] of replies) if (request.url.startsWith(prefix)) return reply();
      return new Response('ok');
    },
  }));
  await mf.ready;
  const harness: Harness = {
    mf,
    outbound,
    replies,
    async fetch(path, init = {}) {
      const headers = { 'user-agent': BROWSER, ...(init.headers ?? {}) };
      return mf.dispatchFetch(ORIGIN + path, { ...init, headers } as never) as unknown as Response;
    },
    async admin(path, init = {}) {
      const headers: Record<string, string> = { authorization: `Bearer ${init.key ?? EDGE_KEY}`, 'user-agent': 'Aktar/1.0' };
      if (init.body !== undefined) headers['content-type'] = 'application/json';
      return mf.dispatchFetch(`${ORIGIN}/_aktar/v1/admin/${path}`, {
        method: init.method ?? 'GET',
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      } as never) as unknown as Response;
    },
    async put(key, body, contentType = 'application/octet-stream') {
      const bucket = await mf.getR2Bucket('BUCKET');
      await bucket.put(key, body, { httpMetadata: { contentType } });
    },
    bucket: () => mf.getR2Bucket('BUCKET') as unknown as Promise<R2Bucket>,
    db: () => mf.getD1Database('DB') as unknown as Promise<D1Database>,
    async settle() {
      // waitUntil work (counting, events) finishes shortly after the response.
      await new Promise((resolve) => setTimeout(resolve, 150));
    },
    async control(change) {
      const answer = await mf.dispatchFetch(`${ORIGIN}/__control?${new URLSearchParams(Object.entries(change).map(([k, v]) => [k, String(v)]))}`);
      return Number(await answer.text());
    },
    dispose: () => mf.dispose(),
  };
  return harness;
}
