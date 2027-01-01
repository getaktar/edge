import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { start, type Harness } from './helpers';

// Whether an answer came from the cache shows by changing the file in the
// bucket behind the Worker's back.
let h: Harness;
beforeAll(async () => {
  h = await start({ controls: true });
});
afterAll(() => h.dispose());
afterEach(() => h.control({ fail: false }));


async function store(key: string, body: string, httpMetadata: R2HTTPMetadata = { contentType: 'image/png' }) {
  await (await h.bucket()).put(key, body, { httpMetadata });
}

const path = (key: string) => '/' + key.split('/').map(encodeURIComponent).join('/');

async function read(target: string, headers: Record<string, string> = {}) {
  const response = await h.fetch(target, { headers });
  const text = await response.text();
  await h.settle();
  return { status: response.status, headers: response.headers, text };
}

/** Reads the file, replaces it and reads again: true when the second answer is the old file. */
async function isCached(key: string, httpMetadata?: R2HTTPMetadata, target = path(key)): Promise<boolean> {
  await store(key, 'first', httpMetadata);
  const first = await read(target);
  expect(first.status).toBe(200);
  expect(first.text).toContain('first');
  await store(key, 'other', httpMetadata);
  const second = await read(target);
  expect(second.status).toBe(200);
  return second.text.includes('first');
}

describe('public files', () => {
  it('come from the cache for a minute, looking the same', async () => {
    await store('a/pic.png', 'first', { contentType: 'image/png' });
    const first = await read('/a/pic.png');
    await store('a/pic.png', 'other', { contentType: 'image/png' });
    const second = await read('/a/pic.png');
    expect(second.text).toBe('first');
    for (const name of ['content-type', 'content-length', 'etag', 'last-modified', 'accept-ranges', 'cache-control', 'expires']) {
      expect([name, second.headers.get(name)]).toEqual([name, first.headers.get(name)]);
    }
    expect(first.headers.get('content-length')).toBe('5');
    expect([...second.headers.keys()].filter((name) => name.startsWith('x-aktar') || name.startsWith('cf-'))).toEqual([]);
    await h.control({ skip: 61_000 });
    expect((await read('/a/pic.png')).text).toBe('other');
  });

  it('keep the Cache-Control and Expires they were uploaded with', async () => {
    const cacheControl = 'public, max-age=31536000, immutable';
    expect(await isCached('a/long.png', { contentType: 'image/png', cacheControl })).toBe(true);
    expect((await read('/a/long.png')).headers.get('cache-control')).toBe(cacheControl);
    await h.control({ skip: 61_000 });
    expect((await read('/a/long.png')).text).toBe('other');
  });

  it('are never cached for longer than they allow', async () => {
    expect(await isCached('a/short.png', { contentType: 'image/png', cacheControl: 'public, max-age=20' })).toBe(true);
    await h.control({ skip: 21_000 });
    expect((await read('/a/short.png')).text).toBe('other');
    expect(await isCached('a/shared.png', { contentType: 'image/png', cacheControl: 'max-age=600, s-maxage=0' })).toBe(false);
    expect(await isCached('a/past.png', { contentType: 'image/png', cacheExpiry: new Date(0) })).toBe(false);
  });

  it('are counted every time', async () => {
    await store('a/count.png', 'first');
    for (let i = 0; i < 3; i++) await read('/a/count.png');
    await read('/a/count.png', { 'sec-fetch-dest': 'document' });
    await read('/a/count.png', { range: 'bytes=2-3' });
    const { stats } = await (await h.admin('stats', { method: 'POST', body: { keys: ['a/count.png'] } })).json<{ stats: Record<string, { views: number; downloads: number }> }>();
    expect(stats['a/count.png']).toMatchObject({ views: 1, downloads: 3 });
  });

  it('answer ranges and ETags from the cache', async () => {
    await store('a/range.png', '0123456789');
    const etag = (await read('/a/range.png')).headers.get('etag')!;
    await store('a/range.png', 'abcdefghij');
    const part = await read('/a/range.png', { range: 'bytes=2-4' });
    expect([part.status, part.text, part.headers.get('content-range')]).toEqual([206, '234', 'bytes 2-4/10']);
    expect(part.headers.get('cache-control')).toBeNull();
    expect((await read('/a/range.png', { 'if-none-match': etag })).status).toBe(304);
    // Conditions the cache doesn't know go to the bucket.
    expect((await read('/a/range.png', { 'if-match': etag })).status).toBe(412);
  });

  it("don't fill the cache with a part of a file", async () => {
    await store('a/part.png', '0123456789');
    expect((await read('/a/part.png', { range: 'bytes=0-3' })).text).toBe('0123');
    await store('a/part.png', 'abcdefghij');
    expect((await read('/a/part.png')).text).toBe('abcdefghij');
  });

  it('have one entry whatever the query says', async () => {
    await store('a/q x.png', 'first');
    await read('/a/q%20x.png?v=1');
    await store('a/q x.png', 'other');
    expect((await read('/a/q%20x.png')).text).toBe('first');
    expect((await read('/a/%71%20x.png?v=2')).text).toBe('first');
    // A key that only looks like the entry's address isn't one.
    expect((await read('/_aktar/cache/a/q%20x.png')).status).toBe(404);
  });

  it('go out while the database fails', async () => {
    await store('a/down.png', 'first');
    await read('/a/down.png');
    await h.control({ fail: true });
    expect((await read('/a/down.png')).text).toBe('first');
  });

  it('are dropped here when the app deletes them', async () => {
    await store('a/gone.png', 'first');
    await read('/a/gone.png');
    await (await h.bucket()).delete('a/gone.png');
    expect((await read('/a/gone.png')).status).toBe(200);
    await h.admin('forget', { method: 'POST', body: { keys: ['a/gone.png'] } });
    expect((await read('/a/gone.png')).status).toBe(404);
  });

  it('are gone a minute after they were deleted, whoever deleted them', async () => {
    await store('a/gone2.png', 'first');
    await read('/a/gone2.png');
    await (await h.bucket()).delete('a/gone2.png');
    await h.control({ skip: 61_000 });
    expect((await read('/a/gone2.png')).status).toBe(404);
  });
});

describe('never cached', () => {
  const code = 'Q2xd8LmP0aZk3VbN7rT1yW';
  const png = { contentType: 'image/png' };
  it.each<[string, string, R2HTTPMetadata]>([
    ['a share page', 'a/x.png.html', { contentType: 'text/html; charset=utf-8' }],
    ['HTML under another name', 'a/page', { contentType: 'text/html' }],
    ['JSON', 'a/data', { contentType: 'application/json' }],
    ['a kind of JSON', 'a/feed', { contentType: 'application/feed+json; charset=utf-8' }],
    ['an encrypted file', `e/${code}`, { contentType: 'application/octet-stream' }],
    ['an expiring encrypted file', `tmp/7d/e/${code}`, { contentType: 'application/octet-stream' }],
    ['an expiring file', 'tmp/30d/a.png', png],
    ['a file in the Trash', '.aktar-trash/2026-12-31/a.png', png],
    ["Aktar's own file", 'shots/.aktar/thumbnails/a.webp', { contentType: 'image/webp' }],
    ['no-store', 'a/1.png', { ...png, cacheControl: 'no-store' }],
    ['private', 'a/2.png', { ...png, cacheControl: 'Private, max-age=600' }],
    ['no-cache', 'a/3.png', { ...png, cacheControl: 'public, no-cache="x"' }],
    ['max-age=0', 'a/4.png', { ...png, cacheControl: 'public, max-age=0, must-revalidate' }],
    ['a max-age that is no number', 'a/5.png', { ...png, cacheControl: 'max-age=soon' }],
  ])('%s', async (_, key, metadata) => {
    expect(await isCached(key, metadata)).toBe(false);
  });

  it('a file over 8 MB', async () => {
    const bucket = await h.bucket();
    const size = 8 * 1024 * 1024 + 1;
    await bucket.put('a/big.bin', new Uint8Array(size).fill(97));
    expect((await read('/a/big.bin')).text.length).toBe(size);
    await bucket.put('a/big.bin', 'other');
    expect((await read('/a/big.bin')).text).toBe('other');
  });

  it('a limited file, and nothing of it after the last download', async () => {
    const key = `aktar-limited/${code}/a.png`;
    await store(key, 'secret');
    await h.admin('limits', { method: 'PUT', body: { key, max: 1, deleteFile: false } });
    expect((await read(path(key))).text).toBe('secret');
    expect((await read(path(key))).status).toBe(404);
    // Nor through a public path, where one is refused before the cache.
    expect((await read(path(`.aktar-trash/2026-12-31/${key}`))).status).toBe(404);
  });

  it('a private link, whose file a public entry must not answer for either', async () => {
    await store('a/signed.png', 'first');
    const expires = Math.floor(Date.now() / 1000) + 86_400;
    const { url, token } = await (await h.admin('links', { method: 'POST', body: { key: 'a/signed.png', expires } })).json<{ url: string; token: string }>();
    const link = new URL(url).pathname;
    expect((await read(link)).headers.get('cache-control')).toBe('private, no-store');
    await store('a/signed.png', 'other');
    // Neither the link nor the file's own address was cached by it.
    expect((await read(link)).text).toBe('other');
    expect((await read('/a/signed.png')).text).toBe('other');
    await h.admin('links/revoke', { method: 'POST', body: { token } });
    expect((await read(link)).status).toBe(410);
  });

  it('a missing file or a redirect', async () => {
    expect((await read('/a/late.png')).status).toBe(404);
    await h.admin('redirects', { method: 'PUT', body: { items: [{ path: '/a/late.png', target: '/a/pic.png' }] } });
    expect((await h.fetch('/a/late.png', { redirect: 'manual' })).status).toBe(301);
    await store('a/late.png', 'first');
    expect((await read('/a/late.png')).text).toBe('first');
  });

  it('on workers.dev', async () => {
    const get = async () => (await h.mf.dispatchFetch('https://aktar-edge-x.someone.workers.dev/a/dev.png')).text();
    await store('a/dev.png', 'first');
    expect(await get()).toBe('first');
    await h.settle();
    await store('a/dev.png', 'other');
    expect(await get()).toBe('other');
  });
});
