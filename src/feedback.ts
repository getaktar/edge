// Comments and reactions on share pages (E4). Off for every page until the
// app turns them on for it. The page itself (the frozen share page template)
// isn't changed: when the Worker serves a page that has them on, it adds the
// widget with HTMLRewriter and lets the page's CSP load it.

import { primeConfig, readConfig, turnstileSecret } from './config';
import { hex, sha256 } from './crypto';
import type { Env } from './env';
import { error, json, now, readJSON } from './env';
import { addEvent } from './stats';
import { WIDGET_JS } from './widget';

export const EMOJI = ['👍', '❤️', '😂', '🎉', '😮', '👀'];
export const MAX_NAME = 40;
export const MAX_BODY = 1000;
export const MAX_COMMENTS_PER_PAGE = 500;
/** Comments one visitor can send in ten minutes, across pages. */
export const COMMENTS_PER_WINDOW = 5;

export interface PageRow {
  page: string;
  comments: number;
  reactions: number;
}

export async function pageSettings(env: Env, page: string): Promise<PageRow | null> {
  return env.DB.prepare(`SELECT * FROM pages WHERE page = ?`).bind(page).first<PageRow>();
}

export async function setPage(env: Env, page: string, comments: boolean, reactions: boolean): Promise<void> {
  if (!comments && !reactions) {
    await env.DB.prepare(`DELETE FROM pages WHERE page = ?`).bind(page).run();
    return;
  }
  await env.DB.prepare(
    `INSERT INTO pages (page, comments, reactions) VALUES (?, ?, ?)
     ON CONFLICT (page) DO UPDATE SET comments = excluded.comments, reactions = excluded.reactions`,
  )
    .bind(page, comments ? 1 : 0, reactions ? 1 : 0)
    .run();
}

/** A salted hash of the visitor's address that changes every day. */
async function visitor(env: Env, request: Request): Promise<string> {
  const ip = request.headers.get('cf-connecting-ip') ?? '';
  const day = Math.floor(Date.now() / 86_400_000);
  return hex(await sha256(`${env.EDGE_KEY}|visitor|${day}|${ip}`)).slice(0, 32);
}

async function recentActions(env: Env, hash: string, action: string, since: number): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM visitors WHERE hash = ? AND action = ? AND at > ?`).bind(hash, action, since).first<{ n: number }>();
  return row?.n ?? 0;
}

async function remember(env: Env, hash: string, action: string): Promise<void> {
  const at = now();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO visitors (hash, action, at) VALUES (?, ?, ?)`).bind(hash, action, at),
    env.DB.prepare(`DELETE FROM visitors WHERE at < ?`).bind(at - 2 * 86_400),
  ]);
}

interface CommentRow {
  id: number;
  name: string;
  body: string;
  at: number;
}

const commentsQuery = (env: Env, page: string, limit: number) => env.DB.prepare(`SELECT id, name, body, at FROM comments WHERE page = ? ORDER BY id DESC LIMIT ?`).bind(page, limit);
const reactionsQuery = (env: Env, page: string) => env.DB.prepare(`SELECT emoji, count FROM reactions WHERE page = ?`).bind(page);

export async function listComments(env: Env, page: string, limit = 200): Promise<CommentRow[]> {
  const { results } = await commentsQuery(env, page, limit).all<CommentRow>();
  return (results ?? []).reverse();
}

export async function reactionCounts(env: Env, page: string): Promise<Record<string, number>> {
  const { results } = await reactionsQuery(env, page).all<{ emoji: string; count: number }>();
  return countsOf(results ?? []);
}

function countsOf(rows: { emoji: string; count: number }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const row of rows) if (row.count > 0) out[row.emoji] = row.count;
  return out;
}

/** GET /_aktar/v1/feedback?page=… : what the widget shows. */
export async function getFeedback(env: Env, url: URL): Promise<Response> {
  const page = url.searchParams.get('page') ?? '';
  if (!page) return error(404, 'Comments are off for this page.');
  // One round trip; what the page has turned off is left out below.
  const [pages, comments, reactions, meta] = await env.DB.batch([
    env.DB.prepare(`SELECT * FROM pages WHERE page = ?`).bind(page),
    commentsQuery(env, page, 200),
    reactionsQuery(env, page),
    env.DB.prepare(`SELECT k, v FROM meta`),
  ]);
  const settings = pages.results?.[0] as PageRow | undefined;
  if (!settings) return error(404, 'Comments are off for this page.');
  primeConfig((meta.results ?? []) as { k: string; v: string }[]);
  const config = await readConfig(env);
  return json({
    comments: settings.comments === 1 ? ((comments.results ?? []) as unknown as CommentRow[]).reverse() : null,
    reactions: settings.reactions === 1 ? countsOf((reactions.results ?? []) as { emoji: string; count: number }[]) : null,
    emoji: EMOJI,
    turnstileSiteKey: settings.comments === 1 && config.hasTurnstileSecret ? config.turnstileSiteKey : null,
  });
}

async function turnstileOK(env: Env, token: unknown, request: Request): Promise<boolean> {
  const secret = await turnstileSecret(env);
  if (!secret) return true; // No Turnstile set up: only the rate limits apply.
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return false;
  const form = new FormData();
  form.append('secret', secret);
  form.append('response', token);
  const ip = request.headers.get('cf-connecting-ip');
  if (ip) form.append('remoteip', ip);
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    const outcome = (await response.json()) as { success?: boolean };
    return outcome.success === true;
  } catch {
    return false;
  }
}

/** Same origin only: the widget runs on the page the Worker served. */
function sameOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get('origin');
  return origin === null || origin === url.origin;
}

/** POST /_aktar/v1/feedback/comment {page, name, body, turnstile, website}. */
export async function postComment(env: Env, request: Request, url: URL, ctx: ExecutionContext): Promise<Response> {
  if (!sameOrigin(request, url)) return error(403, 'Wrong origin.');
  const input = await readJSON<{ page?: string; name?: string; body?: string; turnstile?: string; website?: string }>(request, 16_000);
  if (!input || typeof input.page !== 'string') return error(400, 'Bad request.');
  const settings = await pageSettings(env, input.page);
  if (!settings || settings.comments !== 1) return error(404, 'Comments are off for this page.');
  // The hidden "website" field is left empty by people and filled by many bots.
  if (input.website) return json({ ok: true });
  const name = String(input.name ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
  const body = String(input.body ?? '').replace(/\r\n?/g, '\n').trim();
  if (body.length === 0 || body.length > MAX_BODY) return error(400, `A comment is 1 to ${MAX_BODY} characters.`);
  const hash = await visitor(env, request);
  if ((await recentActions(env, hash, 'comment', now() - 600)) >= COMMENTS_PER_WINDOW) return error(429, 'Too many comments. Try again later.');
  if (!(await turnstileOK(env, input.turnstile, request))) return error(403, 'The check didn’t pass. Try again.');
  const total = await env.DB.prepare(`SELECT COUNT(*) AS n FROM comments WHERE page = ?`).bind(input.page).first<{ n: number }>();
  if ((total?.n ?? 0) >= MAX_COMMENTS_PER_PAGE) return error(409, 'This page has reached its comment limit.');
  const row = await env.DB.prepare(`INSERT INTO comments (page, name, body, at) VALUES (?, ?, ?, ?) RETURNING id, name, body, at`)
    .bind(input.page, name, body, now())
    .first<{ id: number; name: string; body: string; at: number }>();
  await remember(env, hash, 'comment');
  ctx.waitUntil(addEvent(env, 'comment', input.page, (request as { cf?: { country?: string } }).cf?.country ?? null, body.slice(0, 140)));
  return json({ ok: true, comment: row }, 201);
}

/** POST /_aktar/v1/feedback/reaction {page, emoji}: one per visitor, page and emoji a day. */
export async function postReaction(env: Env, request: Request, url: URL): Promise<Response> {
  if (!sameOrigin(request, url)) return error(403, 'Wrong origin.');
  const input = await readJSON<{ page?: string; emoji?: string }>(request, 4_000);
  if (!input || typeof input.page !== 'string' || typeof input.emoji !== 'string' || !EMOJI.includes(input.emoji)) return error(400, 'Bad request.');
  const settings = await pageSettings(env, input.page);
  if (!settings || settings.reactions !== 1) return error(404, 'Reactions are off for this page.');
  const hash = await visitor(env, request);
  const action = `react:${input.page}:${input.emoji}`;
  if ((await recentActions(env, hash, action, now() - 86_400)) === 0) {
    await env.DB.prepare(
      `INSERT INTO reactions (page, emoji, count) VALUES (?, ?, 1) ON CONFLICT (page, emoji) DO UPDATE SET count = count + 1`,
    )
      .bind(input.page, input.emoji)
      .run();
    await remember(env, hash, action);
  }
  return json({ ok: true, reactions: await reactionCounts(env, input.page) });
}

export function widgetScript(): Response {
  return new Response(WIDGET_JS, {
    headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' },
  });
}

/** Adds the widget to a share page, and to its CSP what the widget loads. */
export function inject(response: Response, page: string, settings: PageRow, turnstile: boolean): Response {
  const attrs = `data-page="${escapeAttr(page)}" data-comments="${settings.comments}" data-reactions="${settings.reactions}"`;
  return new HTMLRewriter()
    .on('meta[http-equiv="Content-Security-Policy"]', {
      element(element) {
        const csp = element.getAttribute('content') ?? '';
        element.setAttribute('content', widenCSP(csp, turnstile));
      },
    })
    .on('body', {
      element(element) {
        element.append(`<div id="aktar-feedback" ${attrs}></div><script src="/_aktar/v1/feedback.js" defer></script>`, { html: true });
      },
    })
    .transform(response);
}

export function widenCSP(csp: string, turnstile: boolean): string {
  const extra = turnstile ? `'self' https://challenges.cloudflare.com` : `'self'`;
  return csp
    .split(';')
    .map((part) => {
      const trimmed = part.trim();
      if (/^script-src\s/.test(trimmed)) return ` ${trimmed} ${extra}`;
      return part;
    })
    .join(';')
    .trim();
}

function escapeAttr(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
