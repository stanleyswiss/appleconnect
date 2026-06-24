// AppleConnect — server-side dashboard for App Store Connect stats.
// Serves a mobile PWA + a token-protected JSON API (consumed by the dashboard
// and by Hermes' morning-report cron). The .p8 key never leaves the server.

import express from "express";
import webpush from "web-push";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listApps, listIaps, getDailyReport, getPeriodReport, yesterdayUTC } from "./lib/asc.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

const cfg = {
  issuerId: process.env.ASC_ISSUER_ID,
  keyId: process.env.ASC_KEY_ID,
  p8Path: process.env.ASC_P8_PATH,
  vendorNumber: process.env.ASC_VENDOR_NUMBER || "",
};
const PORT = process.env.PORT || 3010;
const API_TOKEN = process.env.API_TOKEN || "";

// ── web push (VAPID) ─────────────────────────────────────────────────────────
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || "";
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || "";
const pushEnabled = Boolean(VAPID_PUBLIC && VAPID_PRIVATE);
if (pushEnabled) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || "mailto:admin@example.com",
    VAPID_PUBLIC,
    VAPID_PRIVATE
  );
}
const SUBS_FILE = path.join(DATA_DIR, "subscriptions.json");
const loadSubs = () => {
  try {
    return JSON.parse(fs.readFileSync(SUBS_FILE, "utf8"));
  } catch {
    return [];
  }
};
const saveSubs = (s) => fs.writeFileSync(SUBS_FILE, JSON.stringify(s, null, 2));

// ── tiny TTL cache ───────────────────────────────────────────────────────────
const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttlMs) return hit.v;
  const v = await fn();
  cache.set(key, { t: Date.now(), v });
  return v;
}

// bundleId → adamId map, used to fold IAP sales into their parent app
async function getParentMap() {
  const apps = await cached("apps", 10 * 60e3, () => listApps(cfg));
  return Object.fromEntries(apps.map((a) => [a.bundleId, a.adamId]));
}

const app = express();
app.use(express.json({ limit: "1mb" }));
app.set("trust proxy", true);

// ── auth ─────────────────────────────────────────────────────────────────────
// Token required by default (send `Authorization: Bearer <API_TOKEN>` or
// `?token=<API_TOKEN>`; the dashboard prompts for it once and stores it).
// If you instead restrict access at the network layer (LAN-only, VPN, or a
// reverse proxy with allow/deny) and want no in-app prompt, set
// API_REQUIRE_TOKEN=0 to open the API to whoever can already reach it.
function requireToken(req, res, next) {
  if (process.env.API_REQUIRE_TOKEN === "0") return next();
  if (!API_TOKEN) return res.status(500).json({ error: "API_TOKEN not set (or set API_REQUIRE_TOKEN=0)" });
  const hdr = req.headers.authorization || "";
  const bearer = hdr.startsWith("Bearer ") ? hdr.slice(7) : null;
  if ((bearer || req.query.token) === API_TOKEN) return next();
  res.status(401).json({ error: "unauthorized" });
}

// ── API ──────────────────────────────────────────────────────────────────────
const api = express.Router();
api.use(requireToken);

api.get("/health", (_req, res) =>
  res.json({
    ok: true,
    vendorConfigured: Boolean(cfg.vendorNumber),
    pushEnabled,
    time: new Date().toISOString(),
  })
);

// Live (READY_FOR_SALE) apps only by default; ?all=1 includes not-yet-distributed.
api.get("/apps", async (req, res, next) => {
  try {
    const all = await cached("apps", 10 * 60e3, () => listApps(cfg));
    res.json({ apps: req.query.all ? all : all.filter((a) => a.live) });
  } catch (e) {
    next(e);
  }
});

api.get("/apps/:id/iaps", async (req, res, next) => {
  try {
    res.json({ iaps: await cached(`iaps:${req.params.id}`, 10 * 60e3, () => listIaps(cfg, req.params.id)) });
  } catch (e) {
    next(e);
  }
});

// Sales rollup — the endpoint Hermes calls.
//   ?period=24h|7d|30d|all   → aggregated rollup (default behaviour for Hermes too)
//   ?date=YYYY-MM-DD         → a single day (default: yesterday)
// ?fresh=1 bypasses cache.
api.get("/report", async (req, res, next) => {
  try {
    const ttl = req.query.fresh ? 0 : 30 * 60e3;
    const pm = await getParentMap();
    if (req.query.period) {
      const p = req.query.period;
      res.json(await cached(`period:${p}`, ttl, () => getPeriodReport(cfg, p, pm)));
    } else {
      const date = req.query.date || yesterdayUTC();
      res.json(await cached(`report:${date}`, ttl, () => getDailyReport(cfg, date, pm)));
    }
  } catch (e) {
    next(e);
  }
});

// One-shot payload for the dashboard: live apps + period rollup + iap catalogs.
// ?period=24h|7d|30d|all (default 24h) · ?all=1 includes not-distributed apps.
api.get("/summary", async (req, res, next) => {
  try {
    const period = req.query.period || "24h";
    const ttl = req.query.fresh ? 0 : 30 * 60e3;
    const allApps = await cached("apps", 10 * 60e3, () => listApps(cfg));
    const apps = req.query.all ? allApps : allApps.filter((a) => a.live);
    const pm = Object.fromEntries(allApps.map((a) => [a.bundleId, a.adamId]));
    const report = await cached(`period:${period}`, ttl, () => getPeriodReport(cfg, period, pm));
    const iaps = {};
    await Promise.all(
      apps.map(async (a) => {
        iaps[a.id] = await cached(`iaps:${a.id}`, 10 * 60e3, () => listIaps(cfg, a.id));
      })
    );
    res.json({ period, date: report.range?.to, apps, report, iaps });
  } catch (e) {
    next(e);
  }
});

// ── push ───────────────────────────────────────────────────────────────────
api.get("/push/key", (_req, res) => res.json({ key: VAPID_PUBLIC, enabled: pushEnabled }));

api.post("/push/subscribe", (req, res) => {
  const sub = req.body;
  if (!sub || !sub.endpoint) return res.status(400).json({ error: "invalid subscription" });
  const subs = loadSubs();
  if (!subs.find((s) => s.endpoint === sub.endpoint)) {
    subs.push(sub);
    saveSubs(subs);
  }
  res.json({ ok: true, count: subs.length });
});

api.post("/push/unsubscribe", (req, res) => {
  const { endpoint } = req.body || {};
  saveSubs(loadSubs().filter((s) => s.endpoint !== endpoint));
  res.json({ ok: true });
});

// Trigger a push to all subscribed devices. Hermes can POST here after the
// morning report. Body: { title, body, url? }
api.post("/push/send", async (req, res) => {
  if (!pushEnabled) return res.status(503).json({ error: "push not configured" });
  const { title = "AppleConnect", body = "", url = "/" } = req.body || {};
  const payload = JSON.stringify({ title, body, url });
  const subs = loadSubs();
  let sent = 0;
  const dead = [];
  await Promise.all(
    subs.map(async (s) => {
      try {
        await webpush.sendNotification(s, payload);
        sent++;
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) dead.push(s.endpoint);
      }
    })
  );
  if (dead.length) saveSubs(subs.filter((s) => !dead.includes(s.endpoint)));
  res.json({ ok: true, sent, removed: dead.length });
});

app.use("/api", api);

// ── static PWA ───────────────────────────────────────────────────────────────
app.use(
  express.static(path.join(__dirname, "public"), {
    setHeaders: (res, p) => {
      if (p.endsWith("sw.js")) res.setHeader("Cache-Control", "no-cache");
    },
  })
);

// ── error handler ────────────────────────────────────────────────────────────
app.use((err, _req, res, _next) => {
  console.error(err.message);
  res.status(err.status || 500).json({ error: err.message });
});

// Bind to 127.0.0.1 by default (run behind a reverse proxy). Docker sets
// HOST=0.0.0.0 so the mapped port is reachable.
const HOST = process.env.HOST || "127.0.0.1";
app.listen(PORT, HOST, () =>
  console.log(`AppleConnect on http://${HOST}:${PORT} (vendor=${cfg.vendorNumber ? "set" : "MISSING"}, push=${pushEnabled})`)
);
