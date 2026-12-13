// View and download counts (E1) and the events the apps pull.
// Nothing about the visitor is kept but the country Cloudflare reports.

import { readConfig } from './config';
import type { Env } from './env';
import { now } from './env';

export type Hit = 'view' | 'download' | 'bot';

/**
 * What a request counts as: a share page (`.html`) or a browser opening a
 * document is a view; any other full GET (no Range, or one from byte 0) a
 * download; unfurlers and scripts are bots. Range requests further into the
 * file (a video seeking, a resumed download) and HEAD count as nothing.
 */
export function classify(key: string, request: Request, bot: boolean): Hit | null {
  if (request.method !== 'GET') return null;
  const range = request.headers.get('range');
  if (range && !/^bytes=0-/.test(range.trim())) return null;
  if (bot) return 'bot';
  if (key.endsWith('.html') || request.headers.get('sec-fetch-dest') === 'document') return 'view';
  return 'download';
}

export interface StatsRow {
  key: string;
  views: number;
  downloads: number;
  bots: number;
  first_at: number | null;
  last_at: number | null;
}

export async function count(env: Env, key: string, hit: Hit, country: string | null): Promise<void> {
  const at = now();
  const row = await env.DB.prepare(
    `INSERT INTO stats (key, views, downloads, bots, first_at, last_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT (key) DO UPDATE SET
       views = views + excluded.views,
       downloads = downloads + excluded.downloads,
       bots = bots + excluded.bots,
       first_at = COALESCE(stats.first_at, excluded.first_at),
       last_at = COALESCE(excluded.last_at, stats.last_at)
     RETURNING views, downloads, first_at`,
  )
    .bind(key, hit === 'view' ? 1 : 0, hit === 'download' ? 1 : 0, hit === 'bot' ? 1 : 0, hit === 'bot' ? null : at, hit === 'bot' ? null : at)
    .first<{ views: number; downloads: number; first_at: number | null }>();
  if (hit !== 'bot' && row && row.views + row.downloads === 1) {
    await addEvent(env, 'first_view', key, country, null);
  }
}

export interface EventRow {
  id: number;
  kind: string;
  key: string;
  at: number;
  country: string | null;
  detail: string | null;
}

/** Keeps the newest 2000 events. */
export async function addEvent(env: Env, kind: string, key: string, country: string | null, detail: string | null): Promise<void> {
  const at = now();
  const row = await env.DB.prepare(`INSERT INTO events (kind, key, at, country, detail) VALUES (?, ?, ?, ?, ?) RETURNING id`)
    .bind(kind, key, at, country, detail)
    .first<{ id: number }>();
  if (row && row.id % 100 === 0) {
    await env.DB.prepare(`DELETE FROM events WHERE id <= ?`).bind(row.id - 2000).run();
  }
  await notify(env, { id: row?.id ?? 0, kind, key, at, country, detail });
}

/** Sends the event to the ntfy topic or webhook in the settings, if any. Failures are ignored. */
async function notify(env: Env, event: EventRow): Promise<void> {
  const config = await readConfig(env);
  if (!config.notifyUrl || !config.notifyKinds.includes(event.kind)) return;
  const name = event.key.split('/').pop() || event.key;
  const titles: Record<string, string> = {
    first_view: 'First view',
    limit_reached: 'Download limit reached',
    comment: 'New comment',
  };
  try {
    if (config.notifyFormat === 'ntfy') {
      const body = event.kind === 'comment' && event.detail ? `${name}: ${event.detail}` : name;
      await fetch(config.notifyUrl, {
        method: 'POST',
        headers: { Title: titles[event.kind] ?? event.kind, Tags: 'aktar', 'Content-Type': 'text/plain; charset=utf-8' },
        body,
      });
    } else {
      await fetch(config.notifyUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app: 'aktar-edge', ...event, title: titles[event.kind] ?? event.kind, name }),
      });
    }
  } catch {
    // The apps still see the event when they pull.
  }
}

export async function statsFor(env: Env, keys: string[]): Promise<Record<string, { views: number; downloads: number; bots: number; firstAt: number | null; lastAt: number | null }>> {
  const out: Record<string, { views: number; downloads: number; bots: number; firstAt: number | null; lastAt: number | null }> = {};
  for (let i = 0; i < keys.length; i += 50) {
    const chunk = keys.slice(i, i + 50);
    const { results } = await env.DB.prepare(`SELECT * FROM stats WHERE key IN (${chunk.map(() => '?').join(',')})`)
      .bind(...chunk)
      .all<StatsRow>();
    for (const row of results ?? []) {
      out[row.key] = { views: row.views, downloads: row.downloads, bots: row.bots, firstAt: row.first_at, lastAt: row.last_at };
    }
  }
  return out;
}

/** Adds counts brought over from another service (N4). Doesn't make events. */
export async function importStats(env: Env, items: { key: string; views?: number; downloads?: number }[]): Promise<number> {
  const statements = items
    .filter((item) => typeof item.key === 'string' && item.key.length > 0)
    .map((item) =>
      env.DB.prepare(
        `INSERT INTO stats (key, views, downloads, bots) VALUES (?, ?, ?, 0)
         ON CONFLICT (key) DO UPDATE SET views = views + excluded.views, downloads = downloads + excluded.downloads`,
      ).bind(item.key, Math.max(0, Math.floor(item.views ?? 0)), Math.max(0, Math.floor(item.downloads ?? 0))),
    );
  for (let i = 0; i < statements.length; i += 100) await env.DB.batch(statements.slice(i, i + 100));
  return statements.length;
}

export async function eventsSince(env: Env, since: number, limit: number): Promise<EventRow[]> {
  const { results } = await env.DB.prepare(`SELECT * FROM events WHERE id > ? ORDER BY id LIMIT ?`).bind(since, limit).all<EventRow>();
  return results ?? [];
}
