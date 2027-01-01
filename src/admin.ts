// The admin API the apps call: `Authorization: Bearer <edge key>` on every
// request under /_aktar/v1/admin/.

import { dropFromCache } from './cache';
import { clearConfigCache, readConfig, writeConfig, type ConfigInput } from './config';
import { sameSecret, signLink, verifyLink } from './crypto';
import type { Env } from './env';
import { APP, FEATURES, VERSION, error, json, now, readJSON } from './env';
import { listComments, pageSettings, reactionCounts, setPage } from './feedback';
import { deleteLimit, describeLimit, getLimit, putLimit, validateLimit } from './limits';
import { clearOriginCache, describe, listOrigins, replaceOrigins, validateOrigins, type OriginInput } from './origins';
import { normalizePath, validTarget } from './redirects';
import { SCHEMA } from './schema';
import { eventsSince, importStats, statsFor } from './stats';

export async function authorized(env: Env, request: Request): Promise<boolean> {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer (\S+)$/.exec(header);
  if (!match || !env.EDGE_KEY) return false;
  return sameSecret(match[1], env.EDGE_KEY);
}

export async function admin(env: Env, request: Request, url: URL, route: string): Promise<Response> {
  if (!(await authorized(env, request))) return error(401, 'Wrong or missing edge key.');
  const method = request.method;

  if (route === 'status' && method === 'GET') {
    const counts = await env.DB.batch([
      env.DB.prepare(`SELECT COUNT(*) AS n FROM stats`),
      env.DB.prepare(`SELECT COALESCE(MAX(id), 0) AS n FROM events`),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM limits WHERE used < max`),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM comments`),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM redirects`),
    ]);
    const n = (i: number) => ((counts[i].results?.[0] as { n: number } | undefined)?.n ?? 0);
    return json({
      app: APP,
      version: VERSION,
      schema: SCHEMA,
      features: FEATURES,
      r2: !!env.BUCKET,
      config: await readConfig(env),
      counts: { keys: n(0), lastEvent: n(1), openLimits: n(2), comments: n(3), redirects: n(4) },
    });
  }

  if (route === 'config' && method === 'PUT') {
    const input = await readJSON<ConfigInput>(request);
    if (!input) return error(400, 'Bad JSON.');
    const problem = await writeConfig(env, input);
    if (problem) return error(400, problem);
    clearConfigCache();
    return json(await readConfig(env));
  }

  if (route === 'stats' && method === 'POST') {
    const input = await readJSON<{ keys?: unknown }>(request);
    const keys = Array.isArray(input?.keys) ? (input!.keys as unknown[]).filter((k): k is string => typeof k === 'string').slice(0, 500) : null;
    if (!keys) return error(400, 'keys must be a list of up to 500 object keys.');
    return json({ stats: await statsFor(env, keys) });
  }

  if (route === 'stats/import' && method === 'POST') {
    const input = await readJSON<{ items?: { key: string; views?: number; downloads?: number }[] }>(request, 5_000_000);
    if (!input || !Array.isArray(input.items) || input.items.length > 5000) return error(400, 'items must be a list of up to 5000 entries.');
    return json({ imported: await importStats(env, input.items) });
  }

  if (route === 'events' && method === 'GET') {
    const since = Math.max(0, Number(url.searchParams.get('since') ?? '0') || 0);
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') ?? '100') || 100));
    const events = await eventsSince(env, since, limit);
    return json({ events, last: events.length > 0 ? events[events.length - 1].id : since });
  }

  if (route === 'forget' && method === 'POST') {
    const input = await readJSON<{ keys?: unknown }>(request);
    const raw = Array.isArray(input?.keys) ? (input!.keys as unknown[]) : null;
    if (!raw || raw.length > 100 || !raw.every((k) => typeof k === 'string' && k.length > 0)) {
      return error(400, 'keys must be a list of up to 100 object keys.');
    }
    const keys = [...new Set(raw as string[])];
    if (keys.length > 0) {
      // 100 keys are also the most parameters D1 takes in one statement.
      const list = keys.map(() => '?').join(', ');
      const remove = (table: string, column: string) => env.DB.prepare(`DELETE FROM ${table} WHERE ${column} IN (${list})`).bind(...keys);
      await env.DB.batch([
        remove('stats', 'key'),
        remove('events', 'key'),
        remove('limits', 'key'),
        remove('pages', 'page'),
        remove('comments', 'page'),
        remove('reactions', 'page'),
      ]);
      await dropFromCache(url, keys);
    }
    return json({ ok: true });
  }

  if (route === 'limits') {
    if (method === 'PUT') {
      const input = await readJSON<{ key?: unknown; max?: unknown; deleteFile?: unknown }>(request);
      if (!input) return error(400, 'Bad JSON.');
      const problem = validateLimit(input);
      if (problem) return error(400, problem);
      return json(describeLimit(await putLimit(env, input.key as string, input.max as number, input.deleteFile !== false)));
    }
    const key = url.searchParams.get('key') ?? '';
    if (method === 'GET') {
      const row = await getLimit(env, key);
      return row ? json(describeLimit(row)) : error(404, 'No limit for this key.');
    }
    if (method === 'DELETE') {
      await deleteLimit(env, key);
      return json({ ok: true });
    }
  }

  if (route === 'links' && method === 'POST') {
    const input = await readJSON<{ key?: unknown; expires?: unknown; name?: unknown }>(request);
    if (!input || typeof input.key !== 'string' || input.key.length === 0) return error(400, 'key is required.');
    if (typeof input.expires !== 'number' || !Number.isInteger(input.expires) || input.expires <= now()) return error(400, 'expires must be a future Unix time in seconds.');
    const token = await signLink(env.EDGE_KEY, { k: input.key, x: input.expires });
    const name = typeof input.name === 'string' && input.name ? input.name : input.key.split('/').pop()!;
    return json({ token, url: `${url.origin}/_aktar/s/${token}/${encodeURIComponent(name)}` });
  }

  if (route === 'links/revoke' && method === 'POST') {
    const input = await readJSON<{ token?: unknown }>(request);
    if (!input || typeof input.token !== 'string') return error(400, 'token is required.');
    const check = await verifyLink(env.EDGE_KEY, input.token, 0);
    if (!check.ok && check.reason !== 'expired') return error(400, 'Not a link this Worker signed.');
    const sig = input.token.slice(input.token.indexOf('.') + 1);
    await env.DB.prepare(`INSERT INTO revoked (sig, at) VALUES (?, ?) ON CONFLICT (sig) DO NOTHING`).bind(sig, now()).run();
    return json({ ok: true });
  }

  if (route === 'pages') {
    if (method === 'PUT') {
      const input = await readJSON<{ page?: unknown; comments?: unknown; reactions?: unknown }>(request);
      if (!input || typeof input.page !== 'string' || !input.page.endsWith('.html')) return error(400, 'page must be a share page key (.html).');
      await setPage(env, input.page, input.comments === true, input.reactions === true);
      return json({ page: input.page, comments: input.comments === true, reactions: input.reactions === true });
    }
    if (method === 'GET') {
      const page = url.searchParams.get('page') ?? '';
      const settings = await pageSettings(env, page);
      return json({
        page,
        comments: settings?.comments === 1,
        reactions: settings?.reactions === 1,
        // Counts stay readable after the page's comments and reactions are
        // turned off (the settings row is gone then, the counts aren't).
        reactionCounts: await reactionCounts(env, page),
      });
    }
  }

  if (route === 'comments') {
    if (method === 'GET') {
      const page = url.searchParams.get('page');
      if (page) return json({ comments: await listComments(env, page, 500) });
      const { results } = await env.DB.prepare(`SELECT id, page, name, body, at FROM comments ORDER BY id DESC LIMIT 200`).all();
      return json({ comments: results ?? [] });
    }
    if (method === 'DELETE') {
      const id = Number(url.searchParams.get('id'));
      if (!Number.isInteger(id)) return error(400, 'id is required.');
      await env.DB.prepare(`DELETE FROM comments WHERE id = ?`).bind(id).run();
      return json({ ok: true });
    }
  }

  if (route === 'origins') {
    if (method === 'GET') return json({ origins: (await listOrigins(env)).map(describe), r2: !!env.BUCKET });
    if (method === 'PUT') {
      const input = await readJSON<{ origins?: OriginInput[] }>(request);
      const problem = validateOrigins(input?.origins);
      if (problem) return error(400, problem);
      const failure = await replaceOrigins(env, input!.origins!);
      if (failure) return error(400, failure);
      return json({ origins: (await listOrigins(env)).map(describe), r2: !!env.BUCKET });
    }
    if (method === 'DELETE') {
      await env.DB.prepare(`DELETE FROM origins`).run();
      clearOriginCache();
      return json({ origins: [], r2: !!env.BUCKET });
    }
  }

  if (route === 'redirects') {
    if (method === 'GET') {
      const host = url.searchParams.get('host');
      const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit') ?? '200') || 200));
      const after = url.searchParams.get('after') ?? '';
      const statement = host !== null
        ? env.DB.prepare(`SELECT host, path, target, source, created_at FROM redirects WHERE host = ? AND path > ? ORDER BY path LIMIT ?`).bind(host, after, limit)
        : env.DB.prepare(`SELECT host, path, target, source, created_at FROM redirects WHERE path > ? ORDER BY path LIMIT ?`).bind(after, limit);
      const { results } = await statement.all();
      return json({ redirects: results ?? [] });
    }
    if (method === 'PUT') {
      const input = await readJSON<{ items?: { host?: string; path?: string; target?: string; source?: string }[] }>(request, 5_000_000);
      if (!input || !Array.isArray(input.items) || input.items.length > 5000) return error(400, 'items must be a list of up to 5000 entries.');
      const statements: D1PreparedStatement[] = [];
      for (const item of input.items) {
        const path = typeof item.path === 'string' ? normalizePath(item.path) : null;
        const host = typeof item.host === 'string' ? item.host.toLowerCase() : '';
        if (!path || typeof item.target !== 'string' || !validTarget(item.target) || !/^[a-z0-9.-]*$/.test(host)) return error(400, `Bad redirect: ${JSON.stringify(item).slice(0, 200)}`);
        statements.push(
          env.DB.prepare(
            `INSERT INTO redirects (host, path, target, source, created_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (host, path) DO UPDATE SET target = excluded.target, source = excluded.source`,
          ).bind(host, path, item.target, typeof item.source === 'string' ? item.source.slice(0, 40) : null, now()),
        );
      }
      for (let i = 0; i < statements.length; i += 100) await env.DB.batch(statements.slice(i, i + 100));
      return json({ saved: statements.length });
    }
    if (method === 'DELETE') {
      const source = url.searchParams.get('source');
      if (source) {
        await env.DB.prepare(`DELETE FROM redirects WHERE source = ?`).bind(source).run();
        return json({ ok: true });
      }
      const host = (url.searchParams.get('host') ?? '').toLowerCase();
      const path = normalizePath(url.searchParams.get('path') ?? '');
      if (!path) return error(400, 'path or source is required.');
      await env.DB.prepare(`DELETE FROM redirects WHERE host = ? AND path = ?`).bind(host, path).run();
      return json({ ok: true });
    }
  }

  return error(404, 'No such admin endpoint.');
}
