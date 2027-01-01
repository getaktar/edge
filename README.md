# Aktar Edge

An optional [Cloudflare Worker](https://developers.cloudflare.com/workers/)
that [Aktar](https://getaktar.com) sets up in **your own** Cloudflare account,
in front of the bucket it uploads to. Aktar works without it: the bucket
serves your files as static links. With Edge, the same links also get:

- **View and download counts**, and a notification the first time a link is
  opened (in the app, or through ntfy or a webhook of yours).
- **Download limits and one-time links**: 1 to 100 downloads, then the link
  answers 404 and the file is deleted.
- **Private links longer than 7 days**: signed by the Worker instead of S3's
  presigned URLs, for a month, a year or until a date you pick.
- **Comments and reactions on share pages**, off until you turn them on for a
  page, rate limited and checked with Turnstile.
- **Moving to another bucket without breaking links**: the Worker reads the
  new bucket first and the old one after it.
- **Redirects for old links** from Zipline, XBackBone or chibisafe after you
  import your files.

Everything runs and is stored in your account: a Worker, a D1 database and
your bucket. Aktar has no server and sees none of it. No third-party
analytics; the only thing kept about a visitor is the country Cloudflare
reports. Comments and reactions use a salted hash of the address that
changes daily for rate limits, never the address itself.

## Caching

On your own domain, a public file of up to 8 MB is kept in Cloudflare's cache
for at most 60 seconds (less when its own `Cache-Control` says so) in each
data centre that served it. Views and downloads are counted all the same, and
the headers visitors get don't change.

**A file you delete or replace may stay visible for up to 60 seconds.** An app
that reports a deletion (`admin/forget`) clears the data centre it talks to at
once; the others follow within the minute.

Never cached: files with a download limit, private links, share pages and
other HTML, JSON, encrypted files, files that expire (`tmp/`), Aktar's own
files in dot folders, and anything uploaded with `no-store`, `no-cache` or
`private`. On a `workers.dev` address nothing is cached.

## How the apps set it up

Aktar's destination settings have **Set Up Aktar Edge…**. You create one
Cloudflare API token from a link that fills in its permissions, paste it, and
the app:

1. creates a D1 database `aktar-edge-<bucket>`,
2. uploads `dist/aktar-edge.mjs` as the Worker `aktar-edge-<bucket>` with the
   bindings `DB` (that database), `BUCKET` (your R2 bucket) and the secret
   `EDGE_KEY` (32 random bytes made on your device),
3. puts it in front of your bucket's own domain (a Workers route on
   `files.example.com/*`) or, without one, on its `workers.dev` address,
4. optionally creates a Turnstile widget for comments.

The token isn't kept. Updating Edge to a newer version uploads the new
`dist/aktar-edge.mjs` the same way; the Worker upgrades its database itself.
Removing Edge deletes the route and the Worker; your bucket's own links keep
working as before.

The full spec (API, token format, D1 schema, what each app shows) is
`docs/aktar-edge.md` in [getaktar/mac](https://github.com/getaktar/mac).

## API in short

Public:

| Path | What |
|---|---|
| `GET /_aktar/v1/info` | `{app, version, schema, features}` |
| `GET\|HEAD /<key>` | The object, counted; limited keys only while allowed |
| `GET /_aktar/s/<token>/<name>` | A long private link |
| `GET /_aktar/v1/feedback?page=` | Comments and reactions of a share page |
| `POST /_aktar/v1/feedback/comment`, `/reaction` | Add one (same origin) |
| `GET /_aktar/v1/feedback.js` | The widget added to share pages |

Admin (`Authorization: Bearer <EDGE_KEY>`), under `/_aktar/v1/admin/`:
`status`, `config`, `stats`, `stats/import`, `events`, `limits`, `links`,
`links/revoke`, `pages`, `comments`, `origins`, `redirects`.

## Develop

```sh
pnpm install
pnpm test          # builds dist/ and runs the tests in Miniflare
pnpm check         # TypeScript
pnpm check:dist    # dist/ matches a fresh build (commit dist/ with src/)
node scripts/vectors.mjs   # rewrites vectors/edge-vectors.json
pnpm dev           # wrangler dev with a local D1 database and R2 bucket
```

The tests run the built `dist/aktar-edge.mjs` itself, the file the apps
upload. `vectors/edge-vectors.json` holds the link signing, naming and
upload vectors every app checks; copy it as is.

Never `wrangler deploy` from here: the apps upload the Worker with the right
bindings. `wrangler.jsonc` is for `wrangler dev` only.

## Versions

`package.json`, `VERSION` in `src/env.ts` and `dist/aktar-edge.json` carry
the version. A schema change raises `SCHEMA` in `src/schema.ts` with its
steps in `MIGRATIONS`; the Worker applies them on its first request.

## License

MIT
