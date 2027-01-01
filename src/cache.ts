// Public files in Cloudflare's cache, in the data centre that answered, for
// at most a minute: a picture many people open at once isn't read from the
// bucket every time. Views and downloads are counted all the same.
//
// Only whole, public files get in. Never: limited files, private links (both
// are served elsewhere and don't come here), HTML and JSON, encrypted files
// (a "share once" link deletes its file after the first look), files that
// expire, Aktar's own files in dot folders, and anything whose Cache-Control
// says no. Nobody can tell the Worker that a file changed in the bucket, so
// MAX_SECONDS is also how long a deleted or replaced file may stay visible.

import { LIMITED_PREFIX, RESERVED } from './env';

export const MAX_SECONDS = 60;
/**
 * A larger file is read from the bucket every time: while one goes to a slow
 * visitor and to the cache, the part the visitor still has to get waits in
 * the isolate's memory.
 */
export const MAX_BYTES = 8 * 1024 * 1024;

/** When the entry must no longer be used, in ms, whatever the cache makes of max-age. */
const UNTIL = 'x-aktar-until';
/** The file's own Cache-Control, put back before the answer goes out; empty when it had none. */
const OWN = 'x-aktar-cache-control';

/** Encrypted files: `e/` and 22 random characters, in the bucket or below an expiry folder. */
const ENCRYPTED = /(^|\/)e\/[0-9A-Za-z]{22}$/;
const MARKUP = /^(text\/html|application\/xhtml\+xml|application\/json|[^;]*\+json)\s*(;|$)/i;

/**
 * Where `key` is cached, or null when it never is. An address of the
 * Worker's own (nothing else can fill it), made from the key alone: a query
 * or another spelling of the path can't make a second entry.
 */
export function cacheURL(url: URL, key: string): string | null {
  // workers.dev has no cache; local addresses are `wrangler dev`.
  if (url.protocol !== 'https:' || /(^|\.)workers\.dev$|^localhost$|^[\d.]+$|^\[/.test(url.hostname)) return null;
  if (key.startsWith('tmp/') || key.startsWith(LIMITED_PREFIX) || key.includes(`/${LIMITED_PREFIX}`)) return null;
  if (key.split('/').some((part) => part.startsWith('.')) || ENCRYPTED.test(key)) return null;
  if (/\.(x?html?|json)$/i.test(key)) return null;
  return `https://${url.host}/${RESERVED}cache/${key.split('/').map(encodeURIComponent).join('/')}`;
}

/** The cached file, answered for the request's range or ETag, or null. */
export async function fromCache(address: string, request: Request): Promise<Response | null> {
  const headers = new Headers();
  for (const name of ['range', 'if-none-match', 'if-modified-since']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  // What the cache doesn't answer as the bucket does goes to the bucket.
  if (headers.get('range')?.includes(',')) return null;
  for (const name of ['if-range', 'if-match', 'if-unmodified-since']) if (request.headers.has(name)) return null;
  let hit: Response | undefined;
  try {
    hit = await caches.default.match(new Request(address, { headers }));
  } catch {
    return null;
  }
  if (!hit) return null;
  if (![200, 206, 304].includes(hit.status) || !(Number(hit.headers.get(UNTIL)) > Date.now())) {
    await hit.body?.cancel();
    return null;
  }
  const response = new Response(hit.body, hit);
  const own = response.headers.get(OWN);
  if (own) response.headers.set('cache-control', own);
  else response.headers.delete('cache-control');
  for (const name of [UNTIL, OWN, 'cf-cache-status']) response.headers.delete(name);
  return response;
}

/** How long the answer may be cached, in seconds; 0 for not at all. */
export function cacheSeconds(status: number, headers: Headers): number {
  if (status !== 200) return 0;
  const type = headers.get('content-type') ?? '';
  if (MARKUP.test(type) || headers.has('set-cookie') || headers.has('vary') || headers.has('content-encoding')) return 0;
  const length = headers.get('content-length');
  if (length === null || !/^\d+$/.test(length) || Number(length) > MAX_BYTES) return 0;
  const rules = new Map(
    (headers.get('cache-control') ?? '')
      .toLowerCase()
      .split(',')
      .map((part) => part.trim().split('=') as [string, string?])
      .map(([name, value]) => [name.trim(), (value ?? '').trim().replace(/^"|"$/g, '')]),
  );
  if (['no-store', 'no-cache', 'private'].some((name) => rules.has(name))) return 0;
  const age = rules.get('s-maxage') ?? rules.get('max-age');
  if (age !== undefined) return /^\d+$/.test(age) ? Math.min(MAX_SECONDS, Number(age)) : 0;
  const expires = headers.get('expires');
  if (expires !== null) {
    const left = Math.floor((Date.parse(expires) - Date.now()) / 1000);
    return left > 0 ? Math.min(MAX_SECONDS, left) : 0;
  }
  return MAX_SECONDS;
}

/** Keeps a copy for `seconds` from `readAt`, when the bucket was asked. Never fails. */
export async function intoCache(address: string, copy: Response, seconds: number, readAt: number): Promise<void> {
  copy.headers.set(OWN, copy.headers.get('cache-control') ?? '');
  copy.headers.set(UNTIL, String(readAt + seconds * 1000));
  copy.headers.set('cache-control', `public, max-age=${seconds}`);
  try {
    await caches.default.put(address, copy);
  } catch {
    await copy.body?.cancel().catch(() => {});
  }
}

/** Drops the keys from this data centre's cache; others keep theirs for up to MAX_SECONDS. */
export async function dropFromCache(url: URL, keys: string[]): Promise<void> {
  const addresses = keys.map((key) => cacheURL(url, key)).filter((address) => address !== null);
  await Promise.all(addresses.map((address) => caches.default.delete(address).catch(() => false)));
}
