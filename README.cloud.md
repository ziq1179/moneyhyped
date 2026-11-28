# Cloud deployment (GitHub + Vercel)

This app runs locally with JSON/JSONL files when `DATABASE_URL` is unset. The
cloud build keeps the same HTTP surface and worker, but replaces local state
with Postgres, MP4 storage with Vercel Blob, and long-running processes with
Vercel Daemons.

## What is deployed

- **Service `web`** — `Dockerfile.web`, composer UI + JSON API on port 3000.
- **Daemon `video-worker`** — `Dockerfile.worker`, MoneyPrinterTurbo API +
  BullMQ consumer in one container. Finished MP4s go to Vercel Blob and their
  metadata is indexed in Postgres.
- **Daemon `video-autopilot`** — `Dockerfile.node`, five 9:16 Reels/day for
  Mind Melt Facts, rendered early and scheduled between 09:00–21:00 PKT.
- **Daemon `quran-autopilot`** — `Dockerfile.node`, three grounded 9:16 Urdu
  Reels/day for Quran Tafheem, rotating Surah Fussilat 41:19–25. Narration uses
  `ur-PK-AsadNeural`; each video script comes only from the curated tafseer
  source, never from invented details.

  To render one Reel manually without publishing, run
  `npm.cmd run quran:render -- --ayah 22` (default is the next ayah in state).

Routing and daemon definitions live in `vercel.json`. Daemons run in
production only; the container region is `iad1` and `TZ=Asia/Karachi`.

> A plain Vercel Function cannot run the renderer or BullMQ worker: renders take
> minutes and BullMQ needs a persistent native Redis connection.

## Prerequisites

1. **Rotate secrets first.** The Groq key and Facebook page tokens previously
   pasted in chat are exposed. Generate a new Groq key and new Page access
   tokens; do not paste them into chat or commit them.
2. **Vercel project** — import `https://github.com/ziq1179/moneyhyped.git`.
   Services and Daemons are currently Beta and must be enabled on the project.
3. **Vercel Marketplace storage** — provision the three stores below.

## Simple flow

1. In Vercel, create and connect **Postgres**, **native Redis (TCP/TLS, 6.2+)**,
   and **Blob** to the `moneyhyped` project.
2. Locally, pull the injected values and push all configuration to Vercel:

   ```powershell
   vercel.cmd env pull --project moneyhyped .env.local
   npm.cmd run cloud:env:sync
   ```

3. Bootstrap Postgres and import the rotated page tokens:

   ```powershell
   npm.cmd run cloud:setup -- --force
   ```

4. Deploy:

   ```powershell
   vercel.cmd --prod
   ```

`cloud:env:sync` reads `.env` and `.env.local` but never prints values.

### Vercel Marketplace setup

1. Open the project → **Integrations → Marketplace → Storage**.
2. **Postgres**: install Neon (or Supabase), create a database, and connect it
   to the project. If the provider injects a differently named variable, copy
   its value into `DATABASE_URL`. Append `?sslmode=require` if the provider
   requires TLS.
3. **Redis**: install **Redis** (official Redis Cloud) or Upstash Redis. Create
   a native TCP/TLS database (Redis 6.2+, Essentials/Fixed plan) and connect it.
   Copy the TCP URL into `REDIS_URL` (`rediss://...`). Do **not** use a
   REST-only URL: BullMQ needs persistent connections and blocking commands.
4. **Blob**: **Storage → Blob → Create Store**, then connect it to the project.
   This injects `BLOB_READ_WRITE_TOKEN`.
5. Add the app-specific variables below, then redeploy so every Service and
   Daemon receives them.

### Refresh the Facebook tokens

The current page tokens were minted through the app's long-lived exchange and
report `expires_at: 0` (non-expiring). Keep `FB_APP_ID`, `FB_APP_SECRET`, and a
fresh `FB_USER_ACCESS_TOKEN` in local `.env` so they can be regenerated if a
page role or app permission changes:

```powershell
npm.cmd run fb:token -- --page 1324478354085216
npm.cmd run fb:token -- --page 1360698820465218 --env-key FB_PAGE_TOKEN_1360698820465218
npm.cmd run fb:token -- --page 882471261626431 --env-key FB_PAGE_TOKEN_882471261626431
```

Run `npm.cmd run cloud:env:sync` and `npm.cmd run cloud:setup -- --force` after
rotating so Vercel and Postgres receive the new values. `--force` is required
to replace existing tokens.

## Environment variables

Add every value from `.env.example` to the Vercel project and apply it to all
Services/Daemons. The essential ones are:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres connection string (`?sslmode=require` when needed) |
| `REDIS_URL` | Native Redis URL for BullMQ (`rediss://...` for TLS) |
| `BLOB_READ_WRITE_TOKEN` | Upload/serve rendered MP4s |
| `GROQ_API_KEY` | Rotated Groq key for topic/post phrasing |
| `PEXELS_API_KEY` | Stock footage for renders |
| `FB_PAGE_ACCESS_TOKEN` | Mind Melt Facts bootstrap token |
| `FB_PAGE_TOKEN_1360698820465218` | Quran Tafheem bootstrap token |
| `FB_PAGE_TOKEN_882471261626431` | Moral Values bootstrap token |

Page tokens are copied into Postgres once by `cloudSetup.js`. After rotation,
update them through `POST /api/pages/:id/token` in the UI; values are stored in
Postgres, never in `.env` or Git.

## Bootstrap

After the first deploy, create tables and import any bootstrap tokens:

```bash
# locally, with the same env vars as Vercel
npm.cmd run cloud:setup
```

Or run `node scripts/cloudSetup.js --force` as a one-off container/daemon with
the same environment. It only prints page names, never token values.

## Verify

- `GET /healthz` on the deployed domain → `{ ok: true }`.
- `GET /api/pages` → three pages with `hasToken: true`.
- `GET /api/queue` → `queue: video-upload` and counts.
- `GET /api/videos` → Blob-backed videos after the worker renders one.
- Daemon logs: `cloudWorker` waits for MPT `/openapi.json`, then prints
  `video-upload worker ready`; the autopilots print their daily slot summary.
- Trigger a manual Reel and a standard Video from the composer; both render at
  `9:16` and land on the correct Facebook endpoint (`/video_reels` vs `/videos`).

## Storage layout

| Data | Local | Cloud |
| --- | --- | --- |
| Autopilot/Quran state | `data/*.json` | `app_state` table |
| Page tokens | `.env` | `page_tokens` table |
| Publish history | `data/publish-history.jsonl` | `publish_history` table |
| Rendered videos | `vendor/.../storage/tasks` | Vercel Blob + `videos` table |
| Queue | local Redis | external Redis/BullMQ |

## Notes

- `npm.cmd test` runs all seven smoke suites (Windows PowerShell; plain `npm`
  may be blocked by execution policy).
- The renderer is CPU-only by default and takes roughly 11 minutes per video;
  worker concurrency is 1 to keep memory usage predictable.
- GitHub may warn about two MPT font files slightly over 50 MB. The push still
  succeeds; Git LFS can be added later if desired.
