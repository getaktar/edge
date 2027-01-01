import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { start, type Harness } from './helpers';

const vectors = JSON.parse(readFileSync(new URL('../vectors/edge-vectors.json', import.meta.url), 'utf8'));

let h: Harness;
beforeAll(async () => {
  h = await start();
  await h.put('2026/12/x7Kp2.png', 'png bytes', 'image/png');
});
afterAll(() => h.dispose());

describe('signed links match the shared vectors', () => {
  // A Worker set up with the vector key signs exactly the vector tokens.
  it('signs like scripts/vectors.mjs', async () => {
    const mf = new Miniflare(convertV4MiniflareOptions({
      modules: true,
      // The vectors' links end on 2027-01-01, and a past date isn't signed: the clock stands before it.
      script: `Date.now = () => ${(Math.min(...vectors.links.map((link: { expires: number }) => link.expires)) - 3600) * 1000};\n${readFileSync(new URL('../dist/aktar-edge.mjs', import.meta.url), 'utf8')}`,
      compatibilityDate: '2026-12-01',
      d1Databases: ['DB'],
      r2Buckets: ['BUCKET'],
      bindings: { EDGE_KEY: vectors.edgeKey },
    }));
    try {
      for (const link of vectors.links) {
        const response = await mf.dispatchFetch('https://files.example.com/_aktar/v1/admin/links', {
          method: 'POST',
          headers: { authorization: `Bearer ${vectors.edgeKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ key: link.key, expires: link.expires }),
        });
        const body = (await response.json()) as { token: string; url: string };
        expect(body.token).toBe(link.token);
        expect(body.url).toBe(link.url);
      }
    } finally {
      await mf.dispose();
    }
  });
});

describe('long private links', () => {
  async function sign(key: string, expires: number) {
    const response = await h.admin('links', { method: 'POST', body: { key, expires } });
    return response.json<{ token: string; url: string }>();
  }

  it('serves the object for a valid token', async () => {
    const { url } = await sign('2026/12/x7Kp2.png', Math.floor(Date.now() / 1000) + 3600);
    const response = await h.fetch(new URL(url).pathname);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-robots-tag')).toContain('noindex');
    expect(await response.text()).toBe('png bytes');
  });

  it('adds an attachment header with download=1', async () => {
    const { url } = await sign('2026/12/x7Kp2.png', Math.floor(Date.now() / 1000) + 3600);
    const response = await h.fetch(new URL(url).pathname + '?download=1');
    expect(response.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''x7Kp2.png");
    await response.text();
  });

  it('refuses an expiry in the past when signing', async () => {
    expect((await h.admin('links', { method: 'POST', body: { key: 'a', expires: 1000 } })).status).toBe(400);
  });

  it('answers 410 for an expired token and 404 for a changed one', async () => {
    // The vector tokens were signed with another key: 404 here.
    expect((await h.fetch(new URL(vectors.links[0].url).pathname)).status).toBe(404);
    const { token } = await sign('2026/12/x7Kp2.png', Math.floor(Date.now() / 1000) + 2);
    await new Promise((resolve) => setTimeout(resolve, 2100));
    expect((await h.fetch(`/_aktar/s/${token}`)).status).toBe(410);
    const fresh = await sign('2026/12/x7Kp2.png', Math.floor(Date.now() / 1000) + 3600);
    const tampered = fresh.token.slice(0, -2) + (fresh.token.endsWith('AA') ? 'BB' : 'AA');
    expect((await h.fetch(`/_aktar/s/${tampered}`)).status).toBe(404);
    expect((await h.fetch(`/_aktar/s/not-a-token`)).status).toBe(404);
  });

  it('closes a link before it runs out', async () => {
    const { token } = await sign('2026/12/x7Kp2.png', Math.floor(Date.now() / 1000) + 86400 * 365);
    expect((await h.fetch(`/_aktar/s/${token}`)).status).toBe(200);
    expect((await h.admin('links/revoke', { method: 'POST', body: { token } })).status).toBe(200);
    expect((await h.fetch(`/_aktar/s/${token}`)).status).toBe(410);
    expect((await h.admin('links/revoke', { method: 'POST', body: { token: 'abc.def' } })).status).toBe(400);
  });

  it('never serves a limited file through a signed link', async () => {
    const key = 'aktar-limited/zzzzzzzzzzzzzzzzzzzzzz/a.txt';
    await h.put(key, 'x');
    const { token } = await sign(key, Math.floor(Date.now() / 1000) + 3600);
    expect((await h.fetch(`/_aktar/s/${token}`)).status).toBe(404);
  });
});
