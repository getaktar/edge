import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { start, type Harness } from './helpers';

// What an isolate does when its origin list is old or the database fails.
const PAGE = 'shot.png.html';
const LIMITED = 'aktar-limited/Q2xd8LmP0aZk3VbN7rT1yW/a.zip';

let server: Server;
let origins: unknown[];
let h: Harness;
beforeAll(async () => {
  server = createServer((request, response) => {
    if (!request.url!.startsWith('/newbucket/both.txt')) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '7' });
    response.end(request.method === 'HEAD' ? undefined : 's3 copy');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  origins = [{ id: 'b2', kind: 's3', endpoint, bucket: 'newbucket', region: 'auto', pathStyle: true, accessKeyId: 'KEYID', secretAccessKey: 'SECRET' }, { kind: 'r2' }];
  h = await start({ controls: true });
  await h.put('both.txt', 'r2 copy..', 'text/plain');
  await h.put('old.txt', 'only r2 here', 'text/plain');
  await h.put(PAGE, '<html><body>page</body></html>', 'text/html; charset=utf-8');
  await h.put(LIMITED, 'limited');
});
afterAll(async () => {
  await h.dispose();
  server.close();
});

const text = async (path: string) => (await h.fetch(path)).text();

describe('an old origin list', () => {
  // HEAD: it takes the same way to the origins as GET and is never cached.
  const from = async (path: string) => Number((await h.fetch(path, { method: 'HEAD' })).headers.get('content-length'));
  /** The first request after 30 seconds may still use the old list; the next one has the new. */
  const later = async (path: string) => {
    await h.control({ skip: 31_000 });
    await h.fetch(path, { method: 'HEAD' });
    await h.settle();
  };

  it('is replaced after one request once the database has a newer one', async () => {
    const db = await h.db();
    await h.admin('origins', { method: 'PUT', body: { origins } });
    const { results } = await db.prepare(`SELECT * FROM origins`).all<Record<string, unknown>>();
    expect(results).toHaveLength(2);
    await h.admin('origins', { method: 'DELETE' });
    expect(await from('/both.txt')).toBe(9);

    // Another isolate starts the move; this one still knows R2 alone.
    for (const row of results) {
      const names = Object.keys(row);
      await db.prepare(`INSERT INTO origins (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).bind(...Object.values(row)).run();
    }
    await later('/both.txt');
    expect(await from('/both.txt')).toBe(7);
    expect(await from('/old.txt')).toBe(12);

    // And ends it: the new bucket alone.
    await db.prepare(`DELETE FROM origins WHERE kind = 'r2'`).run();
    await later('/both.txt');
    expect((await h.fetch('/old.txt', { method: 'HEAD' })).status).toBe(404);
    expect(await from('/both.txt')).toBe(7);

    // Back to R2 alone.
    await db.prepare(`DELETE FROM origins`).run();
    await later('/both.txt');
    expect(await from('/both.txt')).toBe(9);
  });

  it('is read again before saying a file is gone', async () => {
    const db = await h.db();
    await h.admin('origins', { method: 'PUT', body: { origins } });
    const { results } = await db.prepare(`SELECT * FROM origins`).all<Record<string, unknown>>();
    await h.admin('origins', { method: 'PUT', body: { origins: [origins[0]] } });
    expect((await h.fetch('/old.txt', { method: 'HEAD' })).status).toBe(404);
    const r2 = results.find((row) => row.kind === 'r2')!;
    const names = Object.keys(r2);
    await db.prepare(`INSERT INTO origins (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).bind(...Object.values(r2)).run();
    await h.control({ skip: 31_000 });
    expect((await h.fetch('/old.txt', { method: 'HEAD' })).status).toBe(200);
    await h.admin('origins', { method: 'DELETE' });
  });

  it("doesn't hold up a public file for a few minutes, and never opens a private one", async () => {
    const expires = Math.floor(Date.now() / 1000) + 86_400;
    const { url } = await (await h.admin('links', { method: 'POST', body: { key: 'old.txt', expires } })).json<{ url: string }>();
    await h.fetch('/old.txt', { method: 'HEAD' });
    const took = async (path: string) => {
      const start = Date.now();
      expect((await h.fetch(path, { method: 'HEAD' })).status).toBe(200);
      return Date.now() - start;
    };
    await h.control({ skip: 31_000, delay: 1000 });
    try {
      expect(await took('/old.txt')).toBeLessThan(700);
      expect(await took(new URL(url).pathname)).toBeGreaterThan(900);
      await new Promise((resolve) => setTimeout(resolve, 1300));
      // Too old to use: the visitor waits for the current one.
      await h.control({ skip: 6 * 60_000 });
      expect(await took('/old.txt')).toBeGreaterThan(900);
    } finally {
      await h.control({ delay: 0 });
    }
  });
});

describe('when the database fails', () => {
  it('keeps serving plain files and pages, and nothing that needs a check', async () => {
    await h.admin('pages', { method: 'PUT', body: { page: PAGE, comments: true } });
    await h.admin('limits', { method: 'PUT', body: { key: LIMITED, max: 5 } });
    const expires = Math.floor(Date.now() / 1000) + 86_400;
    const link = async () => new URL((await (await h.admin('links', { method: 'POST', body: { key: 'old.txt', expires } })).json<{ url: string }>()).url).pathname;
    const open = await link();
    expect(await text(open)).toBe('only r2 here');
    expect(await text('/' + PAGE)).toContain('aktar-feedback');

    await h.control({ skip: 31_000, fail: true });
    try {
      expect(await text('/old.txt')).toBe('only r2 here');
      expect((await h.fetch('/old.txt', { method: 'HEAD' })).status).toBe(200);
      const page = await h.fetch('/' + PAGE);
      expect(page.status).toBe(200);
      expect(page.headers.get('cache-control')).toBe('no-store');
      expect(await page.text()).toBe('<html><body>page</body></html>');
      // Not found can't be told from "not in the old list".
      expect((await h.fetch('/none.txt')).status).toBe(500);
      expect((await h.fetch('/' + LIMITED)).status).toBe(500);
      expect((await h.fetch('/' + LIMITED, { method: 'HEAD' })).status).toBe(500);
      expect((await h.fetch('/' + LIMITED, { headers: { range: 'bytes=2-' } })).status).toBe(500);
      expect((await h.fetch(open)).status).toBe(500);
    } finally {
      await h.control({ fail: false });
    }
    expect((await h.fetch('/none.txt')).status).toBe(404);
    expect(await text('/' + LIMITED)).toBe('limited');
  });

  it('answers 500 while it has never read the origin list', async () => {
    const fresh = await start({ controls: true });
    try {
      await fresh.put('old.txt', 'only r2');
      await fresh.control({ fail: true });
      expect((await fresh.fetch('/old.txt')).status).toBe(500);
      await fresh.control({ fail: false });
      expect((await fresh.fetch('/old.txt')).status).toBe(200);
    } finally {
      await fresh.dispose();
    }
  });
});

describe('refused links', () => {
  it('stay refused while the file is read ahead', async () => {
    const expires = Math.floor(Date.now() / 1000) + 86_400;
    const { url, token } = await (await h.admin('links', { method: 'POST', body: { key: 'old.txt', expires } })).json<{ url: string; token: string }>();
    await h.admin('links/revoke', { method: 'POST', body: { token } });
    const revoked = await h.fetch(new URL(url).pathname);
    expect(revoked.status).toBe(410);
    expect(await revoked.text()).not.toContain('only r2');
    await h.put('aktar-limited/used0000000000000000000/a.txt', 'no limit set');
    expect((await h.fetch('/aktar-limited/used0000000000000000000/a.txt')).status).toBe(404);
  });
});
