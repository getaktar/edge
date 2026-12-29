// The D1 schema. The Worker creates and upgrades it itself on its first
// request in an isolate, so setting up and updating Edge never needs a
// separate migration step. Statements are idempotent; SCHEMA goes up by one
// for every change, with the steps for it in MIGRATIONS.

import { primeConfig } from './config';
import type { Env } from './env';
import { primeOrigins, type OriginRow } from './origins';

export const SCHEMA = 1;

const V1 = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  // Counts per object key. first_at is the first counted (non-bot) request.
  `CREATE TABLE IF NOT EXISTS stats (
     key TEXT PRIMARY KEY,
     views INTEGER NOT NULL DEFAULT 0,
     downloads INTEGER NOT NULL DEFAULT 0,
     bots INTEGER NOT NULL DEFAULT 0,
     first_at INTEGER,
     last_at INTEGER
   )`,
  // What the apps pull when they open (and what ntfy / a webhook gets).
  `CREATE TABLE IF NOT EXISTS events (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     kind TEXT NOT NULL,
     key TEXT NOT NULL,
     at INTEGER NOT NULL,
     country TEXT,
     detail TEXT
   )`,
  // Download limits (E2).
  `CREATE TABLE IF NOT EXISTS limits (
     key TEXT PRIMARY KEY,
     max INTEGER NOT NULL,
     used INTEGER NOT NULL DEFAULT 0,
     delete_file INTEGER NOT NULL DEFAULT 1,
     created_at INTEGER NOT NULL,
     done_at INTEGER
   )`,
  // Long private links that were closed before they ran out (E3).
  `CREATE TABLE IF NOT EXISTS revoked (sig TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
  // Comments and reactions per share page (E4).
  `CREATE TABLE IF NOT EXISTS pages (
     page TEXT PRIMARY KEY,
     comments INTEGER NOT NULL DEFAULT 0,
     reactions INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS comments (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     page TEXT NOT NULL,
     name TEXT NOT NULL,
     body TEXT NOT NULL,
     at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS comments_page ON comments (page, id)`,
  `CREATE TABLE IF NOT EXISTS reactions (
     page TEXT NOT NULL,
     emoji TEXT NOT NULL,
     count INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (page, emoji)
   )`,
  // Rate limits and one reaction per visitor: a salted hash of the address
  // that changes every day, never the address itself; rows older than two
  // days are deleted as new ones come in.
  `CREATE TABLE IF NOT EXISTS visitors (
     hash TEXT NOT NULL,
     action TEXT NOT NULL,
     at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS visitors_hash ON visitors (hash, action, at)`,
  // Where objects are read from, in order (O4). kind r2 is the R2 binding.
  `CREATE TABLE IF NOT EXISTS origins (
     id TEXT PRIMARY KEY,
     position INTEGER NOT NULL,
     kind TEXT NOT NULL,
     endpoint TEXT,
     bucket TEXT,
     region TEXT,
     path_style INTEGER NOT NULL DEFAULT 0,
     access_key_id TEXT,
     secret_sealed TEXT
   )`,
  // Old links kept working after a move from another service (N4). host ''
  // matches every host.
  `CREATE TABLE IF NOT EXISTS redirects (
     host TEXT NOT NULL,
     path TEXT NOT NULL,
     target TEXT NOT NULL,
     source TEXT,
     created_at INTEGER NOT NULL,
     PRIMARY KEY (host, path)
   )`,
];

export const MIGRATIONS: Record<number, string[]> = { 1: V1 };

let ready: Promise<void> | null = null;

/** Brings the database up to SCHEMA once per isolate. */
export function ensureSchema(env: Env): Promise<void> {
  if (!ready) {
    ready = migrate(env).catch((error) => {
      ready = null;
      throw error;
    });
  }
  return ready;
}

/** For tests that swap databases between runs. */
export function resetSchemaCache(): void {
  ready = null;
}

async function migrate(env: Env): Promise<void> {
  const db = env.DB;
  let current = 0;
  try {
    // The settings and origins come along in the same round trip, so a new
    // isolate doesn't ask for them one by one.
    const [meta, origins] = await db.batch([db.prepare(`SELECT k, v FROM meta`), db.prepare(`SELECT * FROM origins ORDER BY position`)]);
    const rows = (meta.results ?? []) as { k: string; v: string }[];
    current = Number(rows.find((row) => row.k === 'schema')?.v) || 0;
    if (current >= SCHEMA) {
      primeConfig(rows);
      primeOrigins((origins.results ?? []) as unknown as OriginRow[]);
    }
  } catch {
    current = 0;
  }
  if (current >= SCHEMA) return;
  for (let version = current + 1; version <= SCHEMA; version++) {
    const steps = MIGRATIONS[version] ?? [];
    await db.batch([
      ...steps.map((sql) => db.prepare(sql)),
      db.prepare(`INSERT INTO meta (k, v) VALUES ('schema', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`).bind(String(version)),
    ]);
  }
}
