# AppleConnect

A small, self-hosted **App Store Connect dashboard** — see your apps' **downloads, territories, and in-app purchases** at a glance, as a mobile-friendly installable PWA, with a clean JSON API you can wire into your own automations.

- 🔑 **Your `.p8` key never touches the browser.** The JWT is generated server-side and Apple is called directly — no third-party CORS proxy.
- 📱 **Mobile-first PWA** — installable, dark Apple-style UI, optional web-push notifications.
- 📊 **Periods**: last 24h / 7d / 30d / all-time, with a totals banner (downloads · IAP · $ earned).
- 💵 **Earnings in a single currency (USD)** — Apple reports proceeds per storefront currency; AppleConnect converts them via daily FX.
- 🌍 **Per-territory** downloads and IAP counts.
- 🤖 **JSON API** for cron jobs / bots (e.g. a daily "what sold yesterday" summary).
- 🟢 Shows **only live (READY_FOR_SALE) apps** by default.

<p align="center"><img src="docs/screenshot.png" alt="AppleConnect dashboard — all-time view with totals banner and per-territory downloads/IAP" width="420"></p>

---

## How it works

```
browser / PWA ─┐
               ├─→  Node/Express (server.js) ──→ App Store Connect API
cron / bot  ───┘         │  - ES256 JWT from your .p8 (server-side)
                         │  - parses the gzipped Sales & Trends report
                         │  - rolls up downloads / territories / IAP / USD earnings
                         │  - caches finalized reports on disk (fast "all-time")
                         └─→ static PWA + web push
```

- `server.js` — Express app: JSON API + static PWA + web push.
- `lib/asc.js` — JWT, ASC API client, report parsing/rollup, FX conversion.
- `public/` — the PWA (vanilla JS, no build step).

## Prerequisites

1. **App Store Connect API key** — App Store Connect → *Users and Access → Integrations → App Store Connect API* → generate a key. **Role must be Admin, Finance, or Sales** (lesser roles get `403` on sales reports). Download the `AuthKey_XXXXXXXXXX.p8` (you can only download it once). Note the **Key ID** and **Issuer ID**.
2. **Vendor Number** — App Store Connect → *Payments and Financial Reports* (8-digit). Required for downloads/territories/sales.
3. **Node ≥ 18** (bare-metal) or **Docker**.

---

## Quick start — Docker (recommended)

```bash
git clone https://github.com/stanleyswiss/appleconnect.git
cd appleconnect
cp .env.example .env            # fill in Issuer/Key/Vendor, generate API_TOKEN + VAPID keys
mkdir -p secrets && cp /path/to/AuthKey_XXXXXXXXXX.p8 secrets/
# point ASC_P8_PATH in .env at /app/secrets/AuthKey_XXXXXXXXXX.p8
docker compose up -d --build
```

Generate the secrets the `.env` needs:
```bash
openssl rand -hex 24                 # → API_TOKEN
docker run --rm node:22-alpine sh -c "npm i -g web-push >/dev/null 2>&1; web-push generate-vapid-keys"  # → VAPID keys
```
Open <http://localhost:3010>. For access beyond localhost (and for web push), put it behind HTTPS — see **Reverse proxy** below.

## Quick start — bare metal

```bash
git clone https://github.com/stanleyswiss/appleconnect.git
cd appleconnect
./scripts/install.sh             # installs deps, generates secrets, writes .env interactively
npm start
# or install a systemd service:
./scripts/install.sh --systemd
```

---

## Configuration (`.env`)

| Variable | Required | Notes |
|---|---|---|
| `ASC_ISSUER_ID` | yes | Issuer ID (UUID) |
| `ASC_KEY_ID` | yes | Key ID |
| `ASC_P8_PATH` | yes | Absolute path to the `.p8` |
| `ASC_VENDOR_NUMBER` | for sales | Enables downloads/territories/IAP sales |
| `ASC_HISTORY_FLOOR` | no | `YYYY-MM`, month before your first release (default `2025-01`) |
| `API_TOKEN` | yes\* | Shared token (`openssl rand -hex 24`) |
| `API_REQUIRE_TOKEN` | no | `0` to disable the token (only if you restrict access at the network layer) |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | for push | `npm run genkeys` |
| `PORT` / `HOST` | no | default `3010` / `127.0.0.1` (Docker uses `0.0.0.0`) |

\* required unless `API_REQUIRE_TOKEN=0`.

## Reverse proxy / HTTPS

Templates in [`deploy/`](deploy):
- `nginx.conf.example` — public HTTPS via Let's Encrypt (`certbot --nginx`).
- `nginx-lan-only.conf.example` — keep the public cert but **allow only your LAN** (pair with `API_REQUIRE_TOKEN=0` for a no-prompt home dashboard).
- `appleconnect.service.example` — systemd unit.

HTTPS is recommended: installable PWA + web push require a secure origin (localhost is exempt for local testing).

---

## API

All endpoints are under `/api`. Auth: `Authorization: Bearer <API_TOKEN>` or `?token=<API_TOKEN>` (omit if `API_REQUIRE_TOKEN=0`).

| Endpoint | Description |
|---|---|
| `GET /api/health` | `{ ok, vendorConfigured, pushEnabled }` |
| `GET /api/apps` | live apps (`?all=1` to include not-yet-distributed) |
| `GET /api/apps/:id/iaps` | in-app purchase catalog |
| `GET /api/report?period=24h\|7d\|30d\|all` | aggregated rollup (default `24h`); or `?date=YYYY-MM-DD` for one day |
| `GET /api/summary?period=…` | apps + report + IAP catalogs in one call (used by the UI) |
| `GET /api/push/key` · `POST /api/push/subscribe` · `POST /api/push/send` | web push |

`/api/report` shape:
```json
{ "period":"all", "label":"All time", "range":{"from":"2025-01","to":"2026-06-18"},
  "available":true, "empty":false, "partial":true,
  "byApp": { "<adamId>": {
      "title":"My App", "downloads":37, "iapUnits":5,
      "earnUSD":6.15, "earn":{"USD":2.80,"CHF":1.30},
      "territories":[{"code":"US","name":"United States","dl":7,"iap":2,"earnUSD":2.80}] } },
  "totals": { "downloads":47, "iapUnits":7, "earnUSD":6.15 } }
```

Example — a daily "what sold yesterday" job:
```bash
BASE=https://appstats.example.com ; TOKEN=...
curl -s "$BASE/api/report?period=24h&token=$TOKEN"      # yesterday
curl -s "$BASE/api/report?period=all&token=$TOKEN"       # lifetime
# optional push to your phone:
curl -s -X POST "$BASE/api/push/send?token=$TOKEN" -H 'content-type: application/json' \
  -d '{"title":"App Store — yesterday","body":"42 downloads · 3 IAP · $5.20"}'
```

## Notes & caveats

- **Earnings are net developer proceeds** (after Apple's cut), converted to USD via [open.er-api.com](https://open.er-api.com) (cached daily in `data/fx.json`). Apple's "Sales" figure is *gross*. Per-currency amounts are kept in `earn`.
- **Apple's cadence:** the daily Sales report publishes ~08:00 US-Pacific the next day. `partial:true` / `available:false` means the most recent day isn't published yet.
- **Deprecation:** Apple is winding down the legacy Sales & Trends *Trends reports* (UI dashboards deprecate mid-2026; new Trends reports stop in 2027). This project reads the `salesReports` API; a future version may migrate to the newer **Analytics Reports API**.
- **Security:** keep `.p8`, `.env`, and `API_TOKEN` private (they're git-ignored). Don't expose the dashboard publicly without the token (or a network restriction).

## License

MIT — see [LICENSE](LICENSE).
