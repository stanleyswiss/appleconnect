// App Store Connect API client — server-side.
// Generates an ES256 JWT from the .p8 key, calls the ASC API, parses the
// gzipped Sales & Trends TSV, and rolls it up into the shape the dashboard /
// Hermes care about: new downloads, territories, in-app purchases.

import crypto from "node:crypto";
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BASE = "https://api.appstoreconnect.apple.com";
// Persistent cache for finalized (immutable) sales reports — makes "all-time" cheap.
const CACHE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "rc");
const FX_FILE = path.join(CACHE_DIR, "..", "fx.json");

// ── FX: convert per-storefront proceeds to a single USD figure ───────────────
// Apple's own dashboard shows a single USD number; raw reports are per local
// currency. We fetch daily USD rates (free, no key) and cache them.
const FX_FALLBACK = { USD: 1, EUR: 0.92, CHF: 0.88, GBP: 0.79, AUD: 1.5, CAD: 1.37, JPY: 158, PEN: 3.7, BGN: 1.8, MXN: 18, BRL: 5.4, INR: 84, CNY: 7.2, KRW: 1350, NZD: 1.65, SEK: 10.5, NOK: 10.8, DKK: 6.9, PLN: 4, ZAR: 18, AED: 3.67, SGD: 1.34, HKD: 7.8, TRY: 35, RUB: 90 };
let _fx = { rates: null, t: 0 };
async function loadFxRates() {
  const fresh = (t) => Date.now() - t < 18 * 3600e3;
  if (_fx.rates && fresh(_fx.t)) return _fx.rates;
  try {
    const d = JSON.parse(fs.readFileSync(FX_FILE, "utf8"));
    if (d.rates && fresh(d.t)) return (_fx = d).rates;
  } catch { /* miss */ }
  try {
    const r = await fetch("https://open.er-api.com/v6/latest/USD");
    const j = await r.json();
    if (j?.result === "success" && j.rates) {
      _fx = { rates: j.rates, t: Date.now() };
      try { fs.mkdirSync(path.dirname(FX_FILE), { recursive: true }); fs.writeFileSync(FX_FILE, JSON.stringify(_fx)); } catch { /* best-effort */ }
      return j.rates;
    }
  } catch { /* network down */ }
  try {
    const d = JSON.parse(fs.readFileSync(FX_FILE, "utf8")); // stale is better than nothing
    if (d.rates) return d.rates;
  } catch { /* none */ }
  return FX_FALLBACK;
}
function toUSD(earnMap, rates) {
  let usd = 0;
  for (const [c, v] of Object.entries(earnMap || {})) {
    const rate = rates[c] ?? FX_FALLBACK[c] ?? (c === "USD" ? 1 : null);
    if (rate) usd += v / rate;
  }
  return Math.round(usd * 100) / 100;
}

// ── JWT (cached ~18 min; tokens are valid 20) ────────────────────────────────
let _jwt = { token: null, exp: 0 };

function makeJWT({ issuerId, keyId, p8Path }) {
  const now = Math.floor(Date.now() / 1000);
  if (_jwt.token && _jwt.exp - now > 120) return _jwt.token;

  const pem = fs.readFileSync(p8Path, "utf8");
  const key = crypto.createPrivateKey(pem);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const header = b64({ alg: "ES256", kid: keyId, typ: "JWT" });
  const payload = b64({ iss: issuerId, iat: now, exp: now + 1080, aud: "appstoreconnect-v1" });
  const sig = crypto
    .sign("sha256", Buffer.from(`${header}.${payload}`), { key, dsaEncoding: "ieee-p1363" })
    .toString("base64url");

  _jwt = { token: `${header}.${payload}.${sig}`, exp: now + 1080 };
  return _jwt.token;
}

// ── low-level fetch ──────────────────────────────────────────────────────────
async function ascGet(cfg, path) {
  const token = makeJWT(cfg);
  const r = await fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    const e = new Error(`ASC ${r.status} ${r.statusText} — ${body.slice(0, 300)}`);
    e.status = r.status;
    throw e;
  }
  return r.json();
}

// Sales reports come back as a gzipped TSV (not Content-Encoding gzip — an
// actual .gz body), so we pull the bytes and gunzip them ourselves.
async function ascGetGzip(cfg, path) {
  const token = makeJWT(cfg);
  const r = await fetch(`${BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/a-gzip" },
  });
  if (r.status === 404) return null; // report not generated for this date yet
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    const e = new Error(`ASC ${r.status} ${r.statusText} — ${body.slice(0, 300)}`);
    e.status = r.status;
    throw e;
  }
  const buf = Buffer.from(await r.arrayBuffer());
  try {
    return zlib.gunzipSync(buf).toString("utf8");
  } catch {
    return buf.toString("utf8"); // not gzipped after all
  }
}

function parseTSV(text) {
  const lines = text.trim().split("\n").filter(Boolean);
  if (lines.length < 2) return [];
  const headers = lines[0].split("\t").map((h) => h.trim());
  return lines.slice(1).map((l) => {
    const cells = l.split("\t");
    const row = {};
    headers.forEach((h, i) => (row[h] = (cells[i] || "").trim()));
    return row;
  });
}

// ── Apps & IAPs ──────────────────────────────────────────────────────────────
const LIVE = new Set(["READY_FOR_SALE", "READY_FOR_DISTRIBUTION"]);

export async function listApps(cfg) {
  const { data = [] } = await ascGet(cfg, "/v1/apps?limit=200");
  return Promise.all(
    data.map(async (a) => {
      // "Live on the store" isn't on the app resource — derive it from the
      // app's App Store versions (live ⇒ a version is READY_FOR_SALE).
      let states = [];
      try {
        const { data: vers = [] } = await ascGet(
          cfg,
          `/v1/apps/${a.id}/appStoreVersions?limit=10&fields[appStoreVersions]=appStoreState,appVersionState,versionString`
        );
        states = vers.map((v) => v.attributes.appStoreState || v.attributes.appVersionState).filter(Boolean);
      } catch {
        /* leave states empty */
      }
      const live = states.some((s) => LIVE.has(s));
      return {
        id: a.id,
        adamId: String(a.attributes.adamId || a.id),
        name: a.attributes.name,
        bundleId: a.attributes.bundleId,
        sku: a.attributes.sku,
        locale: a.attributes.primaryLocale || null,
        live,
        state: live ? "READY_FOR_SALE" : states[0] || null,
      };
    })
  );
}

export async function listIaps(cfg, appId) {
  try {
    const { data = [] } = await ascGet(cfg, `/v1/apps/${appId}/inAppPurchasesV2?limit=200`);
    return data.map((i) => ({
      id: i.id,
      name: i.attributes?.name || null,
      productId: i.attributes?.productId || null,
      type: i.attributes?.inAppPurchaseType || null,
      state: i.attributes?.state || null,
    }));
  } catch {
    return [];
  }
}

// ── Sales report rollup ──────────────────────────────────────────────────────
// Product Type Identifier classification. IAP rows contain "IA"; updates start
// with 7 or 3; everything else counts as a (new/re-)download.
function classify(pti) {
  if (/IA/i.test(pti)) return "iap";
  if (/^7|^3/.test(pti)) return "update";
  return "download";
}

const cc2name = new Intl.DisplayNames(["en"], { type: "region" });
function regionName(cc) {
  if (!cc || cc === "??") return "Unknown";
  try {
    return cc2name.of(cc) || cc;
  } catch {
    return cc;
  }
}

// ── date helpers (all UTC; Apple report dates are UTC calendar days) ──────────
const ymd = (d) => d.toISOString().slice(0, 10);
const ymOf = (d) => d.toISOString().slice(0, 7);
const todayUTC = () => new Date(`${ymd(new Date())}T00:00:00Z`);
export function yesterdayUTC() {
  const d = todayUTC();
  d.setUTCDate(d.getUTCDate() - 1);
  return ymd(d);
}
const lastDayOfMonth = (ym) => {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)); // day 0 of next month = last day of this month
};

// ── accumulation into a raw byApp map (territories kept as a {cc:units} object
// so multiple reports can be merged before finalizing) ───────────────────────
// Round an {currency: amount} earnings map, dropping zero entries.
function roundEarn(e) {
  const o = {};
  for (const [c, v] of Object.entries(e)) {
    const r = Math.round(v * 100) / 100;
    if (r) o[c] = r;
  }
  return o;
}

// parentMap: { [parentBundleId]: appAdamId } — folds IAP rows into their app.
function rollupInto(byApp, rows, parentMap = {}) {
  for (const row of rows) {
    const kind = classify(row["Product Type Identifier"] || "");
    // App rows are keyed by their own Apple Identifier (adamId). IAP rows carry
    // the parent app's *bundle id* in "Parent Identifier" — map it to the app's
    // adamId so IAP units/earnings fold into the parent app's card.
    let adamId;
    if (kind === "iap") {
      const pb = row["Parent Identifier"] || "";
      adamId = parentMap[pb] || row["Apple Identifier"] || pb;
    } else {
      adamId = row["Apple Identifier"] || row["Parent Identifier"] || "";
    }
    if (!adamId) continue;
    const units = parseInt(row["Units"] || "0", 10) || 0;
    // "Developer Proceeds" is PER UNIT, in "Currency of Proceeds" (per storefront,
    // so earnings must be grouped by currency, not summed across them).
    const amt = units * (parseFloat(row["Developer Proceeds"] || "0") || 0);
    const cur = row["Currency of Proceeds"] || "";
    const cc = row["Country Code"] || "??";
    const a = (byApp[adamId] ||= {
      adamId, title: "", sku: row["SKU"] || "", downloads: 0, updates: 0, iapUnits: 0, earn: {}, territories: {},
    });
    // prefer the app's own name (from app rows) over an IAP name for the title
    if (kind !== "iap" && row["Title"]) a.title = row["Title"];
    else if (!a.title && row["Title"]) a.title = row["Title"];
    if (amt && cur) a.earn[cur] = (a.earn[cur] || 0) + amt;
    if (kind === "update") {
      a.updates += units;
      continue;
    }
    // per-territory split: downloads + IAP units + earnings
    const t = (a.territories[cc] ||= { dl: 0, iap: 0, earn: {} });
    if (amt && cur) t.earn[cur] = (t.earn[cur] || 0) + amt;
    if (kind === "download") {
      a.downloads += units;
      t.dl += units;
    } else if (kind === "iap") {
      a.iapUnits += units;
      t.iap += units;
    }
  }
  return byApp;
}

function mergeRaw(target, src) {
  for (const [id, a] of Object.entries(src)) {
    const t = (target[id] ||= {
      adamId: id, title: a.title, sku: a.sku, downloads: 0, updates: 0, iapUnits: 0, earn: {}, territories: {},
    });
    t.title ||= a.title;
    t.downloads += a.downloads;
    t.updates += a.updates;
    t.iapUnits += a.iapUnits;
    for (const [c, v] of Object.entries(a.earn)) t.earn[c] = (t.earn[c] || 0) + v;
    for (const [cc, s] of Object.entries(a.territories)) {
      const d = (t.territories[cc] ||= { dl: 0, iap: 0, earn: {} });
      d.dl += s.dl;
      d.iap += s.iap;
      for (const [c, v] of Object.entries(s.earn || {})) d.earn[c] = (d.earn[c] || 0) + v;
    }
  }
  return target;
}

// raw byApp → API shape: territories sorted array w/ dl+iap+earnUSD, earnUSD total
function finalize(byAppRaw, rates) {
  const byApp = {};
  for (const [id, a] of Object.entries(byAppRaw)) {
    byApp[id] = {
      adamId: a.adamId,
      title: a.title,
      sku: a.sku,
      downloads: a.downloads,
      updates: a.updates,
      iapUnits: a.iapUnits,
      earn: roundEarn(a.earn), // by currency (transparency / Hermes)
      earnUSD: toUSD(a.earn, rates), // single USD figure
      territories: Object.entries(a.territories)
        .map(([code, t]) => ({ code, name: regionName(code), dl: t.dl, iap: t.iap, earnUSD: toUSD(t.earn, rates) }))
        .sort((x, y) => y.dl - x.dl || y.iap - x.iap || y.earnUSD - x.earnUSD),
    };
  }
  return byApp;
}
function totalsOf(byApp) {
  const t = { downloads: 0, updates: 0, iapUnits: 0, earn: {}, earnUSD: 0 };
  for (const a of Object.values(byApp)) {
    t.downloads += a.downloads;
    t.updates += a.updates;
    t.iapUnits += a.iapUnits;
    t.earnUSD += a.earnUSD || 0;
    for (const [c, v] of Object.entries(a.earn || {})) t.earn[c] = (t.earn[c] || 0) + v;
  }
  t.earn = roundEarn(t.earn);
  t.earnUSD = Math.round(t.earnUSD * 100) / 100;
  return t;
}

// ── one report (DAILY date / MONTHLY month), with disk cache for final periods ─
// Returns { status: "ok"|"empty"|"pending", byApp } (byApp raw, territories obj).
async function fetchReportRaw(cfg, frequency, reportDate, parentMap = {}) {
  // is this period final (immutable & publishable) yet?
  let publishedBy;
  if (frequency === "DAILY") publishedBy = Date.parse(`${reportDate}T00:00:00Z`) + 42 * 3600e3;
  else publishedBy = lastDayOfMonth(reportDate).getTime() + 6 * 86400e3; // monthly: ~5d after month end
  const isFinal = Date.now() > publishedBy;

  const cacheFile = path.join(CACHE_DIR, `${frequency}-${reportDate}.json`);
  if (isFinal) {
    try {
      return JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    } catch {
      /* miss */
    }
  }

  const q =
    `/v1/salesReports?filter[frequency]=${frequency}&filter[reportDate]=${reportDate}` +
    `&filter[reportType]=SALES&filter[reportSubType]=SUMMARY` +
    `&filter[version]=1_0&filter[vendorNumber]=${cfg.vendorNumber}`;
  const text = await ascGetGzip(cfg, q);

  let result;
  if (text == null) result = { status: isFinal ? "empty" : "pending", byApp: {} };
  else result = { status: "ok", byApp: rollupInto({}, parseTSV(text), parentMap) };

  if (isFinal && result.status !== "pending") {
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify(result));
    } catch {
      /* cache best-effort */
    }
  }
  return result;
}

// run async tasks with a small concurrency cap
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx], idx);
      }
    })
  );
  return out;
}

// Single DAILY report (kept for Hermes' /api/report?date=…).
export async function getDailyReport(cfg, date, parentMap = {}) {
  if (!cfg.vendorNumber)
    return { date, available: false, reason: "VENDOR_NUMBER not configured", byApp: {}, totals: null };
  const r = await fetchReportRaw(cfg, "DAILY", date, parentMap);
  if (r.status === "pending")
    return { date, available: false, reason: "Report not published yet for this date", byApp: {}, totals: null };
  const byApp = finalize(r.byApp, await loadFxRates());
  return { date, available: true, empty: r.status === "empty", byApp, totals: totalsOf(byApp) };
}

// Which reports cover a period. For "all" we use MONTHLY for finalized past
// months (cheap) and DAILY for the trailing not-yet-published months.
function periodTasks(period) {
  const y = new Date(`${yesterdayUTC()}T00:00:00Z`);
  const dailyRange = (n) => {
    const t = [];
    for (let k = 0; k < n; k++) {
      const d = new Date(y);
      d.setUTCDate(d.getUTCDate() - k);
      t.push({ frequency: "DAILY", reportDate: ymd(d) });
    }
    return t;
  };
  if (period === "24h") return { label: "Last 24h", tasks: dailyRange(1) };
  if (period === "7d") return { label: "Last 7 days", tasks: dailyRange(7) };
  if (period === "30d") return { label: "Last 30 days", tasks: dailyRange(30) };
  // all-time
  const floorYm = process.env.ASC_HISTORY_FLOOR || "2025-01";
  const tasks = [];
  let cur = new Date(`${floorYm}-01T00:00:00Z`);
  const end = todayUTC();
  while (cur < end) {
    const ym = ymOf(cur);
    const monthEnd = lastDayOfMonth(ym);
    const monthlyFinal = Date.now() > monthEnd.getTime() + 6 * 86400e3;
    if (monthlyFinal) {
      tasks.push({ frequency: "MONTHLY", reportDate: ym });
    } else {
      // daily for each day of this month up to yesterday
      const d = new Date(cur);
      while (ymOf(d) === ym && d <= y) {
        tasks.push({ frequency: "DAILY", reportDate: ymd(d) });
        d.setUTCDate(d.getUTCDate() + 1);
      }
    }
    cur = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 1, 1));
  }
  return { label: "All time", tasks };
}

// Aggregate a period into the same shape as getDailyReport.
export async function getPeriodReport(cfg, period, parentMap = {}) {
  period = ["24h", "7d", "30d", "all"].includes(period) ? period : "24h";
  if (!cfg.vendorNumber)
    return { period, available: false, reason: "VENDOR_NUMBER not configured", byApp: {}, totals: null };

  const { label, tasks } = periodTasks(period);
  const results = await mapLimit(tasks, 8, (t) =>
    fetchReportRaw(cfg, t.frequency, t.reportDate, parentMap).catch(() => ({ status: "pending", byApp: {} }))
  );

  const merged = {};
  let anyData = false,
    anyPending = false;
  for (const r of results) {
    if (r.status === "pending") anyPending = true;
    if (r.status === "ok") {
      anyData = true;
      mergeRaw(merged, r.byApp);
    }
  }
  const byApp = finalize(merged, await loadFxRates());
  return {
    period,
    label,
    range: { from: tasks.map((t) => t.reportDate).sort()[0], to: yesterdayUTC() },
    available: anyData || !anyPending, // 24h before publish ⇒ false; otherwise show (possibly zero)
    empty: !anyData,
    partial: anyPending, // some recent day not published yet
    byApp,
    totals: totalsOf(byApp),
  };
}
