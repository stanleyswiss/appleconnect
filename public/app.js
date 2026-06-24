// AppleConnect PWA frontend
const $ = (id) => document.getElementById(id);
const TKEY = "ac_token";
let TOKEN = localStorage.getItem(TKEY) || "";
let PERIOD = localStorage.getItem("ac_period") || "24h";

const api = async (path, opts = {}) => {
  const r = await fetch("/api" + path, {
    ...opts,
    headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  if (r.status === 401) {
    showGate("Invalid token");
    throw new Error("unauthorized");
  }
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
  return r.json();
};

const fmt = (n) => (n ?? 0).toLocaleString();
const flag = (cc) =>
  cc && cc.length === 2 && /^[A-Z]{2}$/.test(cc)
    ? String.fromCodePoint(...[...cc].map((c) => 127397 + c.charCodeAt(0)))
    : "🌐";
const esc = (s) => (s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
// earnings come per storefront currency: { USD: 9.97, CHF: 1.40 }
const money = (earn) => {
  const e = Object.entries(earn || {}).filter(([, v]) => v);
  if (!e.length) return "—";
  return e.sort((a, b) => b[1] - a[1]).map(([c, v]) => `${c} ${v.toFixed(2)}`).join(" · ");
};

// ── gate ─────────────────────────────────────────────────────────────────────
function showGate(msg) {
  $("gate").classList.remove("hidden");
  $("topbar").classList.add("hidden");
  $("periods").classList.add("hidden");
  $("content").classList.add("hidden");
  $("gateErr").textContent = msg || "";
  $("tokenInput").value = "";
}
$("tokenBtn").onclick = () => {
  const v = $("tokenInput").value.trim();
  if (!v) return;
  TOKEN = v;
  localStorage.setItem(TKEY, v);
  $("gate").classList.add("hidden");
  boot();
};
$("tokenInput").addEventListener("keydown", (e) => e.key === "Enter" && $("tokenBtn").click());

// ── render ───────────────────────────────────────────────────────────────────
const STATE = { READY_FOR_SALE: "b-green" };
function badge(state) {
  if (!state) return "";
  const cls = STATE[state] || (/PENDING|WAITING|REVIEW|PREPARE/.test(state) ? "b-yellow" : "b-gray");
  return `<span class="badge ${cls}">${esc(state.replace(/_/g, " "))}</span>`;
}

function appCard(appObj, report, iaps) {
  const s = report.byApp?.[appObj.adamId];
  const dl = s?.downloads || 0;
  const terr = s?.territories || [];
  const max = Math.max(1, ...terr.map((t) => t.dl));
  const iapUnits = s?.iapUnits || 0;
  const earnUSD = s?.earnUSD || 0;
  const anyIap = terr.some((t) => t.iap);

  const terrHtml = terr.length
    ? `<div class="terr">${terr
        .slice(0, 15)
        .map(
          (t) => `<div class="terr-row">
            <span class="terr-name"><span class="flag">${flag(t.code)}</span><span>${esc(t.name)}</span></span>
            <span class="terr-units">${fmt(t.dl)}${t.iap ? ` <span class="tiap">/ ${fmt(t.iap)}</span>` : ""}</span>
            <span class="terr-bar"><i style="width:${Math.max(4, (t.dl / max) * 100)}%"></i></span>
          </div>`
        )
        .join("")}</div>`
    : `<p class="empty">No activity recorded</p>`;

  const iapCat = iaps || [];
  const iapHtml = iapCat.length
    ? `<div class="iap">${iapCat
        .map(
          (i) => `<div class="iap-row">
            <span class="nm">${esc(i.name || i.productId || "—")}<div class="pid">${esc(i.productId || "")}</div></span>
            ${badge(i.state)}
          </div>`
        )
        .join("")}</div>`
    : `<p class="empty">No in-app purchases configured</p>`;

  return `<div class="card">
    <div class="card-h">
      <div class="app-ico">${esc((appObj.name || "?")[0])}</div>
      <div style="flex:1;min-width:0">
        <div class="app-name">${esc(appObj.name)}</div>
        <div class="app-bundle">${esc(appObj.bundleId || "")}</div>
        ${badge(appObj.state)}
      </div>
    </div>
    <div class="stats">
      <div class="stat"><div class="v ${dl ? "pos" : ""}">${fmt(dl)}</div><div class="l">Downloads</div></div>
      <div class="stat"><div class="v">${fmt(iapUnits)}</div><div class="l">IAP units</div></div>
      <div class="stat"><div class="v ${earnUSD ? "pos" : ""}">${earnUSD ? "$" + earnUSD.toFixed(2) : "—"}</div><div class="l">Earnings</div></div>
    </div>
    <div class="section"><h4>Territories${anyIap ? ' <span class="hint">downloads / IAP</span>' : ""}</h4>${terrHtml}</div>
    <div class="section"><h4>In-App Purchases (${iapCat.length})</h4>${iapHtml}</div>
  </div>`;
}

async function boot(fresh = false) {
  $("topbar").classList.remove("hidden");
  $("periods").classList.remove("hidden");
  $("content").classList.remove("hidden");
  $("loader").classList.remove("hidden");
  try {
    const { apps, report, iaps } = await api(`/summary?period=${PERIOD}${fresh ? "&fresh=1" : ""}`);
    const r = report.range || {};
    const rng = r.from ? (r.from === r.to ? r.to : `${r.from} → ${r.to}`) : "";
    const status = !report.available ? " · pending" : report.empty ? " · no sales" : report.partial ? " · partial" : "";
    $("sub").textContent = `${report.label || ""}${rng ? " · " + rng : ""}${status}`;
    const note =
      !report.available && PERIOD === "24h"
        ? `<div class="note">Apple hasn't published yesterday's report yet — daily reports land ~17:00–18:00 your time. Try the 7-day or All-time view.</div>`
        : "";
    // totals banner across the shown (live) apps — earnings in a single USD figure
    const tot = report.totals || {};
    const totHtml =
      report.available && !report.empty
        ? `<div class="totals">
             <div><b>${fmt(tot.downloads || 0)}</b><span>downloads</span></div>
             <div><b>${fmt(tot.iapUnits || 0)}</b><span>IAP</span></div>
             <div><b class="earned">${tot.earnUSD ? "$" + tot.earnUSD.toFixed(2) : "$0"}</b><span>earned</span></div>
           </div>`
        : "";
    // sort: most downloads first, then by name
    const sorted = [...apps].sort((a, b) => {
      const da = report.byApp?.[a.adamId]?.downloads || 0;
      const db = report.byApp?.[b.adamId]?.downloads || 0;
      return db - da || a.name.localeCompare(b.name);
    });
    $("content").innerHTML = note + totHtml + sorted.map((a) => appCard(a, report, iaps[a.id])).join("");
  } catch (e) {
    if (e.message !== "unauthorized")
      $("content").innerHTML = `<div class="note">Error: ${esc(e.message)}</div>`;
  } finally {
    $("loader").classList.add("hidden");
  }
}

$("refreshBtn").onclick = () => boot(true);

// period selector
document.querySelectorAll(".seg").forEach((b) => {
  if (b.dataset.p === PERIOD) b.classList.add("active");
  else b.classList.remove("active");
  b.onclick = () => {
    PERIOD = b.dataset.p;
    localStorage.setItem("ac_period", PERIOD);
    document.querySelectorAll(".seg").forEach((x) => x.classList.toggle("active", x === b));
    boot();
  };
});

// ── push ─────────────────────────────────────────────────────────────────────
const urlB64ToU8 = (b64) => {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
};

async function refreshNotifyBtn() {
  const btn = $("notifyBtn");
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    btn.classList.add("hidden");
    return;
  }
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = reg && (await reg.pushManager.getSubscription());
  btn.classList.toggle("on", Boolean(sub) && Notification.permission === "granted");
}

$("notifyBtn").onclick = async () => {
  try {
    const { key, enabled } = await api("/push/key");
    if (!enabled) return alert("Push is not configured on the server.");
    const perm = await Notification.requestPermission();
    if (perm !== "granted") return;
    const reg = await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub)
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlB64ToU8(key),
      });
    await api("/push/subscribe", { method: "POST", body: JSON.stringify(sub) });
    refreshNotifyBtn();
    alert("Notifications enabled on this device.");
  } catch (e) {
    alert("Could not enable notifications: " + e.message);
  }
};

// ── start ────────────────────────────────────────────────────────────────────
// Token required by default → prompt once (stored per-device in localStorage).
// If the server runs with API_REQUIRE_TOKEN=0 (network-restricted), /api/* is
// open, so enter any non-empty value once and it won't prompt again.
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
if (!TOKEN) showGate();
else {
  boot();
  refreshNotifyBtn();
}
