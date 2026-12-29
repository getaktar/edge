// Settings kept in the meta table. Secrets (the Turnstile secret) are sealed
// with a key derived from the edge key and never returned.

import { seal, unseal } from './crypto';
import type { Env } from './env';

export interface Config {
  /** ntfy topic URL or webhook URL that gets events as they happen. */
  notifyUrl: string | null;
  /** `ntfy` sends a plain text message with Title and Tags headers, `json` the event as JSON. */
  notifyFormat: 'ntfy' | 'json';
  /** Which events go to notifyUrl. */
  notifyKinds: string[];
  turnstileSiteKey: string | null;
  hasTurnstileSecret: boolean;
}

const DEFAULTS: Config = {
  notifyUrl: null,
  notifyFormat: 'json',
  notifyKinds: ['first_view', 'limit_reached', 'comment'],
  turnstileSiteKey: null,
  hasTurnstileSecret: false,
};

export const EVENT_KINDS = ['first_view', 'limit_reached', 'comment'];

let cache: { at: number; values: Map<string, string> } | null = null;

export function clearConfigCache(): void {
  cache = null;
}

/** Fills the cache with rows already read. */
export function primeConfig(rows: { k: string; v: string }[]): Map<string, string> {
  const map = new Map(rows.map((row) => [row.k, row.v]));
  cache = { at: Date.now(), values: map };
  return map;
}

async function values(env: Env): Promise<Map<string, string>> {
  if (cache && Date.now() - cache.at < 30_000) return cache.values;
  const { results } = await env.DB.prepare(`SELECT k, v FROM meta`).all<{ k: string; v: string }>();
  return primeConfig(results ?? []);
}

export async function readConfig(env: Env): Promise<Config> {
  const map = await values(env);
  let kinds = DEFAULTS.notifyKinds;
  try {
    const parsed = JSON.parse(map.get('notify_kinds') ?? 'null');
    if (Array.isArray(parsed)) kinds = parsed.filter((k) => EVENT_KINDS.includes(k));
  } catch {
    // Keep the default.
  }
  return {
    notifyUrl: map.get('notify_url') || null,
    notifyFormat: map.get('notify_format') === 'ntfy' ? 'ntfy' : 'json',
    notifyKinds: kinds,
    turnstileSiteKey: map.get('turnstile_site_key') || null,
    hasTurnstileSecret: !!map.get('turnstile_secret'),
  };
}

export async function turnstileSecret(env: Env): Promise<string | null> {
  const sealed = (await values(env)).get('turnstile_secret');
  return sealed ? unseal(env.EDGE_KEY, sealed) : null;
}

export interface ConfigInput {
  notifyUrl?: string | null;
  notifyFormat?: 'ntfy' | 'json';
  notifyKinds?: string[];
  turnstileSiteKey?: string | null;
  turnstileSecret?: string | null;
}

/** Partial update: keys left out stay as they are, null clears. Returns an error message or null. */
export async function writeConfig(env: Env, input: ConfigInput): Promise<string | null> {
  const statements: D1PreparedStatement[] = [];
  const set = (k: string, v: string | null) =>
    statements.push(
      v === null
        ? env.DB.prepare(`DELETE FROM meta WHERE k = ?`).bind(k)
        : env.DB.prepare(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`).bind(k, v),
    );
  if (input.notifyUrl !== undefined) {
    if (input.notifyUrl !== null && !/^https:\/\/\S+$/.test(input.notifyUrl)) return 'notifyUrl must be an https URL';
    set('notify_url', input.notifyUrl);
  }
  if (input.notifyFormat !== undefined) {
    if (input.notifyFormat !== 'ntfy' && input.notifyFormat !== 'json') return 'notifyFormat must be ntfy or json';
    set('notify_format', input.notifyFormat);
  }
  if (input.notifyKinds !== undefined) {
    if (!Array.isArray(input.notifyKinds) || input.notifyKinds.some((k) => !EVENT_KINDS.includes(k))) return 'unknown event kind';
    set('notify_kinds', JSON.stringify(input.notifyKinds));
  }
  if (input.turnstileSiteKey !== undefined) {
    if (input.turnstileSiteKey !== null && !/^[0-9A-Za-z_-]{8,100}$/.test(input.turnstileSiteKey)) return 'turnstileSiteKey looks wrong';
    set('turnstile_site_key', input.turnstileSiteKey);
  }
  if (input.turnstileSecret !== undefined) {
    set('turnstile_secret', input.turnstileSecret === null ? null : await seal(env.EDGE_KEY, input.turnstileSecret));
  }
  if (statements.length > 0) await env.DB.batch(statements);
  clearConfigCache();
  return null;
}
