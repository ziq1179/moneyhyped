# Cloud deployment (GitHub + Vercel)

There are two possible modes. **The active one is the free path.**

## Free path (active)

Rendering stays on this Windows machine. The cloud only holds persistent state
and serves the UI/API:

- **Vercel Service `web`** — `Dockerfile.web`, composer UI + JSON API on port
  3000. `vercel.json` contains **no daemons**, so there is no always-on compute
  charge.
- **Neon free Postgres** — page tokens, publish history, autopilot state, and
  video metadata.
- **Vercel Blob** — finished 9:16 MP4s, 1 GB/month included on Hobby.
- **Local machine** — MoneyPrinterTurbo API (`:8080`), the BullMQ worker, and
  both local autopilots keep generating Reels exactly as before.

> Want the PC to be optional? See [`README.oracle-free.md`](README.oracle-free.md)
> for running the renderer, Redis and autopilots on an always-on Oracle Cloud
> free VM (same code, no paid tier).

Because rendering is local, Vercel does **not** need Redis. The deployed
`/api/queue` reports `unavailable: true` plus `manual: true` and on-demand
trigger counts. The cloud Publish button writes a `manual_triggers` row in
Neon; the local `scripts/cloudWorker.js` polls it, resolves the live page token
from Postgres, and enqueues the render/publish job into local Redis. The token
is never copied into the trigger row. Use the local UI at `:3002` for live
BullMQ counts.

> The paid full-cloud option (8 GiB renderer daemon running 24/7) was removed
> from `vercel.json`. Re-adding it plus Vercel Pro would cost roughly
> $135–$160/month. It is not part of the current setup.

## What was provisioned

| Resource | Plan | Purpose |
| --- | --- | --- |
| Neon `moneyhyped-db` | `free_v3` | Postgres metadata/tokens |
| Vercel Blob `moneyhyped-videos` | Hobby included | Rendered MP4s |
| Vercel project `moneyhyped` | Hobby | UI/API + GitHub deploy |
| Redis | local only | BullMQ queue on this machine |

No paid resources are enabled.

## One-time setup commands

These were used to provision the current setup and are kept here for reference:

```powershell
vercel.cmd integration accept-terms neon --yes
vercel.cmd integration add neon --name moneyhyped-db --billing-plan free_v3 --meta region=iad1 --meta auth=false -e production -e preview -e development --no-env-pull

vercel.cmd storage create moneyhyped-videos --type blob --access public --region iad1
vercel.cmd storage connect moneyhyped-videos --auth token --add-rw-token -y

vercel.cmd env pull --project moneyhyped .env.local
npm.cmd run cloud:local-env
npm.cmd run cloud:env:sync
npm.cmd run cloud:setup -- --force
vercel.cmd --prod
```

`cloud:local-env` copies `DATABASE_URL`, `BLOB_READ_WRITE_TOKEN`,
`GROQ_API_KEY`, and `PEXELS_API_KEY` into local `.env` without printing them.
`cloud:env:sync` pushes the same app configuration to Vercel as secrets, but
skips local-only keys such as `REDIS_URL` and the local MPT port.

## Local services after the free-path switch

Restart the local worker with the cloud-storage bridge so renders are indexed in
Neon and uploaded to Blob:

```powershell
$env:MPT_START_API = 'false'
$env:MPT_API_URL = 'http://127.0.0.1:8080'
node scripts/cloudWorker.js
```

`scripts/cloudWorker.js` deliberately reuses the already-running MPT API at
`:8080`. Keep `scripts/autopilot.js` and `scripts/quranAutopilot.js` running as
before; they still enqueue to local Redis.

The local UI can also use cloud storage:

```powershell
node scripts/cloudPublishUi.js   # PORT from .env (default 3002 locally)
```

## Generate & publish a Reel on demand

The composer has a **Generate & publish** card with two options:

- **Topic Reel** — MoneyPrinterTurbo writes the narration from a user topic
  (Groq-backed, same as the autopilot).
- **Quran Ayah Reel** — ayah 19–25 of Surah Fussilat; the Urdu narration is
  copied verbatim from `config/quran-fussilat-19-35.json`, never invented by a
  model. Title and caption are filled from the curated source.

From the deployed UI the request is stored as a manual trigger; the local
worker renders it and publishes when the PC is online. Schedule requests use
the same 10-minute to 29-day window as existing-video publishes. `cloud:env:sync`
explicitly skips the `YOUTUBE_*` keys.

## Manual YouTube Shorts (local credentials only)

The **Destination → YouTube Shorts** control publishes an existing 9:16 MP4 or
generates a fresh Short through the same local renderer. It is deliberately
manual-only: neither autopilot posts to YouTube, and no `YOUTUBE_*` value is
ever added to Vercel.

Uploads use the direct YouTube Data API v3 with an OAuth refresh token. The
flow is refresh access token → `videos.insert` resumable init → chunked `PUT`.
`#shorts` is added to the title and description when missing. Immediate uploads
are `public`; scheduled uploads are uploaded as `private` with `publishAt`,
which YouTube requires for scheduled publishing. The same 10-minute to 29-day
window applies. A normal `videos.insert` costs 1,600 quota units of the free
10,000/day allowance, so manual-only use is intentional.

One-time connection on this PC:

1. In Google Cloud Console, enable **YouTube Data API v3** and create an OAuth
   client of type **Desktop app**.
2. Add `http://127.0.0.1:8090/oauth2callback` as an authorized redirect URI.
3. Put `YOUTUBE_CLIENT_ID` and `YOUTUBE_CLIENT_SECRET` in local `.env`.
4. Run:

   ```powershell
   npm.cmd run yt:token
   ```

5. Approve the `youtube.upload` scope in the browser that opens. The helper
   writes `YOUTUBE_REFRESH_TOKEN` to local `.env` and never prints token values.
6. Restart `node scripts/cloudWorker.js` (or `node scripts/publishUi.js`) so the
   worker picks up the new credentials.

For a deployed request, the `manual_triggers` row contains only
`platform: "youtube"` plus the video/script metadata — no page id, page token,
or YouTube credential. The local worker resolves the YouTube credential from
its own `.env` and writes the result back to Neon, including the Short URL.

Permanent faults (missing/invalid credentials, quota exhaustion, malformed
metadata) are marked unrecoverable and are not retried. Transport errors and
HTTP 429/5xx use the same exponential backoff as Facebook jobs.

## Refresh the Facebook tokens

The page tokens were minted through the long-lived exchange and report
`expires_at: 0`. Keep `FB_APP_ID`, `FB_APP_SECRET`, and a fresh
`FB_USER_ACCESS_TOKEN` in local `.env` so they can be regenerated if a page role
or app permission changes:

```powershell
npm.cmd run fb:token -- --page 1324478354085216
npm.cmd run fb:token -- --page 1360698820465218 --env-key FB_PAGE_TOKEN_1360698820465218
npm.cmd run fb:token -- --page 882471261626431 --env-key FB_PAGE_TOKEN_882471261626431
```

Then run `npm.cmd run cloud:env:sync` and
`npm.cmd run cloud:setup -- --force` so Vercel and Postgres receive the new
values. `--force` is required to replace existing tokens.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Neon Postgres connection string (`?sslmode=require`) |
| `BLOB_READ_WRITE_TOKEN` | Upload/serve rendered MP4s |
| `GROQ_API_KEY` | Rotated Groq key for topic/post phrasing |
| `PEXELS_API_KEY` | Stock footage for renders |
| `FB_PAGE_ACCESS_TOKEN` | Mind Melt Facts bootstrap token |
| `FB_PAGE_TOKEN_1360698820465218` | Quran Tafheem bootstrap token |
| `FB_PAGE_TOKEN_882471261626431` | Moral Values bootstrap token |
| `REDIS_URL` | Local only (`redis://127.0.0.1:6379`), never pushed to Vercel |
| `YOUTUBE_CLIENT_ID` | Local only; Google Cloud Desktop OAuth client id |
| `YOUTUBE_CLIENT_SECRET` | Local only; Google Cloud Desktop OAuth client secret |
| `YOUTUBE_REFRESH_TOKEN` | Local only; captured by `npm.cmd run yt:token` |

Page tokens are copied into Postgres once by `cloudSetup.js`. After rotation,
update them through `POST /api/pages/:id/token` in the UI; values are stored in
Postgres, never in `.env` or Git.

## Verify

- `GET /healthz` on the deployed Vercel domain → `{ ok: true }`.
- `GET /api/pages` → three pages with `hasToken: true`.
- `GET /api/videos` → Blob-backed videos after the local worker renders one.
- `GET /api/queue` on Vercel → `unavailable: true`, `manual: true`, trigger counts.
- `GET /api/triggers` on Vercel → on-demand requests with queued/active/done status.
- Local `:3002/api/queue` → live BullMQ counts from local Redis.
- Trigger a Reel or standard Video from either composer; both render at `9:16`
  and land on the correct Facebook endpoint (`/video_reels` vs `/videos`).
- Generate a topic Reel and a grounded Quran ayah Reel from the new
  **Generate & publish** card. From the deployed UI the job is picked up by the
  local worker when it is online.
- With YouTube connected locally, submit a Short with **Destination → YouTube
  Shorts** and confirm the history row shows `YouTube Shorts`, `Short · 9:16`,
  and a `youtube.com/shorts/...` link. Scheduled Shorts stay private until
  `publishAt`.

## Storage layout

| Data | Local | Cloud |
| --- | --- | --- |
| Autopilot/Quran state | `data/*.json` | `app_state` table (after cloud worker) |
| Page tokens | `.env` | `page_tokens` table |
| Publish history | `data/publish-history.jsonl` | `publish_history` table |
| Rendered videos | `vendor/.../storage/tasks` | Vercel Blob + `videos` table |
| On-demand publish | local Redis job | `manual_triggers` table + local worker |
| YouTube credentials | local `.env` only | not stored or deployed |
| Queue | local Redis | not deployed on the free path |

## Notes

- `npm.cmd test` runs all eight smoke suites (Windows PowerShell; plain `npm`
  may be blocked by execution policy). The YouTube suite mocks Google, so no
  live account or quota is consumed.
- The renderer is CPU-only by default and takes roughly 11 minutes per video;
  worker concurrency is 1 to keep memory usage predictable.
- GitHub may warn about two MPT font files slightly over 50 MB. The push still
  succeeds; Git LFS can be added later if desired.
- To render one grounded Quran Reel manually without publishing:
  `npm.cmd run quran:render -- --ayah 22`.
