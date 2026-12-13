import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { start, type Harness } from './helpers';

let h: Harness;
beforeAll(async () => {
  h = await start();
  await h.put('a/photo.png', new Uint8Array(2000), 'image/png');
  await h.put('a/photo.png.html', '<!doctype html><html><head></head><body>page</body></html>', 'text/html; charset=utf-8');
  await h.put('a/other.zip', new Uint8Array(10), 'application/zip');
});
afterAll(() => h.dispose());

type Stats = Record<string, { views: number; downloads: number; bots: number; firstAt: number | null; lastAt: number | null }>;

async function stats(keys: string[]): Promise<Stats> {
  const response = await h.admin('stats', { method: 'POST', body: { keys } });
  expect(response.status).toBe(200);
  return (await response.json<{ stats: Stats }>()).stats;
}

async function events(since = 0) {
  const response = await h.admin(`events?since=${since}`);
  return response.json<{ events: { id: number; kind: string; key: string; country: string | null }[]; last: number }>();
}

describe('counting', () => {
  it('counts a share page as a view and the file as a download', async () => {
    await (await h.fetch('/a/photo.png.html')).text();
    await (await h.fetch('/a/photo.png')).arrayBuffer();
    await h.settle();
    const s = await stats(['a/photo.png.html', 'a/photo.png', 'missing']);
    expect(s['a/photo.png.html'].views).toBe(1);
    expect(s['a/photo.png.html'].downloads).toBe(0);
    expect(s['a/photo.png'].downloads).toBe(1);
    expect(s['a/photo.png'].firstAt).toBeGreaterThan(1_700_000_000);
    expect(s.missing).toBeUndefined();
  });

  it('counts unfurlers and scripts as bots, never as a first view', async () => {
    await (await h.fetch('/a/other.zip', { headers: { 'user-agent': 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)' } })).arrayBuffer();
    await (await h.fetch('/a/other.zip', { headers: { 'user-agent': 'curl/8.7.1' } })).arrayBuffer();
    await h.settle();
    const s = await stats(['a/other.zip']);
    expect(s['a/other.zip'].bots).toBe(2);
    expect(s['a/other.zip'].downloads).toBe(0);
    expect(s['a/other.zip'].firstAt).toBeNull();
    const { events: list } = await events();
    expect(list.filter((e) => e.key === 'a/other.zip')).toHaveLength(0);
  });

  it('does not count HEAD or ranges further into the file', async () => {
    await (await h.fetch('/a/photo.png', { method: 'HEAD' })).text();
    await (await h.fetch('/a/photo.png', { headers: { range: 'bytes=1000-1999' } })).arrayBuffer();
    await (await h.fetch('/a/photo.png', { headers: { range: 'bytes=0-99' } })).arrayBuffer();
    await h.settle();
    expect((await stats(['a/photo.png']))['a/photo.png'].downloads).toBe(2);
  });

  it('makes one first_view event per key', async () => {
    await (await h.fetch('/a/other.zip')).arrayBuffer();
    await (await h.fetch('/a/other.zip')).arrayBuffer();
    await h.settle();
    const { events: list, last } = await events();
    const firsts = list.filter((e) => e.kind === 'first_view');
    expect(firsts.map((e) => e.key).sort()).toEqual(['a/other.zip', 'a/photo.png', 'a/photo.png.html']);
    expect(last).toBe(list[list.length - 1].id);
    const after = await events(last);
    expect(after.events).toHaveLength(0);
    expect(after.last).toBe(last);
  });

  it('adds imported counts without events', async () => {
    const response = await h.admin('stats/import', { method: 'POST', body: { items: [{ key: 'old/x.png', views: 42 }, { key: 'a/other.zip', downloads: 3 }] } });
    expect((await response.json<{ imported: number }>()).imported).toBe(2);
    const s = await stats(['old/x.png', 'a/other.zip']);
    expect(s['old/x.png'].views).toBe(42);
    expect(s['old/x.png'].firstAt).toBeNull();
    expect(s['a/other.zip'].downloads).toBe(5);
  });
});

describe('notifications', () => {
  it('rejects a notify URL that is not https', async () => {
    const response = await h.admin('config', { method: 'PUT', body: { notifyUrl: 'http://example.com/hook' } });
    expect(response.status).toBe(400);
  });

  it('posts first views to ntfy as plain text', async () => {
    const response = await h.admin('config', { method: 'PUT', body: { notifyUrl: 'https://ntfy.sh/aktar-test', notifyFormat: 'ntfy' } });
    expect(response.status).toBe(200);
    expect((await response.json<{ notifyFormat: string }>()).notifyFormat).toBe('ntfy');
    await h.put('b/new.pdf', 'pdf', 'application/pdf');
    await (await h.fetch('/b/new.pdf')).text();
    await h.settle();
    const sent = h.outbound.find((o) => o.url === 'https://ntfy.sh/aktar-test');
    expect(sent).toBeTruthy();
    expect(sent!.body).toBe('new.pdf');
    expect(sent!.headers.title).toBe('First view');
  });

  it('posts JSON to a webhook', async () => {
    await h.admin('config', { method: 'PUT', body: { notifyUrl: 'https://hooks.example.com/aktar', notifyFormat: 'json' } });
    await h.put('b/second.pdf', 'pdf', 'application/pdf');
    await (await h.fetch('/b/second.pdf')).text();
    await h.settle();
    const sent = h.outbound.find((o) => o.url === 'https://hooks.example.com/aktar');
    expect(sent).toBeTruthy();
    const body = JSON.parse(sent!.body);
    expect(body).toMatchObject({ app: 'aktar-edge', kind: 'first_view', key: 'b/second.pdf', name: 'second.pdf', title: 'First view' });
    await h.admin('config', { method: 'PUT', body: { notifyUrl: null } });
  });
});
