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
- **Daemon `quran-autopilot`** — `Dockerfile.node`, three grounded Urdu text
  posts/day for Quran Tafheem, rotating Surah Fussilat 41:19–25.

Routing and daemon definitions live in `vercel.json`. Daemons run in
production only; the container region is `iad1` and `TZ=Asia/Karachi`.

> A plain Vercel Function cannot run the renderer or BullMQ worker: renders take
> minutes and BullMQ needs a persistent native Redis connection.

## Prerequisites

1. **Rotate secrets first.** The Groq key and Facebook page tokens previously
   pasted in chat are exposed. Generate a new Groq key and new Page access
   tokens; do not paste them into chat or commit them.
2. **Postgres** — any hosted instance (Neon, Supabase, Vercel Postgres, etc.).
3. **Redis** — native TCP/TLS Redis 6.2+ with blocking commands. REST-only
   serverless Redis cannot back BullMQ. Use a `redis://` or `rediss://` URL.
4. **Vercel Blob** — create a store and copy its read/write token.
5. **Vercel project** — import `https://github.com/ziq1179/moneyhyped.git`.
   Services and Daemons are currently Beta and must be enabled on the project.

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

Or run `node scripts/cloudSetup.js` as a one-off container/daemon with the same
environment. It only prints page names, never token values.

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
