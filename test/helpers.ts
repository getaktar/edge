// Runs the built Worker (dist/aktar-edge.mjs, the exact file the apps
// upload) in Miniflare with a local D1 database and R2 bucket.

import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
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
  dispose(): Promise<void>;
}

export const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15';

export async function start(options: { r2?: boolean } = {}): Promise<Harness> {
  const outbound: Outbound[] = [];
  const replies = new Map<string, () => Response>();
  // Miniflare 5 takes a new options shape; this harness keeps the v4 one.
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    scriptPath: fileURLToPath(new URL('../dist/aktar-edge.mjs', import.meta.url)),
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
    dispose: () => mf.dispose(),
  };
  return harness;
}
