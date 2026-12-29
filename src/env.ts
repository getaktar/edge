export const VERSION = '1.0.1';
export const APP = 'aktar-edge';
/** What this version can do; the apps show only what the deployed Worker lists. */
export const FEATURES = ['stats', 'events', 'notify', 'limits', 'links', 'feedback', 'origins', 'redirects'] as const;

/** Paths under this prefix belong to the Worker, never to the bucket. */
export const RESERVED = '_aktar/';
/** Objects with a download limit live under this prefix and are only served while their limit allows. */
export const LIMITED_PREFIX = 'aktar-limited/';

export interface Env {
  DB: D1Database;
  /** The bucket the Worker was set up for. Absent when every origin is S3 (O4). */
  BUCKET?: R2Bucket;
  /** The edge key: admin bearer token and the root of the link and seal keys. */
  EDGE_KEY: string;
}

export function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

export function error(status: number, message: string): Response {
  return json({ error: message }, status);
}

export function notFound(): Response {
  return new Response('Not found', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export function now(): number {
  return Math.floor(Date.now() / 1000);
}

/** Link unfurlers and crawlers: never a first view, never use up a download. */
const UNFURLER = /bot\b|crawler|spider|slurp|facebookexternalhit|facebookcatalog|embedly|quora link preview|outbrain|pinterest|vkshare|w3c_validator|whatsapp|telegrambot|discordbot|slackbot|slack-imgproxy|twitterbot|linkedinbot|skypeuripreview|redditbot|applebot|bingpreview|google-pagerenderer|googleother|mastodon|iframely|headlesschrome/i;

export function isUnfurler(request: Request): boolean {
  return UNFURLER.test(request.headers.get('user-agent') ?? '');
}

/** Counted as bots in the stats: unfurlers, plus curl, wget and requests without a user agent. */
export function isBot(request: Request): boolean {
  const agent = request.headers.get('user-agent') ?? '';
  return agent === '' || /^(curl|wget)\//i.test(agent) || UNFURLER.test(agent);
}

/** The object key for a request path: percent-decoded, without the leading slash. */
export function keyFromPath(pathname: string): string | null {
  try {
    const key = decodeURIComponent(pathname.replace(/^\/+/, ''));
    if (key === '' || key.includes('\0')) return null;
    return key;
  } catch {
    return null;
  }
}

export async function readJSON<T>(request: Request, maxBytes = 1_000_000): Promise<T | null> {
  const length = Number(request.headers.get('content-length') ?? '0');
  if (length > maxBytes) return null;
  try {
    const text = await request.text();
    if (text.length > maxBytes) return null;
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}
