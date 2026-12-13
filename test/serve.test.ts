import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EDGE_KEY, start, type Harness } from './helpers';

let h: Harness;
beforeAll(async () => {
  h = await start();
  await h.put('2026/12/hello.txt', 'hello world', 'text/plain; charset=utf-8');
});
afterAll(() => h.dispose());

describe('info and admin access', () => {
  it('reports its version without a key', async () => {
    const response = await h.fetch('/_aktar/v1/info');
    expect(response.status).toBe(200);
    const body = await response.json<{ app: string; version: string; schema: number; features: string[] }>();
    expect(body.app).toBe('aktar-edge');
    expect(body.version).toBe('1.0.0');
    expect(body.schema).toBe(1);
    expect(body.features).toContain('limits');
  });

  it('refuses the admin API without the edge key', async () => {
    expect((await h.admin('status', { key: 'wrong' })).status).toBe(401);
    const response = await h.mf.dispatchFetch('https://files.example.com/_aktar/v1/admin/status');
    expect(response.status).toBe(401);
  });

  it('answers status with the key', async () => {
    const response = await h.admin('status');
    expect(response.status).toBe(200);
    const body = await response.json<{ version: string; r2: boolean; counts: { keys: number } }>();
    expect(body.version).toBe('1.0.0');
    expect(body.r2).toBe(true);
    expect(EDGE_KEY.length).toBeGreaterThan(10);
  });
});

describe('serving the bucket as it is', () => {
  it('serves an object with its metadata', async () => {
    const response = await h.fetch('/2026/12/hello.txt');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('etag')).toBeTruthy();
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(await response.text()).toBe('hello world');
  });

  it('answers HEAD without a body', async () => {
    const response = await h.fetch('/2026/12/hello.txt', { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('11');
    expect(await response.text()).toBe('');
  });

  it('serves byte ranges', async () => {
    const response = await h.fetch('/2026/12/hello.txt', { headers: { range: 'bytes=6-10' } });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 6-10/11');
    expect(await response.text()).toBe('world');
  });

  it('answers 304 for a matching ETag', async () => {
    const first = await h.fetch('/2026/12/hello.txt');
    const etag = first.headers.get('etag')!;
    await first.text();
    const second = await h.fetch('/2026/12/hello.txt', { headers: { 'if-none-match': etag } });
    expect(second.status).toBe(304);
  });

  it('decodes percent-encoded keys', async () => {
    await h.put('docs/Rapor Ekim.pdf', 'pdf', 'application/pdf');
    const response = await h.fetch('/docs/Rapor%20Ekim.pdf');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('pdf');
  });

  it('answers 404 for a missing key and unknown reserved paths', async () => {
    expect((await h.fetch('/nope.png')).status).toBe(404);
    expect((await h.fetch('/_aktar/whatever')).status).toBe(404);
  });

  it('refuses writes', async () => {
    const response = await h.fetch('/2026/12/hello.txt', { method: 'PUT', body: 'x' });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, HEAD');
  });
});
