// Where objects are read from (O4). Without rows in `origins` the Worker
// reads the R2 binding only, which is what a fresh install does. During and
// after a move to another service the list is [new, old]: each request tries
// them in order and the first that has the object answers, so links on the
// Worker's domain keep working while files are copied and after.

import { AwsClient } from 'aws4fetch';
import { seal, unseal } from './crypto';
import type { Env } from './env';

export interface OriginRow {
  id: string;
  position: number;
  kind: 'r2' | 's3';
  endpoint: string | null;
  bucket: string | null;
  region: string | null;
  path_style: number;
  access_key_id: string | null;
  secret_sealed: string | null;
}

export interface OriginInput {
  id?: string;
  kind: 'r2' | 's3';
  endpoint?: string;
  bucket?: string;
  region?: string;
  pathStyle?: boolean;
  accessKeyId?: string;
  /** Write only. Leave out to keep the one already stored for this id. */
  secretAccessKey?: string;
}

/** What the admin API shows: never the secret. */
export function describe(row: OriginRow) {
  return row.kind === 'r2'
    ? { id: row.id, kind: 'r2' as const }
    : {
        id: row.id,
        kind: 's3' as const,
        endpoint: row.endpoint,
        bucket: row.bucket,
        region: row.region,
        pathStyle: row.path_style === 1,
        accessKeyId: row.access_key_id,
        hasSecret: !!row.secret_sealed,
      };
}

let cache: { at: number; rows: OriginRow[] } | null = null;

const FRESH_MS = 30_000;
/** How old a list may be and still place a public file while a newer one is read. */
const USABLE_MS = 5 * 60_000;
/** A list being read already isn't asked for again by every request meanwhile. */
const RETRY_MS = 5_000;
let refreshedAt = 0;

export function clearOriginCache(): void {
  cache = null;
}

/** Fills the cache with rows already read. */
export function primeOrigins(rows: OriginRow[]): OriginRow[] {
  cache = { at: Date.now(), rows };
  return rows;
}

export async function listOrigins(env: Env): Promise<OriginRow[]> {
  if (cache && Date.now() - cache.at < FRESH_MS) return cache.rows;
  return readOrigins(env);
}

async function readOrigins(env: Env): Promise<OriginRow[]> {
  const { results } = await env.DB.prepare(`SELECT * FROM origins ORDER BY position`).all<OriginRow>();
  return primeOrigins(results ?? []);
}

/** The origins to try for a read: the stored list, or the R2 binding alone. */
export async function activeOrigins(env: Env): Promise<OriginRow[]> {
  return withDefault(env, await listOrigins(env));
}

function withDefault(env: Env, rows: OriginRow[]): OriginRow[] {
  if (rows.length > 0) return rows;
  return env.BUCKET ? [{ id: 'r2', position: 0, kind: 'r2', endpoint: null, bucket: null, region: null, path_style: 0, access_key_id: null, secret_sealed: null }] : [];
}

// https only; plain http just for a server on this machine (wrangler dev, tests).
const ENDPOINT = /^(https:\/\/[^/\s]+|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?)\/?$/;

export function validateOrigins(input: unknown): string | null {
  if (!Array.isArray(input) || input.length === 0 || input.length > 4) return 'origins must be a list of 1 to 4 entries';
  const ids = new Set<string>();
  for (const item of input as OriginInput[]) {
    if (!item || (item.kind !== 'r2' && item.kind !== 's3')) return 'kind must be r2 or s3';
    const id = item.id ?? item.kind;
    if (!/^[a-z0-9-]{1,40}$/.test(id)) return 'id must be 1 to 40 lowercase letters, digits or hyphens';
    if (ids.has(id)) return 'ids must be unique';
    ids.add(id);
    if (item.kind === 's3') {
      if (typeof item.endpoint !== 'string' || !ENDPOINT.test(item.endpoint)) return 'endpoint must be an https origin';
      if (typeof item.bucket !== 'string' || item.bucket.length === 0) return 'bucket is required';
      if (typeof item.accessKeyId !== 'string' || item.accessKeyId.length === 0) return 'accessKeyId is required';
    }
  }
  return null;
}

/** Replaces the list. Secrets left out are kept from the stored row with the same id. */
export async function replaceOrigins(env: Env, input: OriginInput[]): Promise<string | null> {
  const existing = new Map((await listOrigins(env)).map((row) => [row.id, row]));
  const statements: D1PreparedStatement[] = [env.DB.prepare(`DELETE FROM origins`)];
  for (const [position, item] of input.entries()) {
    const id = item.id ?? item.kind;
    if (item.kind === 'r2') {
      if (!env.BUCKET) return 'This Worker has no R2 bucket binding';
      statements.push(env.DB.prepare(`INSERT INTO origins (id, position, kind) VALUES (?, ?, 'r2')`).bind(id, position));
      continue;
    }
    let sealed: string | null = null;
    if (typeof item.secretAccessKey === 'string' && item.secretAccessKey.length > 0) {
      sealed = await seal(env.EDGE_KEY, item.secretAccessKey);
    } else {
      sealed = existing.get(id)?.secret_sealed ?? null;
    }
    if (!sealed) return `secretAccessKey is required for ${id}`;
    statements.push(
      env.DB.prepare(
        `INSERT INTO origins (id, position, kind, endpoint, bucket, region, path_style, access_key_id, secret_sealed)
         VALUES (?, ?, 's3', ?, ?, ?, ?, ?, ?)`,
      ).bind(id, position, item.endpoint!.replace(/\/$/, ''), item.bucket!, item.region || 'auto', item.pathStyle ? 1 : 0, item.accessKeyId!, sealed),
    );
  }
  await env.DB.batch(statements);
  clearOriginCache();
  return null;
}

export interface Fetched {
  status: number;
  headers: Headers;
  body: ReadableStream | null;
  origin: string;
}

const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'content-disposition', 'content-encoding', 'content-language', 'cache-control', 'etag', 'last-modified', 'accept-ranges', 'expires'];

type Found = Omit<Fetched, 'origin'>;

function read(env: Env, origin: OriginRow, key: string, request: Request, method: 'GET' | 'HEAD'): Promise<Found | null> {
  return origin.kind === 'r2' ? fromR2(env, key, request, method) : fromS3(env, origin, key, request, method);
}

/** Whether both rows read the same objects with the same credentials. */
function samePlace(a: OriginRow, b: OriginRow): boolean {
  if (a.kind === 'r2' || b.kind === 'r2') return a.kind === b.kind;
  return JSON.stringify({ ...a, position: 0 }) === JSON.stringify({ ...b, position: 0 });
}

export interface FetchOptions {
  /** The database is set up. Resolves before the origin list is read. */
  ready: Promise<void>;
  /** Whether the visitor may have the object. Nothing is handed out before it says yes. */
  allowed?: Promise<boolean>;
  /**
   * For public files: use the last list this isolate read, for a few minutes
   * while a newer one is read after the answer, and for as long as the
   * database fails. Never decides whether a visitor may have the object.
   */
  lastKnown?: ExecutionContext;
}

/**
 * Reads `key` from the first origin that has it. Null when none does, or
 * when it isn't allowed. The likely first origin is read while the database
 * still answers; what it returns is only used at that origin's place in the
 * current list.
 */
export async function fetchObject(env: Env, key: string, request: Request, method: 'GET' | 'HEAD', options: FetchOptions): Promise<Fetched | null> {
  const known = cache;
  const guess: OriginRow | undefined = withDefault(env, known?.rows ?? [])[0];
  const early = guess && read(env, guess, key, request, method);
  // Looked at below, maybe only after the database has failed.
  early?.catch(() => {});
  let used = false;
  const firstOf = async (origins: OriginRow[]): Promise<Fetched | null> => {
    for (const origin of origins) {
      const isGuess = !!guess && samePlace(origin, guess);
      const found = await (isGuess ? early! : read(env, origin, key, request, method));
      if (found) {
        used = isGuess;
        return { ...found, origin: origin.id };
      }
    }
    return null;
  };
  try {
    let failure: unknown = null;
    if (options.lastKnown && known && !options.allowed) {
      const age = Date.now() - known.at;
      if (age >= FRESH_MS && age < USABLE_MS) {
        if (Date.now() - refreshedAt >= RETRY_MS) {
          refreshedAt = Date.now();
          options.lastKnown.waitUntil(options.ready.then(() => readOrigins(env)).then(() => {}, () => {}));
        }
        const found = await firstOf(withDefault(env, known.rows));
        // Not in the old list's places: only the current list can say it's gone.
        if (found) return found;
      }
    }
    const list = options.ready
      .then(() => activeOrigins(env))
      .catch((cause) => {
        if (!options.lastKnown || !known) throw cause;
        failure = cause;
        return withDefault(env, known.rows);
      });
    const [allowed, origins] = await Promise.all([options.allowed ?? true, list]);
    if (!allowed) return null;
    const found = await firstOf(origins);
    if (found) return found;
    // An old list can't prove that the object is gone.
    if (failure) throw failure;
    return null;
  } finally {
    if (!used) void early?.then((found) => found?.body?.cancel()).catch(() => {});
  }
}

async function fromR2(env: Env, key: string, request: Request, method: 'GET' | 'HEAD'): Promise<Found | null> {
  if (!env.BUCKET) return null;
  const headers = new Headers();
  if (method === 'HEAD') {
    const object = await env.BUCKET.head(key);
    if (!object) return null;
    object.writeHttpMetadata(headers);
    headers.set('etag', object.httpEtag);
    headers.set('content-length', String(object.size));
    headers.set('last-modified', object.uploaded.toUTCString());
    headers.set('accept-ranges', 'bytes');
    return { status: 200, headers, body: null };
  }
  const object = await env.BUCKET.get(key, { range: request.headers, onlyIf: request.headers });
  if (!object) return null;
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('last-modified', object.uploaded.toUTCString());
  headers.set('accept-ranges', 'bytes');
  if (!('body' in object)) {
    // A precondition failed: If-None-Match / If-Modified-Since mean 304, the others 412.
    const conditional = request.headers.has('if-none-match') || request.headers.has('if-modified-since');
    return { status: conditional ? 304 : 412, headers, body: null };
  }
  const range = object.range as { offset?: number; length?: number; suffix?: number } | undefined;
  if (range && request.headers.has('range')) {
    const offset = range.suffix !== undefined ? object.size - range.suffix : range.offset ?? 0;
    const length = range.suffix !== undefined ? range.suffix : range.length ?? object.size - offset;
    headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${object.size}`);
    headers.set('content-length', String(length));
    return { status: 206, headers, body: object.body };
  }
  headers.set('content-length', String(object.size));
  return { status: 200, headers, body: object.body };
}

async function s3Target(env: Env, origin: OriginRow, key: string): Promise<{ client: AwsClient; url: string } | null> {
  const secret = origin.secret_sealed ? await unseal(env.EDGE_KEY, origin.secret_sealed) : null;
  if (!secret || !origin.endpoint || !origin.bucket || !origin.access_key_id) return null;
  const client = new AwsClient({ accessKeyId: origin.access_key_id, secretAccessKey: secret, service: 's3', region: origin.region || 'auto' });
  const path = key.split('/').map(encodeURIComponent).join('/');
  const base = new URL(origin.endpoint);
  const url = origin.path_style === 1 ? `${base.origin}/${origin.bucket}/${path}` : `${base.protocol}//${origin.bucket}.${base.host}/${path}`;
  return { client, url };
}

async function fromS3(env: Env, origin: OriginRow, key: string, request: Request, method: 'GET' | 'HEAD'): Promise<Found | null> {
  const target = await s3Target(env, origin, key);
  if (!target) return null;
  const { client, url } = target;
  const headers: Record<string, string> = {};
  for (const name of ['range', 'if-none-match', 'if-modified-since', 'if-match', 'if-unmodified-since']) {
    const value = request.headers.get(name);
    if (value) headers[name] = value;
  }
  let response: Response;
  try {
    response = await client.fetch(url, { method, headers });
  } catch {
    return null;
  }
  if (response.status === 404 || response.status === 403 || response.status >= 500) {
    // 403 too: S3 answers it for a missing key when the key can't list.
    await response.body?.cancel();
    return null;
  }
  const out = new Headers();
  for (const name of PASS_HEADERS) {
    const value = response.headers.get(name);
    if (value) out.set(name, value);
  }
  return { status: response.status, headers: out, body: method === 'HEAD' ? null : response.body };
}

/** Deletes `key` from every origin that may have it (used when a download limit is reached). */
export async function deleteObject(env: Env, key: string): Promise<void> {
  for (const origin of await activeOrigins(env)) {
    if (origin.kind === 'r2') {
      await env.BUCKET?.delete(key);
      continue;
    }
    const target = await s3Target(env, origin, key);
    if (!target) continue;
    try {
      const response = await target.client.fetch(target.url, { method: 'DELETE' });
      await response.body?.cancel();
    } catch {
      // Best effort: the limit row already refuses the key.
    }
  }
}
