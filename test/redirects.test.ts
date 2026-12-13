import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { start, type Harness } from './helpers';

let h: Harness;
beforeAll(async () => {
  h = await start();
  await h.put('u/kept.png', 'still here', 'image/png');
});
afterAll(() => h.dispose());

describe('redirects for links from another service', () => {
  it('validates entries', async () => {
    expect((await h.admin('redirects', { method: 'PUT', body: { items: [{ path: '/u/a.png', target: 'javascript:alert(1)' }] } })).status).toBe(400);
    expect((await h.admin('redirects', { method: 'PUT', body: { items: [{ path: '/', target: '/x' }] } })).status).toBe(400);
    expect((await h.admin('redirects', { method: 'PUT', body: { items: [{ path: '/a', target: '//evil.example/x' }] } })).status).toBe(400);
  });

  it('redirects a missing path, host specific entries first', async () => {
    const saved = await h.admin('redirects', {
      method: 'PUT',
      body: {
        items: [
          { path: '/u/abc.png', target: '/2026/12/abc.png', source: 'zipline' },
          { path: 'https://old.example.com/go/xyz?ref=1', target: 'https://files.example.com/2026/12/xyz.pdf', source: 'zipline' },
          { host: 'files.example.com', path: '/u/abc.png', target: 'https://files.example.com/host-specific.png', source: 'zipline' },
          { path: '/u/kept.png', target: '/never-used.png', source: 'zipline' },
        ],
      },
    });
    expect((await saved.json<{ saved: number }>()).saved).toBe(4);

    const specific = await h.fetch('/u/abc.png', { redirect: 'manual' });
    expect(specific.status).toBe(301);
    expect(specific.headers.get('location')).toBe('https://files.example.com/host-specific.png');

    const any = await h.fetch('/go/xyz?ref=2', { redirect: 'manual' });
    expect(any.headers.get('location')).toBe('https://files.example.com/2026/12/xyz.pdf');

    // An object that exists is served; the map is only for missing keys.
    expect(await (await h.fetch('/u/kept.png')).text()).toBe('still here');
  });

  it('turns a relative target into a link on this host', async () => {
    await h.admin(`redirects?host=files.example.com&path=${encodeURIComponent('/u/abc.png')}`, { method: 'DELETE' });
    const response = await h.fetch('/u/abc.png', { redirect: 'manual' });
    expect(response.headers.get('location')).toBe('https://files.example.com/2026/12/abc.png');
  });

  it('lists and deletes by source', async () => {
    const list = await (await h.admin('redirects')).json<{ redirects: { path: string }[] }>();
    expect(list.redirects.map((r) => r.path)).toEqual(['/go/xyz', '/u/abc.png', '/u/kept.png']);
    await h.admin('redirects?source=zipline', { method: 'DELETE' });
    expect((await (await h.admin('redirects')).json<{ redirects: unknown[] }>()).redirects).toHaveLength(0);
    expect((await h.fetch('/u/abc.png', { redirect: 'manual' })).status).toBe(404);
  });
});
