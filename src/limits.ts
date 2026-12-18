// Download limits and one-time links (E2). The app uploads the file under
// aktar-limited/<22 random characters>/<name> and registers the limit; the
// Worker serves the key only while the limit allows, then answers 404 and
// deletes the file once the last allowed download has gone out.

import type { Env } from './env';
import { LIMITED_PREFIX, now } from './env';

export interface LimitRow {
  key: string;
  max: number;
  used: number;
  delete_file: number;
  created_at: number;
  done_at: number | null;
}

export const MAX_DOWNLOADS = 100;

export function describeLimit(row: LimitRow) {
  return {
    key: row.key,
    max: row.max,
    used: row.used,
    remaining: Math.max(0, row.max - row.used),
    deleteFile: row.delete_file === 1,
    createdAt: row.created_at,
    doneAt: row.done_at,
  };
}

export function isLimitedKey(key: string): boolean {
  return key.startsWith(LIMITED_PREFIX);
}

/**
 * A limited key somewhere below another folder, such as a copy in the
 * bucket's Trash (.aktar-trash/<day>/aktar-limited/...). The Worker never
 * serves one: it would hand out a limited file without its limit.
 */
export function isNestedLimitedKey(key: string): boolean {
  return key.includes(`/${LIMITED_PREFIX}`);
}

export async function getLimit(env: Env, key: string): Promise<LimitRow | null> {
  return env.DB.prepare(`SELECT * FROM limits WHERE key = ?`).bind(key).first<LimitRow>();
}

export function validateLimit(input: { key?: unknown; max?: unknown }): string | null {
  if (typeof input.key !== 'string' || !isLimitedKey(input.key)) return `key must start with ${LIMITED_PREFIX}`;
  if (typeof input.max !== 'number' || !Number.isInteger(input.max) || input.max < 1 || input.max > MAX_DOWNLOADS) return `max must be 1 to ${MAX_DOWNLOADS}`;
  return null;
}

/** Sets or changes a limit. Changing it keeps the count; a used-up limit raised again opens the link again. */
export async function putLimit(env: Env, key: string, max: number, deleteFile: boolean): Promise<LimitRow> {
  const row = await env.DB.prepare(
    `INSERT INTO limits (key, max, used, delete_file, created_at) VALUES (?, ?, 0, ?, ?)
     ON CONFLICT (key) DO UPDATE SET max = excluded.max, delete_file = excluded.delete_file,
       done_at = CASE WHEN limits.used < excluded.max THEN NULL ELSE limits.done_at END
     RETURNING *`,
  )
    .bind(key, max, deleteFile ? 1 : 0, now())
    .first<LimitRow>();
  return row!;
}

export async function deleteLimit(env: Env, key: string): Promise<void> {
  await env.DB.prepare(`DELETE FROM limits WHERE key = ?`).bind(key).run();
}

/**
 * Takes one download. Returns the row after counting it, or null when the
 * limit is used up or missing. One statement, so two visitors can't both
 * take the last download.
 */
export async function takeDownload(env: Env, key: string): Promise<LimitRow | null> {
  return env.DB.prepare(
    `UPDATE limits SET used = used + 1, done_at = CASE WHEN used + 1 >= max THEN ?2 ELSE NULL END
     WHERE key = ?1 AND used < max RETURNING *`,
  )
    .bind(key, now())
    .first<LimitRow>();
}
