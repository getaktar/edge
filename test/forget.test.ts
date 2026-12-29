import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { start, type Harness } from './helpers';

let h: Harness;
beforeAll(async () => {
  h = await start();
});
afterAll(() => h.dispose());

const FILE = '2026/12/gone.png';
const PAGE = '2026/12/gone.png.html';
const LIMITED = 'aktar-limited/Q2xd8LmP0aZk3VbN7rT1yW/gone.png';
const KEPT = '2026/12/kept.png';

async function count(table: string, column: string, key: string): Promise<number> {
  const row = await (await h.db()).prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).bind(key).first<{ n: number }>();
  return row?.n ?? 0;
}

describe('forget', () => {
  it('drops everything the Worker keeps about the keys and nothing else', async () => {
    // The Worker makes its tables on the first request.
    expect((await h.admin('status')).status).toBe(200);
    const db = await h.db();
    for (const key of [FILE, PAGE, LIMITED, KEPT]) {
      await db.prepare(`INSERT INTO stats (key, views, downloads, bots, first_at, last_at) VALUES (?, 1, 1, 0, 1, 1)`).bind(key).run();
      await db.prepare(`INSERT INTO events (kind, key, at, country, detail) VALUES ('first_view', ?, 1, NULL, NULL)`).bind(key).run();
    }
    await db.prepare(`INSERT INTO limits (key, max, used, delete_file, created_at, done_at) VALUES (?, 2, 0, 1, 1, NULL)`).bind(LIMITED).run();
    for (const page of [PAGE, KEPT + '.html']) {
      await db.prepare(`INSERT INTO pages (page, comments, reactions) VALUES (?, 1, 1)`).bind(page).run();
      await db.prepare(`INSERT INTO comments (page, name, body, at) VALUES (?, 'A', 'hi', 1)`).bind(page).run();
      await db.prepare(`INSERT INTO reactions (page, emoji, count) VALUES (?, 'x', 3)`).bind(page).run();
    }

    const answer = await h.admin('forget', { method: 'POST', body: { keys: [FILE, PAGE, LIMITED, FILE] } });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ ok: true });

    for (const key of [FILE, PAGE, LIMITED]) {
      expect(await count('stats', 'key', key)).toBe(0);
      expect(await count('events', 'key', key)).toBe(0);
    }
    expect(await count('limits', 'key', LIMITED)).toBe(0);
    for (const table of ['pages', 'comments', 'reactions']) expect(await count(table, 'page', PAGE)).toBe(0);

    expect(await count('stats', 'key', KEPT)).toBe(1);
    expect(await count('events', 'key', KEPT)).toBe(1);
    for (const table of ['pages', 'comments', 'reactions']) expect(await count(table, 'page', KEPT + '.html')).toBe(1);
  });

  it('drops 100 keys in one request', async () => {
    const db = await h.db();
    const keys = Array.from({ length: 100 }, (_, i) => `many/${i}.png`);
    await db.batch(keys.map((key) => db.prepare(`INSERT INTO events (kind, key, at) VALUES ('first_view', ?, 1)`).bind(key)));
    await db.batch(keys.map((key) => db.prepare(`INSERT INTO stats (key, views) VALUES (?, 1)`).bind(key)));
    expect((await h.admin('forget', { method: 'POST', body: { keys } })).status).toBe(200);
    for (const table of ['events', 'stats']) {
      const left = await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE key LIKE 'many/%'`).first<{ n: number }>();
      expect(left?.n).toBe(0);
    }
    expect(await count('stats', 'key', KEPT)).toBe(1);
  });

  it('takes up to 100 keys and needs the edge key', async () => {
    expect((await h.admin('forget', { method: 'POST', body: { keys: [] } })).status).toBe(200);
    expect((await h.admin('forget', { method: 'POST', body: {} })).status).toBe(400);
    expect((await h.admin('forget', { method: 'POST', body: { keys: [''] } })).status).toBe(400);
    expect((await h.admin('forget', { method: 'POST', body: { keys: [1] } })).status).toBe(400);
    const many = Array.from({ length: 101 }, (_, i) => `k${i}`);
    expect((await h.admin('forget', { method: 'POST', body: { keys: many } })).status).toBe(400);
    expect((await h.admin('forget', { method: 'POST', body: { keys: [FILE] }, key: 'wrong' })).status).toBe(401);
  });
});
