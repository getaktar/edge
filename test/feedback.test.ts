import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORIGIN, start, type Harness } from './helpers';

const PAGE = '2026/12/x7Kp2.png.html';
const HTML = `<!doctype html><html lang="en"><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src https: http:"><title>x</title></head><body><main>page</main></body></html>`;

let h: Harness;
beforeAll(async () => {
  h = await start();
  await h.put(PAGE, HTML, 'text/html; charset=utf-8');
});
afterAll(() => h.dispose());

function comment(body: Record<string, unknown>, ip = '203.0.113.7') {
  return h.fetch('/_aktar/v1/feedback/comment', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'cf-connecting-ip': ip },
    body: JSON.stringify({ page: PAGE, ...body }),
  });
}

describe('comments and reactions', () => {
  it('are off until the app turns them on', async () => {
    expect((await h.fetch(`/_aktar/v1/feedback?page=${encodeURIComponent(PAGE)}`)).status).toBe(404);
    expect((await comment({ body: 'hi' })).status).toBe(404);
    const page = await (await h.fetch('/' + PAGE)).text();
    expect(page).toBe(HTML);
  });

  it('only take share page keys', async () => {
    expect((await h.admin('pages', { method: 'PUT', body: { page: 'a.png', comments: true } })).status).toBe(400);
  });

  it('adds the widget to the page and widens its script policy', async () => {
    await h.admin('pages', { method: 'PUT', body: { page: PAGE, comments: true, reactions: true } });
    const response = await h.fetch('/' + PAGE);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const page = await response.text();
    expect(page).toContain(`<div id="aktar-feedback" data-page="${PAGE}" data-comments="1" data-reactions="1"></div><script src="/_aktar/v1/feedback.js" defer></script></body>`);
    expect(page).toContain(`script-src 'unsafe-inline' 'self';`);
    expect(page).not.toContain('challenges.cloudflare.com');
    const script = await h.fetch('/_aktar/v1/feedback.js');
    expect(script.headers.get('content-type')).toContain('javascript');
    const source = await script.text();
    expect(source).toContain('aktar-feedback');
    // Valid JavaScript, with strings for every language the apps ship.
    expect(() => new Function(source)).not.toThrow();
    for (const lang of ['en', 'tr', 'de', 'fr', 'es', 'pt-BR', 'it', 'nl', 'pl', 'ru', 'uk', 'id', 'vi', 'ja', 'zh-Hans', 'zh-Hant', 'ko']) {
      expect(source).toContain(`"${lang}":[`);
    }
  });

  it('takes a comment and lists it', async () => {
    const response = await comment({ name: '  Ada   L. ', body: 'Nice\r\nshot' });
    expect(response.status).toBe(201);
    const { comment: saved } = await response.json<{ comment: { id: number; name: string; body: string } }>();
    expect(saved.name).toBe('Ada L.');
    expect(saved.body).toBe('Nice\nshot');
    const feedback = await (await h.fetch(`/_aktar/v1/feedback?page=${encodeURIComponent(PAGE)}`)).json<{ comments: { body: string }[]; turnstileSiteKey: null }>();
    expect(feedback.comments.map((c) => c.body)).toEqual(['Nice\nshot']);
    expect(feedback.turnstileSiteKey).toBeNull();
    await h.settle();
    const events = await (await h.admin('events')).json<{ events: { kind: string; key: string; detail: string }[] }>();
    expect(events.events.find((e) => e.kind === 'comment')).toMatchObject({ key: PAGE, detail: 'Nice\nshot' });
  });

  it('answers with one round trip to the database, and only what is on', async () => {
    const own = await start({ controls: true });
    try {
      await own.admin('pages', { method: 'PUT', body: { page: PAGE, comments: true, reactions: true } });
      const db = await own.db();
      await db.prepare(`INSERT INTO comments (page, name, body, at) VALUES (?, 'a', 'one', 1), (?, 'b', 'two', 2)`).bind(PAGE, PAGE).run();
      await db.prepare(`INSERT INTO reactions (page, emoji, count) VALUES (?, '🎉', 3)`).bind(PAGE).run();
      const get = async () => (await own.fetch(`/_aktar/v1/feedback?page=${encodeURIComponent(PAGE)}`)).json<{ comments: { body: string }[] | null; reactions: Record<string, number> | null }>();
      const before = await own.control({ skip: 31_000 });
      const all = await get();
      expect((await own.control({})) - before).toBe(1);
      expect(all.comments!.map((c) => c.body)).toEqual(['one', 'two']);
      expect(all.reactions).toEqual({ '🎉': 3 });
      await own.admin('pages', { method: 'PUT', body: { page: PAGE, comments: false, reactions: true } });
      expect(await get()).toMatchObject({ comments: null, reactions: { '🎉': 3 } });
    } finally {
      await own.dispose();
    }
  });

  it('drops what bots put in the hidden field, refuses empty and long comments and other origins', async () => {
    expect((await comment({ body: 'spam', website: 'http://spam' })).status).toBe(200);
    expect((await comment({ body: '   ' })).status).toBe(400);
    expect((await comment({ body: 'x'.repeat(1001) })).status).toBe(400);
    const foreign = await h.fetch('/_aktar/v1/feedback/comment', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ page: PAGE, body: 'hi' }),
    });
    expect(foreign.status).toBe(403);
  });

  it('limits comments per visitor', async () => {
    const ip = '198.51.100.9';
    for (let i = 0; i < 5; i++) expect((await comment({ body: `c${i}` }, ip)).status).toBe(201);
    expect((await comment({ body: 'one more' }, ip)).status).toBe(429);
    expect((await comment({ body: 'someone else' }, '198.51.100.10')).status).toBe(201);
  });

  it('checks Turnstile when it is set up', async () => {
    await h.admin('config', { method: 'PUT', body: { turnstileSiteKey: '0x4AAAAAAAtestsitekey', turnstileSecret: '0x4AAAAAAAtestsecret' } });
    const status = await (await h.admin('status')).json<{ config: { turnstileSiteKey: string; hasTurnstileSecret: boolean } }>();
    expect(status.config).toMatchObject({ turnstileSiteKey: '0x4AAAAAAAtestsitekey', hasTurnstileSecret: true });
    expect(JSON.stringify(status)).not.toContain('testsecret');

    h.replies.set('https://challenges.cloudflare.com/turnstile/v0/siteverify', () => Response.json({ success: false }));
    expect((await comment({ body: 'no token' }, '192.0.2.1')).status).toBe(403);
    h.replies.set('https://challenges.cloudflare.com/turnstile/v0/siteverify', () => Response.json({ success: true }));
    expect((await comment({ body: 'with token', turnstile: 'XXXX.DUMMY.TOKEN' }, '192.0.2.1')).status).toBe(201);
    const verify = h.outbound.filter((o) => o.url.includes('siteverify')).pop()!;
    expect(verify.body).toContain('0x4AAAAAAAtestsecret');
    expect(verify.body).toContain('XXXX.DUMMY.TOKEN');

    const page = await (await h.fetch('/' + PAGE)).text();
    expect(page).toContain(`script-src 'unsafe-inline' 'self' https://challenges.cloudflare.com;`);
    const feedback = await (await h.fetch(`/_aktar/v1/feedback?page=${encodeURIComponent(PAGE)}`)).json<{ turnstileSiteKey: string }>();
    expect(feedback.turnstileSiteKey).toBe('0x4AAAAAAAtestsitekey');
  });

  it('counts one reaction per visitor and emoji', async () => {
    const react = (emoji: string, ip: string) =>
      h.fetch('/_aktar/v1/feedback/reaction', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, 'cf-connecting-ip': ip },
        body: JSON.stringify({ page: PAGE, emoji }),
      });
    await react('👍', '203.0.113.1');
    await react('👍', '203.0.113.1');
    const last = await (await react('👍', '203.0.113.2')).json<{ reactions: Record<string, number> }>();
    expect(last.reactions['👍']).toBe(2);
    expect((await react('💩', '203.0.113.1')).status).toBe(400);
  });

  it('lets the owner list and delete comments, and turn them off', async () => {
    const list = await (await h.admin(`comments?page=${encodeURIComponent(PAGE)}`)).json<{ comments: { id: number; body: string }[] }>();
    const first = list.comments[0];
    expect(first.body).toBe('Nice\nshot');
    await h.admin(`comments?id=${first.id}`, { method: 'DELETE' });
    const after = await (await h.admin(`comments?page=${encodeURIComponent(PAGE)}`)).json<{ comments: { id: number }[] }>();
    expect(after.comments.find((c) => c.id === first.id)).toBeUndefined();
    await h.admin('pages', { method: 'PUT', body: { page: PAGE, comments: false, reactions: false } });
    expect(await (await h.fetch('/' + PAGE)).text()).toBe(HTML);
    const settings = await (await h.admin(`pages?page=${encodeURIComponent(PAGE)}`)).json<{ comments: boolean; reactionCounts: Record<string, number> }>();
    expect(settings.comments).toBe(false);
    expect(settings.reactionCounts['👍']).toBe(2);
  });
});
