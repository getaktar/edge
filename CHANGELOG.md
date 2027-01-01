# Changelog

## [Unreleased]

## [1.1.0] - 2026-12-31

- Public files that many people open are answered from Cloudflare's cache for
  up to a minute (up to 8 MB, on your own domain), and are still counted. A
  file you delete or replace may stay visible for up to 60 seconds. Limited
  files, private links, share pages, encrypted and expiring files are never
  cached.
- Files no longer wait for the database every half minute.
- Comments and reactions on share pages show up sooner.

## [1.0.1] - 2026-12-29

- Files, share pages and private links start to load faster, most of all
  after a quiet spell.
- The last download of a limited file shows its size and progress.
- When the account's D1 database can't answer, a Worker that has just been
  in use keeps serving ordinary files and share pages. Limited and private
  links stay closed.

## [1.0.0] - 2026-12-18

First version, set up by Mac, Windows, Linux, iOS and Android Aktar from
their destination settings.

- Serves the bucket's files as they are (ranges, ETags, HEAD), from the R2
  binding or from S3-compatible origins in order.
- View and download counts per file, bots counted apart, first view,
  download limit and comment events for the apps and for ntfy or a webhook.
- Download limits (1 to 100) under `aktar-limited/`; the file is deleted
  after the last allowed download.
- Long private links signed with the edge key, any expiry, closable.
- Comments and reactions on share pages, off per page until turned on,
  rate limited, Turnstile when set up.
- Origins for moving to another bucket while links keep working.
- Redirects for links from another service, used only for missing keys.
- Creates and upgrades its D1 schema itself.
- Never serves a limited key below another folder (such as a copy in the
  bucket's Trash), so it can't be downloaded past its limit.
- `forget` drops a deleted file's counts, events, limit, share page
  settings, comments and reactions.
