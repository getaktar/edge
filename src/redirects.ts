// Old links from another service (N4): path -> new link. Looked up only when
// no origin has the requested key, so they never cost a normal request.

import type { Env } from './env';

/** A path as stored: leading slash, no query or fragment, at most 1024 characters. */
export function normalizePath(path: string): string | null {
  let value = path.trim();
  if (value === '') return null;
  try {
    if (/^https?:\/\//i.test(value)) value = new URL(value).pathname;
  } catch {
    return null;
  }
  value = value.split(/[?#]/)[0];
  if (!value.startsWith('/')) value = '/' + value;
  if (value.length > 1024 || value === '/') return null;
  return value;
}

/** An https URL, or a path on this Worker's own host. */
export function validTarget(target: string): boolean {
  if (target.startsWith('/') && !target.startsWith('//')) return target.length <= 2048;
  try {
    const url = new URL(target);
    return url.protocol === 'https:' && target.length <= 2048;
  } catch {
    return false;
  }
}

export async function findRedirect(env: Env, host: string, path: string): Promise<string | null> {
  const normalized = normalizePath(path);
  if (!normalized) return null;
  const row = await env.DB.prepare(
    `SELECT target FROM redirects WHERE path = ? AND host IN (?, '') ORDER BY host DESC LIMIT 1`,
  )
    .bind(normalized, host.toLowerCase())
    .first<{ target: string }>();
  return row?.target ?? null;
}
