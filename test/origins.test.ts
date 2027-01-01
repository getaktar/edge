import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { start, type Harness } from './helpers';

// A stand-in for an S3 service on this machine: path-style GETs of the
// objects below, 404 for the rest. It checks a SigV4 header is sent.
const objects = new Map<string, string>([['/newbucket/2026/12/moved.png', 'from s3'], ['/newbucket/both.txt', 's3 copy']]);
let server: Server;
let endpoint = '';
const seen: { method: string; url: string; auth: string }[] = [];

let h: Harness;
beforeAll(async () => {
  server = createServer((request, response) => {
    seen.push({ method: request.method!, url: request.url!, auth: String(request.headers.authorization ?? '') });
    const body = objects.get(decodeURIComponent(request.url!.split('?')[0]));
    if (!String(request.headers.authorization ?? '').startsWith('AWS4-HMAC-SHA256')) {
      response.writeHead(403).end();
      return;
    }
    if (request.method === 'DELETE') {
      objects.delete(decodeURIComponent(request.url!));
      response.writeHead(204).end();
      return;
    }
    if (!body) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'image/png', etag: '"abc"', 'content-length': String(body.length) });
    response.end(request.method === 'HEAD' ? undefined : body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  h = await start();
  await h.put('old.png', 'from r2', 'image/png');
  await h.put('both.txt', 'r2 copy', 'text/plain');
});
afterAll(async () => {
  await h.dispose();
  server.close();
});

const s3 = () => ({ id: 'b2', kind: 's3', endpoint, bucket: 'newbucket', region: 'us-west-004', pathStyle: true, accessKeyId: 'KEYID', secretAccessKey: 'SECRETVALUE' });

/** Past the cache, which knows files by key alone and may keep one from the list before for a minute. */
const uncached = { headers: { 'if-unmodified-since': new Date(Date.now() + 86_400_000).toUTCString() } };

describe('origins', () => {
  it('reads the R2 binding alone by default', async () => {
    const list = await (await h.admin('origins')).json<{ origins: unknown[]; r2: boolean }>();
    expect(list).toEqual({ origins: [], r2: true });
    expect(await (await h.fetch('/old.png')).text()).toBe('from r2');
  });

  it('validates the list', async () => {
    expect((await h.admin('origins', { method: 'PUT', body: { origins: [] } })).status).toBe(400);
    expect((await h.admin('origins', { method: 'PUT', body: { origins: [{ kind: 's3', endpoint: 'http://example.com', bucket: 'x', accessKeyId: 'k', secretAccessKey: 's' }] } })).status).toBe(400);
    expect((await h.admin('origins', { method: 'PUT', body: { origins: [{ ...s3(), secretAccessKey: undefined }] } })).status).toBe(400);
  });

  it('tries the new bucket first and falls back to R2', async () => {
    const put = await h.admin('origins', { method: 'PUT', body: { origins: [s3(), { kind: 'r2' }] } });
    expect(put.status).toBe(200);
    const listed = await put.json<{ origins: Record<string, unknown>[] }>();
    expect(listed.origins[0]).toMatchObject({ id: 'b2', kind: 's3', bucket: 'newbucket', accessKeyId: 'KEYID', hasSecret: true, pathStyle: true });
    expect(JSON.stringify(listed)).not.toContain('SECRETVALUE');
    expect(listed.origins[1]).toEqual({ id: 'r2', kind: 'r2' });

    expect(await (await h.fetch('/2026/12/moved.png')).text()).toBe('from s3');
    expect(await (await h.fetch('/both.txt')).text()).toBe('s3 copy');
    expect(await (await h.fetch('/old.png')).text()).toBe('from r2');
    expect((await h.fetch('/none.png')).status).toBe(404);
    expect(seen.some((s) => s.auth.includes('Credential=KEYID/'))).toBe(true);
  });

  it('keeps a stored secret when it is left out', async () => {
    const put = await h.admin('origins', { method: 'PUT', body: { origins: [{ kind: 'r2' }, { ...s3(), secretAccessKey: undefined }] } });
    expect(put.status).toBe(200);
    expect(await (await h.fetch('/both.txt', uncached)).text()).toBe('r2 copy');
    expect(await (await h.fetch('/2026/12/moved.png', uncached)).text()).toBe('from s3');
  });

  it('works without an R2 binding', async () => {
    const bare = await start({ r2: false });
    try {
      expect((await bare.admin('origins', { method: 'PUT', body: { origins: [{ kind: 'r2' }] } })).status).toBe(400);
      expect((await bare.fetch('/2026/12/moved.png')).status).toBe(404);
      await bare.admin('origins', { method: 'PUT', body: { origins: [s3()] } });
      expect(await (await bare.fetch('/2026/12/moved.png')).text()).toBe('from s3');
    } finally {
      await bare.dispose();
    }
  });

  it('can go back to R2 alone', async () => {
    await h.admin('origins', { method: 'DELETE' });
    expect((await h.fetch('/2026/12/moved.png', uncached)).status).toBe(404);
  });
});
