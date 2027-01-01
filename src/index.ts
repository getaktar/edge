// Aktar Edge: an optional Worker in the user's own Cloudflare account, in
// front of the bucket Aktar uploads to. It serves the bucket's files as they
// are and adds what a static bucket can't do: view and download counts,
// download limits, long private links, comments on share pages, reading from
// a new bucket while keeping old links, and redirects for links from another
// service. Spec: docs/aktar-edge.md in the Mac app's repository.

import { admin } from './admin';
import { cacheSeconds, cacheURL, fromCache, intoCache } from './cache';
import { verifyLink } from './crypto';
import type { Env } from './env';
import { APP, FEATURES, RESERVED, VERSION, error, isBot, isUnfurler, json, keyFromPath, notFound } from './env';
import { getFeedback, inject, pageSettings, postComment, postReaction, widgetScript } from './feedback';
import { readConfig } from './config';
import { getLimit, isLimitedKey, isNestedLimitedKey, takeDownload } from './limits';
import { deleteObject, fetchObject, type Fetched } from './origins';
import { findRedirect } from './redirects';
import { SCHEMA, ensureSchema } from './schema';
import { addEvent, classify, count } from './stats';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    try {
      return await handle(request, env, ctx, url);
    } catch (cause) {
      console.error('aktar-edge', cause);
      return error(500, 'Aktar Edge failed to answer.');
    }
  },
} satisfies ExportedHandler<Env>;

function country(request: Request): string | null {
  return ((request as { cf?: { country?: string } }).cf?.country as string | undefined) ?? null;
}

async function handle(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const path = url.pathname;

  if (path === `/${RESERVED}v1/info`) {
    return json({ app: APP, version: VERSION, schema: SCHEMA, features: FEATURES }, 200, { 'access-control-allow-origin': '*' });
  }

  if (path.startsWith(`/${RESERVED}`)) {
    const rest = path.slice(RESERVED.length + 1);
    if (rest.startsWith('s/') && (request.method === 'GET' || request.method === 'HEAD')) return signedLink(request, env, ctx, url, rest.slice(2));
    await ensureSchema(env);
    if (rest.startsWith('v1/admin/')) return admin(env, request, url, rest.slice('v1/admin/'.length).replace(/\/$/, ''));
    if (rest === 'v1/feedback' && request.method === 'GET') return getFeedback(env, url);
    if (rest === 'v1/feedback/comment' && request.method === 'POST') return postComment(env, request, url, ctx);
    if (rest === 'v1/feedback/reaction' && request.method === 'POST') return postReaction(env, request, url);
    if (rest === 'v1/feedback.js' && request.method === 'GET') return widgetScript();
    return notFound();
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  const key = keyFromPath(path);
  if (!key || isNestedLimitedKey(key)) return notFound();
  if (isLimitedKey(key)) return limited(request, env, ctx, key);

  const ready = ensureSchema(env);
  const counted = (status: number) => {
    const hit = classify(key, request, isBot(request));
    if (hit && status < 300) ctx.waitUntil(ready.then(() => count(env, key, hit, country(request))).catch(() => {}));
  };
  const cached = request.method === 'GET' ? cacheURL(url, key) : null;
  if (cached) {
    // Handled here too: a hit doesn't wait for the database.
    ready.catch(() => {});
    const hit = await fromCache(cached, request);
    if (hit) {
      counted(hit.status);
      return hit;
    }
  }
  const readAt = Date.now();
  // The page's settings are read next to the page itself. When the database
  // fails the page still goes out, without comments.
  const feedback =
    key.endsWith('.html') && request.method === 'GET'
      ? ready.then(() => Promise.all([pageSettings(env, key), readConfig(env)])).catch(() => 'failed' as const)
      : null;
  const fetched = await fetchObject(env, key, request, request.method as 'GET' | 'HEAD', { ready, lastKnown: ctx });
  if (!fetched) {
    const target = await findRedirect(env, url.hostname, path);
    if (target) return Response.redirect(target.startsWith('/') ? url.origin + target : target, 301);
    return notFound();
  }
  counted(fetched.status);

  let response = toResponse(fetched, request.method);
  const seconds = cached ? cacheSeconds(fetched.status, response.headers) : 0;
  if (cached && seconds > 0) ctx.waitUntil(intoCache(cached, response.clone(), seconds, readAt));
  if (feedback && fetched.status === 200 && (fetched.headers.get('content-type') ?? '').startsWith('text/html')) {
    const answer = await feedback;
    if (answer === 'failed') {
      response.headers.set('cache-control', 'no-store');
      return response;
    }
    const [settings, config] = answer;
    if (settings) {
      response = inject(response, key, settings, settings.comments === 1 && config.hasTurnstileSecret && !!config.turnstileSiteKey);
      response.headers.set('cache-control', 'no-store');
      response.headers.delete('content-length');
      response.headers.delete('etag');
    }
  }
  return response;
}

function toResponse(fetched: Fetched, method: string, extra: Record<string, string> = {}): Response {
  const headers = new Headers(fetched.headers);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return new Response(method === 'HEAD' || fetched.status === 304 ? null : fetched.body, { status: fetched.status, headers });
}

const PRIVATE_HEADERS = { 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer' };

/** A file with a download limit (E2). */
async function limited(request: Request, env: Env, ctx: ExecutionContext, key: string): Promise<Response> {
  const ready = ensureSchema(env);
  const allowed = ready.then(() => getLimit(env, key)).then((row) => !!row && row.used < row.max);
  const range = request.headers.get('range');
  const continuing = !!range && !/^bytes=0-/.test(range.trim());
  // HEAD, unfurlers (a chat app making a preview card) and the rest of a
  // file already started don't use up a download.
  if (request.method === 'HEAD' || continuing) {
    const fetched = await fetchObject(env, key, request, request.method as 'GET' | 'HEAD', { ready, allowed });
    return fetched ? toResponse(fetched, request.method, PRIVATE_HEADERS) : notFound();
  }
  if (isUnfurler(request)) {
    if (!(await allowed)) return notFound();
    return new Response('This link has a download limit, so it has no preview.', {
      status: 403,
      headers: { 'content-type': 'text/plain; charset=utf-8', ...PRIVATE_HEADERS },
    });
  }
  const fetched = await fetchObject(env, key, request, 'GET', { ready, allowed });
  if (!fetched || fetched.status >= 300) {
    await fetched?.body?.cancel();
    return notFound();
  }
  const taken = await takeDownload(env, key);
  if (!taken) {
    await fetched.body?.cancel();
    return notFound();
  }
  ctx.waitUntil(count(env, key, 'download', country(request)).catch(() => {}));
  const last = taken.used >= taken.max;
  if (!last || !fetched.body) {
    if (last) ctx.waitUntil(finish(env, key, taken.delete_file === 1, country(request)));
    return toResponse(fetched, 'GET', PRIVATE_HEADERS);
  }
  // The last allowed download: delete the file once it has gone out.
  const { readable, writable } = passThrough(fetched.headers);
  ctx.waitUntil(
    fetched.body
      .pipeTo(writable)
      .catch(() => {})
      .then(() => finish(env, key, taken.delete_file === 1, country(request))),
  );
  return toResponse({ ...fetched, body: readable }, 'GET', PRIVATE_HEADERS);
}

/**
 * The runtime's own pass-through streams: they copy outside JavaScript, and
 * the one with a length keeps Content-Length, so the visitor's browser shows
 * progress and notices a cut download.
 */
function passThrough(headers: Headers): IdentityTransformStream {
  const length = headers.get('content-length');
  // An encoded body may be decoded on the way, so its length wouldn't match.
  if (length === null || !/^\d+$/.test(length) || headers.has('content-encoding')) return new IdentityTransformStream();
  return new FixedLengthStream(Number(length));
}

async function finish(env: Env, key: string, deleteFile: boolean, where: string | null): Promise<void> {
  try {
    if (deleteFile) await deleteObject(env, key);
    await addEvent(env, 'limit_reached', key, where, deleteFile ? 'deleted' : null);
  } catch (cause) {
    console.error('aktar-edge finish', cause);
  }
}

/** A long private link (E3): /_aktar/s/<token>[/<name>]. */
async function signedLink(request: Request, env: Env, ctx: ExecutionContext, url: URL, rest: string): Promise<Response> {
  const token = rest.split('/')[0];
  const check = await verifyLink(env.EDGE_KEY, token, Math.floor(Date.now() / 1000));
  if (!check.ok) {
    return new Response(check.reason === 'expired' ? 'This link has expired.' : 'Not found', {
      status: check.reason === 'expired' ? 410 : 404,
      headers: { 'content-type': 'text/plain; charset=utf-8', ...PRIVATE_HEADERS },
    });
  }
  const ready = ensureSchema(env);
  const revoked = ready.then(() => env.DB.prepare(`SELECT 1 AS r FROM revoked WHERE sig = ?`).bind(check.sig).first());
  const closed = () => new Response('This link was closed by its owner.', { status: 410, headers: { 'content-type': 'text/plain; charset=utf-8', ...PRIVATE_HEADERS } });
  const key = check.payload.k;
  if (isLimitedKey(key) || isNestedLimitedKey(key)) return (await revoked) ? closed() : notFound();
  const fetched = await fetchObject(env, key, request, request.method as 'GET' | 'HEAD', { ready, allowed: revoked.then((row) => !row) });
  if (await revoked) return closed();
  if (!fetched) return notFound();
  const hit = classify(key, request, isBot(request));
  if (hit && fetched.status < 300) ctx.waitUntil(count(env, key, hit, country(request)).catch(() => {}));
  const extra: Record<string, string> = { ...PRIVATE_HEADERS };
  if (url.searchParams.get('download') === '1') {
    const name = key.split('/').pop() || 'download';
    extra['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
  }
  return toResponse(fetched, request.method, extra);
}
