# Run the renderer on an always-on Oracle Cloud free VM

Goal: keep the current free architecture (Vercel UI/API + Neon + Vercel Blob)
but move the **renderer + BullMQ worker + autopilots** off your Windows PC onto
an always-on Linux box. After this, your PC can be shut down and posts still
render and publish.

Nothing here costs money on the Oracle Always Free tier (a card is used for
identity verification only). The same steps work on any $5 Linux VPS — just
skip the Oracle-specific console parts.

```
Vercel (UI/API) ──► Neon Postgres ──► Vercel Blob
                         ▲
                         │ (worker polls manual triggers, writes history)
        Oracle VM ───────┘
        ├─ redis-server            (BullMQ queue)
        ├─ MoneyPrinterTurbo :8080 (FFmpeg rendering)
        ├─ scripts/cloudWorker.js  (renders, uploads, publishes)
        ├─ scripts/autopilot.js    (Mind Melt, 5 Reels/day)
        └─ scripts/quranAutopilot.js (Quran Tafheem, 3 Reels + 2 text/day)
```

> Only one machine may run the worker + autopilots at a time. Once the VM is
> live, stop these on the PC, otherwise you can double-post.

---

## 1. Create the VM (Oracle Always Free)

1. Sign in at <https://cloud.oracle.com> and pick a home region (e.g. Mumbai or
   Dubai — close to Pakistan).
2. **Compute → Instances → Create instance**.
3. Image: **Ubuntu 24.04** (Redis 7, good defaults).
4. Shape: **Ampere → VM.Standard.A1.Flex**, **4 OCPUs / 24 GB** (this is the
   Always Free allowance; it is enough for 9:16 short reels).
5. Add your **SSH public key** (or let Oracle generate a key pair and download
   the private key).
6. Create, then note the **public IP**.

ARM (aarch64) note: the stack is pure Python + FFmpeg + Node and has ARM wheels.
If a pinned package lacks an aarch64 wheel during install, either install it
from source or use an x86 VPS. The Always Free AMD micro shape (1 GB RAM) is
too small for rendering.

## 2. Open only SSH

In **Networking → VCN → Security Lists → Default Security List**, ensure ingress
allows TCP **22** from your IP. Do **not** expose ports 6379 (Redis) or 8080
(renderer) to the internet — the worker and renderer talk over localhost.

```bash
ssh ubuntu@<PUBLIC_IP>
```

## 3. Install system packages

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git ffmpeg redis-server curl build-essential

# Redis (local only)
sudo sed -i 's/^bind .*/bind 127.0.0.1 ::1/' /etc/redis/redis.conf
sudo systemctl enable --now redis-server
redis-cli ping        # -> PONG

# Node 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v && npm -v

# uv (Python env manager used by MoneyPrinterTurbo)
curl -LsSf https://astral.sh/uv/install.sh | sh
source "$HOME/.local/bin/env"
```

Optional but recommended on 24 GB: add an 8 GB swap file so a heavy render
never gets OOM-killed.

```bash
sudo fallocate -l 8G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

## 4. Put the code on the VM

```bash
sudo mkdir -p /opt/moneyprinter
sudo chown "$USER":"$USER" /opt/moneyprinter
git clone https://github.com/ziq1179/moneyhyped.git /opt/moneyprinter
cd /opt/moneyprinter
npm ci
```

## 5. Python environment for MoneyPrinterTurbo

```bash
cd /opt/moneyprinter/vendor/MoneyPrinterTurbo
uv venv --python 3.11
source .venv/bin/activate
uv pip install -r requirements.txt
deactivate
```

Test that it starts (create `config.toml` first in step 6, or copy your PC's
`vendor/MoneyPrinterTurbo/config.toml`). Quick check:

```bash
cd /opt/moneyprinter/vendor/MoneyPrinterTurbo
.venv/bin/python -c "import moviepy, faster_whisper, edge_tts; print('ok')"
```

## 6. Copy secrets and state from the PC (never commit these)

Copy **`.env`** and the autopilot state so rotation and “already posted today”
carry over:

```bash
# run on your PC, from the repo folder
scp .env ubuntu@<PUBLIC_IP>:/opt/moneyprinter/.env
scp data/autopilot-state.json ubuntu@<PUBLIC_IP>:/opt/moneyprinter/data/
scp data/quran-autopilot-state.json ubuntu@<PUBLIC_IP>:/opt/moneyprinter/data/
```

Then edit `/opt/moneyprinter/.env` on the VM so the local-only values point at
the VM:

```dotenv
TZ=Asia/Karachi
REDIS_URL=redis://127.0.0.1:6379
MPT_API_URL=http://127.0.0.1:8080
MPT_LISTEN_HOST=127.0.0.1
MPT_LISTEN_PORT=8080
# Set false because the renderer runs as its own systemd service below.
MPT_START_API=false

# Already needed by the worker (copy from the PC, do not regenerate):
DATABASE_URL=...
BLOB_READ_WRITE_TOKEN=...
GROQ_API_KEY=...
PEXELS_API_KEY=...

# Required by the plain local autopilots (they read tokens from .env):
FB_PAGE_ACCESS_TOKEN=...
FB_PAGE_TOKEN_1360698820465218=...
# Optional, only if you post to Moral Values:
# FB_PAGE_TOKEN_882471261626431=...

# YouTube stays local-only; copy from the PC. To mint a fresh one, see step 10.
YOUTUBE_CLIENT_ID=...
YOUTUBE_CLIENT_SECRET=...
YOUTUBE_REFRESH_TOKEN=...
```

Generate the renderer config from `.env` (the worker also does this on every
start):

```bash
cd /opt/moneyprinter && node scripts/writeMptConfig.js
```

Important: `TZ=Asia/Karachi` keeps the 09:00–21:00 / 08:00–20:00 posting windows
and the daily “generate at 04:00/04:30” checks correct on the server clock.

## 7. Run everything as systemd services

Create these unit files with `sudo nano /etc/systemd/system/<name>.service`.

**`moneyprinter-mpt.service`** — the renderer:

```ini
[Unit]
Description=MoneyPrinterTurbo API
After=network-online.target redis-server.service
Wants=network-online.target

[Service]
User=ubuntu
WorkingDirectory=/opt/moneyprinter/vendor/MoneyPrinterTurbo
EnvironmentFile=/opt/moneyprinter/.env
ExecStart=/opt/moneyprinter/vendor/MoneyPrinterTurbo/.venv/bin/python main.py
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

**`moneyprinter-worker.service`** — BullMQ consumer + cloud bridge + manual
triggers:

```ini
[Unit]
Description=MoneyPrinter upload worker
After=network-online.target redis-server.service moneyprinter-mpt.service
Wants=network-online.target

[Service]
User=ubuntu
WorkingDirectory=/opt/moneyprinter
EnvironmentFile=/opt/moneyprinter/.env
ExecStart=/usr/bin/node scripts/cloudWorker.js
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

**`moneyprinter-autopilot.service`** — Mind Melt Facts (5 Reels/day):

```ini
[Unit]
Description=Mind Melt Facts autopilot
After=network-online.target redis-server.service moneyprinter-worker.service

[Service]
User=ubuntu
WorkingDirectory=/opt/moneyprinter
EnvironmentFile=/opt/moneyprinter/.env
ExecStart=/usr/bin/node scripts/autopilot.js
Restart=always
RestartSec=30

[Install]
WantedBy=multi-user.target
```

**`moneyprinter-quran.service`** — Quran Tafheem (3 Reels + 2 text/day):

```ini
[Unit]
Description=Quran Tafheem autopilot
After=network-online.target redis-server.service moneyprinter-worker.service

[Service]
User=ubuntu
WorkingDirectory=/opt/moneyprinter
EnvironmentFile=/opt/moneyprinter/.env
ExecStart=/usr/bin/node scripts/quranAutopilot.js
Restart=always
RestartSec=30

[Install]
WantedBy=multi-user.target
```

Enable and start:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now moneyprinter-mpt moneyprinter-worker \
  moneyprinter-autopilot moneyprinter-quran
```

## 8. Verify

```bash
systemctl status moneyprinter-mpt moneyprinter-worker \
  moneyprinter-autopilot moneyprinter-quran --no-pager

# renderer is up
curl -s http://127.0.0.1:8080/openapi.json >/dev/null && echo "MPT ok"

# queue is reachable and empty
node -e "require('./lib/loadEnv').loadEnv('.env'); const {Queue}=require('bullmq'); \
const q=new Queue(process.env.UPLOAD_QUEUE_NAME||'video-upload',{connection:{url:process.env.REDIS_URL}}); \
q.getJobCounts().then(c=>{console.log(c);return q.close()})"

# preview today's Urdu posts without posting
node scripts/quranAutopilot.js --once --dry-run
```

Then watch logs during the first scheduled batch:

```bash
journalctl -u moneyprinter-worker -f
journalctl -u moneyprinter-autopilot -f
journalctl -u moneyprinter-quran -f
```

Also confirm the deployed UI works end-to-end: `/healthz` on the Vercel domain
returns `{ "ok": true }`, and a **Generate & publish** request from the deployed
composer gets picked up by the VM worker (it polls `manual_triggers` in Neon).

## 9. Stop the PC services

Only after the VM is confirmed working, stop the PC copies so you don’t
double-post:

- Stop `scripts/cloudWorker.js`, `scripts/autopilot.js`,
  `scripts/quranAutopilot.js` (and the MPT API if you started it separately).
- You can keep `scripts/cloudPublishUi.js` on the PC for a local live queue view,
  but it must point at the VM’s Redis, which is not exposed. Simplest is to use
  the deployed UI and `journalctl` on the VM instead.

## 10. YouTube credentials on the VM

The OAuth helper opens a browser, so the easy path is:

1. On the PC, keep `YOUTUBE_CLIENT_ID` / `YOUTUBE_CLIENT_SECRET` in `.env`.
2. Run `npm run yt:token` and approve in the browser.
3. Copy only `YOUTUBE_REFRESH_TOKEN` into the VM’s `.env`
   (`scp` or paste), then `sudo systemctl restart moneyprinter-worker`.

Never put YouTube values in Vercel.

---

## Optional: keep the state in Postgres instead of local JSON

Steps 7 use the plain `scripts/autopilot.js` / `scripts/quranAutopilot.js`,
which keep state in `data/*.json` and read Facebook tokens from `.env` — exactly
what the PC does today. If you would rather keep config/state/tokens only in
Neon, run these instead of the two autopilot units:

```ini
ExecStart=/usr/bin/node scripts/cloudAutopilot.js
ExecStart=/usr/bin/node scripts/cloudQuranAutopilot.js
```

They use the Postgres config/state stores and the cloud page registry, so no
`FB_PAGE_*` values are needed in `.env`. Do not run both variants at once.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `EPERM` / permission errors on `storage/` | `sudo chown -R ubuntu:ubuntu /opt/moneyprinter` |
| Worker restarts every few seconds | `journalctl -u moneyprinter-worker -n 100` — usually a missing `.env` key or Redis not running |
| `FB_INVALID_SCHEDULE` after a late start | Keep ≥45 min lead; the scheduler already enforces this. Don’t run a batch too close to the window end |
| Renders very slow / OOM | Confirm you have the 4 OCPU / 24 GB shape and swap; worker concurrency is intentionally 1 |
| `Cannot find module` after `git pull` | `npm ci` again; new deps may have been added |
| YouTube upload 401/invalid_grant | Refresh token expired or copied wrong — re-run `npm run yt:token` on the PC and copy again |

## Cost recap

| Piece | Where | Cost |
| --- | --- | --- |
| UI/API | Vercel Hobby | $0 |
| Database | Neon free | $0 |
| Video storage | Vercel Blob (1 GB/mo) | $0 |
| Queue + renderer + worker | Oracle Always Free (A1) | $0 |
| Facebook/YouTube APIs | — | $0 |

The free Blob tier (1 GB/month) is the main ceiling; the cleanup script removes
artifacts older than ~2 days:

```bash
node scripts/cleanupVideos.js --days 2 --dry-run
node scripts/cleanupVideos.js --days 2 --apply
```
