import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { start, type Harness } from './helpers';

let h: Harness;
const KEY = 'aktar-limited/Q2xd8LmP0aZk3VbN7rT1yW/report.pdf';
beforeAll(async () => {
  h = await start();
});
afterAll(() => h.dispose());

describe('download limits', () => {
  it('serves nothing under the limited prefix without a limit', async () => {
    await h.put(KEY, 'secret report', 'application/pdf');
    expect((await h.fetch('/' + KEY)).status).toBe(404);
  });

  it('never serves a limited key below another folder, such as a Trash copy', async () => {
    const trashed = '.aktar-trash/2026-12-18/' + KEY;
    await h.put(trashed, 'secret report', 'application/pdf');
    expect((await h.fetch('/' + trashed)).status).toBe(404);
    expect((await h.fetch('/' + trashed, { method: 'HEAD' })).status).toBe(404);
  });

  it('validates limits', async () => {
    expect((await h.admin('limits', { method: 'PUT', body: { key: 'a/b.pdf', max: 1 } })).status).toBe(400);
    expect((await h.admin('limits', { method: 'PUT', body: { key: KEY, max: 0 } })).status).toBe(400);
    expect((await h.admin('limits', { method: 'PUT', body: { key: KEY, max: 101 } })).status).toBe(400);
    expect((await h.admin('limits', { method: 'PUT', body: { key: KEY, max: 1.5 } })).status).toBe(400);
  });

  it('allows the set number of downloads, then answers 404 and deletes the file', async () => {
    const put = await h.admin('limits', { method: 'PUT', body: { key: KEY, max: 2 } });
    expect(await put.json()).toMatchObject({ key: KEY, max: 2, used: 0, remaining: 2, deleteFile: true });

    // Neither a preview card, HEAD nor a resumed range uses one up.
    const unfurl = await h.fetch('/' + KEY, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' } });
    expect(unfurl.status).toBe(403);
    expect((await h.fetch('/' + KEY, { method: 'HEAD' })).status).toBe(200);
    const partial = await h.fetch('/' + KEY, { headers: { range: 'bytes=7-' } });
    expect(partial.status).toBe(206);
    expect(await partial.text()).toBe('report');

    const first = await h.fetch('/' + KEY);
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('private, no-store');
    expect(first.headers.get('x-robots-tag')).toContain('noindex');
    expect(await first.text()).toBe('secret report');

    const second = await h.fetch('/' + KEY);
    expect(await second.text()).toBe('secret report');
    await h.settle();

    expect((await h.fetch('/' + KEY)).status).toBe(404);
    expect(await (await h.bucket()).head(KEY)).toBeNull();

    const row = await (await h.admin(`limits?key=${encodeURIComponent(KEY)}`)).json<{ used: number; remaining: number; doneAt: number | null }>();
    expect(row.used).toBe(2);
    expect(row.remaining).toBe(0);
    expect(row.doneAt).toBeGreaterThan(0);

    const events = await (await h.admin('events')).json<{ events: { kind: string; key: string; detail: string | null }[] }>();
    expect(events.events.find((e) => e.kind === 'limit_reached')).toMatchObject({ key: KEY, detail: 'deleted' });
  });

  it('sends the last download with its length', async () => {
    const files: [string, Uint8Array | string][] = [
      ['aktar-limited/len00000000000000000000/big.bin', new Uint8Array(3_000_000).fill(7)],
      ['aktar-limited/len00000000000000000001/empty.txt', ''],
    ];
    for (const [key, body] of files) {
      await h.put(key, body);
      await h.admin('limits', { method: 'PUT', body: { key, max: 1 } });
      const response = await h.fetch('/' + key);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-length')).toBe(String(body.length));
      expect((await response.arrayBuffer()).byteLength).toBe(body.length);
      await h.settle();
      expect(await (await h.bucket()).head(key)).toBeNull();
    }
  });

  it('counts a last download that starts as a range from the first byte', async () => {
    const key = 'aktar-limited/rng00000000000000000000/a.txt';
    await h.put(key, 'abcdef');
    await h.admin('limits', { method: 'PUT', body: { key, max: 1 } });
    const response = await h.fetch('/' + key, { headers: { range: 'bytes=0-2' } });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-length')).toBe('3');
    expect(await response.text()).toBe('abc');
    await h.settle();
    expect((await h.fetch('/' + key)).status).toBe(404);
  });

  it('sends an encoded last download whole', async () => {
    const key = 'aktar-limited/gzp00000000000000000000/page.txt';
    const text = 'compressed text '.repeat(5000);
    const bucket = await h.bucket();
    await bucket.put(key, gzipSync(text), { httpMetadata: { contentType: 'text/plain', contentEncoding: 'gzip' } });
    await h.admin('limits', { method: 'PUT', body: { key, max: 2, deleteFile: false } });
    const read = async () => {
      const response = await h.fetch('/' + key, { headers: { 'accept-encoding': 'gzip' } });
      return { status: response.status, body: Buffer.from(await response.arrayBuffer()).toString('base64') };
    };
    const first = await read();
    // The last one is the same as any other.
    expect(await read()).toEqual(first);
  });

  it('keeps the file when asked to', async () => {
    const key = 'aktar-limited/b7Hc2Jk9LmN4pQ6rS8tU0v/keep.txt';
    await h.put(key, 'keep me', 'text/plain');
    await h.admin('limits', { method: 'PUT', body: { key, max: 1, deleteFile: false } });
    expect(await (await h.fetch('/' + key)).text()).toBe('keep me');
    await h.settle();
    expect((await h.fetch('/' + key)).status).toBe(404);
    expect(await (await h.bucket()).head(key)).not.toBeNull();
    // Raising the limit opens it again.
    await h.admin('limits', { method: 'PUT', body: { key, max: 2, deleteFile: false } });
    expect((await h.fetch('/' + key)).status).toBe(200);
  });

  it('lets only one of two visitors take the last download', async () => {
    const key = 'aktar-limited/race0000000000000000000/once.bin';
    await h.put(key, new Uint8Array(100));
    await h.admin('limits', { method: 'PUT', body: { key, max: 1, deleteFile: false } });
    const [a, b] = await Promise.all([h.fetch('/' + key), h.fetch('/' + key)]);
    const statuses = [a.status, b.status].sort();
    await a.arrayBuffer();
    await b.arrayBuffer();
    expect(statuses).toEqual([200, 404]);
  });

  it('deletes a limit', async () => {
    const key = 'aktar-limited/del00000000000000000000/x.txt';
    await h.put(key, 'x');
    await h.admin('limits', { method: 'PUT', body: { key, max: 5 } });
    expect((await h.admin(`limits?key=${encodeURIComponent(key)}`, { method: 'DELETE' })).status).toBe(200);
    expect((await h.fetch('/' + key)).status).toBe(404);
    expect((await h.admin(`limits?key=${encodeURIComponent(key)}`)).status).toBe(404);
  });
});
