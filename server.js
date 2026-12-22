const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const QRCode = require("qrcode");
const webpush = require("web-push");
const { AsyncLocalStorage } = require("async_hooks");
/* ---------- multi-bar: every request runs "inside" one bar or DJ ----------
   The Dive on 495 is the original and lives at the root URLs (/, /kj, ...).
   Every other bar or DJ lives under /b/<their-name>/ (for example /b/joes-pub/kj).
   ctx carries which one this request is for, so the database and settings
   automatically stay separate without passing a bar around everywhere. */
const ctx = new AsyncLocalStorage();
const T = () => (ctx.getStore() || {}).t || "dive";                 // current bar's slug
const TEN = () => (ctx.getStore() || {}).tenant || DIVE;            // current bar's settings
const BASE = () => (ctx.getStore() || {}).base || "";               // "" for The Dive, "/b/slug" for others
const SK = k => T() === "dive" || k === "session_secret" ? k : "t:" + T() + ":" + k;   // per-bar settings key

const PORT = process.env.PORT || 3000;
const KJ_PIN = process.env.KJ_PIN || "4950";
const BAR_LAT = parseFloat(process.env.BAR_LAT || "26.2183801"), BAR_LNG = parseFloat(process.env.BAR_LNG || "-98.2287714");
const GEOFENCE_M = parseFloat(process.env.GEOFENCE_M || "150");
const QR_TOKEN = process.env.QR_TOKEN || "dive495";
// The Dive on 495: the house bar, set up from Render's environment like before
const DIVE = { slug: "dive", house: true, type: "bar", name: "The Dive on 495", short: "The Dive", city: "McAllen", address: "1116 Pecan Blvd, McAllen, TX",
  lat: BAR_LAT, lng: BAR_LNG, radius: GEOFENCE_M, qr: QR_TOKEN, tags: { Facebook: "@The Dive on 495", Instagram: "@thediveon4954", TikTok: "@thediveon495" } };
const TW_SID = (process.env.TWILIO_ACCOUNT_SID || "").trim(), TW_TOKEN = (process.env.TWILIO_AUTH_TOKEN || "").trim();
let TW_VERIFY = (process.env.TWILIO_VERIFY_SID || "").trim();
if (!/^VA[0-9a-f]{32}$/i.test(TW_VERIFY)) TW_VERIFY = "";   // blank or not a real Service SID: the app finds or creates one
let TW_READY = false;
// phone sign-in needs Twilio set up AND the switch on (KJ page, or PHONE_SIGNIN=off in Render)
async function authOn() {
  if (!TW_READY) return false;
  const s = await db.getSetting("phone_signin");
  return (s || (T() === "dive" ? process.env.PHONE_SIGNIN || "on" : "off")) !== "off";
}
const TW_BASE = () => process.env.TWILIO_VERIFY_BASE || "https://verify.twilio.com";
const twAuth = () => "Basic " + Buffer.from(TW_SID + ":" + TW_TOKEN).toString("base64");
// find the "The Dive" Verify service in this Twilio account, or create it
async function setupTwilio() {
  if (!/^AC[0-9a-f]{32}$/i.test(TW_SID) || TW_TOKEN.length < 20) return;
  try {
    if (!TW_VERIFY) {
      const list = await (await fetch(TW_BASE() + "/v2/Services?PageSize=50", { headers: { Authorization: twAuth() } })).json();
      const found = (list.services || []).find(x => x.friendly_name === "The Dive");
      if (found) TW_VERIFY = found.sid;
      else {
        const r = await fetch(TW_BASE() + "/v2/Services", { method: "POST", headers: { Authorization: twAuth(), "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ FriendlyName: "The Dive" }) });
        const j = await r.json(); if (r.ok && j.sid) TW_VERIFY = j.sid; else console.error("Twilio: couldn't create Verify service:", j.message || r.status);
      }
    }
    TW_READY = !!TW_VERIFY;
  } catch (e) { console.error("Twilio setup failed:", e.message); }
}
let SESSION_SECRET = process.env.SESSION_SECRET || "";
function metersAway(lat, lng) {
  const t = TEN(), LAT = Number(t.lat), LNG = Number(t.lng);
  const R = 6371000, r = x => x * Math.PI / 180, dLat = r(lat - LAT), dLng = r(lng - LNG);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(r(LAT)) * Math.cos(r(lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
const app = express();
app.set("trust proxy", true);
// the visitor's real address: Render's edge sets these and overwrites anything the visitor sends; X-Forwarded-For's
// leftmost entry can be faked, which would let someone dodge the wrong-PIN and spam limits
app.use((req, res, next) => {
  const h = String(req.headers["cf-connecting-ip"] || req.headers["true-client-ip"] || "").trim();
  if (h && /^[0-9a-f:.]{3,45}$/i.test(h)) Object.defineProperty(req, "ip", { value: h, configurable: true });
  next();
});
// route /b/<slug>/... to that bar or DJ; everything else is The Dive
// the KJ / other-bars app is not rolled out yet: until BARS_LIVE=on in Render, The Dive's address serves only The Dive
// (no /start sign-up, no /b/<name> accounts). My Apps can still list and manage accounts.
const BARS_LIVE = () => process.env.BARS_LIVE === "on";
app.use((req, res, next) => {
  if (BARS_LIVE() || !/^\/(b\/|start(\/|$|\?)|api\/start(\/|$|\?))/.test(req.url)) return next();
  res.status(404).type("html").send(simplePage("Not found", "<h1>Page not found</h1>"));
});
app.use(async (req, res, next) => {
  const m = /^\/b\/([a-z0-9][a-z0-9-]{0,38})(\/[^?]*)?(\?.*)?$/.exec(req.url);
  if (!m) { req._ctx = { t: "dive", tenant: DIVE, base: "" }; return ctx.run(req._ctx, next); }
  let t = null;
  try { t = await loadTenant(m[1]); } catch (e) { console.error(e); return res.status(500).send("Database problem. Try again in a minute."); }
  if (!t || t.deleted) return res.status(404).type("html").send(simplePage("Not found", `<h1>We couldn't find that karaoke page</h1><p>Check the link, or ask the host for the QR code.</p>`));
  req.url = (m[2] || "/") + (m[3] || "");
  req._ctx = { t: t.slug, tenant: t, base: "/b/" + t.slug };
  ctx.run(req._ctx, next);
});
// a bar or DJ without an active plan: customers see a short note, staff get sent to Setup to subscribe
app.use(async (req, res, next) => {
  const t = TEN();
  if (t.house) return next();
  refreshPlan(t);
  if (/^\/(setup|api\/setup|api\/billing|terms|logo\.png|[\w-]*icon[\w-]*\.png|[\w-]*apple-touch-icon\.png|[\w-]*manifest\.json|m\/|healthz)/.test(req.path)) return next();
  if (planSummary(t).active) return next();
  if (req.path.startsWith("/api/")) return res.status(402).json({ error: "inactive", message: "This karaoke system isn't active right now. Ask the host." });
  if (/^\/(kj|stats|ads|history|staff|owner|links|watch|bar|wheel|tv|tent|poster)\b/.test(req.path)) return res.redirect(BASE() + "/setup");
  res.status(402).type("html").send(simplePage(t.name, `<img src="${BASE()}/logo.png" alt=""><h1>${esc(t.name)}</h1><p>Karaoke sign-up isn't open right now. Ask the host, or check back soon.</p>`));
});
/* =====================================================================
   BARS & DJs (multi-bar platform, sold by Stemo Enterprises LLC)
   - Each bar or DJ has a record in the tenants table (name, logo, location, PIN…)
   - Plans/trials/codes live in My Apps (MYAPPS_URL); card payments in Stripe
   ===================================================================== */
const HOST_LIMIT = 2;                                   // host logins per bar/DJ on the Pro plan
const TRIAL_DAYS = 14;
const PRICE_TEXT = process.env.PRICE_TEXT || "$199/month";
const MYAPPS = { url: (process.env.MYAPPS_URL || "").replace(/\/$/, ""), slug: process.env.MYAPPS_SLUG || "karaoke", secret: process.env.MYAPPS_SECRET || "" };
const PLATFORM_KEY = process.env.PLATFORM_KEY || MYAPPS.secret;   // My Apps uses this to list and manage bars
const STRIPE = { key: process.env.STRIPE_SECRET_KEY || "", price: process.env.STRIPE_PRICE_ID || "", wh: process.env.STRIPE_WEBHOOK_SECRET || "" };
const RESERVED = new Set(["dive", "b", "api", "admin", "start", "setup", "kj", "tv", "www", "app", "help", "support", "billing", "karaoke", "stemo"]);
const slugify = s => String(s || "").toLowerCase().replace(/['’]/g, "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 38);
// names go into pages and scripts: keep them plain text
const cleanName = (s, max) => clean(s, max).replace(/[<>"\\`$\{\}]/g, "").replace(/'/g, "’");
const today = () => new Date().toISOString().slice(0, 10);
const addDays = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };

function hashPin(pin) { const salt = crypto.randomBytes(8).toString("hex"); return salt + ":" + crypto.scryptSync(String(pin), salt, 32).toString("hex"); }
function pinMatches(pin, stored) {
  if (!pin || !stored || !stored.includes(":")) return false;
  const [salt, h] = stored.split(":"), got = crypto.scryptSync(String(pin), salt, 32).toString("hex");
  return got.length === h.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(h));
}

const tenantCache = new Map();
async function loadTenant(slug) {
  const c = tenantCache.get(slug);
  if (c && Date.now() - c.at < 30000) return c.t;
  const t = await db.getTenant(slug); tenantCache.set(slug, { t, at: Date.now() }); return t;
}
async function saveTenant(t) { t.v = (t.v || 0) + 1; await db.saveTenant(t); tenantCache.delete(t.slug); pageCache.clear(); }
function tenantPublic(t) { return { slug: t.slug, house: !!t.house, type: t.type || "bar", name: t.name, short: t.short, city: t.city || "", venue: t.venue || "" }; }
// location check works only once the bar/DJ has a location saved
// singers must always be at the bar to sign up: the location check can't be turned off (only works once the bar's spot is set)
function geofenceActive() { const t = TEN(); return t.lat != null && t.lat !== "" && Number.isFinite(Number(t.lat)); }

/* ---------- plan: is this bar allowed to run tonight? ---------- */
function planSummary(t) {
  if (t.house) return { active: true, house: true, label: "House account" };
  if (t.disabled) return { active: false, label: "Turned off by Stemo Enterprises" };
  const s = t.stripe || {};
  if (["active", "trialing", "past_due"].includes(s.status)) return { active: true, paid: true, label: "Pro · paid monthly", status: s.status };
  const p = t.plan || {};
  if (p.plan === "pro" && !p.expires_on) return { active: true, label: "Pro" + (p.source === "manual" ? " (set by Stemo)" : "") };
  if (p.plan === "pro" && p.expires_on >= today()) {
    const left = Math.max(0, Math.round((new Date(p.expires_on) - new Date(today())) / 864e5));
    return { active: true, trial: p.source === "trial", code: p.source === "code", expires_on: p.expires_on, days_left: left,
      label: (p.source === "trial" ? "Free trial" : p.source === "code" ? "Pro (code)" : "Pro") + " · " + left + " day" + (left === 1 ? "" : "s") + " left" };
  }
  return { active: false, ended: !!p.expires_on, label: p.source === "trial" ? "Free trial ended" : "Not active" };
}
async function myApps(pathname, body) {
  if (!MYAPPS.url || !MYAPPS.secret) return null;
  try {
    const r = await fetch(MYAPPS.url + pathname, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug: MYAPPS.slug, secret: MYAPPS.secret, ...body }), signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    return { httpOk: r.ok, ...j };
  } catch (e) { console.error("My Apps unreachable:", e.message); return null; }
}
const tkey = slug => "bar:" + slug;
// pick up changes made in the My Apps manager office (extend, cancel…) in the background
const planChecked = new Map();
function refreshPlan(t) {
  if (t.house || !MYAPPS.url || Date.now() - (planChecked.get(t.slug) || 0) < 10 * 60000) return;
  planChecked.set(t.slug, Date.now());
  myApps("/api/v1/plan", { tenant: tkey(t.slug) }).then(async j => {
    if (!j || !j.ok) return;
    const fresh = await db.getTenant(t.slug); if (!fresh) return;
    const p = { plan: j.plan, expires_on: j.expires_on ? String(j.expires_on).slice(0, 10) : null, source: j.source || null };
    if (JSON.stringify(p) !== JSON.stringify({ plan: (fresh.plan || {}).plan, expires_on: (fresh.plan || {}).expires_on || null, source: (fresh.plan || {}).source || null })) { fresh.plan = p; await saveTenant(fresh); }
  }).catch(() => {});
}

/* ---------- branding: other bars get The Dive's pages with their own name, logo and links ---------- */
const PATH_RE = /(["'`(])\/(?=(?:api\/|kj\b|wall\b|tv\b|tent\b|poster\b|history\b|stats\b|ads\b|terms\b|staff\b|owner\b|links\/|watch\b|bar\b|wheel\b|setup\b|s\/|m\/|qr\.svg|logo\.png|songs\.json|sw\.js|install\.js|zoom\.js|update\.js|forgot\.js|[\w-]*manifest\.json|[\w-]*icon[\w-]*\.png|[\w-]*apple-touch-icon\.png|\?|["'`)]))/g;
function brand(html, t, base, host) {
  if (t.house) return html;
  const name = t.name, short = t.short || t.name, tagWord = (short || name).replace(/[^A-Za-z0-9]/g, ""), city = t.city || "";
  const tags = Object.assign({ Facebook: "@" + name, Instagram: "@" + tagWord.toLowerCase(), TikTok: "@" + tagWord.toLowerCase() }, t.tags || {});
  let h = html.replace(PATH_RE, (m, q) => q + base + "/");
  h = h.replace(/const LOGO_SRC = "[^"]*"/, `const LOGO_SRC = "${base}/logo.png"`)
       .replace(/(<div class="qrcorner"[^>]*>)<svg[\s\S]*?<\/svg>/, `$1<img src="${base}/qr.svg" alt="QR code to sign up" style="display:block;width:100%">`)
       .replace(/const DIVE_TAGS = \{[^}]*\};/, "const DIVE_TAGS = " + JSON.stringify(tags) + ";")
       .replace(/const DIVE_FOLLOW = \{[^}]*\};/, "const DIVE_FOLLOW = {};")
       .replace(/<a href="https:\/\/www\.facebook\.com\/[^"]*"[^>]*>Facebook<\/a>/g, "Facebook").replace(/<a href="https:\/\/www\.instagram\.com\/[^"]*"[^>]*>Instagram<\/a>/g, "Instagram")
       .replace(/"kj_pin"/g, `"kj_pin_${t.slug}"`).replace(/(["'])dive_/g, `$1dive_${t.slug}_`)
       .replace(/the-dive-karaoke\.onrender\.com/g, (host || "") + base)
       .replace(/1116 Pecan Blvd, McAllen, (Texas|TX)/g, t.address || name)
       .replace(/Hidalgo County, Texas/g, "the county where " + short + " is located").replace(/a Hidalgo County justice court/g, "the local justice court")
       .replace(/ · McAllen, TX/g, city ? " · " + city : "").replace(/McAllen, (TX|Texas)/g, city || "")
       .replace(/#TheDiveOn495/g, "#" + tagWord).replace(/ ?#McAllen/g, city ? " #" + city.replace(/[^A-Za-z0-9]/g, "") : "")
       .replace(/The Dive on 495/g, name).replace(/The Dive/g, short)
       .replace(/\bDive (KJ|Staff|Stats|Ads|Wheel|TV|History|Fame)\b/g, short + " $1")
       .replace(/Escanea para cantar/g, "Escanea para cantar");
  return h;
}
const pageCache = new Map();
// changes with every deploy: pages compare it with what the server sends back and reload themselves when it moves on
const BUILD = String(process.env.RENDER_GIT_COMMIT || "").slice(0, 12) || String(Date.now());
app.use((req, res, next) => { res.set("X-Dive-Build", BUILD); next(); });
function rawPage(file, appMeta) {
  let html = fs.readFileSync(path.join(__dirname, file), "utf8");
  // every page keeps its installed app up to date by itself
  if (file.endsWith(".html") && !html.includes("/update.js")) html = html.replace("</head>", '<meta name="dive-build" content="' + BUILD + '">\n<script src="/update.js" defer></script>\n</head>');
  // the logo sits faint and fixed behind every screen (like the singer app); not on print pages
  if (file.endsWith(".html") && !html.includes('class="wm"') && !/^(poster|tent|start|site|menuadmin|owner|manager)\.html$/.test(file))
    html = html.replace("</head>", "<style>.wm{position:fixed;inset:0;z-index:-1;pointer-events:none;background:url(/logo.png) center 55%/min(80vmin,620px) no-repeat;opacity:.045}</style>\n</head>")
               .replace(/<body([^>]*)>/, '<body$1>\n<div class="wm" aria-hidden="true"></div>');
  if (appMeta) {
    html = html.replace(/<link rel="(manifest|apple-touch-icon)"[^>]*>\s*/g, "").replace(/<meta name="apple-mobile-web-app-(title|capable)"[^>]*>\s*/g, "");
    const tags = `<link rel="manifest" href="/m/${appMeta.key}.json">\n<link rel="apple-touch-icon" href="/${appMeta.key}-apple-touch-icon.png">\n<meta name="apple-mobile-web-app-capable" content="yes">\n<meta name="mobile-web-app-capable" content="yes">\n<meta name="apple-mobile-web-app-title" content="${appMeta.short}">\n<script src="/install.js" defer></script>\n`;
    html = html.replace("</head>", tags + "</head>");
  }
  return html;
}
// link previews (iMessage, Facebook, WhatsApp): The Dive's logo on The Dive's dark green, never the see-through logo on grey
function ogTags(h, req) {
  if (!/<\/head>/.test(h)) return h;
  const img = "https://" + req.get("host") + "/og.png";
  h = h.replace(/<meta (property|name)="(og:image[^"]*|twitter:card|twitter:image)"[^>]*>\s*/g, "");
  return h.replace("</head>", '<meta property="og:image" content="' + img + '">\n<meta property="og:image:width" content="1200">\n<meta property="og:image:height" content="630">\n<meta name="twitter:card" content="summary_large_image">\n<meta name="twitter:image" content="' + img + '">\n</head>');
}
function sendPage(req, res, file, appMeta, type) {
  const t = TEN(), key = t.slug + "|" + file + "|" + (t.v || 0) + "|" + req.get("host");
  let h = pageCache.get(key);
  if (h == null) { h = rawPage(file, appMeta); if (!t.house) h = brand(h, t, BASE(), req.get("host")); if (t.house && /\.html$/.test(file)) h = ogTags(h, req); if (t.theme && /\.html$/.test(file) && file !== "setup.html") h = h.replace("</head>", themeCss(t.theme) + "\n</head>"); pageCache.set(key, h); }
  res.type(type || "html").set("Cache-Control", "no-cache").send(h);
}
// logo + app icons: The Dive's files, or the bar's own uploaded logo
function sendLogo(req, res, file) {
  const t = TEN();
  if (t.house) return res.sendFile(path.join(__dirname, file));
  const m = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/.exec(t.logo || "");
  if (!m) return res.sendFile(path.join(__dirname, "default-logo.png"));
  res.type(m[1]).set("Cache-Control", "public, max-age=300").send(Buffer.from(m[2], "base64"));
}
const simplePage = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{margin:0;background:#0a0c0a;color:#eef3ee;font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;padding:24px;box-sizing:border-box;text-align:center}main{max-width:420px}img{width:140px;border-radius:16px}h1{font-family:Georgia,serif;font-size:26px;margin:16px 0 6px}p{color:#9fae9f;line-height:1.5}a{color:#5fd36e}</style></head><body><main>${body}</main></body></html>`;

/* ---------- Stripe (card payments for the $199/mo plan) — needs no npm package ---------- */
async function stripeApi(pathname, form) {
  const r = await fetch("https://api.stripe.com/v1/" + pathname, { method: "POST", headers: { Authorization: "Bearer " + STRIPE.key, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form), signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || "Stripe error " + r.status);
  return j;
}
function stripeSigOk(raw, header) {
  if (!STRIPE.wh || !header) return false;
  const parts = Object.fromEntries(String(header).split(",").map(x => x.split("=")).filter(x => x.length === 2).map(([k, v]) => [k, v]));
  const sigs = String(header).split(",").filter(x => x.startsWith("v1=")).map(x => x.slice(3));
  if (!parts.t || !sigs.length || Math.abs(Date.now() / 1000 - Number(parts.t)) > 600) return false;
  const want = crypto.createHmac("sha256", STRIPE.wh).update(parts.t + "." + raw).digest("hex");
  return sigs.some(s => s.length === want.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(want)));
}
app.post("/api/stripe/webhook", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
  const raw = req.body ? req.body.toString("utf8") : "";
  if (!stripeSigOk(raw, req.headers["stripe-signature"])) return res.status(400).send("bad signature");
  let ev; try { ev = JSON.parse(raw); } catch (e) { return res.status(400).send("bad json"); }
  try {
    const o = ev.data && ev.data.object || {};
    const slug = (o.metadata && o.metadata.tenant) || o.client_reference_id;
    const t = slug && await db.getTenant(slug);
    if (t) {
      if (ev.type === "checkout.session.completed") t.stripe = { customer: o.customer, sub: o.subscription, status: "active" };
      else if (/^customer\.subscription\.(created|updated|deleted)$/.test(ev.type)) t.stripe = { ...(t.stripe || {}), customer: o.customer, sub: o.id, status: ev.type.endsWith("deleted") ? "canceled" : o.status };
      await saveTenant(t);
      const on = ["active", "trialing", "past_due"].includes(t.stripe.status);
      myApps("/api/v1/tenant-paid", { tenant: tkey(t.slug), tenantName: t.name, active: on });
      console.log(`Stripe: ${t.name} subscription ${t.stripe.status}`);
    }
  } catch (e) { console.error("webhook:", e.message); }
  res.json({ received: true });
});

app.use("/api/kj/promos", express.json({ limit: "1mb" })); // ad pictures
app.use(["/api/setup", "/api/start"], express.json({ limit: "1mb" })); // logos
app.use("/api/photo", express.json({ limit: "400kb" })); // singer photos
app.use("/api/kj/hosts/logo", express.json({ limit: "400kb" })); // DJ logos
app.use("/api/kj/menu/read", express.json({ limit: "8mb" }));   // menu photos to read
app.use("/api/kj/menu/photo", express.json({ limit: "500kb" }));  // food pictures
app.use("/api/kj/menu", express.json({ limit: "200kb" }));        // the menu itself
app.use(express.json({ limit: "20kb" }));
// reading a request body loses track of which bar it is for, so put it back
app.use((req, res, next) => req._ctx ? ctx.run(req._ctx, next) : next());

/* ---------- storage: Postgres on Render, memory when run locally ---------- */
let db;
const DB_URL = (process.env.DATABASE_URL || "").trim();
const DB_OK = /^postgres(ql)?:\/\/[^\s]+@[^\s/]+\/\S+$/.test(DB_URL);
if (DB_URL && !DB_OK) console.error(`DATABASE_URL doesn't look like a Postgres link (it should start with postgresql://). It starts with "${DB_URL.slice(0, 8)}" and is ${DB_URL.length} characters. Using in-memory storage until it's fixed.`);
if (DB_OK) {
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: DB_URL, ssl: process.env.PGSSL === "off" ? false : { rejectUnauthorized: false } });
  // a dropped idle database connection must not take the whole app down; the pool reconnects on the next query
  pool.on("error", e => console.error("db idle connection dropped:", e.message));
  const Q = (sql, args) => pool.query(sql, args);
  db = {
    async init() {
      await Q(`CREATE TABLE IF NOT EXISTS signups (
        id SERIAL PRIMARY KEY, name TEXT NOT NULL, song TEXT NOT NULL, artist TEXT DEFAULT '',
        device TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', position DOUBLE PRECISION NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), done_at TIMESTAMPTZ)`);
      await Q(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`);
      await Q(`ALTER TABLE signups ADD COLUMN IF NOT EXISTS rating INT`);
      await Q(`ALTER TABLE signups ADD COLUMN IF NOT EXISTS likes INT NOT NULL DEFAULT 0`);
      await Q(`ALTER TABLE signups ADD COLUMN IF NOT EXISTS public BOOLEAN NOT NULL DEFAULT false`);
      await Q(`ALTER TABLE signups ADD COLUMN IF NOT EXISTS posted_to TEXT NOT NULL DEFAULT ''`);
      await Q(`ALTER TABLE signups ADD COLUMN IF NOT EXISTS post_links TEXT NOT NULL DEFAULT ''`);
      await Q(`ALTER TABLE signups ADD COLUMN IF NOT EXISTS via TEXT NOT NULL DEFAULT ''`);   // how they signed up: qr, app, link, dj
      // multi-bar: every sign-up belongs to one bar or DJ ("dive" = The Dive on 495, the original)
      await Q(`ALTER TABLE signups ADD COLUMN IF NOT EXISTS tenant TEXT NOT NULL DEFAULT 'dive'`);
      await Q(`CREATE INDEX IF NOT EXISTS signups_tenant_status ON signups (tenant, status)`);
      await Q(`CREATE INDEX IF NOT EXISTS signups_tenant_device ON signups (tenant, device)`);
      await Q(`CREATE TABLE IF NOT EXISTS tenants (slug TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      await Q(`CREATE TABLE IF NOT EXISTS customers (id SERIAL PRIMARY KEY, phone TEXT UNIQUE NOT NULL, name TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_seen TIMESTAMPTZ)`);
    },
    async customerByPhone(p) { return (await Q(`SELECT * FROM customers WHERE phone=$1`, [p])).rows[0]; },
    async customer(id) { return (await Q(`SELECT * FROM customers WHERE id=$1`, [id])).rows[0]; },
    async singerNames() { return (await Q(`SELECT id, name FROM customers WHERE name <> '' AND last_seen > now() - interval '60 days' ORDER BY lower(name) LIMIT 400`)).rows; },
    async addCustomer(p) { return (await Q(`INSERT INTO customers (phone) VALUES ($1) ON CONFLICT (phone) DO UPDATE SET last_seen=now() RETURNING *`, [p])).rows[0]; },
    async setCustomerName(id, n) { await Q(`UPDATE customers SET name=$2, last_seen=now() WHERE id=$1`, [id, n]); },
    async moveDevice(from, to) { await Q(`UPDATE signups SET device=$2 WHERE device=$1 AND tenant=$3`, [from, to, T()]); },
    async auditRows(sql, args) { return (await Q(sql, args)).rows; },   // read-only audits (SELECT only)
    async mineAll(d, sort) { return (await Q(`SELECT * FROM signups WHERE tenant=$2 AND device=$1 AND done_at IS NOT NULL AND status IN ('done','archived') ORDER BY ${sort === "top" ? "likes DESC, done_at DESC" : "done_at DESC"} LIMIT 200`, [d, T()])).rows; },
    async sungSince(t) { return (await Q(`SELECT name, song, artist, device, likes, public, posted_to, done_at FROM signups WHERE tenant=$2 AND done_at IS NOT NULL AND status IN ('done','archived') AND done_at >= $1 ORDER BY done_at`, [new Date(t), T()])).rows; },
    async lastSung(d) { return (await Q(`SELECT * FROM signups WHERE tenant=$2 AND device=$1 AND status IN ('done','archived') AND done_at > now() - interval '12 hours' ORDER BY done_at DESC LIMIT 1`, [d, T()])).rows[0]; },
    async setPublic(id, pub) { await Q(`UPDATE signups SET public=$2 WHERE id=$1 AND tenant=$3`, [id, pub, T()]); },
    async addLike(id, n) { const r = await Q(`UPDATE signups SET likes=GREATEST(0, likes+$2) WHERE id=$1 AND tenant=$3 RETURNING likes`, [id, n, T()]); return r.rows[0] ? r.rows[0].likes : 0; },
    async setPosted(id, v) { await Q(`UPDATE signups SET posted_to=$2 WHERE id=$1 AND tenant=$3`, [id, v, T()]); },
    async setPostLinks(id, v) { await Q(`UPDATE signups SET post_links=$2 WHERE id=$1 AND tenant=$3`, [id, v, T()]); },
    async history(o) {
      const where = [`done_at IS NOT NULL`, `tenant=$1`], args = [T()];
      if (o.onlyPublic) where.push(`public`);
      if (o.q) { args.push('%' + o.q.toLowerCase() + '%'); where.push(`(lower(name) LIKE $${args.length} OR lower(song) LIKE $${args.length} OR lower(artist) LIKE $${args.length})`); }
      args.push(o.limit);
      const order = o.sort === "top" ? `likes DESC, done_at DESC` : `done_at DESC`;
      return (await Q(`SELECT * FROM signups WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT $${args.length}`, args)).rows;
    },
    async active() { return (await Q(`SELECT * FROM signups WHERE tenant=$1 AND status IN ('up','queued') ORDER BY (status='up') DESC, position`, [T()])).rows; },
    async done(limit) { return (await Q(`SELECT * FROM signups WHERE tenant=$2 AND status='done' ORDER BY done_at DESC LIMIT $1`, [limit, T()])).rows; },
    async nightDone(since) { return (await Q(`SELECT * FROM signups WHERE tenant=$2 AND status IN ('done','archived') AND done_at >= $1 ORDER BY done_at DESC LIMIT 500`, [new Date(since).toISOString(), T()])).rows; },
    async byDevice(d) { return (await Q(`SELECT * FROM signups WHERE tenant=$2 AND device=$1 AND status IN ('up','queued') LIMIT 1`, [d, T()])).rows[0]; },
    async add(r) { return (await Q(`INSERT INTO signups (name,song,artist,device,tenant,via,position) VALUES ($1,$2,$3,$4,$5,$6,(SELECT COALESCE(MAX(position),0)+1 FROM signups WHERE tenant=$5)) RETURNING *`, [r.name, r.song, r.artist, r.device, T(), r.via || ""])).rows[0]; },
    async setStatus(id, s) { await Q(`UPDATE signups SET status=$2, done_at=CASE WHEN $2='done' THEN now() ELSE done_at END WHERE id=$1 AND tenant=$3`, [id, s, T()]); },
    async rename(id, n) { await Q(`UPDATE signups SET name=$2 WHERE id=$1 AND tenant=$3`, [id, n, T()]); },
    async allByDevice(d) { return (await Q(`SELECT id, name, song, artist, device, status, likes, posted_to, created_at, done_at FROM signups WHERE tenant=$2 AND device=$1 ORDER BY created_at DESC LIMIT 2000`, [d, T()])).rows; },
    async moveRow(id, d, n) { await Q(`UPDATE signups SET device=$2, name=$3 WHERE id=$1 AND tenant=$4`, [id, d, n, T()]); },
    async findNames(q) { return (await Q(`SELECT device, name, count(*)::int AS songs, max(created_at) AS last FROM signups WHERE tenant=$2 AND lower(name) LIKE $1 GROUP BY device, name ORDER BY max(created_at) DESC LIMIT 40`, ['%' + q.toLowerCase() + '%', T()])).rows; },
    async setSong(id, song, artist) { await Q(`UPDATE signups SET song=$2, artist=$3 WHERE id=$1 AND tenant=$4`, [id, song, artist, T()]); },
    async setPos(id, p) { await Q(`UPDATE signups SET position=$2 WHERE id=$1 AND tenant=$3`, [id, p, T()]); },
    async get(id) { return (await Q(`SELECT * FROM signups WHERE id=$1 AND tenant=$2`, [id, T()])).rows[0]; },
    async newNight() { await Q(`UPDATE signups SET status='archived' WHERE tenant=$1 AND status IN ('up','queued','done')`, [T()]); },
    async unarchive(id, st) { await Q(`UPDATE signups SET status=$2 WHERE id=$1 AND tenant=$3 AND status='archived'`, [id, st, T()]); },
    async allSignups() { return (await Q(`SELECT id, name, song, artist, device, status, position, created_at, done_at, likes FROM signups WHERE tenant=$1 ORDER BY created_at`, [T()])).rows; },
    async everCounts() { const r = (await Q(`SELECT count(*)::int AS n, count(DISTINCT device) FILTER (WHERE device NOT LIKE 'kj-%')::int AS phones, count(*) FILTER (WHERE device LIKE 'kj-%')::int AS dj FROM signups WHERE tenant=$1`, [T()])).rows[0]; return { signups: r.n, phones: r.phones, dj: r.dj }; },
    async getSetting(k) { const r = (await Q(`SELECT value FROM settings WHERE key=$1`, [SK(k)])).rows[0]; return r ? r.value : null; },
    async setSetting(k, v) { await Q(`INSERT INTO settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2`, [SK(k), v]); },
    // bars and DJs that use the system (The Dive itself is built in, not stored here)
    async getTenant(slug) { const r = (await Q(`SELECT data, created_at FROM tenants WHERE slug=$1`, [slug])).rows[0]; return r ? { ...JSON.parse(r.data), slug, created_at: r.created_at } : null; },
    async saveTenant(t) { const { slug, created_at, ...data } = t; await Q(`INSERT INTO tenants (slug,data) VALUES ($1,$2) ON CONFLICT (slug) DO UPDATE SET data=$2`, [slug, JSON.stringify(data)]); },
    async listTenants() { return (await Q(`SELECT slug, data, created_at FROM tenants ORDER BY created_at DESC`)).rows.map(r => ({ ...JSON.parse(r.data), slug: r.slug, created_at: r.created_at })); },
    async tenantCounts() { return Object.fromEntries((await Q(`SELECT tenant, count(*)::int n, max(done_at) last FROM signups WHERE done_at IS NOT NULL GROUP BY tenant`)).rows.map(r => [r.tenant, { songs: r.n, last: r.last }])); }
  };
} else {
  console.warn("DATABASE_URL not set: using in-memory storage (data resets on restart).");
  let rows = [], seq = 0, settings = {}, tenants = {};
  const now = () => new Date().toISOString();
  const mine = r => (r.tenant || "dive") === T();
  db = {
    async init() {},
    customers: [],
    async customerByPhone(p) { return this.customers.find(c => c.phone === p); },
    async customer(id) { return this.customers.find(c => c.id === id); },
    async singerNames() { return this.customers.filter(c => c.name).map(c => ({ id: c.id, name: c.name })); },
    async addCustomer(p) { let c = this.customers.find(x => x.phone === p); if (!c) { c = { id: this.customers.length + 1, phone: p, name: "", created_at: now() }; this.customers.push(c); } return c; },
    async setCustomerName(id, n) { const c = this.customers.find(x => x.id === id); if (c) c.name = n; },
    async moveDevice(from, to) { rows.forEach(r => { if (mine(r) && r.device === from) r.device = to; }); },
    async mineAll(d, sort) { return rows.filter(r => mine(r) && r.device === d && r.done_at && (r.status === "done" || r.status === "archived")).sort(sort === "top" ? (a, b) => (b.likes || 0) - (a.likes || 0) || b.done_at.localeCompare(a.done_at) : (a, b) => b.done_at.localeCompare(a.done_at)).slice(0, 200); },
    async sungSince(t) { return rows.filter(r => mine(r) && r.done_at && (r.status === "done" || r.status === "archived") && Date.parse(r.done_at) >= t).sort((a, b) => a.done_at.localeCompare(b.done_at)); },
    async lastSung(d) { const cut = Date.now() - 12 * 3600e3; return rows.filter(r => mine(r) && r.device === d && (r.status === "done" || r.status === "archived") && r.done_at && Date.parse(r.done_at) > cut).sort((a, b) => b.done_at.localeCompare(a.done_at))[0]; },
    async setPublic(id, pub) { const r = rows.find(x => x.id === id && mine(x)); if (r) r.public = pub; },
    async addLike(id, n) { const r = rows.find(x => x.id === id && mine(x)); if (!r) return 0; r.likes = Math.max(0, (r.likes || 0) + n); return r.likes; },
    async setPosted(id, v) { const r = rows.find(x => x.id === id && mine(x)); if (r) r.posted_to = v; },
    async setPostLinks(id, v) { const r = rows.find(x => x.id === id && mine(x)); if (r) r.post_links = v; },
    async history(o) {
      let l = rows.filter(r => mine(r) && r.done_at && (!o.onlyPublic || r.public));
      if (o.q) { const q = o.q.toLowerCase(); l = l.filter(r => (r.name + " " + r.song + " " + r.artist).toLowerCase().includes(q)); }
      l.sort(o.sort === "top" ? (a, b) => (b.likes || 0) - (a.likes || 0) || b.done_at.localeCompare(a.done_at) : (a, b) => b.done_at.localeCompare(a.done_at));
      return l.slice(0, o.limit);
    },
    async active() { return rows.filter(r => mine(r) && (r.status === "up" || r.status === "queued")).sort((a, b) => (b.status === "up") - (a.status === "up") || a.position - b.position); },
    async done(limit) { return rows.filter(r => mine(r) && r.status === "done").sort((a, b) => b.done_at.localeCompare(a.done_at)).slice(0, limit); },
    async nightDone(since) { return rows.filter(r => mine(r) && (r.status === "done" || r.status === "archived") && r.done_at && Date.parse(r.done_at) >= since).sort((a, b) => b.done_at.localeCompare(a.done_at)).slice(0, 500); },
    async byDevice(d) { return rows.find(r => mine(r) && r.device === d && (r.status === "up" || r.status === "queued")); },
    async add(r) { const row = { ...r, tenant: T(), id: ++seq, status: "queued", position: Math.max(0, ...rows.filter(mine).map(x => x.position)) + 1, created_at: now(), done_at: null, rating: null, public: false }; rows.push(row); return row; },
    async setStatus(id, s) { const r = rows.find(x => x.id === id && mine(x)); if (r) { r.status = s; if (s === "done") r.done_at = now(); } },
    async rename(id, n) { const r = rows.find(x => x.id === id && mine(x)); if (r) r.name = n; },
    async allByDevice(d) { return rows.filter(r => mine(r) && r.device === d).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 2000); },
    async moveRow(id, d, n) { const r = rows.find(x => x.id === id && mine(x)); if (r) { r.device = d; r.name = n; } },
    async findNames(q) { const m = new Map(); q = q.toLowerCase(); for (const r of rows) if (mine(r) && String(r.name).toLowerCase().includes(q)) { const k = r.device + "\u0000" + r.name, e = m.get(k) || { device: r.device, name: r.name, songs: 0, last: r.created_at }; e.songs++; if (String(r.created_at) > String(e.last)) e.last = r.created_at; m.set(k, e); } return [...m.values()].sort((a, b) => String(b.last).localeCompare(String(a.last))).slice(0, 40); },
    async setSong(id, song, artist) { const r = rows.find(x => x.id === id && mine(x)); if (r) { r.song = song; r.artist = artist; } },
    async setPos(id, p) { const r = rows.find(x => x.id === id && mine(x)); if (r) r.position = p; },
    async get(id) { return rows.find(x => x.id === id && mine(x)); },
    async newNight() { rows.forEach(r => { if (mine(r) && r.status !== "removed") r.status = "archived"; }); },
    async unarchive(id, st) { const r = rows.find(x => x.id === id && mine(x)); if (r && r.status === "archived") r.status = st; },
    async allSignups() { return rows.filter(mine).slice().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))); },
    async everCounts() { const m = rows.filter(mine); return { signups: m.length, phones: new Set(m.filter(r => !String(r.device).startsWith("kj-")).map(r => r.device)).size, dj: m.filter(r => String(r.device).startsWith("kj-")).length }; },
    async getSetting(k) { return settings[SK(k)] ?? null; },
    async setSetting(k, v) { settings[SK(k)] = v; },
    async getTenant(slug) { return tenants[slug] ? { ...tenants[slug] } : null; },
    async saveTenant(t) { tenants[t.slug] = { created_at: (tenants[t.slug] || {}).created_at || now(), ...t }; },
    async listTenants() { return Object.values(tenants).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))); },
    async tenantCounts() { const o = {}; rows.filter(r => r.done_at).forEach(r => { const k = r.tenant || "dive"; o[k] = o[k] || { songs: 0, last: null }; o[k].songs++; if (!o[k].last || r.done_at > o[k].last) o[k].last = r.done_at; }); return o; }
  };
}

/* ---------- helpers ---------- */
const clean = (s, max) => String(s || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
// songs the DJ doesn't have: the singer keeps their spot and is asked to pick another
async function noSongs() { try { return new Set(JSON.parse((await db.getSetting("nosong")) || "[]")); } catch (e) { return new Set(); } }
/* repeat songs: a song already sung tonight (or earlier in line) gets a yes/no for the DJ.
   "Ask to change" uses the don't-have-it flow, with its own message to the singer. */
const songKey = x => String(x || "").toLowerCase().replace(/\(.*?\)|\[.*?\]/g, " ").replace(/^the\s+/, "").replace(/[^a-z0-9]+/g, "");
async function idSet(k) { try { return new Set(JSON.parse((await db.getSetting(k)) || "[]")); } catch (e) { return new Set(); } }
async function idSetPut(k, id, on) { const s = await idSet(k); if (on) s.add(id); else s.delete(id); await db.setSetting(k, JSON.stringify([...s].slice(-300))); }
async function clearRepeat(id) { await idSetPut("repeat_ok", id, false); await idSetPut("repeat_ask", id, false); }
async function repeatsFor(list) {
  const out = new Map(), seen = new Map(), add = (r, info) => { const k = songKey(r.song); if (k.length < 2) return; (seen.get(k) || seen.set(k, []).get(k)).push({ ...info, artist: songKey(r.artist), id: r.id }); };
  let sung = []; try { sung = await db.sungSince(await nightStart()); } catch (e) {}
  sung.forEach(r => add(r, { by: r.name, at: r.done_at, where: "sung" }));
  const up = list.find(r => r.status === "up"); if (up) add(up, { by: up.name, where: "singing now" });
  const q = list.filter(r => r.status === "queued");
  q.forEach((r, i) => {
    const k = songKey(r.song), a = songKey(r.artist);
    const hit = (seen.get(k) || []).find(x => x.id !== r.id && (!a || !x.artist || a === x.artist));
    if (hit) out.set(r.id, { by: hit.by, at: hit.at || null, where: hit.where });
    add(r, { by: r.name, where: "#" + (i + 1) + " in line" });
  });
  return out;
}
async function setNoSong(id, on) { const s = await noSongs(); if (on) s.add(id); else s.delete(id); await db.setSetting("nosong", JSON.stringify([...s].slice(-300))); }
/* ---------- estimated time to sing: song lengths + tonight's DJ rhythm ----------
   Song lengths come from Apple Music's catalog (cached). Rhythm = the average time between songs tonight beyond
   the song itself (talking, changeovers, breaks under 20 min). Until there's enough data: 3:45 songs, 1.5 min between. */
const DEF_SONG = 225, DEF_GAP = 90, durCache = new Map(), durWaiting = new Set();
const durKey = (song, artist) => (String(song || "") + "|" + String(artist || "")).toLowerCase().replace(/[^a-z0-9|]+/g, " ").trim();
function songSecs(song, artist) {
  const k = durKey(song, artist); if (durCache.has(k)) return durCache.get(k);
  if (!durWaiting.has(k) && durWaiting.size < 40) {
    durWaiting.add(k);
    (async () => {
      let secs = 0;
      try {
        const r = await fetch("https://itunes.apple.com/search?media=music&entity=song&country=us&limit=5&term=" + encodeURIComponent((song + " " + (artist || "")).trim()), { signal: AbortSignal.timeout(4000) });
        if (r.ok) { const j = await r.json(), want = String(song).toLowerCase().slice(0, 12); const hit = (j.results || []).find(x => String(x.trackName || "").toLowerCase().includes(want)) || (j.results || [])[0]; if (hit && hit.trackTimeMillis) secs = Math.round(hit.trackTimeMillis / 1000); }
      } catch (e) {}
      durCache.set(k, secs >= 60 && secs <= 900 ? secs : DEF_SONG); durWaiting.delete(k);
      if (durCache.size > 5000) durCache.clear();
    })();
  }
  return DEF_SONG;
}
async function upAt() { try { return JSON.parse((await db.getSetting("up_at")) || "null"); } catch (e) { return null; } }
async function markUp(id) { await db.setSetting("up_at", JSON.stringify({ id, at: Date.now() })); }
const gapCache = new Map();
async function rhythmGap() {
  const c = gapCache.get(T()); if (c && Date.now() - c.t < 30000) return c.v;
  const v = await rhythmGapNow(); gapCache.set(T(), { t: Date.now(), v }); return v;
}
async function rhythmGapNow() {
  const done = (await db.done(500)).filter(r => r.done_at).map(r => ({ t: Date.parse(r.done_at), r })).sort((a, b) => a.t - b.t);
  const gaps = [], spans = await bandSpans(), nowT = Date.now();
  for (let i = 1; i < done.length; i++) {
    const g = (done[i].t - done[i - 1].t) / 1000; if (g <= 0 || g > 1200) continue;   // a longer gap is a break, not the rhythm
    if (spans.some(x => x.s < done[i].t && (x.e || nowT) > done[i - 1].t)) continue;   // a gap that includes a band break isn't the DJ's rhythm
    gaps.push(g - songSecs(done[i].r.song, done[i].r.artist));
  }
  const last = gaps.slice(-8); if (last.length < 2) return DEF_GAP;
  return Math.min(360, Math.max(20, last.reduce((a, x) => a + x, 0) / last.length));
}
async function etaFor(list, mine) {
  if (!mine || mine.status !== "queued") return null;
  const gap = await rhythmGap(), now = Date.now(), up = list.find(r => r.status === "up");
  let secs = 0;
  if (up) { const u = await upAt(), len = songSecs(up.song, up.artist), el = u && u.id === up.id ? (now - u.at) / 1000 : len / 2; secs += Math.max(30, len - el) + gap; }
  const each = [];   // seconds each singer ahead takes, so a move-up can show the new time
  for (const r of list) { if (r.id === mine.id) break; if (r.status === "queued") { const t = songSecs(r.song, r.artist) + gap; secs += t; each.push(Math.round(t)); } }
  return { at: now + Math.round(secs) * 1000, min: Math.max(1, Math.round(secs / 60)), gap: Math.round(gap), skip: each.reverse().slice(0, 30) };
}
// DJ clock: when the last singer on the list should finish, and closing time (2 AM bar time unless set per bar)
async function lastSongEnd() {
  const list = await db.active(), q = list.filter(r => r.status === "queued"), last = q[q.length - 1];
  const day = barDay().date, ch = Number(TEN().closeHour ?? 2), closeAt = barTime(day, ch < 12 ? 24 + ch : ch);
  if (!last) { const up = list.find(r => r.status === "up"); if (!up) return { at: null, closeAt, count: 0 };
    const u = await upAt(), len = songSecs(up.song, up.artist), el = u && u.id === up.id ? (Date.now() - u.at) / 1000 : len / 2;
    return { at: Date.now() + Math.max(30, len - el) * 1000, closeAt, count: 0 }; }
  const e = await etaFor(list, last);
  return { at: e.at + songSecs(last.song, last.artist) * 1000, closeAt, count: q.length };
}
const publicRow = r => ({ id: r.id, name: r.name, song: r.song, artist: r.artist, status: r.status, likes: r.likes || 0 });
const NETS = ["Facebook", "Instagram", "TikTok"];
const postedList = r => String((r && r.posted_to) || "").split(",").filter(x => NETS.includes(x));
const viaOf = r => String(r.device || "").startsWith("kj-") ? "dj" : (r.via || "");
const kjRow = r => ({ ...publicRow(r), posted: postedList(r), via: viaOf(r) });
// customer phones with the app open tonight: counted from the guest page's live updates.
// Kept in memory and saved every minute so a restart doesn't lose the count.
const phones = new Map();   // tenant -> { night, list: { device: [firstSeen, lastSeen, installedApp] } }
async function phoneBook() {
  const t = T(), night = barDay().date; let b = phones.get(t);
  if (!b || b.night !== night) {
    let list = {}; try { list = JSON.parse((await db.getSetting("phones:" + night)) || "{}"); } catch (e) {}
    b = { night, list, dirty: false }; phones.set(t, b);
  }
  return b;
}
async function seenPhone(dev, app) {
  try { const b = await phoneBook(), now = Date.now(), p = b.list[dev]; b.list[dev] = [p ? p[0] : now, now, (p && p[2]) || !!app]; b.dirty = true; } catch (e) {}
}
// a wall-clock time on the bar's day, in the bar's time zone, as epoch ms
function barTime(dateStr, hour) {
  const [y, m, d] = dateStr.split("-").map(Number), guess = Date.UTC(y, m - 1, d, hour);
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: ZONE(), hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(guess)).map(x => [x.type, x.value]));
  const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute);
  return guess - (wall - guess);
}
// "tonight" starts when sign-ups were opened tonight, but never before 6 PM; "today" is everything since 6 AM
async function nightStart() {
  const day = barDay().date, six = barTime(day, 18);
  let o = null; try { o = JSON.parse((await db.getSetting("open_at")) || "null"); } catch (e) {}
  return o && o.night === day && o.at > six ? o.at : six;
}
async function phoneStats() {
  const b = await phoneBook(), now = Date.now(), v = Object.values(b.list), start = await nightStart();
  return { tonight: v.filter(p => p[1] >= start).length, today: v.length, since: start, now: v.filter(p => now - p[1] < 120000).length, app: v.filter(p => p[2]).length };
}
setInterval(() => {
  for (const [t, b] of phones) if (b.dirty) { b.dirty = false; ctx.run({ t }, () => db.setSetting("phones:" + b.night, JSON.stringify(b.list)).catch(() => {})); }
}, 60000);
// tonight's sign-ups by how they came in (QR scan, installed app, link/browser, added by the DJ)
const everCache = new Map();
async function everCounts() {   // every sign-up ever (cached a minute; the live view polls every few seconds)
  const c = everCache.get(T()); if (c && Date.now() - c.t < 60000) return c.v;
  const v = await db.everCounts(); everCache.set(T(), { t: Date.now(), v }); return v;
}
async function signupStats() {
  const night = barDay().date, seen = new Set(), c = { total: 0, qr: 0, app: 0, link: 0, dj: 0, untracked: 0 };
  for (const r of [...await db.active(), ...await db.done(400)]) {
    if (seen.has(r.id) || nightOf(r.created_at) !== night) continue; seen.add(r.id);
    const v = viaOf(r); c.total++; c[v && v in c ? v : "untracked"]++;
    const pl = postedList(r); if (pl.length) { c.postedSongs = (c.postedSongs || 0) + 1; c.posts = (c.posts || 0) + pl.length; }
  }
  c.postedSongs = c.postedSongs || 0; c.posts = c.posts || 0;
  try { c.ever = await everCounts(); } catch (e) {}
  return c;
}

/* ---------- singer photos: a guest's own picture, shown on the TV when they're up (logo when none) ---------- */
// a photo is "ok" (shows everywhere), "hidden" (host blurred it) or "pending" (approve-first mode, waiting on a host)
const photoCache = new Map();   // settings key -> { at, st } (at "" = no photo)
const photoSt = p => !p ? "" : p.hide ? "hidden" : p.ok === false ? "pending" : "ok";
async function getPhoto(dev) { try { const p = JSON.parse((await db.getSetting("photo:" + dev)) || "null"); return p && p.d ? p : null; } catch (e) { return null; } }
async function photoInfo(dev) {
  if (!dev) return { at: "", st: "" };
  const k = SK("photo:" + dev); if (photoCache.has(k)) return photoCache.get(k);
  const p = await getPhoto(dev), v = { at: p ? p.at : "", st: photoSt(p) };
  if (photoCache.size > 5000) photoCache.clear();
  photoCache.set(k, v); return v;
}
// public screens only ever get a photo that's OK to show
async function photoAt(dev) { const v = await photoInfo(dev); return v.st === "ok" ? v.at : ""; }
async function setPhoto(dev, p) { await db.setSetting("photo:" + dev, p ? JSON.stringify(p) : ""); photoCache.set(SK("photo:" + dev), { at: p ? p.at : "", st: photoSt(p) }); }
async function withPhotos(rows, src) { await Promise.all(rows.map(async (o, i) => { o.photo = (await photoAt(src[i].device)) || null; })); return rows; }
// hosts see every photo plus its status and whether that singer's photo button is locked
async function withPhotosKJ(rows, src) { await Promise.all(rows.map(async (o, i) => { const v = await photoInfo(src[i].device); o.photo = v.at || null; o.photoSt = v.st || null; o.photoLock = await photoLocked(src[i].device); })); return rows; }
// photo lock: "night" ends at 6 AM bar time, "always" until a host unlocks
async function getLock(dev) { try { return JSON.parse((await db.getSetting("photolock:" + dev)) || "null"); } catch (e) { return null; } }
async function photoLocked(dev) { const l = dev && await getLock(dev); return !l ? null : l.always ? "always" : l.night === barDay().date ? "night" : null; }
const photoReview = async () => (await db.getSetting("photo_review")) === "on";
function device(req, res) {
  let d = (req.headers.cookie || "").split(/;\s*/).map(c => c.split("=")).find(([k]) => k === "dive_device");
  d = d && /^[a-f0-9]{32}$/.test(d[1]) ? d[1] : null;
  if (!d) {
    d = crypto.randomBytes(16).toString("hex");
    res.append("Set-Cookie", `dive_device=${d}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly${req.secure ? "; Secure" : ""}`);
  }
  return d;
}
function cookieVal(req, k) { const c = (req.headers.cookie || "").split(/;\s*/).map(x => x.split("=")).find(([n]) => n === k); return c ? c[1] : null; }
const sign = v => crypto.createHmac("sha256", SESSION_SECRET).update(String(v)).digest("hex").slice(0, 32);
function currentUser(req) {
  const v = cookieVal(req, "dive_user"); if (!v) return null;
  const [id, mac] = v.split(".");
  return mac && mac.length === 32 && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(sign(id))) ? parseInt(id, 10) : null;
}
function setUserCookie(req, res, id) {
  res.append("Set-Cookie", `dive_user=${id}.${sign(id)}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly${req.secure ? "; Secure" : ""}`);
}
// who "owns" a sign-up: the signed-in customer, otherwise this phone's browser
// one profile per phone: the phone's first sign-up sets its name; a phone links to at most one phone-number account
async function getProfile(dev) { try { return JSON.parse((await db.getSetting("profile:" + dev)) || "null"); } catch (e) { return null; } }
async function setProfile(dev, p) { await db.setSetting("profile:" + dev, JSON.stringify(p)); }
function owner(req, res) { const u = currentUser(req); return u ? "c" + u : device(req, res); }
function normPhone(p) {
  const raw = String(p || "").trim(), d = raw.replace(/\D/g, "");
  if (raw.startsWith("+") && d.length >= 10 && d.length <= 15) return "+" + d;
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d.startsWith("1")) return "+" + d;
  return null;
}
async function twilio(path, form) {
  const r = await fetch(`${TW_BASE()}/v2/Services/${TW_VERIFY}/${path}`, {
    method: "POST", body: new URLSearchParams(form),
    headers: { Authorization: twAuth(), "Content-Type": "application/x-www-form-urlencoded" }
  });
  return { ok: r.ok, status: r.status, body: await r.json().catch(() => ({})) };
}
/* ---------- owner PINs: house (host page), list (app owner: /owner, /watch), bar (Bar Owner app) ----------
   Render holds the starting PINs (KJ_PIN, STAFF_LIST_PIN, BAR_OWNER_PIN). Once someone changes a PIN, or resets it
   with a texted code, the new one is kept hashed in settings and wins. */
const PIN_KINDS = ["house", "list", "bar"];
function startPin(kind) {
  if (kind === "house") return KJ_PIN;
  if (kind === "list") return process.env.STAFF_LIST_PIN || KJ_PIN;
  return process.env.BAR_OWNER_PIN || process.env.STAFF_LIST_PIN || KJ_PIN;
}
// Steve's developer PIN (DEV_PIN in Render, else STAFF_LIST_PIN) opens every owner page at The Dive forever,
// even after the owner PIN is changed in Team & PINs (Steve, 2026-11-18). Never put the value in code.
const DEV_PIN = String(process.env.DEV_PIN || process.env.STAFF_LIST_PIN || "").replace(/\D/g, "");
const isDevPin = pin => T() === "dive" && DEV_PIN.length >= 4 && same(String(pin || "").replace(/\D/g, ""), DEV_PIN);
async function pinIs(kind, pin) {
  pin = String(pin || "").replace(/\D/g, ""); if (!pin) return false;
  if (kind === "list" && isDevPin(pin)) return true;
  const o = await db.getSetting(kind + "_pin"); if (o) return pinMatches(pin, o);
  if (T() !== "dive") return pinMatches(pin, TEN().pinHash);
  const sp = startPin(kind);
  if (kind !== "house" && sp === KJ_PIN && (await db.getSetting("house_pin"))) return false;   // old house PIN retired
  return same(pin, sp);
}
// every bar owner must pick their own Bar Owner PIN: until they do, they are on the starting one (The Dive: BAR_OWNER_PIN; other bars: their account PIN)
async function pinIsStarting(kind) { return kind === "bar" && !(await db.getSetting("bar_pin")); }
async function setOwnerPin(kind, pin) {
  // other bars' house PIN is their account PIN (also changed on their Setup page): update it there
  if (T() !== "dive" && kind === "house") { const t = await db.getTenant(T()); if (t) { t.pinHash = hashPin(pin); await saveTenant(t); return; } }
  await db.setSetting(kind + "_pin", hashPin(pin));
}
const hits = new Map();
// stops one phone from spamming sign-ups; the per-address cap is high because many phones share a carrier address
function rateLimited(ip, dev) {
  const t = Date.now(), f = k => { const l = (hits.get(k) || []).filter(x => t - x < 60000); l.push(t); hits.set(k, l); return l.length; };
  return f("d:" + (dev || ip)) > 6 || f("i:" + ip) > 120;
}
const wrap = fn => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(500).json({ error: "Something went wrong on our end. Try again." }); });
function siteUrl(req) { return (process.env.PUBLIC_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, ""); }


// pause: "on" = until resumed, a number = paused until that time (ms)
async function pauseState() {
  const v = await db.getSetting("paused");
  if (!v || v === "off") return { paused: false, until: null };
  if (v === "on") return { paused: true, until: null };
  const t = Number(v);
  return t > Date.now() ? { paused: true, until: t } : { paused: false, until: null };
}
/* ---------- singer API ---------- */
/* ---------- shout-outs: anyone on the app can send one; it runs across the top of the DJ's and everyone's screen.
   The DJ can announce things the same way ("Kitchen closing in 15 min"), pinned for a few minutes. ---------- */
const SHOUT_MIN = 25 * 60000;   // a shout-out rides the ticker for 25 minutes
async function bandSpans() { try { return JSON.parse((await db.getSetting("bandspans:" + barDay().date)) || "[]"); } catch (e) { return []; } }
async function bandPauseOn() { try { return (await db.getSetting("bandpause:" + barDay().date)) === "on"; } catch (e) { return false; } }
async function getShouts() { try { return JSON.parse((await db.getSetting("shouts:" + barDay().date)) || "[]"); } catch (e) { return []; } }
async function saveShouts(l) { await db.setSetting("shouts:" + barDay().date, JSON.stringify(l.slice(-300))); }
// the DJ sees every shout-out as it comes in; everyone else sees only the ones the DJ chose to show (and the DJ's own announcements)
function liveShouts(l, forDj) {
  const now = Date.now();
  return l.filter(x => !x.gone && (x.until ? x.until > now : now - (x.shownAt || x.at) < SHOUT_MIN) && (forDj || x.dj || x.ok))
    .slice(-25).map(x => ({ id: x.id, at: x.at, who: x.who, text: x.text, dj: !!x.dj, ok: !!(x.dj || x.ok), until: x.until || null }));
}
const shoutHits = new Map();
app.post("/api/shout", wrap(async (req, res) => {
  const d = owner(req, res), b = req.body || {};
  const t = Date.now(), l = (shoutHits.get(d) || []).filter(x => t - x < 600000); if (l.length >= 5) return res.status(429).json({ error: "Easy there! You can send another shout-out in a few minutes." }); 
  const text = cleanName(b.text, 90); if (!text) return res.status(400).json({ error: "Type your shout-out first." });
  const name = cleanName(b.name, 30) || ((await db.byDevice(d)) || {}).name || "Someone";
  l.push(t); shoutHits.set(d, l);
  const all = await getShouts(); all.push({ id: crypto.randomBytes(4).toString("hex"), at: t, who: name, text, dev: d }); await saveShouts(all);
  res.json({ ok: true });
}));
app.get("/api/queue", wrap(async (req, res) => {
  const d = owner(req, res);
  if (req.query.g === "1") seenPhone(device(req, res), req.query.app === "1");
  const list = await db.active();
  const open = (await db.getSetting("open")) !== "no";
  const own = list.find(r => r.device === d);
  // a duet someone else signed up with this phone as the partner: they see it as theirs (read-only; only the phone that signed up can change it)
  let duetRow = null;
  { const ds = new Set((await duetIds(d)).map(Number)); for (const r of list) if (ds.has(Number(r.id)) && r.device !== d && (await duetPartner(r.id)) === d) { duetRow = r; break; } }
  const mine = own || duetRow;
  const mineView = async r => ({ ...publicRow(r), withNum: await (async () => { const pk = await duetPartner(r.id); return pk ? await singerNum(numKeyOf(pk)) : ""; })(), spot: list.indexOf(r), nosong: (await noSongs()).has(r.id), repeat: (await idSet("repeat_ask")).has(r.id), eta: await etaFor(list, r), ...(r === own ? {} : { partner: true, by: String(r.name || "").split(" & ")[0] }) });
  const last = mine ? null : await lastSungWith(d);
  const geofence = geofenceActive(await db.getSetting("geofence")), ps = await pauseState();
  res.json({ venue: TEN().venue || "", closeHour: Number(TEN().closeHour ?? 2), shouts: liveShouts(await getShouts()), lyrics: (await db.getSetting("lyrics")) !== "off", multi: (await db.getSetting("multi")) === "on", open, geofence, band: await bandPauseOn(), dj: await djPublic(), paused: ps.paused, pausedUntil: ps.until, queue: await (async () => { const paid = await paidIds(), mask = req.query.g === "1" && (await db.getSetting("mask_line")) !== "off"; let wn = 0;   // singer app: only the singer up and #1-3; everyone after is hidden, their own song too (their spot shows in their My song card); managers turn it off on the KJ page
      return (await withPhotos(list.map(publicRow), list)).map(r => { if (r.status === "queued" && ++wn > LOCK_TOP && mask) return { id: r.id, status: "queued", masked: true }; return paid.has(r.id) ? { ...r, paid: true } : r; }); })(), mine: mine ? await mineView(mine) : null, myDuet: own && duetRow ? await mineView(duetRow) : null, djWait: await (async () => { try { const L = await lastSongEnd(); return { n: list.filter(r => r.status === "queued").length, min: L && L.at ? Math.max(0, Math.round((L.at - Date.now()) / 60000)) : 0 }; } catch (e) { return null; } })(), bandKaraoke: await (async () => { try { const dv = device(req, res), ids = new Set([d, dv]); const pr = await getProfile(dv); if (pr && pr.customer) ids.add("c" + pr.customer); return await bandPublic(ids); } catch (e) { return { on: false }; } })(),
    last: last ? { ...publicRow(last), public: !!last.public } : null, sung: await sungTonightFor(owner(req, res)), bump: await bumpInfo(list, own || null) });
}));

/* ---------- singer numbers + duets: every signed-in singer has a permanent 6-digit number; give it to a partner and the song counts for both ---------- */
const isCust = o => /^c\d{1,9}$/.test(o);
const numKeyOf = o => isCust(o) ? o.slice(1) : "dev:" + o;          // a signed-in singer's number follows the account; otherwise it follows the phone
async function singerNum(key) {
  key = String(key); let n = await db.getSetting("singernum:" + key); if (n) return n;
  for (let i = 0; i < 50; i++) { n = String(100000 + crypto.randomInt(900000)); if (!(await db.getSetting("singerby:" + n))) break; }
  await db.setSetting("singernum:" + key, n); await db.setSetting("singerby:" + n, key); return n;
}
async function ownerOfNum(n) { const v = await db.getSetting("singerby:" + n); if (!v) return null; return v.startsWith("dev:") ? v.slice(4) : /^\d+$/.test(v) ? "c" + v : null; }
async function nameOfOwner(o) { try { if (isCust(o)) { const c = await db.customer(parseInt(o.slice(1), 10)); return (c && c.name) || ""; } const pr = await getProfile(o); return (pr && pr.name) || ""; } catch (e) { return ""; } }
// partner pick list: everyone who has ever sung here from their phone (newest name for each phone), plus signed-in singers;
// refreshed every few minutes (singer numbers are made once and kept)
const singersCache = new Map();
app.get("/api/singers", wrap(async (req, res) => {
  const me = owner(req, res);
  let c = singersCache.get(T());
  if (!c || Date.now() - c.t > 300000) {
    const seen = new Set(), list = [];
    for (const r of (await db.allSignups()).slice().reverse()) {   // newest first, so each phone keeps its latest name
      if (!r.device || String(r.device).startsWith("kj-") || seen.has(r.device)) continue; seen.add(r.device);
      const nm = String(r.name || "").split(" & ")[0].trim(); if (nm) list.push({ o: r.device, n: nm, num: await singerNum(numKeyOf(r.device)) });
    }
    for (const cu of (await db.singerNames())) { const o = "c" + cu.id; if (seen.has(o)) continue; seen.add(o); list.push({ o, n: cu.name, num: await singerNum(cu.id) }); }
    list.sort((x, y) => x.n.toLowerCase().localeCompare(y.n.toLowerCase())); c = { t: Date.now(), list }; singersCache.set(T(), c);
  }
  res.json({ items: c.list.filter(x => x.o !== me).map(x => ({ n: x.n, num: x.num })) });
}));
// a duet partner can take a song off their own list ("that wasn't me")
app.post("/api/duet/leave", wrap(async (req, res) => {
  const d = owner(req, res), id = parseInt(req.body.id, 10);
  if (!id || (await duetPartner(id)) !== d) return res.status(404).json({ error: "Song not found." });
  await db.setSetting("duet:" + id, ""); const L = (await duetIds(d)).filter(x => x !== id); await db.setSetting("duets:" + d, JSON.stringify(L));
  res.json({ ok: true });
}));
async function duetIds(o) { try { return JSON.parse((await db.getSetting("duets:" + o)) || "[]"); } catch (e) { return []; } }
async function duetPartner(id) { return (await db.getSetting("duet:" + id)) || ""; }
async function canOwn(r, d) { return !!r && (r.device === d || (await duetPartner(r.id)) === d); }
async function mineAllWith(d, sort) {
  const base = await db.mineAll(d, sort), have = new Set(base.map(r => r.id)), extra = [];
  for (const id of (await duetIds(d)).slice(-200)) { if (have.has(id)) continue; const r = await db.get(id); if (r && r.done_at && (r.status === "done" || r.status === "archived")) extra.push(r); }
  const all = base.concat(extra);
  all.sort(sort === "top" ? (a, b) => (b.likes || 0) - (a.likes || 0) || String(b.done_at).localeCompare(String(a.done_at)) : (a, b) => String(b.done_at).localeCompare(String(a.done_at)));
  return all.slice(0, 200);
}
async function lastSungWith(d) {
  const a = await db.lastSung(d), cut = Date.now() - 12 * 3600e3; let best = a;
  for (const id of (await duetIds(d)).slice(-20)) { const r = await db.get(id); if (r && r.done_at && Date.parse(r.done_at) > cut && (r.status === "done" || r.status === "archived") && (!best || String(r.done_at) > String(best.done_at))) best = r; }
  return best;
}

// one sign-up at a time per bar, so a double tap or two fast taps can't both get in
const signupLocks = new Map();
function signupLock(key) { const prev = signupLocks.get(key) || Promise.resolve(); let done; const p = new Promise(r => { done = r; }); const chain = prev.then(() => p); signupLocks.set(key, chain); return prev.then(() => () => { done(); if (signupLocks.get(key) === chain) signupLocks.delete(key); }); }
const nameKey = n => String(n || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9&]+/g, "");
app.post("/api/signup", wrap(async (req, res) => {
  const release = await signupLock(T() || "dive");
  try { await signupInner(req, res); } finally { release(); }
}));
// shared by the DJ line and the band line: the phone must be at the bar to sign up
function atBarProblem(req) {
  if (!geofenceActive()) return null;
  const lat = Number(req.body.lat), lng = Number(req.body.lng), acc = Math.min(Math.max(Number(req.body.acc) || 0, 0), 200);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { error: "location", message: "Turn on location so we can see you're at " + TEN().short + ". You must be here to sign up." };
  const away = metersAway(lat, lng);
  if (away - acc > (Number(TEN().radius) || 150)) return { error: "far", miles: Math.round(away / 1609.34 * 10) / 10, acc: Math.round(Number(req.body.acc) || 0), message: "You need to be at " + TEN().short + " to sign up." };
  return null;
}
async function signupInner(req, res) {
  const dev = device(req, res), uid = currentUser(req), d = uid ? "c" + uid : dev;
  if ((await db.getSetting("open")) === "no") return res.status(403).json({ error: "Sign-ups are closed for tonight." });
  { const ps = await pauseState(); if (ps.paused) return res.status(403).json({ error: ps.until ? "Sign-ups are paused until " + new Date(ps.until).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: ZONE() }) + ". Try again then." : "Sign-ups are paused for a bit. Try again soon." }); }
  if ((await authOn()) && !currentUser(req)) return res.status(401).json({ error: "signin", message: "Sign in with your phone number first." });
  if (rateLimited(req.ip, dev)) return res.status(429).json({ error: "Too many tries. Wait a minute and try again." });
  if (!(await termsOk(dev))) return res.status(428).json({ error: "terms", message: "Please read and agree to the Terms to sign up." });
  { const far = atBarProblem(req); if (far) return res.status(403).json(far); }
  const profile = await getProfile(dev), cust = uid ? await db.customer(uid) : null;
  const name = (cust && cust.name) || (profile && profile.name) || clean(req.body.name, 30), song = clean(req.body.song, 80), artist = clean(req.body.artist, 60);
  if (!name) return res.status(400).json({ error: "Enter your name or stage name." });
  if (!profile) await setProfile(dev, { name, customer: uid || null });
  if (!song) return res.status(400).json({ error: "Enter the song you want to sing." });
  // one song in line per person unless the host turned on multiple sign-ups
  const multi = (await db.getSetting("multi")) === "on";
  // the same person can show up as the phone, the signed-in account, or the Home Screen app (separate cookies): check them all
  const ids = new Set([d, dev]); if (profile && profile.customer) ids.add("c" + profile.customer);
  const act = await db.active(), nk = nameKey(name);
  if (!multi && act.some(r => ids.has(r.device))) return res.status(409).json({ error: "already", message: "You're already on the list. Cancel your song to pick a different one." });
  if (!multi && nk && act.some(r => nameKey(r.name) === nk)) return res.status(409).json({ error: "already", message: name + " is already on the list. If that's someone else, add your last initial (like " + name + " R)." });
  if (multi && act.some(r => (ids.has(r.device) || nameKey(r.name) === nk) && r.song.toLowerCase() === song.toLowerCase())) return res.status(409).json({ error: "already", message: "That song is already on the list for you." });
  const via = req.body.qr && req.body.qr === TEN().qr ? "qr" : req.body.app ? "app" : "link";
  let pk = "", pname = ""; const wn = String(req.body.with || "").replace(/\D/g, "");
  if (wn) {
    pk = await ownerOfNum(wn);
    if (!pk) return res.status(400).json({ error: "withnum", message: "That singer number isn't right. Ask your partner to check it in their app." });
    if (pk === d) return res.status(400).json({ error: "withnum", message: "That's your own number. Enter your partner's." });
    pname = await nameOfOwner(pk);
  }
  const row = await db.add({ name: pname ? clean(name + " & " + pname, 60) : name, song, artist, device: d, via });
  singersCache.delete(T());   // the partner list picks up new singers right away
  if (pk) { await db.setSetting("duet:" + row.id, pk); const L = await duetIds(pk); L.push(row.id); await db.setSetting("duets:" + pk, JSON.stringify(L.slice(-200))); }
  res.json({ ok: true, id: row.id });
}

/* ---------- favorites + practice list (per person, saved on the server) ---------- */
async function getLists(o) { try { const v = JSON.parse((await db.getSetting("lists:" + o)) || "{}"); return { fav: v.fav || [], practice: v.practice || [] }; } catch (e) { return { fav: [], practice: [] }; } }
app.get("/api/lists", wrap(async (req, res) => res.json(await getLists(owner(req, res)))));
app.post("/api/lists", wrap(async (req, res) => {
  const o = owner(req, res), b = req.body || {}, list = b.list === "practice" ? "practice" : b.list === "fav" ? "fav" : null;
  if (!list) return res.status(400).json({ error: "Pick a list." });
  const song = clean(b.song, 80), artist = clean(b.artist, 60);
  if (!song) return res.status(400).json({ error: "Enter a song." });
  const L = await getLists(o), key = x => (x.song + "|" + (x.artist || "")).toLowerCase(), k = key({ song, artist });
  L[list] = L[list].filter(x => key(x) !== k);
  if (b.op !== "remove") { if (L[list].length >= 200) return res.status(400).json({ error: "That list is full (200 songs). Remove one first." }); L[list].unshift({ song, artist, at: new Date().toISOString() }); }
  await db.setSetting("lists:" + o, JSON.stringify(L)); res.json(L);
}));

// a guest changes their own song while waiting (not once they're up)
app.post("/api/mysong", wrap(async (req, res) => {
  const d = owner(req, res), mine = await db.byDevice(d);
  if (!mine) return res.status(404).json({ error: "You're not on the list right now." });
  if (mine.status === "up") return res.status(409).json({ error: "You're up! Ask the DJ to change it." });
  const song = clean(req.body.song, 80), artist = clean(req.body.artist, 60);
  if (!song) return res.status(400).json({ error: "Enter the song." });
  // singing with someone: add, change or drop the duet partner while waiting (sent only when the "Singing with someone?" box was shown)
  let duet = null;
  if (req.body.with !== undefined) {
    const wn = String(req.body.with || "").replace(/\D/g, ""), oldPk = await duetPartner(mine.id);
    let pk = "", pname = "";
    if (wn) {
      pk = await ownerOfNum(wn);
      if (!pk) return res.status(400).json({ error: "That singer number isn't right. Ask your partner to check it in their app." });
      if (pk === d || pk === mine.device) return res.status(400).json({ error: "That's your own number. Enter your partner's." });
      pname = await nameOfOwner(pk);
    }
    if (pk !== oldPk) {
      let base = mine.name; if (oldPk) { const on = await nameOfOwner(oldPk); if (on && base.endsWith(" & " + on)) base = base.slice(0, -(on.length + 3)); }
      if (oldPk) { await db.setSetting("duet:" + mine.id, ""); await db.setSetting("duets:" + oldPk, JSON.stringify((await duetIds(oldPk)).filter(x => x !== mine.id))); }
      if (pk) { await db.setSetting("duet:" + mine.id, pk); const L = (await duetIds(pk)).filter(x => x !== mine.id); L.push(mine.id); await db.setSetting("duets:" + pk, JSON.stringify(L.slice(-200))); }
      duet = clean(pname ? base + " & " + pname : base, 60);
    }
  }
  await db.setSong(mine.id, song, artist); await setNoSong(mine.id, false); await clearRepeat(mine.id);
  if (duet && duet !== mine.name) await db.rename(mine.id, duet);
  res.json({ ok: true });
}));
app.post("/api/cancel", wrap(async (req, res) => {
  const d = owner(req, res), mine = await db.byDevice(d);
  if (!mine) return res.status(404).json({ error: "You're not on the list right now." });
  await db.setStatus(mine.id, "removed");
  audit(mine.name, "singer", "Took themselves off the list: " + mine.name + " (" + mine.song + ")");
  res.json({ ok: true });
}));

// /api/rate (old self star-rating) removed: crowd likes replaced it
const histRow = r => ({ id: r.id, name: r.name, song: r.song, artist: r.artist, likes: r.likes || 0, public: !!r.public, at: r.done_at, posted: postedList(r) });
/* ---------- crowd likes: anyone with the app can ❤️ a singer, one like per phone per performance,
   only on the night they sang (while they're up and after). Likes stay with that song forever. ---------- */
const likeBooks = new Map();   // per bar + night: { "id": Set(phone ids) }
async function likeBook(night) {
  const k = T() + "|" + night; let b = likeBooks.get(k);
  if (!b) { let raw = {}; try { raw = JSON.parse((await db.getSetting("likes:" + night)) || "{}"); } catch (e) {} b = new Map(Object.entries(raw).map(([id, l]) => [id, new Set(l)])); likeBooks.set(k, b); if (likeBooks.size > 50) likeBooks.delete(likeBooks.keys().next().value); }
  return b;
}
async function saveLikeBook(night, b) { const o = {}; b.forEach((set, id) => { o[id] = [...set].slice(-2000); }); await db.setSetting("likes:" + night, JSON.stringify(o)); }
// everyone who sang tonight (the bar night runs 6 AM to 6 AM), even if the night was restarted
async function tonightDone() { return db.nightDone(barTime(barDay().date, 6)); }
async function sungTonightFor(d) {
  const night = barDay().date, b = await likeBook(night), up = (await db.active()).find(r => r.status === "up");
  const rows = await tonightDone();
  if (up) rows.unshift(up);
  const myDuets = new Set((await duetIds(d)).map(Number));   // a duet counts as "mine" for both singers
  return rows.map(r => ({ id: r.id, name: r.name, song: r.song, artist: r.artist || "", likes: r.likes || 0, up: r.status === "up", liked: !!(b.get(String(r.id)) && b.get(String(r.id)).has(d)), mine: r.device === d || myDuets.has(Number(r.id)) }));
}
const likeHits = new Map();
app.post("/api/like", wrap(async (req, res) => {
  const d = owner(req, res), id = parseInt(req.body.id, 10), r = await db.get(id);
  if (!r || (r.status !== "up" && r.status !== "done" && r.status !== "archived")) return res.status(404).json({ error: "That song isn't open for likes." });
  const night = barDay().date;
  if (r.status !== "up" && (!r.done_at || nightOf(r.done_at) !== night)) return res.status(409).json({ error: "Likes are only open the night they sang." });
  if (await canOwn(r, d)) return res.status(409).json({ error: "You can't like your own song." });
  const t = Date.now(), l = (likeHits.get(d) || []).filter(x => t - x < 60000); if (l.length >= 150) return res.status(429).json({ error: "Slow down a little." }); l.push(t); likeHits.set(d, l);
  const b = await likeBook(night), set = b.get(String(id)) || new Set();
  const want = req.body.on !== false;
  if (want === set.has(d)) return res.json({ ok: true, liked: want, likes: r.likes || 0 });
  if (want) set.add(d); else set.delete(d); b.set(String(id), set);
  const likes = await db.addLike(id, want ? 1 : -1); await saveLikeBook(night, b);
  res.json({ ok: true, liked: want, likes });
}));
// the singer's own choice to be on the Wall of Fame (no self-rating anymore)
app.post("/api/wall-optin", wrap(async (req, res) => {
  const d = owner(req, res), r = await db.get(parseInt(req.body.id, 10));
  if (!r || !(await canOwn(r, d)) || !r.done_at) return res.status(404).json({ error: "Song not found." });
  await db.setPublic(r.id, !!req.body.public); res.json({ ok: true, public: !!req.body.public });
}));
// links to the singer's own posts, so they can find them again (only shown to them)
const postLinks = r => { try { return JSON.parse((r && r.post_links) || "{}"); } catch (e) { return {}; } };
const NET_HOSTS = { Facebook: /(^|\.)(facebook\.com|fb\.com|fb\.watch)$/i, Instagram: /(^|\.)instagram\.com$/i, TikTok: /(^|\.)tiktok\.com$/i };
app.post("/api/postlink", wrap(async (req, res) => {
  const d = owner(req, res), r = await db.get(parseInt(req.body.id, 10));
  if (!r || !(await canOwn(r, d))) return res.status(404).json({ error: "Song not found." });
  const net = NETS.includes(req.body.net) ? req.body.net : null; if (!net) return res.status(400).json({ error: "Pick an app." });
  const links = postLinks(r), raw = String(req.body.url || "").trim().slice(0, 400);
  if (!raw) delete links[net];
  else {
    let u; try { u = new URL(/^https?:\/\//i.test(raw) ? raw : "https://" + raw); } catch (e) { return res.status(400).json({ error: "That doesn't look like a link." }); }
    if (u.protocol !== "https:" && u.protocol !== "http:") return res.status(400).json({ error: "That doesn't look like a link." });
    if (!NET_HOSTS[net].test(u.hostname)) return res.status(400).json({ error: "That isn't a link to " + net + "." });
    links[net] = u.toString();
  }
  await db.setPostLinks(r.id, JSON.stringify(links));
  const list = postedList(r); if (raw && !list.includes(net)) { list.push(net); await db.setPosted(r.id, list.join(",")); }
  res.json({ ok: true, links, posted: list });
}));
// customer tells us they shared a song (tapped an icon and the share went through)
app.post("/api/posted", wrap(async (req, res) => {
  const d = owner(req, res), r = await db.get(parseInt(req.body.id, 10));
  if (!r || !(await canOwn(r, d))) return res.status(404).json({ error: "Song not found." });
  const net = NETS.includes(req.body.net) ? req.body.net : null; if (!net) return res.status(400).json({ error: "Pick an app." });
  const list = postedList(r); if (!list.includes(net)) { list.push(net); await db.setPosted(r.id, list.join(",")); }
  res.json({ ok: true, posted: list });
}));
app.get("/api/mine", wrap(async (req, res) => {
  const d = owner(req, res);
  const rows = await mineAllWith(d, req.query.sort === "top" ? "top" : "new"), out = [];
  for (const r of rows) {
    const x = { ...histRow(r), links: postLinks(r), partner: r.device !== d };
    // a duet: who it was with, and their singer # (so "sing again with" can offer them)
    try {
      const pk = r.device !== d ? r.device : await duetPartner(r.id);
      if (pk && !String(pk).startsWith("kj-")) { const parts = String(r.name || "").split(" & "); x.withName = (r.device !== d ? parts[0] : parts.slice(1).join(" & ")) || await nameOfOwner(pk); x.withNum = await singerNum(isCust(pk) ? pk.slice(1) : numKeyOf(pk)); }
    } catch (e) {}
    out.push(x);
  }
  res.json({ items: out });
}));
app.get("/api/wall", wrap(async (req, res) => {
  // the wall of fame is made only by songs that were posted to social media and got likes (and the singer left "Add me to the wall of fame" on)
  res.json({ items: (await db.history({ onlyPublic: true, sort: req.query.sort === "top" ? "top" : "new", limit: 600 })).filter(r => postedList(r).length && (r.likes || 0) > 0).slice(0, 100).map(histRow) });
}));

/* ---------- customer accounts: phone number + text code (Twilio Verify) ---------- */
// user agreement: which version this phone agreed to, and when (kept as a record)
const TERMS_V = "2026-10-05";
const HOST_TERMS_V = "2026-10-04";   // Host, DJ & Staff Terms (terms page, #hostterms)
async function termsOk(dev) { try { return JSON.parse((await db.getSetting("terms:" + dev)) || "{}").v === TERMS_V; } catch (e) { return false; } }
async function recordTerms(req, dev) { const u = currentUser(req); await db.setSetting("terms:" + dev, JSON.stringify({ v: TERMS_V, at: new Date().toISOString(), ip: req.ip, customer: u || null, ua: String(req.headers["user-agent"] || "").slice(0, 200) })); }
app.post("/api/terms", wrap(async (req, res) => {
  if (req.body.v !== TERMS_V || req.body.agree !== true) return res.status(400).json({ error: "Check the box to agree." });
  await recordTerms(req, device(req, res)); res.json({ ok: true, v: TERMS_V });
}));
const PHOTO_RE = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+=*)$/, photoTries = new Map();
function photoBytes(p) { const m = PHOTO_RE.exec(p.d); return m ? { type: "image/" + m[1], buf: Buffer.from(m[2], "base64") } : null; }
app.post("/api/photo", wrap(async (req, res) => {
  const dev = device(req, res), d = owner(req, res);
  if (!(await termsOk(dev))) return res.status(428).json({ error: "terms", message: "Please read and agree to the Terms first." });
  if (await photoLocked(d)) return res.status(403).json({ error: "Photos are turned off for you right now. Ask the host. / Fotos desactivadas, pregunta al host." });
  const now = Date.now(), l = (photoTries.get(tryKey(req)) || []).filter(x => now - x < 600000);
  if (l.length >= 15) return res.status(429).json({ error: "Too many photo changes. Try again later." });
  l.push(now); photoTries.set(tryKey(req), l);
  const m = PHOTO_RE.exec(String(req.body.data || ""));
  if (!m) return res.status(400).json({ error: "That picture didn't work. Try another one." });
  const buf = Buffer.from(m[2], "base64"), jpg = buf[0] === 0xff && buf[1] === 0xd8, png = buf[0] === 0x89 && buf[1] === 0x50, webp = buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP";
  if (!(jpg || png || webp) || buf.length < 200) return res.status(400).json({ error: "That picture didn't work. Try another one." });
  if (buf.length > 280000) return res.status(413).json({ error: "That picture is too big. Try another one." });
  const at = now.toString(36);
  const review = await photoReview();
  await setPhoto(d, { d: m[0], at, on: new Date(now).toISOString(), ...(review ? { ok: false } : {}) });
  res.json({ ok: true, photo: at, photoSt: review ? "pending" : "ok" });
}));
app.delete("/api/photo", wrap(async (req, res) => { await setPhoto(owner(req, res), null); res.json({ ok: true }); }));
app.get("/api/photo/me", wrap(async (req, res) => {
  const p = await getPhoto(owner(req, res)), b = p && photoBytes(p); if (!b) return res.status(404).end();
  res.set({ "Content-Type": b.type, "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff" }).send(b.buf);
}));
// only singers on tonight's list have a public picture link
app.get("/api/photo/:id", wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10), r = (await db.active()).find(x => x.id === id);
  const p = r && await getPhoto(r.device), b = p && photoSt(p) === "ok" && photoBytes(p); if (!b) return res.status(404).end();
  res.set({ "Content-Type": b.type, "Cache-Control": "public, max-age=600", "X-Content-Type-Options": "nosniff" }).send(b.buf);
}));
// A singer can change the name on their own phone. Everything stays tied to the phone (history, singer #, likes, posts);
// only the name shown changes. Limits stop name games: 3 changes a day, and not to a name another phone has in line right now.
app.post("/api/me/name", wrap(async (req, res) => {
  const n = clean(req.body && req.body.name, 30), d = owner(req, res), dv = device(req, res), u = currentUser(req);
  if (!n) return res.status(400).json({ error: "Type your name." });
  const p = await getProfile(dv), oldName = (p && p.name) || "";
  if (oldName && nameKey(oldName) === nameKey(n) && oldName === n) return res.json({ ok: true, name: n });
  let hist = []; try { hist = JSON.parse((await db.getSetting("namechg:" + d)) || "[]"); } catch (e) {}
  hist = hist.filter(t => Date.now() - t < 864e5);
  if (hist.length >= 3) return res.status(429).json({ error: "You've changed your name 3 times today. Ask the DJ if it still isn't right." });
  const nk = nameKey(n);
  if ((await db.active()).some(r => r.device !== d && nameKey(r.name) === nk)) return res.status(409).json({ error: n + " is already on the list on another phone. Add your last initial (like " + n + " R)." });
  const rows = await db.allByDevice(d), before = rows.map(r => ({ id: r.id, device: r.device, name: r.name }));
  for (const r of rows) if (r.name !== n) await db.rename(r.id, n);
  await setProfile(dv, { ...(p || {}), name: n });
  if (u) await db.setCustomerName(u, n);
  hist.push(Date.now()); await db.setSetting("namechg:" + d, JSON.stringify(hist));
  await saveNameFix({ id: crypto.randomBytes(6).toString("hex"), at: new Date().toISOString(), by: "the singer", kind: "rename", device: d, rows: before, names: { [d]: oldName }, text: "Singer changed their name" + (oldName ? " from " + oldName : "") + " to " + n + " (" + rows.length + " songs)" });
  res.json({ ok: true, name: n });
}));
app.get("/api/me", wrap(async (req, res) => {
  const u = currentUser(req), c = u ? await db.customer(u) : null, p = await getProfile(device(req, res));
  const dv = device(req, res);
  const pi = await photoInfo(owner(req, res));
  res.json({ photo: pi.at || null, photoSt: pi.st || null, photoLock: await photoLocked(owner(req, res)), terms: TERMS_V, termsOk: await termsOk(dv), auth: await authOn(), num: await singerNum(c ? c.id : numKeyOf(owner(req, res))), user: c ? { name: c.name, phone: "•••-•••-" + c.phone.slice(-4), num: await singerNum(c.id) } : null, profileName: (c && c.name) || (p && p.name) || null });
}));
const textHits = new Map();
app.post("/api/auth/start", wrap(async (req, res) => {
  if (!(await authOn())) return res.status(400).json({ error: "Phone sign-in is off right now." });
  const phone = normPhone(req.body.phone);
  if (!phone) return res.status(400).json({ error: "Enter a 10-digit phone number." });
  const t = Date.now(), k = phone + "|" + req.ip, l = (textHits.get(k) || []).filter(x => t - x < 600000);
  if (l.length >= 3) return res.status(429).json({ error: "Too many codes sent. Wait 10 minutes and try again." });
  l.push(t); textHits.set(k, l);
  const r = await twilio("Verifications", { To: phone, Channel: "sms", Locale: req.body.lang === "es" ? "es" : "en" });
  if (!r.ok) { console.error("twilio start", r.status, r.body && r.body.message); return res.status(400).json({ error: "Couldn't text that number. Check it and try again." }); }
  res.json({ ok: true });
}));
app.post("/api/auth/check", wrap(async (req, res) => {
  if (!(await authOn())) return res.status(400).json({ error: "Phone sign-in is off right now." });
  const phone = normPhone(req.body.phone), code = String(req.body.code || "").replace(/\D/g, "");
  if (!phone || code.length < 4) return res.status(400).json({ error: "Enter the code from your text." });
  const r = await twilio("VerificationCheck", { To: phone, Code: code });
  if (!r.ok || r.body.status !== "approved") return res.status(400).json({ error: "That code didn't work. Check it or send a new one." });
  const dev = device(req, res), p = await getProfile(dev), c = await db.addCustomer(phone);
  if (p && p.customer && p.customer !== c.id) return res.status(409).json({ error: "This phone is already set up for " + (p.name || "someone else") + ". One person per phone. Ask the KJ if this is a mistake." });
  if (!c.name && p && p.name) { await db.setCustomerName(c.id, p.name); c.name = p.name; }
  await setProfile(dev, { name: c.name || (p && p.name) || "", customer: c.id });
  await db.moveDevice(dev, "c" + c.id);
  setUserCookie(req, res, c.id);
  res.json({ ok: true, user: { name: c.name, phone: "•••-•••-" + phone.slice(-4), num: await singerNum(c.id) }, isNew: !c.name });
}));
app.post("/api/auth/name", wrap(async (req, res) => {
  const u = currentUser(req); if (!u) return res.status(401).json({ error: "Sign in first." });
  const n = clean(req.body.name, 30); if (!n) return res.status(400).json({ error: "Enter your name or stage name." });
  await db.setCustomerName(u, n);
  const dev = device(req, res), p = await getProfile(dev); if (!p || !p.name) await setProfile(dev, { name: n, customer: u });
  res.json({ ok: true });
}));
app.post("/api/auth/logout", (req, res) => { res.append("Set-Cookie", "dive_user=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly"); res.json({ ok: true }); });

/* ---------- KJ API (PIN protected) ---------- */
// hosts: the owner PIN (KJ_PIN) can add hosts, each with their own name + PIN
async function getHosts() { try { return JSON.parse((await db.getSetting("hosts")) || "[]"); } catch (e) { return []; } }
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
// starting PIN the owner can give every new DJ/staff login (set HOST_TEMP_PIN in Render). Several logins may share it
// until they make their own, so signing in with it asks "which one are you?"
const TEMP_PIN = String(process.env.HOST_TEMP_PIN || "").replace(/\D/g, "");
async function whoIs(pin, name) {
  if (!pin) return null;
  // The Dive: the House PIN is a store manager login (Steve, 2026-11-18); owner powers come from the owner PIN. Other bars: house = their account PIN, full control.
  if (await pinIs("house", pin)) return T() === "dive" ? { name: "House", admin: false, own: true, agreed: true, role: "manager", manager: true, house: true } : { name: "Owner", admin: true, role: "house" };
  // the Bar Owner PIN (and the app owner's list PIN at The Dive) can run the host page with the house controls
  if (isDevPin(pin)) return { name: "Developer", admin: true, role: "house", ownerLogin: true };
  if (await pinIs("bar", pin)) return { name: "Bar owner", admin: true, role: "house", ownerLogin: true };
  if (T() === "dive" && await pinIs("list", pin)) return { name: "App owner", admin: true, role: "house", ownerLogin: true };
  const hs = (await getHosts()).filter(x => same(pin, x.pin));
  let h = hs[0];
  if (hs.length > 1) { h = name ? hs.find(x => x.name === name) : null; if (!h) return { pick: hs.map(x => x.name) }; }
  if (!h || h.role === "staff" || h.off) return null;   // old staff logins are retired
  // Store managers run karaoke and the website menu, never money, analytics or logins
  if (h.role === "manager") return { name: h.name, admin: false, own: h.own === true, agreed: h.agreed === HOST_TERMS_V, role: "manager", manager: true };
  // Band logins only run the band line (band page /band); they never get into the KJ page
  if (h.role === "band") return { name: h.name, admin: false, own: true, agreed: true, role: "band", band: true, manager: false };
  return { name: h.name, admin: false, own: h.own === true, agreed: h.agreed === HOST_TERMS_V, role: "dj", manager: false };
}
const pinTries = new Map();
// Wrong-PIN lockout key. Render is behind Cloudflare, which overwrites CF-Connecting-IP with the real phone address (a phone can't fake it);
// req.ip with "trust proxy: true" takes the left-most X-Forwarded-For, which the phone CAN fake to dodge the lockout.
function tryKey(req) { const cf = String(req.headers["cf-connecting-ip"] || "").trim(); return cf || req.ip; }   // no CF header: same as before (never lump every phone together)
async function kjAuth(req, res, next) {
  try {
    const t = Date.now(), l = (pinTries.get(tryKey(req)) || []).filter(x => t - x < 600000);
    if (l.length >= 20) return res.status(429).json({ error: "Too many wrong PINs. Wait 10 minutes." });
    // Analytics also opens with the owner list PIN (app owner) or the Bar Owner PIN: view only, never host controls
    if (req.method === "GET" && /^\/api\/kj\/(stats|singers|singer-stats|singer-record)(\?|\/|$)/.test(req.originalUrl)) {
      const pv = String(req.headers["x-kj-pin"] || "");
      if (await pinIs("list", pv)) { req.kj = { name: "App owner", role: "owner", owner: true, admin: false }; return next(); }
      if (await pinIs("bar", pv)) { req.kj = { name: "Bar owner", role: "owner", owner: true, admin: false }; return next(); }
    }
    let nm = ""; try{ nm = decodeURIComponent(String(req.headers["x-kj-name"] || "")); }catch(e){}
    const who = await whoIs(String(req.headers["x-kj-pin"] || ""), nm);
    if (who && who.pick) return res.status(409).json({ error: "Tap your name.", pickName: true, names: who.pick });
    if (!who) { if (String(req.headers["x-kj-pin"] || "")) { l.push(t); pinTries.set(tryKey(req), l); } return res.status(401).json({ error: "Wrong PIN." }); }
    if (who.role === "band") return res.status(403).json({ error: "Band logins use the band page: " + (BASE() || "") + "/band" });
    if (who.role === "dj") { const bad = await djGate(req, who); if (bad) return res.status(bad.status).json(bad.body); }
    // DJ and staff logins start with a PIN the owner made; they must set their own before doing anything else
    // ...and agree to the Host, DJ & Staff Terms
    if (!who.admin && (!who.own || !who.agreed) && !/\/api\/kj\/(state|my-pin|my-phone|logout|host-terms)(\?|$)/.test(req.originalUrl))
      return res.status(403).json({ error: !who.own ? "Set your own PIN first." : "Agree to the Host, DJ & Staff Terms first.", needNewPin: true });
    req.kj = who;
    await djIdleCheck();
    if (req.method === "POST" && !/\/api\/kj\/(where|logout|state)(\?|$)/.test(req.originalUrl)) await djTouch();
    next();
  } catch (e) { console.error(e); res.status(500).json({ error: "Something went wrong. Try again." }); }
}
// one DJ logged in at a time, live until they sign out. DJs must be at the bar to sign in, and the
// session closes if their phone reports it left. Staff / house can close it with one tap.
const hasSpot = () => { const t = TEN(); return t.lat != null && t.lat !== "" && Number.isFinite(Number(t.lat)); };
const DJ_SLACK = 100;   // extra meters past the guest radius before we call it "left" (GPS drifts indoors)
async function djPublic() { try { const ds = await djSession(); if (!ds || !ds.name) return null; return { name: ds.name, logo: !!(await db.getSetting("djlogo:" + ds.name)) }; } catch (e) { return null; } }
async function djSession() { try { return JSON.parse((await db.getSetting("dj_session")) || "null"); } catch (e) { return null; } }
function djWhere(req) {
  const lat = Number(req.headers["x-kj-lat"]), lng = Number(req.headers["x-kj-lng"]), acc = Math.min(Math.max(Number(req.headers["x-kj-acc"]) || 0, 0), 200);
  return Number.isFinite(lat) && Number.isFinite(lng) && req.headers["x-kj-lat"] ? { lat, lng, acc } : null;
}
const djAway = w => metersAway(w.lat, w.lng) - w.acc > (Number(TEN().radius) || 150) + DJ_SLACK;
async function djGate(req, who) {
  const ds = await djSession(), fresh = req.headers["x-kj-login"] === "1";
  if (ds && ds.name !== who.name) return { status: 423, body: { error: ds.name + " is the DJ right now. They need to sign out, or staff can close their session.", locked: true } };
  if (ds) return null;
  let k = null; try { k = JSON.parse((await db.getSetting("dj_kicked")) || "null"); } catch (e) {}
  if (k && k.name === who.name && !fresh) return { status: 401, body: { error: k.why || "Your DJ session was closed.", kicked: true } };
  if (!fresh) return { status: 401, body: { error: "Your DJ session ended. Sign in again.", kicked: true } };
  if (hasSpot()) {
    const w = djWhere(req);
    if (!w) return { status: 403, body: { error: "DJs sign in from the bar. Allow location so we can check.", needLoc: true } };
    if (djAway(w)) return { status: 403, body: { error: "You need to be at " + (TEN().short || "the bar") + " to sign in as DJ.", far: true } };
  }
  if (k && k.name === who.name) await db.setSetting("dj_kicked", "");
  await db.setSetting("dj_session", JSON.stringify({ name: who.name, since: Date.now() }));
  return null;
}
/* ---------- DJ nights log: every DJ session that ends (signed out, closed by staff/owner, left the bar,
   or auto-closed after 5 hours with no activity), with songs sung and tips collected ---------- */
const DJ_IDLE = 5 * 3600e3;
async function djNightSummary(ds, end) {
  const start = ds.since || end, days = [...new Set([barDay(start).date, barDay(end).date])];
  let tips = [];
  for (const d of days) tips = tips.concat((await getTips(d)).filter(x => x.to === ds.name && x.at >= start && x.at <= end));
  const r2 = v => Math.round(v * 100) / 100, bump = tips.filter(x => x.bump), plain = tips.filter(x => !x.bump);
  let songs = 0; try { songs = (await db.sungSince(start)).filter(r => Date.parse(r.done_at) <= end).length; } catch (e) {}
  return { dj: ds.name, start, end, night: barDay(start).date, songs, tips: r2(plain.reduce((a, x) => a + x.amount, 0)), tipCount: plain.length, moveups: r2(bump.reduce((a, x) => a + x.amount, 0)), moveupCount: bump.length };
}
async function getDjLog() { try { return JSON.parse((await db.getSetting("dj_log")) || "[]"); } catch (e) { return []; } }
async function djTouch() {   // any host action keeps the night alive
  const ds = await djSession(); if (!ds) return;
  if (!ds.last || Date.now() - ds.last > 60000) { ds.last = Date.now(); await db.setSetting("dj_session", JSON.stringify(ds)); }
}
async function djIdleCheck() {
  const ds = await djSession(); if (!ds) return;
  // sessions started before this check existed get a fresh 5 hours instead of closing mid-show
  if (!ds.last) { ds.last = Date.now(); await db.setSetting("dj_session", JSON.stringify(ds)); return; }
  const last = ds.last;
  if (Date.now() - last > DJ_IDLE) await endDj(ds.name, "Your DJ session closed after 5 hours with no activity.", "auto-closed after 5 hours with no activity", last + DJ_IDLE);
}
/* ---------- nightly shutdown at 4 AM bar time, every bar: DJ signed out, list cleared, sign-ups closed.
   Sign-ups reopen on their own at 6 PM (only if this shut them). Runs once per morning even after a restart. ---------- */
function barClock(at) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: ZONE(), hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit" }).formatToParts(new Date(at || Date.now())).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: +p.hour % 24 };
}
async function nightlyClose() {
  const c = barClock();
  if (c.hour >= 4 && c.hour < 18) {
    if ((await db.getSetting("auto_close_day")) === c.date) return;
    await db.setSetting("auto_close_day", c.date);
    const ds = await djSession();
    if (ds) await endDj(ds.name, "The night closed at 4 AM.", "closed at 4 AM (nightly shutdown)");
    const left = (await db.active()).length;
    await db.setSetting("newnight_undo", "");
    await db.newNight();
    await db.setSetting("paused", "off");
    if ((await db.getSetting("open")) !== "no") { await db.setSetting("open", "no"); await db.setSetting("auto_closed", c.date); }
    audit("System", "auto", "Nightly 4 AM shutdown: " + (ds ? ds.name + " signed out, " : "") + (left ? left + " left on the list cleared, " : "") + "sign-ups closed until 6 PM");
  } else if (c.hour >= 18 && (await db.getSetting("auto_closed"))) {
    await db.setSetting("auto_closed", "");
    if ((await db.getSetting("open")) === "no") { await db.setSetting("open", "yes"); audit("System", "auto", "Sign-ups reopened at 6 PM"); }
  }
}
async function allBars(fn) {
  await ctx.run({ t: "dive", tenant: DIVE, base: "" }, () => fn().catch(e => console.error("dive:", e.message)));
  let list = []; try { list = await db.listTenants(); } catch (e) {}
  for (const t of list) { if (!t.slug || t.slug === "dive") continue; await ctx.run({ t: t.slug, tenant: t, base: "/b/" + t.slug }, () => fn().catch(e => console.error(t.slug + ":", e.message))); }
}
setInterval(() => { allBars(async () => { await djIdleCheck(); await nightlyClose(); }).catch(() => {}); }, 5 * 60000);
/* ---------- phone alerts (Web Push): "you're next" and "you're up" buzz + sound even when the app is closed.
   iPhone: works once the app is added to the Home Screen (iOS 16.4+). Keys are made once and kept in the database. ---------- */
let vapidPub = "";
async function vapidReady() {
  if (vapidPub) return vapidPub;
  await ctx.run({ t: "dive", tenant: DIVE, base: "" }, async () => {
    let k = null; try { k = JSON.parse((await db.getSetting("vapid_keys")) || "null"); } catch (e) {}
    if (!k || !k.publicKey) { k = webpush.generateVAPIDKeys(); await db.setSetting("vapid_keys", JSON.stringify(k)); }
    webpush.setVapidDetails("https://the-dive-karaoke.onrender.com", k.publicKey, k.privateKey); vapidPub = k.publicKey;
  });
  return vapidPub;
}
// phone-side errors (so a blank screen on one phone shows up in the logs)
const clientErrs = new Map();
app.post("/api/clienterr", express.text({ type: "*/*", limit: "4kb" }), (req, res) => {
  const t = Date.now(), k = req.ip, l = (clientErrs.get(k) || []).filter(x => t - x < 600000);
  if (l.length < 20) { l.push(t); clientErrs.set(k, l); let b = req.body; try { if (typeof b === "string") b = JSON.parse(b); } catch (e) {} console.error("client error:", JSON.stringify(b).slice(0, 600)); }
  res.status(204).end();
});
app.get("/api/push/key", wrap(async (req, res) => { res.json({ key: await vapidReady() }); }));
app.post("/api/push/sub", wrap(async (req, res) => {
  const sub = req.body && req.body.sub;
  if (!sub || typeof sub.endpoint !== "string" || !/^https:\/\//.test(sub.endpoint) || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return res.status(400).json({ error: "Alerts didn't turn on. Try again." });
  const clean = { endpoint: sub.endpoint.slice(0, 600), keys: { p256dh: String(sub.keys.p256dh).slice(0, 200), auth: String(sub.keys.auth).slice(0, 100) } };
  await db.setSetting("push:" + owner(req, res), JSON.stringify(clean)); res.json({ ok: true });
}));
app.post("/api/push/off", wrap(async (req, res) => { await db.setSetting("push:" + owner(req, res), ""); res.json({ ok: true }); }));
const pushSentMem = new Map(), pushAck = new Map(), pushCount = new Map();
// "you're next" and "you're up" keep buzzing the phone until the singer taps OK (every tick, up to ~5 minutes)
const REPEAT_STAGES = new Set(["deck", "up"]), REPEAT_MAX = 30;
async function pushTo(row, stage, title, body) {
  if (!row || !row.device || String(row.device).startsWith("kj-")) return;
  const key = T() + ":" + row.id + ":" + stage + (stage === "nosong" ? ":" + row.song : "");
  if (REPEAT_STAGES.has(stage)) {
    if (pushAck.has(key)) return;
    const n = pushCount.get(key) || 0; if (n >= REPEAT_MAX) return;
    pushCount.set(key, n + 1); pushSentMem.set(key, Date.now());
    if (pushCount.size > 3000) { pushCount.clear(); }
    if (pushAck.size > 3000) { const cut = Date.now() - 12 * 3600e3; for (const [k, t] of pushAck) if (t < cut) pushAck.delete(k); }
  } else { if (pushSentMem.has(key)) return; pushSentMem.set(key, Date.now()); }
  if (pushSentMem.size > 3000) { const cut = Date.now() - 12 * 3600e3; for (const [k, t] of pushSentMem) if (t < cut) pushSentMem.delete(k); }
  // the singer's phone, and a duet partner's phone too
  const devs = [row.device]; try { const pk = await duetPartner(row.id); if (pk && !isCust(pk) && pk !== row.device) devs.push(pk); } catch (e) {}
  for (const dev of devs) {
    let sub = null; try { sub = JSON.parse((await db.getSetting("push:" + dev)) || "null"); } catch (e) {}
    if (!sub) continue;
    await vapidReady();
    try { await webpush.sendNotification(sub, JSON.stringify({ title, body, tag: "dive-" + stage, stage, url: (BASE() || "") + "/" }), { TTL: 60, urgency: "high" }); }
    catch (e) { if (e && (e.statusCode === 404 || e.statusCode === 410)) await db.setSetting("push:" + dev, ""); }
  }
}
async function pushTick() {
  const list = await db.active(), up = list.find(r => r.status === "up"), q = list.filter(r => r.status === "queued"), song = r => "“" + r.song + "”" + (r.artist ? " – " + r.artist : "");
  if (up) await pushTo(up, "up", "🎤 You're up! / ¡Te toca!", "Head to the stage: " + song(up));
  if (q[0] && (up || q.length > 1)) await pushTo(q[0], "deck", "⏭️ You're up after this singer / Te toca después de este cantante", (up ? "On stage now: " + up.name + ". " : "") + "Get ready near the stage: " + song(q[0]) + ". Tap OK.");
  if (q[1] && up) await pushTo(q[1], "two", "⏳ You're up in 2 / Te toca en 2", "Two singers before you. Get ready: " + song(q[1]));
  const ns = await noSongs();
  if (ns.size) { const ask = await idSet("repeat_ask"); for (const r of q) if (ns.has(r.id)) await pushTo(r, "nosong", ask.has(r.id) ? "🔁 Pick a different song" : "🎵 Pick another song", (ask.has(r.id) ? "That song was already sung tonight." : "The DJ doesn't have " + song(r) + ".") + " You keep your spot. Tap to change it."); }
}
setInterval(() => { allBars(pushTick).catch(() => {}); }, 10000);
// singer tapped OK (in the app or on the phone alert): stop repeating that alert
app.post("/api/push/ack", wrap(async (req, res) => {
  const stage = String((req.body && req.body.stage) || ""); if (!REPEAT_STAGES.has(stage)) return res.json({ ok: true });
  const d = owner(req, res), dev = device(req, res);
  for (const r of await db.active()) {
    let me = r.device === d || r.device === dev;
    if (!me) { try { const pk = await duetPartner(r.id); me = pk === d || pk === dev; } catch (e) {} }
    if (me) pushAck.set(T() + ":" + r.id + ":" + stage, Date.now());
  }
  res.json({ ok: true });
}));
setTimeout(() => { allBars(async () => { await djIdleCheck(); await nightlyClose(); }).catch(() => {}); }, 20000);
async function endDj(name, why, how, at) {
  const ds = await djSession();
  if (!ds || (name && ds.name !== name)) return null;
  await db.setSetting("dj_session", "");
  try {
    const end = at || Date.now(), row = await djNightSummary(ds, end);
    row.how = how || (why ? why.replace(/ closed your DJ session\.$/, "").replace(/^Your /, "") : "signed out");
    if (!how && why && / closed your DJ session\.$/.test(why)) row.how = "closed by " + why.replace(/ closed your DJ session\.$/, "");
    const log = await getDjLog(); log.push(row); await db.setSetting("dj_log", JSON.stringify(log.slice(-1000)));
    if (how) audit("System", "auto", ds.name + "'s DJ night " + how);
  } catch (e) { console.error("dj log:", e.message); }
  if (why) await db.setSetting("dj_kicked", JSON.stringify({ name: ds.name, at: Date.now(), why }));
  if ((await db.getSetting("tip_host")) === ds.name) await db.setSetting("tip_host", "");
  return ds;
}
const djStrikes = new Map();
app.use("/api/kj", kjAuth);
/* ---------- change log: every change on the host page, Bar Owner app and owner views, and who made it ---------- */
async function getAudit(night) { try { return JSON.parse((await db.getSetting("audit:" + night)) || "[]"); } catch (e) { return []; } }
let auditChain = Promise.resolve();
function audit(who, role, text) {
  if (who === "Owner" && role === "bar owner") who = "Bar owner";
  const t = T(), tenant = TEN(), base = BASE();
  auditChain = auditChain.then(() => ctx.run({ t, tenant, base }, async () => {
    const night = barDay().date, l = await getAudit(night);
    l.push({ at: Date.now(), who: who || "?", role: role || "", text });
    await db.setSetting("audit:" + night, JSON.stringify(l.slice(-3000)));
    let ns = []; try { ns = JSON.parse((await db.getSetting("audit_nights")) || "[]"); } catch (e) {}
    if (!ns.includes(night)) { ns.push(night); await db.setSetting("audit_nights", JSON.stringify(ns.slice(-120))); }
  })).catch(e => console.error("audit:", e.message));
}
const ACT_NAMES = { remove: "removed", done: "marked done", up: "put up to sing (Sing now)", raise: "moved up one", lower: "moved down one", readd: "put back in line", move: "moved", repeatok: "OK'd a repeat song for", repeatno: "asked for a different (repeat) song from", nosong: "marked \"don't have the song\" for", hassong: "undid \"don't have the song\" for", lock: "locked the spot of", unlock: "unlocked the spot of" };
async function describeKj(req) {
  const u = req.originalUrl.split("?")[0], b = req.body || {}, on = v => v ? "on" : "off";
  const nm = async id => { try { const r = await db.get(parseInt(id, 10)); return r ? r.name + (r.song ? " (" + r.song + ")" : "") : "#" + id; } catch (e) { return "#" + id; } };
  let m;
  if (u === "/api/kj/next") return "Next singer";
  if (u === "/api/kj/bandpause") return b.on ? "Paused for the band" : "Band break over, back to singers";
  if (u === "/api/kj/announce") return "Announced: " + (b.text || "");
  if ((m = u.match(/^\/api\/kj\/shout\/\w+\/(show|remove)$/))) return m[1] === "show" ? "Put a shout-out on everyone's screen" : "Took a shout-out off the screen";
  if (u === "/api/kj/undo-next") return "Undo next singer";
  if (u === "/api/kj/add") return "Added singer " + (b.name || "") + " – " + (b.song || "") + (b.spot ? " at #" + b.spot : "") + (b.lock ? " (locked)" : "");
  if ((m = u.match(/^\/api\/kj\/(\d+)\/song$/))) return "Changed song for " + ((await db.get(parseInt(m[1], 10))) || {}).name + " to " + (b.song || "") + (b.artist ? " – " + b.artist : "");
  if ((m = u.match(/^\/api\/kj\/(\d+)\/rename$/))) return "Renamed " + await nm(m[1]) + " to " + (b.name || "");
  if ((m = u.match(/^\/api\/kj\/bump\/(\w+)$/))) return (b.ok ? "Approved" : "Denied") + " a paid move-up";
  if ((m = u.match(/^\/api\/kj\/(\d+)\/(\w+)$/))) return (ACT_NAMES[m[2]] || m[2]).replace(/^./, c => c.toUpperCase()) + " " + await nm(m[1]) + (b.spot ? " to #" + b.spot : "");
  if ((m = u.match(/^\/api\/kj\/photo\/(\d+)\/(\w+)$/))) return "Photo " + m[2] + " for " + await nm(m[1]);
  const fixed = {
    "/api/kj/kick": "Closed the DJ's session", "/api/kj/logout": "Signed out", "/api/kj/my-pin": "Changed " + (req.kj && req.kj.admin ? "the house PIN" : "their own PIN"),
    "/api/kj/my-phone": "Saved a Forgot-PIN phone", "/api/kj/host-terms": "Agreed to the host terms", "/api/kj/tips/links": "Updated their payment links",
    "/api/kj/tips/take": (b.on ? "Started" : "Stopped") + " taking tips", "/api/kj/tips/staff": (b.on ? "Turned tips back on" : "Stopped tips tonight"),
    "/api/kj/bump-price": "Set move-up price to $" + b.price + " a spot", "/api/kj/hosts": "Added login " + (b.name || ""), "/api/kj/hosts/reset": "Reset the PIN for " + (b.name || ""),
    "/api/kj/hosts/remove": "Removed login " + (b.name || ""), "/api/kj/hosts/role": "Made " + (b.name || "") + " " + (b.role || ""), "/api/kj/hosts/manager": (b.on ? "Made " : "Removed manager from ") + (b.name || "") + (b.on ? " a manager" : ""),
    "/api/kj/promos": "Saved an ad", "/api/kj/promos/remove": "Removed an ad", "/api/kj/venue": "Set tonight's venue",
    "/api/kj-open": "Sign-ups " + (b.open ? "opened" : "closed"), "/api/kj-lyrics": "Lyrics " + on(b.on), "/api/kj-multi": "One song per person on the queue " + on(!b.on),
    "/api/kj-photoreview": "Approve photos first " + on(b.on), "/api/kj-phone": "Phone sign-in " + on(b.on), "/api/kj-pause": b.minutes ? "Paused sign-ups" + (b.minutes > 0 ? " for " + b.minutes + " min" : "") : "Resumed sign-ups", "/api/kj-newnight": "Started a new night"
  };
  return fixed[u] || null;
}
function auditKj(req, res, next) {
  if (req.method === "POST" && !/\/api\/kj\/(where|state)(\?|$)/.test(req.originalUrl)) {
    res.on("finish", () => { if (res.statusCode < 400 && req.kj) describeKj(req).then(t => { if (t) audit(req.kj.ownerLogin ? req.kj.name : req.kj.admin ? "House PIN" : req.kj.name, req.kj.admin ? "house" : req.kj.manager ? "manager" : req.kj.role, t); }).catch(() => {}); });
  }
  next();
}
app.use("/api/kj", auditKj);
app.post("/api/kj/announce", wrap(async (req, res) => {
  const b = req.body || {}, text = cleanName(b.text, 100); if (!text) return res.status(400).json({ error: "Type the announcement." });
  const min = Math.min(180, Math.max(1, Math.round(Number(b.minutes) || 10)));
  const all = await getShouts(); all.push({ id: crypto.randomBytes(4).toString("hex"), at: Date.now(), who: req.kj.admin ? "DJ" : req.kj.name, text, dj: true, until: Date.now() + min * 60000 }); await saveShouts(all);
  res.json({ ok: true, shouts: liveShouts(all, true) });
}));
/* ---------- band karaoke: a second line, run by the band from /band (Steve 2026-12-01) ----------
   Band night: setting bandnight:<date> {on,name,start,end}. Band's song list: setting bandsongs {list:[{song,artist}], at, by} (kept, rescanned any night).
   Band line: setting bandq:<date> [{id,name,song,artist,device,status:queued|up|done,at,done_at}]. Kept apart from the DJ line on purpose. */
const BAND_SHOW = 3;   // singers see the singer up + the next 3, like the DJ line
// tonight's band night; name and times fall back to the last ones the KJ saved, so a regular band only needs the switch flipped
async function bandNight() {
  let v = {}, last = {};
  try { v = JSON.parse((await db.getSetting("bandnight:" + barDay().date)) || "{}"); } catch (e) {}
  try { last = JSON.parse((await db.getSetting("bandlast")) || "{}"); } catch (e) {}
  return { on: !!v.on, name: v.name !== undefined ? v.name : (last.name || ""), start: v.start !== undefined ? v.start : (last.start || ""), end: v.end !== undefined ? v.end : (last.end || "") };
}
async function bandSongs() { try { const v = JSON.parse((await db.getSetting("bandsongs")) || "{}"); return { list: Array.isArray(v.list) ? v.list : [], at: v.at || "", by: v.by || "" }; } catch (e) { return { list: [], at: "", by: "" }; } }
async function bandQ() { try { const v = JSON.parse((await db.getSetting("bandq:" + barDay().date)) || "[]"); return Array.isArray(v) ? v : []; } catch (e) { return []; } }
const bandLocks = new Map();
async function bandEdit(fn) {   // one change at a time to the band line
  const k = T() || "dive", prev = bandLocks.get(k) || Promise.resolve(); let done; const p = new Promise(r => { done = r; }); bandLocks.set(k, prev.then(() => p));
  await prev; try { const q = await bandQ(); const out = await fn(q); await db.setSetting("bandq:" + barDay().date, JSON.stringify(q.slice(-300))); return out; } finally { done(); }
}
const bandOwnerIds = async (req, res) => { const dev = device(req, res), uid = currentUser(req), d = uid ? "c" + uid : dev, ids = new Set([d, dev]); const pr = await getProfile(dev); if (pr && pr.customer) ids.add("c" + pr.customer); return { d, dev, uid, ids, profile: pr }; };
const bandKey = (s, a) => (String(s || "") + "|" + String(a || "")).toLowerCase().replace(/[^a-z0-9|]+/g, "");
// what a singer's phone sees: the night, the band's songs, the line (top 3 only) and their own band song
async function bandPublic(ids) {
  const night = await bandNight(); if (!night.on) return { on: false };
  const q = (await bandQ()).filter(r => r.status !== "done"), songs = (await bandSongs()).list;
  let wn = 0; const line = q.map(r => { const x = { id: r.id, status: r.status }; if (r.status === "queued") ++wn; if (r.status === "up" || wn <= BAND_SHOW) { x.name = r.name; x.song = r.song; x.artist = r.artist; } else x.masked = true; return x; });
  const mine = q.find(r => ids.has(r.device));
  const spot = mine ? q.filter(r => r.status === "queued").findIndex(r => r.id === mine.id) + 1 : 0;
  return { ...night, songs, line, waiting: q.filter(r => r.status === "queued").length, up: !!q.find(r => r.status === "up"), mine: mine ? { id: mine.id, name: mine.name, song: mine.song, artist: mine.artist, status: mine.status, spot } : null };
}
app.post("/api/band/signup", wrap(async (req, res) => {
  const night = await bandNight(); if (!night.on) return res.status(403).json({ error: "No band karaoke tonight." });
  if ((await db.getSetting("open")) === "no") return res.status(403).json({ error: "Sign-ups are closed for tonight." });
  const { d, dev, uid, ids, profile } = await bandOwnerIds(req, res);
  if ((await authOn()) && !uid) return res.status(401).json({ error: "signin", message: "Sign in with your phone number first." });
  if (rateLimited(req.ip, dev)) return res.status(429).json({ error: "Too many tries. Wait a minute and try again." });
  if (!(await termsOk(dev))) return res.status(428).json({ error: "terms", message: "Please read and agree to the Terms to sign up." });
  { const far = atBarProblem(req); if (far) return res.status(403).json(far); }
  const cust = uid ? await db.customer(uid) : null, name = (cust && cust.name) || (profile && profile.name) || clean(req.body.name, 30);
  if (!name) return res.status(400).json({ error: "Enter your name or stage name." });
  if (!profile) await setProfile(dev, { name, customer: uid || null });
  const pick = (await bandSongs()).list.find(x => bandKey(x.song, x.artist) === bandKey(req.body.song, req.body.artist)) || (await bandSongs()).list.find(x => String(x.song).toLowerCase() === String(req.body.song || "").toLowerCase());
  if (!pick) return res.status(400).json({ error: "Pick a song from the band's list." });
  const out = await bandEdit(q => {
    if (q.some(r => r.status !== "done" && ids.has(r.device))) return { err: "You're already in the band line. Change or cancel that song first." };
    const id = Math.max(0, ...q.map(r => r.id || 0)) + 1;
    q.push({ id, name, song: pick.song, artist: pick.artist || "", device: d, status: "queued", at: new Date().toISOString() }); return { id };
  });
  if (out.err) return res.status(409).json({ error: out.err });
  res.json({ ok: true, id: out.id });
}));
app.post("/api/band/mysong", wrap(async (req, res) => {
  const { ids } = await bandOwnerIds(req, res);
  const pick = (await bandSongs()).list.find(x => bandKey(x.song, x.artist) === bandKey(req.body.song, req.body.artist)) || (await bandSongs()).list.find(x => String(x.song).toLowerCase() === String(req.body.song || "").toLowerCase());
  if (!pick) return res.status(400).json({ error: "Pick a song from the band's list." });
  const out = await bandEdit(q => { const r = q.find(x => x.status !== "done" && ids.has(x.device)); if (!r) return { err: "You're not in the band line.", code: 404 }; if (r.status === "up") return { err: "You're up! Ask the band.", code: 409 }; r.song = pick.song; r.artist = pick.artist || ""; return {}; });
  if (out.err) return res.status(out.code).json({ error: out.err }); res.json({ ok: true });
}));
app.post("/api/band/cancel", wrap(async (req, res) => {
  const { ids } = await bandOwnerIds(req, res);
  const out = await bandEdit(q => { const i = q.findIndex(x => x.status === "queued" && ids.has(x.device)); if (i < 0) return { err: "You're not waiting in the band line." }; q.splice(i, 1); return {}; });
  if (out.err) return res.status(404).json({ error: out.err }); res.json({ ok: true });
}));
// band page login: a Band login, or a manager, house PIN or the owner
async function bandAuth(req, res, next) {
  try {
    const t = Date.now(), l = (pinTries.get(tryKey(req)) || []).filter(x => t - x < 600000);
    if (l.length >= 20) return res.status(429).json({ error: "Too many wrong PINs. Wait 10 minutes." });
    let nm = ""; try { nm = decodeURIComponent(String(req.headers["x-kj-name"] || "")); } catch (e) {}
    const who = await whoIs(String(req.headers["x-kj-pin"] || ""), nm);
    if (who && who.pick) return res.status(409).json({ error: "Tap your name.", pickName: true, names: who.pick });
    if (!who) { if (String(req.headers["x-kj-pin"] || "")) { l.push(t); pinTries.set(tryKey(req), l); } return res.status(401).json({ error: "Wrong PIN." }); }
    // the band, and every KJ-page login (DJ, manager, house, owner) can run the band line and the band's song list
    if (!(who.band || who.admin || who.manager || who.role === "dj")) return res.status(403).json({ error: "Wrong PIN." });
    // a DJ runs the band line only while they're the DJ signed in on the KJ page tonight, with their own PIN and the terms agreed
    if (who.role === "dj") {
      const ds = await djSession();
      if (!ds || ds.name !== who.name) return res.status(403).json({ error: "Sign in as tonight's DJ on the KJ page first." });
      if (!who.own || !who.agreed) return res.status(403).json({ error: "Set your own PIN on the KJ page first." });
    }
    req.kj = who; next();
  } catch (e) { console.error(e); res.status(500).json({ error: "Something went wrong. Try again." }); }
}
app.get("/api/band/state", bandAuth, wrap(async (req, res) => {
  res.json({ me: { name: req.kj.name, role: req.kj.role }, night: await bandNight(), songs: await bandSongs(), line: (await bandQ()).filter(r => r.status !== "done").map(r => ({ id: r.id, name: r.name, song: r.song, artist: r.artist, status: r.status })), sung: (await bandQ()).filter(r => r.status === "done").length, djPaused: await bandPauseOn() });
}));
// only the KJ page (DJ, manager, house, owner) turns band karaoke on or off for the night (Steve 2026-12-01); the band page only shows it
// "21:30" -> "9:30 PM"; anything already in 12-hour form passes through
function to12(t) { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || "").trim()); if (!m) return t; const h = Number(m[1]) % 24; return (h % 12 || 12) + ":" + m[2] + (h < 12 ? " AM" : " PM"); }
async function setBandNight(req, res) {
  const b = req.body || {}, cur = await bandNight();
  const v = { on: b.on === undefined ? cur.on : !!b.on, name: b.name === undefined ? cur.name : clean(b.name, 40), start: b.start === undefined ? cur.start : to12(clean(b.start, 12)), end: b.end === undefined ? cur.end : to12(clean(b.end, 12)) };
  await db.setSetting("bandnight:" + barDay().date, JSON.stringify(v)); await db.setSetting("bandlast", JSON.stringify({ name: v.name, start: v.start, end: v.end })); audit(req.kj.name, req.kj.role, "Band karaoke " + (v.on ? "on" : "off") + (v.name ? " (" + v.name + ")" : "")); res.json({ ok: true, night: v });
}
app.post("/api/kj/bandnight", wrap(setBandNight));
// KJ logins on the band page can edit the night too; a Band login can't
app.post("/api/band/night", bandAuth, wrap(async (req, res) => { if (req.kj.band) return res.status(403).json({ error: "Only the KJ turns band karaoke on or off and sets the band name and times." }); return setBandNight(req, res); }));
const cleanBandList = L => { const seen = new Set(), out = []; for (const x of (Array.isArray(L) ? L : [])) { const song = cleanName(x && x.song, 80), artist = cleanName(x && x.artist, 60); if (!song) continue; const k = bandKey(song, artist); if (seen.has(k)) continue; seen.add(k); out.push({ song, artist }); if (out.length >= 400) break; } return out.sort((a, b) => a.song.localeCompare(b.song)); };
app.post("/api/band/songs", bandAuth, wrap(async (req, res) => {
  const list = cleanBandList(req.body.list);
  await db.setSetting("bandsongs", JSON.stringify({ list, at: new Date().toISOString(), by: req.kj.name })); res.json({ ok: true, count: list.length });
}));
// read a photo of the band's song list with Claude (needs ANTHROPIC_API_KEY); returns the list to check, nothing is saved until they tap Save
app.post("/api/band/songs/read", bandAuth, wrap(async (req, res) => {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(503).json({ error: "Reading photos isn't turned on yet (ANTHROPIC_API_KEY in Render). You can type or paste the list instead." });
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+=*)$/.exec(String(req.body.data || ""));
  if (!m) return res.status(400).json({ error: "That picture didn't work. Try another photo." });
  const prompt = "This is a photo of a live band's song list (set list or repertoire). Read every song on it.\nReturn ONLY JSON, no other text: {\"songs\":[{\"song\":\"Title\",\"artist\":\"Artist or empty\"}]}\nCopy titles and artists exactly as written (fix obvious glare typos). If no artist is written, use the best-known original artist only if you are sure, else empty. Do not invent songs.";
  let r;
  try { r = await fetch(process.env.MENU_AI_URL || "https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" }, body: JSON.stringify({ model: process.env.MENU_AI_MODEL || "claude-sonnet-5-5", max_tokens: 6000, messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/" + m[1], data: m[2] } }, { type: "text", text: prompt }] }] }) }); }
  catch (e) { return res.status(502).json({ error: "Couldn't reach the reader. Try again." }); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error("band read", r.status, JSON.stringify(j).slice(0, 300)); return res.status(502).json({ error: "The reader said no (" + r.status + "). Try again in a minute." }); }
  const txt = ((j.content || []).find(c => c.type === "text") || {}).text || "", a = txt.indexOf("{"), b = txt.lastIndexOf("}");
  let out; try { out = JSON.parse(txt.slice(a, b + 1)); } catch (e) { return res.status(502).json({ error: "Couldn't read that photo. Try a straighter, brighter shot." }); }
  res.json({ ok: true, songs: cleanBandList(out.songs) });
}));
// run the band line: next singer, put someone up now, remove, move to the end
// KJ (or band) adds a singer to the band line by hand: a walk-up or someone without a phone
app.post("/api/band/add", bandAuth, wrap(async (req, res) => {
  const name = cleanName(req.body.name, 30), song = cleanName(req.body.song, 80), artist = cleanName(req.body.artist, 60);
  if (!name) return res.status(400).json({ error: "Enter the singer's name." });
  if (!song) return res.status(400).json({ error: "Enter the song." });
  const pick = (await bandSongs()).list.find(x => x.song.toLowerCase() === song.toLowerCase());
  const out = await bandEdit(q => { const id = Math.max(0, ...q.map(r => r.id || 0)) + 1;
    q.push({ id, name, song: pick ? pick.song : song, artist: artist || (pick ? pick.artist : ""), device: "kjband-" + id, status: "queued", at: new Date().toISOString(), by: req.kj.name }); return { id }; });
  audit(req.kj.name, req.kj.role, "Added " + name + " to the band line (" + song + ")"); res.json({ ok: true, id: out.id });
}));
app.post("/api/band/next", bandAuth, wrap(async (req, res) => {
  const out = await bandEdit(q => {
    const now = new Date().toISOString(); q.forEach(r => { if (r.status === "up") { r.status = "done"; r.done_at = now; } });
    const nx = q.find(r => r.status === "queued"); if (nx) nx.status = "up";
    return { up: nx || null, next: q.find(r => r.status === "queued") || null };
  });
  if (out.up) pushTo({ id: "band" + barDay().date + ":" + out.up.id, device: out.up.device }, "band-up", "🎸 You're up with the band!", "Head to the stage: “" + out.up.song + "”").catch(() => {});
  if (out.next) pushTo({ id: "band" + barDay().date + ":" + out.next.id, device: out.next.device }, "band-next", "🎸 You're next with the band", "Get ready near the stage: “" + out.next.song + "”").catch(() => {});
  res.json({ ok: true });
}));
app.post("/api/band/:id/:action", bandAuth, wrap(async (req, res) => {
  const id = Number(req.params.id), act = req.params.action;
  const out = await bandEdit(q => {
    const i = q.findIndex(r => r.id === id && r.status !== "done"); if (i < 0) return { err: "That singer isn't in the band line." };
    const r = q[i];
    if (act === "remove") { q.splice(i, 1); return {}; }
    if (act === "last") { if (r.status === "up") return { err: "They're up now." }; q.splice(i, 1); q.push(r); return {}; }
    if (act === "edit") {   // KJ or band fixes a singer's name or song (any song: the KJ may need to)
      if (req.body.name !== undefined) { const n = cleanName(req.body.name, 30); if (!n) return { err: "Enter a name." }; r.name = n; }
      if (req.body.song !== undefined) { const sg = cleanName(req.body.song, 80); if (!sg) return { err: "Enter a song." }; r.song = sg; r.artist = cleanName(req.body.artist, 60); }
      return {};
    }
    if (act === "now") { const now = new Date().toISOString(); q.forEach(x => { if (x.status === "up") { x.status = "done"; x.done_at = now; } }); r.status = "up"; q.splice(i, 1); const j = q.findIndex(x => x.status !== "done"); q.splice(j < 0 ? q.length : j, 0, r); return { up: r }; }
    return { err: "Unknown action." };
  });
  if (out.err) return res.status(409).json({ error: out.err });
  if (out.up) pushTo({ id: "band" + barDay().date + ":" + out.up.id, device: out.up.device }, "band-up", "🎸 You're up with the band!", "Head to the stage: “" + out.up.song + "”").catch(() => {});
  res.json({ ok: true });
}));
app.get("/band", (req, res) => sendPage(req, res, "band.html"));

app.post("/api/kj/bandpause", wrap(async (req, res) => {
  const on = !!(req.body || {}).on; await db.setSetting("bandpause:" + barDay().date, on ? "on" : "off");
  { const sp = await bandSpans(), last = sp[sp.length - 1];   // remember when each band break ran, so the time-to-sing estimate can leave it out
    if (on && (!last || last.e)) sp.push({ s: Date.now(), e: null }); else if (!on && last && !last.e) last.e = Date.now();
    await db.setSetting("bandspans:" + barDay().date, JSON.stringify(sp.slice(-30))); gapCache.delete(T()); }
  res.json({ ok: true, band: on });
}));
app.post("/api/kj/shout/:id/:what(show|remove)", wrap(async (req, res) => {
  const all = await getShouts(), x = all.find(y => y.id === req.params.id);
  if (x) { if (req.params.what === "show") { x.ok = true; x.shownAt = Date.now(); } else x.gone = true; await saveShouts(all); }
  res.json({ ok: true, shouts: liveShouts(all, true) });
}));

/* ---------- daily ads / promos ---------- */
async function getPromos() { try { return JSON.parse((await db.getSetting("promos")) || "[]"); } catch (e) { return []; } }
// the bar's "day" runs 6 AM to 6 AM, McAllen time
function barDay(at) {
  const t = new Date((at || Date.now()) - 6 * 3600 * 1000);
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: ZONE(), year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" }).formatToParts(t).map(x => [x.type, x.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, dow: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday) };
}
const promoLive = (p, d) => p.on && (!p.days || !p.days.length || p.days.includes(d.dow)) && (!p.start || p.start <= d.date) && (!p.end || p.end >= d.date);
app.get("/api/promos", wrap(async (req, res) => {
  const d = barDay();
  res.json({ items: (await getPromos()).filter(p => promoLive(p, d)).map(({ id, title, text, img }) => ({ id, title, text, img })) });
}));
app.get("/api/kj/promos", wrap(async (req, res) => {
  if (isDjOnly(req)) return res.status(403).json({ error: "Only a manager or the owner can change the ads." }); const d = barDay(); res.json({ items: (await getPromos()).map(p => ({ ...p, live: promoLive(p, d) })), today: d }); }));
app.post("/api/kj/promos", wrap(async (req, res) => {
  if (isDjOnly(req)) return res.status(403).json({ error: "Only a manager or the owner can change the ads." });
  const b = req.body || {}, clean = v => String(v || "").trim();
  const title = clean(b.title).slice(0, 60), text = clean(b.text).slice(0, 240);
  if (!title) return res.status(400).json({ error: "Add a headline." });
  let img = clean(b.img); if (img && (!/^data:image\/(jpeg|png|webp);base64,/.test(img) || img.length > 700000)) return res.status(400).json({ error: "That picture didn't work. Try another." });
  const day = v => /^\d{4}-\d{2}-\d{2}$/.test(v || "") ? v : "";
  const days = Array.isArray(b.days) ? [...new Set(b.days.map(Number).filter(n => n >= 0 && n <= 6))].sort() : [];
  const list = await getPromos();
  const item = { id: b.id && list.some(p => p.id === b.id) ? b.id : crypto.randomBytes(6).toString("hex"), title, text, img, days, start: day(b.start), end: day(b.end), on: b.on !== false };
  const i = list.findIndex(p => p.id === item.id);
  if (i >= 0) list[i] = item; else { if (list.length >= 30) return res.status(400).json({ error: "You have 30 ads. Delete an old one first." }); list.unshift(item); }
  await db.setSetting("promos", JSON.stringify(list)); res.json({ ok: true, item });
}));
app.post("/api/kj/promos/remove", wrap(async (req, res) => {
  if (isDjOnly(req)) return res.status(403).json({ error: "Only a manager or the owner can change the ads." });
  const list = (await getPromos()).filter(p => p.id !== String((req.body || {}).id));
  await db.setSetting("promos", JSON.stringify(list)); res.json({ ok: true });
}));
app.get("/api/kj/state", wrap(async (req, res) => {
  const djNow = await djSession();
  const nnU = await nnUndoInfo();
  res.json({ nnUndo: nnU ? { at: nnU.at, n: nnU.rows.length } : null, bandNight: { ...(await bandNight()), waiting: (await bandQ()).filter(r => r.status === "queued").length, songs: (await bandSongs()).list.length, songList: (await bandSongs()).list }, shouts: liveShouts(await getShouts(), true), lastSong: await lastSongEnd().catch(() => null), myPhone: req.kj.admin ? maskPhone(await recoveryPhone("house")) : maskPhone(((await getHosts()).find(h => h.name === req.kj.name) || {}).phone || ""), undo: (await nextUndo()).length, bumps: await bumpsFor(req.kj), bumpOn: await bumpOn(), bumpPrice: seesBumps(req.kj) ? await bumpPrice() : null, signups: (req.kj.admin || req.kj.manager) ? await signupStats() : null, phones: (req.kj.admin || req.kj.manager) ? await phoneStats() : null, maskLine: (await db.getSetting("mask_line")) !== "off", me: req.kj, tempPin: req.kj.admin ? TEMP_PIN : "", hostTermsV: HOST_TERMS_V, lyrics: (await db.getSetting("lyrics")) !== "off", djOn: djNow ? djNow.name : null, multi: (await db.getSetting("multi")) === "on", open: (await db.getSetting("open")) !== "no", geofence: geofenceActive(await db.getSetting("geofence")), hasSpot: TEN().lat != null && TEN().lat !== "", tenant: tenantPublic(TEN()), plan: planSummary(TEN()), hostLimit: TEN().house ? null : HOST_LIMIT, pause: await pauseState(), band: await bandPauseOn(), phoneSignin: await authOn(), twilioReady: TW_READY, photoReview: await photoReview(), queue: await (async () => { const l = await db.active(), paid = await paidIds(), ns = await noSongs(), rp = await repeatsFor(l), rOk = await idSet("repeat_ok"), rAsk = await idSet("repeat_ask"), man = new Set((await getBumps()).filter(b => b.status === "approved" && b.manual).map(b => b.sid)); return (await withPhotosKJ(l.map(kjRow), l)).map(r => ({ ...r, ...(paid.has(r.id) ? { paid: true } : {}), ...(man.has(r.id) ? { djLock: true } : {}), ...(ns.has(r.id) ? { nosong: true } : {}), ...(rAsk.has(r.id) && ns.has(r.id) ? { repeatAsk: true } : rp.has(r.id) && !rOk.has(r.id) && r.status === "queued" ? { repeat: rp.get(r.id) } : {}) })); })(), done: (await tonightDone()).map(kjRow) });
}));
// everything we know about the singer on this row: past songs, nights, ratings, posts
app.post("/api/kj/photo/:id/remove", wrap(async (req, res) => {
  const r = await db.get(parseInt(req.params.id, 10)); if (!r) return res.status(404).json({ error: "Not found." });
  await setPhoto(r.device, null); res.json({ ok: true });
}));
// the host's own look at a photo, even one that's blurred or waiting
app.get("/api/kj/photo/:id", wrap(async (req, res) => {
  const r = await db.get(parseInt(req.params.id, 10)), p = r && await getPhoto(r.device), b = p && photoBytes(p); if (!b) return res.status(404).end();
  res.set({ "Content-Type": b.type, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" }).send(b.buf);
}));
// blur = pull it off every screen now; show = approve / unblur
app.post("/api/kj/photo/:id/:act(blur|show)", wrap(async (req, res) => {
  const r = await db.get(parseInt(req.params.id, 10)); if (!r) return res.status(404).json({ error: "Not found." });
  const p = await getPhoto(r.device); if (!p) return res.status(404).json({ error: "No photo." });
  if (req.params.act === "blur") { p.hide = true; p.by = req.kj.name; }
  else { if (await photoLocked(r.device)) return res.status(400).json({ error: "Unlock their photo button first." }); delete p.hide; p.ok = true; }
  await setPhoto(r.device, p); res.json({ ok: true });
}));
// lock this singer's photo button: "night", "always" or "off"
app.post("/api/kj/photo/:id/lock", wrap(async (req, res) => {
  const r = await db.get(parseInt(req.params.id, 10)); if (!r) return res.status(404).json({ error: "Not found." });
  const m = String((req.body || {}).mode || "");
  if (m === "off") await db.setSetting("photolock:" + r.device, "");
  else if (m === "night" || m === "always") {
    await db.setSetting("photolock:" + r.device, JSON.stringify(m === "always" ? { always: true, by: req.kj.name } : { night: barDay().date, by: req.kj.name }));
    const p = await getPhoto(r.device); if (p && !p.hide) { p.hide = true; p.by = req.kj.name; await setPhoto(r.device, p); }
  } else return res.status(400).json({ error: "Pick tonight, always or off." });
  res.json({ ok: true });
}));
app.get("/api/kj/singer/:id", wrap(async (req, res) => {
  const r = await db.get(parseInt(req.params.id, 10)); if (!r) return res.status(404).json({ error: "Not found." });
  const past = (await db.mineAll(r.device, "new")).filter(x => x.id !== r.id);
  const nightOf = t => new Date(new Date(t).getTime() - 6 * 3600e3).toLocaleDateString("en-CA", { timeZone: ZONE() });
  const tonight = nightOf(Date.now());
  const nights = new Set(past.map(x => nightOf(x.done_at))), before = past.filter(x => nightOf(x.done_at) !== tonight);
  const counts = {};
  past.forEach(x => { const k = x.song + "|" + (x.artist || ""); counts[k] = (counts[k] || 0) + 1; });
  const fav = Object.entries(counts).sort((a, b) => b[1] - a[1]).filter(e => e[1] > 1).slice(0, 3).map(([k, n]) => { const i = k.lastIndexOf("|"); return { song: k.slice(0, i), artist: k.slice(i + 1), times: n }; });
  res.json({
    name: r.name, songs: past.length, nights: nights.size, tonight: past.length - before.length,
    firstVisit: past.length ? past[past.length - 1].done_at : null, lastVisit: before.length ? before[0].done_at : null,
    likes: past.reduce((a, x) => a + (x.likes || 0), 0),
    posts: past.filter(x => postedList(x).length).length, onWall: past.filter(x => x.public).length,
    fav, recent: past.slice(0, 8).map(histRow)
  });
}));
app.get("/api/kj/history", wrap(async (req, res) => {
  res.json({ items: (await db.history({ sort: req.query.sort === "top" ? "top" : "new", q: clean(req.query.q, 40), limit: 500 })).map(histRow) });
}));

// analytics for the KJ: everything is grouped by "karaoke night" (a night runs until 6 AM, McAllen time)
// each bar keeps its own time zone (The Dive: Central)
const ZONE = () => TEN().tz || "America/Chicago";
function nightOf(d) { return new Date(new Date(d).getTime() - 6 * 3600e3).toLocaleDateString("en-CA", { timeZone: ZONE() }); }
function hourOf(d) { return parseInt(new Date(d).toLocaleString("en-US", { timeZone: ZONE(), hour: "numeric", hour12: false }), 10) % 24; }
app.get("/api/kj/stats", wrap(async (req, res) => {
  // ranges: rolling 7/30/90 days, this week (since Monday) or this month (since the 1st), by karaoke night; all time
  const rq = String(req.query.range || ""), today = barDay().date;
  let since = 0, days = { "7": 7, "30": 30, "90": 90 }[rq] || 0;
  if (days) since = Date.now() - days * 864e5;
  else if (rq === "week") { const d = new Date(today + "T12:00:00Z"), back = (d.getUTCDay() + 6) % 7; d.setUTCDate(d.getUTCDate() - back); since = barTime(d.toISOString().slice(0, 10), 6); days = back + 1; }
  else if (rq === "month") { since = barTime(today.slice(0, 8) + "01", 6); days = Number(today.slice(8, 10)); }
  let rows = await db.sungSince(since);
  // which DJ was running the night when each song finished (from the DJ nights log, plus whoever is on now)
  const spans = (await getDjLog()).filter(x => x && x.dj && x.start).map(x => ({ dj: x.dj, s: x.start, e: x.end || x.start }));
  { const cur = await djSession(); if (cur && cur.name) spans.push({ dj: cur.name, s: cur.since || Date.now(), e: Date.now() + 60000 }); }
  const djOf = t => { const m = spans.find(x => t >= x.s && t <= x.e); return m ? m.dj : ""; };
  const kjNames = [...new Set(spans.map(x => x.dj))].sort((a, b) => a.localeCompare(b));
  const kjPick = String(req.query.kj || "");
  if (kjPick) rows = rows.filter(r => djOf(Date.parse(r.done_at)) === kjPick);
  let postedSongs = 0, posts = 0; const postsBy = { Facebook: 0, Instagram: 0, TikTok: 0 };
  for (const r of rows) { const pl = postedList(r); if (pl.length) { postedSongs++; posts += pl.length; pl.forEach(n => postsBy[n] = (postsBy[n] || 0) + 1); } }
  const nights = new Map(), hours = new Array(24).fill(0), singers = new Map(), songs = new Map(), artists = new Map();
  let likes = 0, onWall = 0;
  for (const r of rows) {
    const n = nightOf(r.done_at); nights.set(n, (nights.get(n) || 0) + 1);
    hours[hourOf(r.done_at)]++;
    likes += r.likes || 0;
    if (r.public) onWall++;
    const who = singers.get(r.device) || { name: r.name, songs: 0, likes: 0, nights: new Set(), last: r.done_at };
    who.name = r.name; who.songs++; who.nights.add(n); who.last = r.done_at; who.likes += r.likes || 0;
    singers.set(r.device, who);
    const sk = r.song.toLowerCase() + "|" + (r.artist || "").toLowerCase();
    const so = songs.get(sk) || { song: r.song, artist: r.artist, count: 0 }; so.count++; songs.set(sk, so);
    if (r.artist) { const ak = r.artist.toLowerCase(); const ar = artists.get(ak) || { artist: r.artist, count: 0 }; ar.count++; artists.set(ak, ar); }
  }
  const singerList = [...singers.values()].map(x => ({ name: x.name, songs: x.songs, nights: x.nights.size, likes: x.likes, last: x.last }));
  const nightList = [...nights.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-31).map(([night, count]) => ({ night, count }));
  res.json({
    range: rq || "all", kj: kjPick || null, kjs: kjNames,
    posts: { songs: postedSongs, total: posts, by: postsBy },
    ever: await everCounts().catch(() => null),
    totals: { songs: rows.length, singers: singers.size, nights: nights.size, repeat: singerList.filter(x => x.nights > 1).length,
              likes, likesPerSong: rows.length ? Math.round(likes / rows.length * 10) / 10 : 0, onWall, perNight: nights.size ? Math.round(rows.length / nights.size * 10) / 10 : 0 },
    nights: nightList, hours,
    topSingers: singerList.slice().sort((a, b) => b.songs - a.songs || b.likes - a.likes || b.nights - a.nights).slice(0, 15),
    topLiked: singerList.filter(x => x.likes > 0).sort((a, b) => b.likes - a.likes || b.songs - a.songs).slice(0, 15),
    topSongs: [...songs.values()].sort((a, b) => b.count - a.count).slice(0, 15),
    topArtists: [...artists.values()].sort((a, b) => b.count - a.count).slice(0, 10),
    tips: req.kj.owner ? await tipStats(days, kjPick || undefined, (rq === "week" || rq === "month") ? nightOf(since) : "") : req.kj.role === "dj" ? await tipStats(days, req.kj.name, (rq === "week" || rq === "month") ? nightOf(since) : "") : null
  });
}));
/* ---------- singer lookup (analytics): every singer ever, searchable; one singer's totals, songs, hearts and tips ---------- */
const singerKey = dev => crypto.createHash("sha1").update(String(dev || "")).digest("hex").slice(0, 12);
async function singerBook() {
  const rows = await db.allSignups(), map = new Map();
  for (const r of rows) {
    if (!r.device) continue;
    // singers the DJ added by hand have no phone: group them by name instead
    const byDj = String(r.device).startsWith("kj-"), idk = byDj ? "dj|" + String(r.name || "").trim().toLowerCase() : r.device;
    const k = singerKey(idk), g = map.get(k) || { key: k, device: byDj ? null : r.device, dj: byDj, name: r.name, names: new Set(), songs: 0, likes: 0, missed: 0, nights: new Set(), first: null, last: null, seen: r.created_at, list: new Map(), rows: [] };
    g.name = r.name; g.names.add(r.name); g.rows.push(r); g.seen = r.created_at;
    if (r.done_at && (r.status === "done" || r.status === "archived")) {
      g.songs++; g.likes += r.likes || 0; g.nights.add(nightOf(r.done_at));
      if (!g.first || r.done_at < g.first) g.first = r.done_at; if (!g.last || r.done_at > g.last) g.last = r.done_at;
      const sk = String(r.song).toLowerCase() + "|" + String(r.artist || "").toLowerCase(), so = g.list.get(sk) || { song: r.song, artist: r.artist || "", count: 0, likes: 0, last: r.done_at };
      so.count++; so.likes += r.likes || 0; if (r.done_at > so.last) so.last = r.done_at; g.list.set(sk, so);
    } else if (r.status === "removed" || r.status === "archived") g.missed++;
    map.set(k, g);
  }
  return map;
}
app.get("/api/kj/singers", wrap(async (req, res) => {
  const map = await singerBook();
  res.json({ singers: [...map.values()].map(g => ({ key: g.key, name: g.name, dj: !!g.dj, aka: [...g.names].filter(n => n !== g.name).slice(0, 4), songs: g.songs, missed: g.missed, likes: g.likes, last: g.last || g.seen })).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })) });
}));
app.get("/api/kj/singer-stats/:key", wrap(async (req, res) => {
  const g = (await singerBook()).get(String(req.params.key));
  if (!g) return res.status(404).json({ error: "Singer not found." });
  const seeMoney = !!req.kj.owner;
  let tipped = 0, tipCount = 0, moveups = 0, moveCount = 0;
  if (seeMoney) for (const n of await getTipNights()) for (const t of await getTips(n)) if (g.device && t.who === g.device) { if (t.bump) { moveups += t.amount; moveCount++; } else { tipped += t.amount; tipCount++; } }
  const r2 = x => Math.round(x * 100) / 100;
  res.json({ name: g.name, dj: !!g.dj, aka: [...g.names].filter(n => n !== g.name), songs: g.songs, missed: g.missed, nights: g.nights.size, likes: g.likes, first: g.first, last: g.last, seen: g.seen,
    money: seeMoney ? { tipped: r2(tipped), tipCount, moveups: r2(moveups), moveCount, total: r2(tipped + moveups) } : null,
    list: [...g.list.values()].sort((a, b) => b.count - a.count || b.likes - a.likes || String(b.last).localeCompare(String(a.last))) });
}));
app.get("/api/kj/singer-record/:key", wrap(async (req, res) => {
  const g = (await singerBook()).get(String(req.params.key));
  if (!g) return res.status(404).json({ error: "Singer not found." });
  const seeMoney = !!req.kj.owner, all = await db.allSignups(), names = [...g.names].map(n => String(n).toLowerCase());
  const nights = new Map(), audits = new Map(), used = new Set();
  const N = n => { if (!nights.has(n)) nights.set(n, { night: n, signups: [], tips: [], bumps: [], log: [] }); return nights.get(n); };
  const A = async n => { if (!audits.has(n)) audits.set(n, await getAudit(n)); return audits.get(n); };
  const lc = x => String(x || "").toLowerCase(), ts = x => new Date(x).getTime();
  for (const r of g.rows) {
    const n = nightOf(r.created_at), au = await A(n), nt = N(n), t0 = ts(r.created_at), nm = lc(r.name);
    const o = { id: r.id, song: r.song, artist: r.artist || "", signed: r.created_at, dj: String(r.device).startsWith("kj-") };
    const same = all.filter(x => nightOf(x.created_at) === n);
    o.sungAfter = same.filter(x => x.done_at && ts(x.done_at) > t0 && x.id !== r.id).length;
    if (r.done_at && (r.status === "done" || r.status === "archived")) { o.outcome = "sang"; o.at = r.done_at; }
    else if (r.status === "up") o.outcome = "up";
    else if (r.status === "queued") { o.outcome = "waiting"; o.place = (await db.active()).filter(x => x.status === "queued").findIndex(x => x.id === r.id) + 1; }
    else if (r.status === "removed") {
      const after = au.filter(e => e.at >= t0 - 60000 && !used.has(e)), full = nm + " (" + lc(r.song) + ")";
      const pick = pre => after.find(e => lc(e.text) === pre + full) || after.find(e => lc(e.text).startsWith(pre + nm + " ("));
      const dj = pick("removed "), me = dj ? null : pick("took themselves off the list: ");
      if (dj) used.add(dj); if (me) used.add(me);
      if (dj) Object.assign(o, { outcome: "removed", at: dj.at, by: dj.who, role: dj.role });
      else if (me) Object.assign(o, { outcome: "canceled", at: me.at });
      else o.outcome = "gone";
    } else if (r.status === "archived") {
      const c = au.filter(e => e.at >= t0 && (/^nightly 4 am shutdown/i.test(e.text) || /^started a new night/i.test(e.text))).shift();
      o.outcome = "closed"; if (c) Object.assign(o, { at: c.at, by: c.who, how: /^nightly/i.test(c.text) ? "4 AM shutdown" : "DJ started a new night" });
      o.place = 1 + same.filter(x => x.status === "archived" && !x.done_at && x.id !== r.id && Number(x.position) < Number(r.position)).length;
    }
    nt.signups.push(o);
    if (seeMoney) for (const b of await getBumps(n)) if (b.sid === r.id && !b.manual) nt.bumps.push({ at: b.at, spots: b.spots, amount: b.amount, method: b.method, to: b.to, status: b.status, by: b.by || "" });
  }
  // everything the DJ / staff did that names this singer that night
  for (const [n, nt] of nights) nt.log = (await A(n)).filter(e => e.role !== "auto" && names.some(x => x && lc(e.text).includes(x))).slice(-40).map(e => ({ at: e.at, who: e.who, role: e.role, text: e.text }));
  if (seeMoney && g.device) for (const n of await getTipNights()) for (const t of await getTips(n)) if (t.who === g.device && !t.bump) N(n).tips.push({ at: t.at, amount: t.amount, method: t.method, to: t.to, comment: t.comment || "" });
  res.json({ name: g.name, money: seeMoney, nights: [...nights.values()].sort((a, b) => b.night.localeCompare(a.night)) });
}));
const ownerOnly = (req, res, next) => req.kj && req.kj.admin ? next() : res.status(403).json({ error: "Only the house PIN can add logins or change their type." });
const staffOnly = (req, res, next) => req.kj && req.kj.admin ? next() : res.status(403).json({ error: "Only the owner can do that." });
const adminOrManager = (req, res, next) => req.kj && (req.kj.admin || req.kj.role === "manager") ? next() : res.status(403).json({ error: "Only the owner or a store manager can do that." });
app.get("/api/kj/whoami", (req, res) => res.json({ name: req.kj.name, role: req.kj.admin ? "owner" : req.kj.role }));
app.get("/api/kj/hosts", staffOnly, wrap(async (req, res) => { const out = []; for (const h of await getHosts()) out.push({ name: h.name, pin: "••••", role: h.role === "staff" ? "staff" : h.role === "manager" ? "manager" : h.role === "band" ? "band" : "dj", manager: h.role === "manager", own: h.own === true, off: h.off === true, logo: !!(await db.getSetting("djlogo:" + h.name)) }); res.json({ hosts: out }); }));
// owner: turn a DJ's access off or back on (name and PIN stay saved); turning it off signs them out right away
// owner: switch a login between DJ and Store manager (signs a DJ session out so the new type applies)
app.post("/api/kj/hosts/role", ownerOnly, wrap(async (req, res) => {
  const hosts = await getHosts(), h = hosts.find(x => x.name === String(req.body.name || ""));
  if (!h) return res.status(404).json({ error: "Login not found." });
  h.role = req.body.role === "manager" ? "manager" : req.body.role === "band" ? "band" : "dj"; await db.setSetting("hosts", JSON.stringify(hosts));
  await endDj(h.name, "The owner changed your login type. Sign in again."); audit("App owner", "owner", "Made " + h.name + " a " + (h.role === "manager" ? "store manager" : "DJ"));
  res.json({ ok: true });
}));
app.post("/api/kj/hosts/access", staffOnly, wrap(async (req, res) => {
  const hosts = await getHosts(), h = hosts.find(x => x.name === String(req.body.name || ""));
  if (!h) return res.status(404).json({ error: "Login not found." });
  h.off = req.body.on === false || req.body.on === "off"; await db.setSetting("hosts", JSON.stringify(hosts));
  if (h.off) { if ((await db.getSetting("tip_host")) === h.name) await db.setSetting("tip_host", ""); await endDj(h.name, "The owner turned your DJ access off."); }
  res.json({ ok: true, off: h.off });
}));
// owner: a DJ's logo (shown with their name on the singer app and the TV while they are the DJ)
const LOGO_RE = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+=*)$/;
app.post("/api/kj/hosts/logo", staffOnly, wrap(async (req, res) => {
  const hosts = await getHosts(), h = hosts.find(x => x.name === String(req.body.name || ""));
  if (!h) return res.status(404).json({ error: "Login not found." });
  const d = String(req.body.data || "");
  if (!d) { await db.setSetting("djlogo:" + h.name, ""); return res.json({ ok: true }); }
  if (d.length > 200000 || !LOGO_RE.test(d)) return res.status(400).json({ error: "That picture didn't work. Try a smaller one." });
  await db.setSetting("djlogo:" + h.name, d); res.json({ ok: true });
}));
/* ---------- the kitchen menu on The Dive's website: the owner uploads menu photos, AI reads them, the owner edits and saves ---------- */
const cleanMenu = m => {
  const cats = Array.isArray(m && m.cats) ? m.cats.slice(0, 30) : [];
  return cats.map(c => ({ name: cleanName(c && c.name, 40) || "Menu",
    items: (Array.isArray(c && c.items) ? c.items.slice(0, 80) : []).map(i => ({ name: cleanName(i && i.name, 60), desc: String((i && i.desc) || "").replace(/\s+/g, " ").trim().slice(0, 200), price: String((i && i.price) || "").replace(/\s+/g, " ").trim().slice(0, 20), tag: cleanName(i && i.tag, 16), photo: /^[a-f0-9]{16}$/.test(String((i && i.photo) || "")) ? i.photo : "" })).filter(i => i.name)
  })).filter(c => c.items.length);
};
async function getMenu() { try { return JSON.parse((await db.getSetting("menu")) || "{}"); } catch (e) { return {}; } }
app.get("/api/menu", wrap(async (req, res) => { const m = await getMenu(); res.set("Cache-Control", "no-cache").json({ cats: m.cats || [], updated: m.updated || null }); }));
app.get("/api/menuimg/:id", wrap(async (req, res) => {
  const id = String(req.params.id || ""); if (!/^[a-f0-9]{16}$/.test(id)) return res.status(404).end();
  const d = await db.getSetting("menuimg:" + id), m = d && LOGO_RE.exec(d); if (!m) return res.status(404).end();
  res.set("Content-Type", "image/" + m[1]).set("Cache-Control", "public, max-age=604800, immutable").send(Buffer.from(m[2], "base64"));
}));
app.post("/api/kj/menu", adminOrManager, wrap(async (req, res) => {
  const cats = cleanMenu(req.body || {});
  await db.setSetting("menu", JSON.stringify({ cats, updated: new Date().toISOString(), by: req.kj.name }));
  res.json({ ok: true, cats });
}));
app.post("/api/kj/menu/photo", adminOrManager, wrap(async (req, res) => {
  const d = String(req.body.data || "");
  if (d.length > 450000 || !LOGO_RE.test(d)) return res.status(400).json({ error: "That picture didn't work. Try a smaller one." });
  const id = crypto.randomBytes(8).toString("hex"); await db.setSetting("menuimg:" + id, d); res.json({ ok: true, id });
}));
// read a menu photo with Claude: items, prices, and where any food pictures sit on the page (so the app can cut them out)
app.post("/api/kj/menu/read", adminOrManager, wrap(async (req, res) => {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(503).json({ error: "Menu reading isn't turned on yet. Add ANTHROPIC_API_KEY in Render. You can still type the menu in by hand." });
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+=*)$/.exec(String(req.body.data || ""));
  if (!m) return res.status(400).json({ error: "That picture didn't work. Try another photo." });
  const prompt = "This is a photo of a bar/restaurant menu. Read every food and drink item on it.\n" +
    "Return ONLY JSON, no other text, in this shape:\n" +
    '{"cats":[{"name":"Category","items":[{"name":"Item","desc":"short description or empty","price":"$9.99 or empty","box":null}]}]}\n' +
    "Rules: keep the menu's own category names and order; copy names and prices exactly as printed (fix obvious photo glare typos); " +
    "if a price has sizes write them like \"6 for $8 / 12 for $14\"; " +
    "if there is a PHOTO of a dish printed on the menu, set that item's box to {\"x\":left,\"y\":top,\"w\":width,\"h\":height} as fractions 0-1 of the whole image, tight around just the food picture; otherwise box is null. " +
    "Do not invent items, prices or pictures.";
  let r;
  try {
    r = await fetch(process.env.MENU_AI_URL || "https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: process.env.MENU_AI_MODEL || "claude-sonnet-5-5", max_tokens: 6000, messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/" + m[1], data: m[2] } }, { type: "text", text: prompt }] }] }) });
  } catch (e) { return res.status(502).json({ error: "Couldn't reach the menu reader. Try again." }); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error("menu read", r.status, JSON.stringify(j).slice(0, 300)); return res.status(502).json({ error: "The menu reader said no (" + r.status + "). Try again in a minute." }); }
  const txt = ((j.content || []).find(c => c.type === "text") || {}).text || "", a = txt.indexOf("{"), b = txt.lastIndexOf("}");
  let out; try { out = JSON.parse(txt.slice(a, b + 1)); } catch (e) { return res.status(502).json({ error: "Couldn't read that photo. Try a straighter, brighter shot." }); }
  const num = v => Math.min(Math.max(Number(v) || 0, 0), 1);
  const cats = (Array.isArray(out.cats) ? out.cats : []).map(c => ({ name: cleanName(c.name, 40) || "Menu", items: (Array.isArray(c.items) ? c.items : []).map(i => {
    const bx = i && i.box && typeof i.box === "object" ? { x: num(i.box.x), y: num(i.box.y), w: num(i.box.w), h: num(i.box.h) } : null;
    return { name: cleanName(i && i.name, 60), desc: String((i && i.desc) || "").slice(0, 200), price: String((i && i.price) || "").slice(0, 20), box: bx && bx.w > 0.03 && bx.h > 0.03 ? bx : null };
  }).filter(i => i.name) })).filter(c => c.items.length);
  res.json({ ok: true, cats });
}));
app.get("/api/djlogo", wrap(async (req, res) => {
  const d = await db.getSetting("djlogo:" + String(req.query.n || "")), m = d && LOGO_RE.exec(d); if (!m) return res.status(404).end();
  res.set("Content-Type", "image/" + m[1]).set("Cache-Control", "public, max-age=300").send(Buffer.from(m[2], "base64"));
}));
app.post("/api/kj/hosts", ownerOnly, wrap(async (req, res) => {
  const name = clean(req.body.name, 30), pin = String(req.body.pin || "").replace(/\D/g, "") || TEMP_PIN;
  if (!name) return res.status(400).json({ error: "Enter the host's name." });
  if (pin.length < 4 || pin.length > 8) return res.status(400).json({ error: "PIN must be 4 to 8 digits." });
  const hosts = await getHosts();
  const isTemp = !!TEMP_PIN && pin === TEMP_PIN;
  if (isTemp ? (await whoIs(pin) || {}).admin : ((await whoIs(pin)) || hosts.some(h => h.pin === pin))) return res.status(409).json({ error: "That PIN is already used. Pick another." });
  if (T() !== "dive" && hosts.filter(h => h.role !== "staff").length >= HOST_LIMIT) return res.status(403).json({ error: "Your plan includes " + HOST_LIMIT + " DJ logins. Remove one to add another." });
  if (hosts.some(h => h.name.toLowerCase() === name.toLowerCase())) return res.status(409).json({ error: "There's already a host with that name." });
  hosts.push({ name, pin, own: false, role: req.body.role === "manager" ? "manager" : req.body.role === "band" ? "band" : "dj" }); await db.setSetting("hosts", JSON.stringify(hosts)); res.json({ ok: true });
}));
app.post("/api/kj/host-terms", wrap(async (req, res) => {
  if (req.kj.admin) return res.json({ ok: true });
  if (req.body.agree !== true || req.body.v !== HOST_TERMS_V) return res.status(400).json({ error: "Check the box to agree." });
  const hosts = await getHosts(), me = hosts.find(h => h.name === req.kj.name); if (!me) return res.status(404).json({ error: "Login not found." });
  me.agreed = HOST_TERMS_V; me.agreedAt = new Date().toISOString(); me.agreedIp = req.ip; await db.setSetting("hosts", JSON.stringify(hosts));
  res.json({ ok: true });
}));
const pinPickTries = new Map();
app.post("/api/kj/my-pin", wrap(async (req, res) => {
  const pin = String(req.body.pin || "").replace(/\D/g, ""), hosts = await getHosts();
  if (req.kj.admin) {   // the house PIN: changed here by whoever knows it (kept hashed; Render's KJ_PIN is only the starting one)
    if (pin.length < 4 || pin.length > 8) return res.status(400).json({ error: "PIN must be 4 to 8 digits." });
    if (pin === TEMP_PIN || isDevPin(pin) || hosts.some(h => h.pin === pin)) return res.status(409).json({ error: "That PIN is taken. Pick another." });
    await setOwnerPin("house", pin); return res.json({ ok: true, house: true });
  }
  if (pin.length < 4 || pin.length > 8) return res.status(400).json({ error: "PIN must be 4 to 8 digits." });
  if (TEMP_PIN && pin === TEMP_PIN) return res.status(409).json({ error: "That's the starting PIN. Pick your own." });
  { const t = Date.now(), k = "mypin:" + req.kj.name, l = (pinPickTries.get(k) || []).filter(x => t - x < 3600e3); if (l.length >= 6) return res.status(429).json({ error: "Too many tries. Wait an hour, or ask the owner to reset your PIN." }); l.push(t); pinPickTries.set(k, l); }
  const taken = await whoIs(pin);
  if ((taken && taken.admin) || hosts.some(h => h.pin === pin && h.name !== req.kj.name)) return res.status(409).json({ error: "Pick a different PIN (6 digits or more works best)." });
  const me = hosts.find(h => h.name === req.kj.name); if (!me) return res.status(404).json({ error: "Host not found." });
  me.pin = pin; me.own = true; await db.setSetting("hosts", JSON.stringify(hosts)); res.json({ ok: true });
}));
app.post("/api/kj/hosts/reset", staffOnly, wrap(async (req, res) => {
  const name = String(req.body.name || ""), pin = String(req.body.pin || "").replace(/\D/g, "") || TEMP_PIN, hosts = await getHosts();
  const h = hosts.find(x => x.name === name); if (!h) return res.status(404).json({ error: "Login not found." });
  if (pin.length < 4 || pin.length > 8) return res.status(400).json({ error: "PIN must be 4 to 8 digits." });
  const taken = await whoIs(pin), isTemp = !!TEMP_PIN && pin === TEMP_PIN;
  if ((taken && taken.admin) || (!isTemp && hosts.some(x => x.pin === pin && x.name !== name))) return res.status(409).json({ error: "That PIN is already used. Pick another." });
  h.pin = pin; h.own = false; await db.setSetting("hosts", JSON.stringify(hosts));
  await endDj(name, "Your PIN was reset. Sign in with the new PIN and change it.");
  res.json({ ok: true });
}));
app.post("/api/kj/hosts/remove", staffOnly, wrap(async (req, res) => {
  const name = String(req.body.name || ""), hosts = (await getHosts()).filter(h => h.name !== name);
  await db.setSetting("hosts", JSON.stringify(hosts)); await db.setSetting("tiplinks:" + name, "{}"); if ((await db.getSetting("tip_host")) === name) await db.setSetting("tip_host", ""); await endDj(name, "Your login was removed."); res.json({ ok: true });
}));
/* ---------- tip the DJ: each host links their own Cash App / Venmo / PayPal / Zelle / Apple Cash ----------
   We never touch the money. A guest picks an amount + leaves a comment, we log it for the host,
   then hand them off to the host's payment app. Totals = what guests tapped, not confirmed payments. */
const TIP_KEYS = ["cashapp", "venmo", "paypal", "zelle", "apple"];
function cleanTipLinks(b) {
  b = b || {}; const o = {};
  const cash = String(b.cashapp || "").trim().replace(/^\$/, "");
  if (cash) { if (!/^[A-Za-z][A-Za-z0-9_-]{0,19}$/.test(cash)) throw new Error("Cash App tag looks wrong. Example: $DJSteve"); o.cashapp = cash; }
  const ven = String(b.venmo || "").trim().replace(/^@/, "");
  if (ven) { if (!/^[A-Za-z0-9_-]{2,30}$/.test(ven)) throw new Error("Venmo username looks wrong. Example: @DJ-Steve"); o.venmo = ven; }
  const pp = String(b.paypal || "").trim().replace(/^https?:\/\/(www\.)?paypal\.me\//i, "").replace(/\/.*$/, "");
  if (pp) { if (!/^[A-Za-z0-9]{1,20}$/.test(pp)) throw new Error("PayPal.me name looks wrong. Example: DJSteve"); o.paypal = pp; }
  const contact = (v, label) => {
    v = String(v || "").trim(); if (!v) return null;
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) && v.length <= 80) return v.toLowerCase();
    const p = normPhone(v); if (p) return p;
    throw new Error(label + " needs the phone number or email it's set up with.");
  };
  const z = contact(b.zelle, "Zelle"); if (z) o.zelle = z;
  const a = contact(b.apple, "Apple Cash"); if (a) o.apple = a;
  return o;
}
async function getTipLinks(name) { try { return JSON.parse((await db.getSetting("tiplinks:" + name)) || "{}"); } catch (e) { return {}; } }
// the owner's master switch: tips + lock-your-spot off for everyone until turned back on
async function moneyOff() { return (await db.getSetting("money_off")) === "on"; }
async function tipState() {
  if (await moneyOff()) return { on: false, killed: true };
  let host = await db.getSetting("tip_host");
  // tips are on automatically for the DJ signed in (once they've saved payment links), unless the DJ
  // stopped them or staff turned them off tonight
  if (!host) {
    const ds = await djSession(), off = await tipsOff();
    if (ds && !(off && off.name === ds.name && off.night === barDay().date)) host = ds.name;
  }
  if (!host || host === "Owner") return { on: false };
  const links = await getTipLinks(host);
  return Object.keys(links).length ? { on: true, host, links } : { on: false };
}
async function tipsOff() { try { return JSON.parse((await db.getSetting("tips_off")) || "null"); } catch (e) { return null; } }
async function setTipsOff(name) { await db.setSetting("tips_off", name ? JSON.stringify({ name, night: barDay().date }) : ""); }
async function getTipNights() { try { return JSON.parse((await db.getSetting("tip_nights")) || "[]"); } catch (e) { return []; } }
async function getTips(night) { try { return JSON.parse((await db.getSetting("tips:" + night)) || "[]"); } catch (e) { return []; } }
const tipHits = new Map();
// guest side
app.get("/api/tip", wrap(async (req, res) => {
  const s = await tipState(); if (!s.on) return res.json({ on: false });
  const p = await getProfile(device(req, res));
  res.json({ on: true, host: s.host === "Owner" ? "the KJ" : s.host, links: s.links, name: (p && p.name) || "" });
}));
app.post("/api/tip", wrap(async (req, res) => {
  // limits per phone, plus a high per-connection cap (the whole bar can share one Wi-Fi address)
  const t = Date.now(), dk = "d:" + device(req, res), ik = "i:" + req.ip;
  const l = (tipHits.get(dk) || []).filter(x => t - x < 600000), li = (tipHits.get(ik) || []).filter(x => t - x < 600000);
  if (l.length >= 8 || li.length >= 80) return res.status(429).json({ error: "That's a lot of tips! Wait a few minutes." });
  const s = await tipState(); if (!s.on) return res.status(409).json({ error: "Tips aren't open right now." });
  const b = req.body || {}, method = String(b.method || "");
  if (!TIP_KEYS.includes(method) || !s.links[method]) return res.status(400).json({ error: "Pick how you want to pay." });
  const amount = Math.round(Number(b.amount) * 100) / 100;
  if (!(amount >= 1 && amount <= 500)) return res.status(400).json({ error: "Tip between $1 and $500." });
  const name = cleanName(b.name, 30) || "Someone", comment = clean(b.comment, 140);
  l.push(t); tipHits.set(dk, l); li.push(t); tipHits.set(ik, li);
  const night = barDay().date, list = await getTips(night);
  list.push({ at: t, who: owner(req, res), name, amount, method, comment, to: s.host });
  await db.setSetting("tips:" + night, JSON.stringify(list.slice(-500)));
  const nights = await getTipNights(); if (!nights.includes(night)) { nights.push(night); await db.setSetting("tip_nights", JSON.stringify(nights)); }
  res.json({ ok: true });
}));
// host side
app.get("/api/kj/tips", wrap(async (req, res) => {
  // tip money: the owner (house PIN) sees every DJ's tips with a per-DJ total, a DJ sees only their own, staff see none
  const s = await tipState(), all = await getTips(barDay().date), dj = req.kj.role === "dj", owner = false;   // tip money lives in the Bar Owner app now
  const list = owner ? all : dj ? all.filter(x => x.to === req.kj.name) : [];
  const byDj = {}; if (owner) all.forEach(x => { byDj[x.to] = Math.round(((byDj[x.to] || 0) + x.amount) * 100) / 100; });
  const ds = await djSession(), off = await tipsOff();
  res.json({ stopped: !!(ds && off && off.name === ds.name && off.night === barDay().date), role: req.kj.role, dj: ds ? ds.name : null, house: req.kj.role !== "dj", needPin: req.kj.role === "dj" && !req.kj.own, mine: req.kj.role !== "dj" ? {} : await getTipLinks(req.kj.name), on: s.on, host: s.on ? s.host : null, owner, seeMoney: owner || dj, tonight: list.slice().reverse(), byDj: owner ? byDj : null, total: Math.round(list.reduce((a, x) => a + x.amount, 0) * 100) / 100 });
}));
app.post("/api/kj/tips/links", wrap(async (req, res) => {
  if (req.kj.admin) return res.status(403).json({ error: "The house PIN is shared, so it can't take tips. Add yourself in Hosts with your own PIN, then log in with that." });
  if (req.kj.role === "staff") return res.status(403).json({ error: "Staff logins can't take tips. Only DJs can." });
  if (!req.kj.own) return res.status(403).json({ error: "Change your PIN first so only you know it. Tap Change my PIN." });
  let links; try { links = cleanTipLinks(req.body); } catch (e) { return res.status(400).json({ error: e.message }); }
  await db.setSetting("tiplinks:" + req.kj.name, JSON.stringify(links));
  if (!Object.keys(links).length && (await db.getSetting("tip_host")) === req.kj.name) await db.setSetting("tip_host", "");
  res.json({ ok: true, links });
}));
app.post("/api/kj/tips/take", wrap(async (req, res) => {
  if (req.kj.role !== "dj") return res.status(403).json({ error: "Only the DJ controls their tips. Close their session to stop them." });
  if (!req.body.on) { if ((await db.getSetting("tip_host")) === req.kj.name) await db.setSetting("tip_host", ""); await setTipsOff(req.kj.name); return res.json({ ok: true }); }
  if (req.kj.admin) return res.status(403).json({ error: "The house PIN is shared, so it can't take tips. Log in with your own host PIN." });
  if (req.kj.role === "staff") return res.status(403).json({ error: "Staff logins can't take tips. Only DJs can." });
  if (!req.kj.own) return res.status(403).json({ error: "Change your PIN first so only you know it." });
  if (!Object.keys(await getTipLinks(req.kj.name)).length) return res.status(400).json({ error: "Add at least one payment link first." });
  await db.setSetting("tip_host", req.kj.name); await setTipsOff(null); res.json({ ok: true });
}));
// staff or the house can stop the DJ's tips for tonight (and turn them back on)
app.post("/api/kj/tips/staff", wrap(async (req, res) => {
  if (!req.kj.admin) return res.status(403).json({ error: "Only the owner can do that." });
  const ds = await djSession(), s = await tipState();
  if (req.body.on) { await setTipsOff(null); return res.json({ ok: true }); }
  const who = s.on ? s.host : ds ? ds.name : null; if (!who) return res.json({ ok: true });
  if ((await db.getSetting("tip_host")) === who) await db.setSetting("tip_host", "");
  await setTipsOff(who); res.json({ ok: true });
}));
/* ---------- pay to move up: $1 a spot, paid to the DJ through their tip links ----------
   A singer can only move themselves. We can't see the payment, so the request waits until the
   DJ (or the owner / a manager) checks their payment app and taps Approve. The owner can turn it off from the live view. */
const BUMP_PRICE = 1;   // default; the DJ sets their own price per spot
async function bumpPrice() { const v = parseInt(await db.getSetting("bump_price"), 10); return v >= 1 && v <= 50 ? v : BUMP_PRICE; }
async function bumpOn() { return (await db.getSetting("bump")) !== "off" && !(await moneyOff()); }
const BUMP_WAIT = 10 * 60e3;   // a request the DJ never answers drops after 10 minutes so the singer can try again
async function getBumps(night) {
  let l; try { l = JSON.parse((await db.getSetting("bumps:" + (night || barDay().date))) || "[]"); } catch (e) { return []; }
  const t = Date.now(); l.forEach(b => { if (b.status === "pending" && t - b.at > BUMP_WAIT) b.status = "expired"; });
  return l;
}
async function saveBumps(list) { await db.setSetting("bumps:" + barDay().date, JSON.stringify(list.slice(-300))); }
// count by the line order everyone sees (positions can tie after hand edits, so don't compare numbers)
function queuedAhead(list, row) { const i = list.findIndex(r => r.id === row.id); return i < 0 ? 0 : list.slice(0, i).filter(r => r.status === "queued").length; }
async function bumpInfo(list, mine) {
  const s = await tipState(), on = (await bumpOn()) && s.on;
  if (!on) return { on: false };
  const out = { on: true, price: await bumpPrice(), host: s.host, links: s.links };
  if (mine && mine.status === "queued") {
    out.max = queuedAhead(list, mine);
    // locked (paid) spots ahead can't be bought; numbered like the DJ page (1 = next up)
    { const paid = await paidIds(), q = list.filter(r => r.status === "queued"), me = q.findIndex(r => r.id === mine.id);
      out.locked = q.map((r, k) => k < me && paid.has(r.id) ? k + 1 : 0).filter(Boolean);
      let f = LOCK_TOP; q.forEach((r, k) => { if (k < me && paid.has(r.id)) f = Math.max(f, k + 1); }); out.max = Math.max(0, me - f); }   // the locked top spots are never jumped
    const req = (await getBumps()).filter(b => b.sid === mine.id).pop();
    if (req) out.req = { status: req.status, spots: req.spots, amount: req.amount, manual: !!req.manual };
  }
  return out;
}
const bumpHits = new Map();
app.post("/api/bump", wrap(async (req, res) => {
  const t = Date.now(), dk = device(req, res), l = (bumpHits.get(dk) || []).filter(x => t - x < 600000);
  if (l.length >= 6) return res.status(429).json({ error: "Too many tries. Wait a few minutes." });
  const list = await db.active(), d = owner(req, res), mine = list.find(r => r.device === d);
  if (!mine || mine.status !== "queued") return res.status(409).json({ error: "You need to be waiting in line to move up." });
  const info = await bumpInfo(list, mine);
  if (!info.on) return res.status(409).json({ error: "Moving up isn't open right now." });
  if (info.req && info.req.status === "pending") return res.status(409).json({ error: "You already have a request waiting for the DJ." });
  const spots = parseInt(req.body.spots, 10), method = String(req.body.method || "");
  if (!(spots >= 1 && spots <= info.max)) return res.status(400).json({ error: info.max ? "Pick 1 to " + info.max + " spots." : "You're already next." });
  if (!TIP_KEYS.includes(method) || !info.links[method]) return res.status(400).json({ error: "Pick how you want to pay." });
  l.push(t); bumpHits.set(dk, l);
  const amount = spots * info.price, all = await getBumps();
  all.push({ id: crypto.randomBytes(5).toString("hex"), at: t, sid: mine.id, name: mine.name, spots, amount, method, to: info.host, status: "pending" });
  await saveBumps(all);
  res.json({ ok: true, amount, to: info.links[method], host: info.host });
}));
app.post("/api/bump/cancel", wrap(async (req, res) => {
  const list = await db.active(), d = owner(req, res), mine = list.find(r => r.device === d);
  if (!mine) return res.json({ ok: true });
  const all = await getBumps(); all.forEach(b => { if (b.sid === mine.id && b.status === "pending") { b.status = "canceled"; b.by = "the singer"; } });
  await saveBumps(all); res.json({ ok: true });
}));
// host side: the DJ who gets the money, the owner and managers can see and approve requests (staff can't see money)
const seesBumps = k => !!(k && k.role === "dj");   // money: only the DJ on the host page (owners use the Bar Owner app)
async function bumpsFor(k) {
  if (!seesBumps(k)) return null;
  const all = await getBumps(), act = await db.active(), live = new Set(act.filter(r => r.status === "queued").map(r => r.id));
  return all.filter(b => b.status === "pending" && live.has(b.sid) && (k.role !== "dj" || b.to === k.name));
}
app.post("/api/kj/bump/:id", wrap(async (req, res) => {
  if (!seesBumps(req.kj)) return res.status(403).json({ error: "Only the DJ or the owner can do that." });
  const all = await getBumps(), b = all.find(x => x.id === req.params.id);
  if (!b || b.status !== "pending") return res.status(404).json({ error: "That request is gone." });
  if (req.kj.role === "dj" && b.to !== req.kj.name) return res.status(403).json({ error: "That request went to another DJ." });
  if (!req.body.ok) { b.status = "denied"; b.by = req.kj.name; await saveBumps(all); return res.json({ ok: true }); }
  const act = await db.active(), row = act.find(r => r.id === b.sid);
  if (!row || row.status !== "queued") { b.status = "expired"; await saveBumps(all); return res.status(409).json({ error: b.name + " isn't waiting anymore." }); }
  const now = queuedAhead(act, row) + 1, want = Math.max(1, now - b.spots);
  await placeAt(row.id, want);
  const to = queuedAhead(await db.active(), row) + 1;
  b.status = "approved"; b.by = req.kj.name; b.from = now; b.toSpot = to; await saveBumps(all);
  // count it with the DJ's tips so totals match their payment app
  const night = barDay().date, tips = await getTips(night);
  tips.push({ at: Date.now(), who: row.device, name: b.name, amount: b.amount, method: b.method, comment: "Moved up " + b.spots + (b.spots === 1 ? " spot" : " spots"), to: b.to, bump: b.spots });
  await db.setSetting("tips:" + night, JSON.stringify(tips.slice(-500)));
  const nights = await getTipNights(); if (!nights.includes(night)) { nights.push(night); await db.setSetting("tip_nights", JSON.stringify(nights)); }
  res.json({ ok: true, from: now, to });
}));
// the DJ (or the owner / a manager) sets the price per spot, $1 to $50
app.post("/api/kj/bump-price", wrap(async (req, res) => {
  if (!seesBumps(req.kj)) return res.status(403).json({ error: "Only the DJ or the owner can set the price." });
  const v = parseInt(req.body.price, 10);
  if (!(v >= 1 && v <= 50)) return res.status(400).json({ error: "Pick $1 to $50 a spot." });
  await db.setSetting("bump_price", String(v)); res.json({ ok: true, price: v });
}));
// owner's kill switch, from the live view (owner list PIN)
app.post("/api/watch/bump", wrap(async (req, res) => {
  const t = Date.now(), l = (listTries.get(tryKey(req)) || []).filter(x => t - x < 600000);
  if (l.length >= 10) return res.status(429).json({ error: "Too many tries. Wait 10 minutes." });
  const ok = await pinIs("list", req.headers["x-watch-pin"]);
  if (!ok) { l.push(t); listTries.set(tryKey(req), l); return res.status(401).json({ error: "Wrong PIN." }); }
  if (req.body.price != null) {
    const v = parseInt(req.body.price, 10); if (!(v >= 1 && v <= 50)) return res.status(400).json({ error: "Pick $1 to $50 a spot." });
    await db.setSetting("bump_price", String(v)); audit("App owner", "owner", "Lock-your-spot price set to $" + v + " a spot");
    if (req.body.on == null) return res.json({ ok: true, price: v });
  }
  await db.setSetting("bump", req.body.on ? "on" : "off");
  if (!req.body.on) { const all = await getBumps(); all.forEach(b => { if (b.status === "pending") { b.status = "canceled"; b.by = "owner turned move-ups off"; } }); await saveBumps(all); }
  res.json({ ok: true, on: !!req.body.on });
}));
// analytics: per night totals + top tipper, tipper ranking, lifetime totals
async function tipStats(days, onlyHost, fromNight) {
  const nights = await getTipNights(), from = fromNight || (days ? nightOf(Date.now() - days * 864e5) : "");
  let nightsWith = 0;
  const all = [], perNight = [], people = new Map(), hostsT = new Map();
  let life = 0, lifeCount = 0;
  for (const n of nights.sort()) {
    let list = await getTips(n); if (onlyHost) list = list.filter(x => x.to === onlyHost); if (!list.length) continue;
    nightsWith++;
    const sum = list.reduce((a, x) => a + x.amount, 0); life += sum; lifeCount += list.length;
    const inRange = n >= from;
    const byWho = new Map();
    for (const x of list) {
      const w = byWho.get(x.who) || { name: x.name, total: 0 }; w.name = x.name; w.total += x.amount; byWho.set(x.who, w);
      if (inRange) {
        const p = people.get(x.who) || { name: x.name, total: 0, count: 0, nights: new Set(), crowns: 0 };
        p.name = x.name; p.total += x.amount; p.count++; p.nights.add(n); people.set(x.who, p);
        hostsT.set(x.to, (hostsT.get(x.to) || 0) + x.amount); all.push(x);
      }
    }
    if (!inRange) continue;
    const [topWho, top] = [...byWho.entries()].sort((a, b) => b[1].total - a[1].total)[0];
    if (people.has(topWho)) people.get(topWho).crowns++;
    perNight.push({ night: n, total: Math.round(sum * 100) / 100, count: list.length, top: top.name, topAmount: Math.round(top.total * 100) / 100 });
  }
  const r2 = v => Math.round(v * 100) / 100, rangeSum = all.reduce((a, x) => a + x.amount, 0);
  return {
    lifetime: { total: r2(life), count: lifeCount, nights: nightsWith },
    range: { total: r2(rangeSum), count: all.length, avg: all.length ? r2(rangeSum / all.length) : 0, perNight: perNight.length ? r2(rangeSum / perNight.length) : 0 },
    nights: perNight.slice(-30),
    topTippers: [...people.values()].map(p => ({ name: p.name, total: r2(p.total), count: p.count, nights: p.nights.size, crowns: p.crowns })).sort((a, b) => b.total - a.total).slice(0, 15),
    byHost: [...hostsT.entries()].map(([host, total]) => ({ host, total: r2(total) })).sort((a, b) => b.total - a.total)
  };
}

app.post("/api/kj/logout", wrap(async (req, res) => { if (req.kj.role === "dj") await endDj(req.kj.name, null); res.json({ ok: true }); }));
app.post("/api/kj/kick", wrap(async (req, res) => {
  if (!req.kj.admin) return res.status(403).json({ error: "Only the owner can close a DJ's session." });
  const ds = await endDj(null, (req.kj.role === "staff" ? req.kj.name : "Staff") + " closed your DJ session."); res.json({ ok: true, kicked: ds ? ds.name : null });
}));
// the DJ's phone reports where it is while the console is open; two readings outside the bar closes the session
app.post("/api/kj/where", wrap(async (req, res) => {
  if (req.kj.role !== "dj" || !hasSpot()) return res.json({ ok: true });
  const lat = Number(req.body.lat), lng = Number(req.body.lng), acc = Math.min(Math.max(Number(req.body.acc) || 0, 0), 200);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return res.json({ ok: true });
  const k = SK("dj:" + req.kj.name);
  if (!djAway({ lat, lng, acc })) { djStrikes.delete(k); return res.json({ ok: true }); }
  const n = (djStrikes.get(k) || 0) + 1; djStrikes.set(k, n);
  if (n < 2) return res.json({ ok: true, warn: true });
  djStrikes.delete(k);
  await endDj(req.kj.name, "You left " + (TEN().short || "the bar") + ", so your DJ session closed.", "left the bar");
  res.status(401).json({ error: "You left " + (TEN().short || "the bar") + ", so your DJ session closed.", kicked: true });
}));
// "Done, next singer" keeps a short undo list for tonight, so a double tap can be put right
async function nextUndo() { try { const u = JSON.parse((await db.getSetting("next_undo")) || "null"); return u && u.night === barDay().date ? u.steps : []; } catch (e) { return []; } }
async function saveUndo(steps) { await db.setSetting("next_undo", JSON.stringify({ night: barDay().date, steps: steps.slice(-10) })); }
app.post("/api/kj/next", wrap(async (req, res) => {
  const list = await db.active();
  const up = list.find(r => r.status === "up"); if (up) await db.setStatus(up.id, "done");
  const nxt = list.find(r => r.status === "queued"); if (nxt) { await db.setStatus(nxt.id, "up"); await markUp(nxt.id); }
  if (up || nxt) { const st = await nextUndo(); st.push({ done: up ? up.id : null, up: nxt ? nxt.id : null }); await saveUndo(st); }
  res.json({ ok: true });
}));
// undo the last "Done, next singer": the singer now up goes back to the front of the line, the one marked done is back up
app.post("/api/kj/undo-next", wrap(async (req, res) => {
  const st = await nextUndo(), last = st.pop();
  if (!last) return res.status(409).json({ error: "Nothing to undo." });
  const cur = (await db.active()).find(r => r.status === "up");
  if (last.up) { const r = await db.get(last.up); if (r && r.status === "up") await db.setStatus(r.id, "queued"); }
  else if (cur) await db.setStatus(cur.id, "queued");
  if (last.done) { const r = await db.get(last.done); if (r && r.status === "done") await db.setStatus(r.id, "up"); }
  await saveUndo(st);
  res.json({ ok: true });
}));
app.post("/api/kj/:id/song", wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10), row = await db.get(id);
  if (!row) return res.status(404).json({ error: "That singer isn't on the list anymore." });
  const song = clean(req.body.song, 80), artist = clean(req.body.artist, 60);
  if (!song) return res.status(400).json({ error: "Enter the song." });
  // DJ: who they sing with. A 6-digit singer # links the duet (song shows in both lists); a name just goes on the line; blank = solo
  let newName = null;
  if (req.body.with !== undefined) {
    const w = String(req.body.with || "").trim(), oldPk = await duetPartner(id);
    let base = row.name; const on = oldPk ? await nameOfOwner(oldPk) : "";
    if (oldPk && on && base.endsWith(" & " + on)) base = base.slice(0, -(on.length + 3)); else if (base.includes(" & ")) base = base.split(" & ")[0];
    let pk = "", pname = "";
    if (/^\d{6}$/.test(w)) {
      pk = await ownerOfNum(w); if (!pk) return res.status(400).json({ error: "No singer has #" + w + ". Check the number, or type their name instead." });
      if (pk === row.device) return res.status(400).json({ error: "That's this singer's own number." });
      pname = await nameOfOwner(pk);
    } else if (w) pname = cleanName(w, 30);
    if (pk !== oldPk) {
      if (oldPk) { await db.setSetting("duet:" + id, ""); await db.setSetting("duets:" + oldPk, JSON.stringify((await duetIds(oldPk)).filter(x => x !== id))); }
      if (pk) { await db.setSetting("duet:" + id, pk); const L = (await duetIds(pk)).filter(x => x !== id); L.push(id); await db.setSetting("duets:" + pk, JSON.stringify(L.slice(-200))); }
    }
    newName = clean(pname ? base + " & " + pname : base, 60);
  }
  await db.setSong(id, song, artist); await setNoSong(id, false); await clearRepeat(id);
  if (newName && newName !== row.name) await db.rename(id, newName);
  res.json({ ok: true });
}));
/* ---------- Fix a singer's name (owner + DJs): rename a phone everywhere, or move songs that were really someone else's.
   Everything hangs off the song entries, so likes, posts, the wall and duets follow the song. Tips stay with whoever paid.
   Every fix is logged and can be undone. ---------- */
const isCustKey = k => /^c\d+$/.test(k);
async function keyName(k) { if (isCustKey(k)) { const c = await db.customer(parseInt(k.slice(1), 10)); return (c && c.name) || ""; } const p = await getProfile(k); return (p && p.name) || ""; }
async function setKeyName(k, n) { if (isCustKey(k)) return db.setCustomerName(parseInt(k.slice(1), 10), n); const p = await getProfile(k); await setProfile(k, { ...(p || {}), name: n }); }
async function keyNum(k) { return (await db.getSetting("singernum:" + (isCustKey(k) ? k.slice(1) : "dev:" + k))) || ""; }
async function nameFixLog() { try { return JSON.parse((await db.getSetting("namefix:log")) || "[]"); } catch (e) { return []; } }
async function saveNameFix(entry) { const l = await nameFixLog(); l.unshift(entry); await db.setSetting("namefix:log", JSON.stringify(l.slice(0, 100))); singersCache.delete(T()); }
app.get("/api/kj/namefix/find", wrap(async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 30); if (q.length < 2) return res.json({ phones: [] });
  const out = new Map();
  if (/^\d{6}$/.test(q)) { const k = await ownerOfNum(q); if (k) out.set(k, { device: k, names: [] }); }
  for (const r of await db.findNames(q)) { const e = out.get(r.device) || { device: r.device, names: [] }; e.names.push(r.name + " (" + r.songs + ")"); out.set(r.device, e); }
  const phones = [];
  for (const e of [...out.values()].slice(0, 25)) phones.push({ device: e.device, name: (await keyName(e.device)) || (e.names[0] || "").replace(/ \(\d+\)$/, ""), num: await keyNum(e.device), alsoAs: e.names, dj: e.device.startsWith("kj-") });
  res.json({ phones });
}));
app.get("/api/kj/namefix/phone", wrap(async (req, res) => {
  const d = String(req.query.device || ""); if (!d) return res.status(400).json({ error: "Pick a singer." });
  const songs = (await db.allByDevice(d)).map(r => ({ id: r.id, name: r.name, song: r.song, artist: r.artist, status: r.status, likes: r.likes || 0, posted: !!r.posted_to, at: r.done_at || r.created_at }));
  res.json({ device: d, name: await keyName(d), num: await keyNum(d), songs, log: (await nameFixLog()).filter(x => x.device === d || x.to === d).slice(0, 5).map(x => ({ id: x.id, at: x.at, by: x.by, text: x.text, undone: !!x.undone })) });
}));
app.post("/api/kj/namefix/rename", wrap(async (req, res) => {
  const d = String(req.body.device || ""), n = clean(req.body.name, 30);
  if (!d || !n) return res.status(400).json({ error: "Enter the right name." });
  const rows = await db.allByDevice(d), before = rows.map(r => ({ id: r.id, device: r.device, name: r.name })), oldName = await keyName(d);
  for (const r of rows) if (r.name !== n) await db.rename(r.id, n);
  await setKeyName(d, n);
  const text = "Renamed " + (oldName || (rows[0] && rows[0].name) || "a singer") + " to " + n + " (" + rows.length + " songs)";
  await saveNameFix({ id: crypto.randomBytes(6).toString("hex"), at: new Date().toISOString(), by: req.kj.name, kind: "rename", device: d, rows: before, names: { [d]: oldName }, text });
  res.json({ ok: true, text });
}));
app.post("/api/kj/namefix/move", wrap(async (req, res) => {
  const d = String(req.body.device || ""), ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(Number).filter(Boolean), num = String(req.body.toNum || "").trim(), mineName = clean(req.body.newName, 30);
  if (!d || !ids.length) return res.status(400).json({ error: "Tick the songs that were someone else's." });
  if (!/^\d{6}$/.test(num)) return res.status(400).json({ error: "Enter their 6-digit singer #. They see it in the app under their name." });
  const to = await ownerOfNum(num); if (!to) return res.status(404).json({ error: "No singer has #" + num + "." });
  if (to === d) return res.status(400).json({ error: "That's this same phone's number." });
  const rows = await db.allByDevice(d), pick = new Set(ids), moving = rows.filter(r => pick.has(r.id)), staying = rows.filter(r => !pick.has(r.id));
  if (!moving.length) return res.status(400).json({ error: "Those songs aren't on this phone." });
  const toName = (await keyName(to)) || moving[0].name, oldName = await keyName(d);
  const before = rows.map(r => ({ id: r.id, device: r.device, name: r.name }));
  for (const r of moving) await db.moveRow(r.id, to, toName);
  if (mineName) { for (const r of staying) if (r.name !== mineName) await db.rename(r.id, mineName); await setKeyName(d, mineName); }
  const text = "Moved " + moving.length + " song" + (moving.length === 1 ? "" : "s") + " to " + toName + " (#" + num + ")" + (mineName ? "; this phone is now " + mineName : "");
  await saveNameFix({ id: crypto.randomBytes(6).toString("hex"), at: new Date().toISOString(), by: req.kj.name, kind: "move", device: d, to, rows: before, names: { [d]: oldName }, text });
  res.json({ ok: true, text });
}));
app.post("/api/kj/namefix/undo", wrap(async (req, res) => {
  const l = await nameFixLog(), e = l.find(x => x.id === String(req.body.id || ""));
  if (!e) return res.status(404).json({ error: "That fix isn't in the log." });
  if (e.undone) return res.status(409).json({ error: "Already undone." });
  for (const r of e.rows) await db.moveRow(r.id, r.device, r.name);
  for (const [k, n] of Object.entries(e.names || {})) if (n) await setKeyName(k, n);
  e.undone = new Date().toISOString(); e.undoneBy = req.kj.name;
  await db.setSetting("namefix:log", JSON.stringify(l)); singersCache.delete(T());
  res.json({ ok: true, text: "Undid: " + e.text });
}));
app.post("/api/kj/:id/rename", wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10), row = await db.get(id), n = clean(req.body.name, 30);
  if (!row) return res.status(404).json({ error: "That singer isn't on the list anymore." });
  if (!n) return res.status(400).json({ error: "Enter a name." });
  await db.rename(id, n);
  if (row.device.startsWith("c")) await db.setCustomerName(parseInt(row.device.slice(1), 10), n);
  else { const p = await getProfile(row.device); await setProfile(row.device, { ...(p || {}), name: n }); }
  res.json({ ok: true });
}));
// put a queued singer at a spot in line (1 = next up)
// paid move-ups are locked in: first paid is first. Nobody (DJ moves, DJ adds, put-backs, or a later
// paid move-up) can land ahead of a paid singer and push them down. A paid singer can still be moved up.
// the DJ can lock a spot by hand (no payment): it works exactly like a paid lock
async function djLock(row, on, who) {
  const all = await getBumps();
  if (on) { if (!all.some(b => b.sid === row.id && b.status === "approved")) all.push({ id: crypto.randomBytes(5).toString("hex"), at: Date.now(), sid: row.id, name: row.name, spots: 0, amount: 0, method: "dj", to: who, status: "approved", by: who, manual: true }); }
  else all.forEach(b => { if (b.sid === row.id && b.status === "approved" && b.manual) { b.status = "unlocked"; b.by = who; } });
  await saveBumps(all);
}
async function paidIds() { return new Set((await getBumps()).filter(b => b.status === "approved").map(b => b.sid)); }
// The singer on stage and the next LOCK_TOP singers are locked in place: nobody (not even the DJ) moves them
// or moves anyone ahead of them. The DJ can only remove one of them.
const LOCK_TOP = 3;
// manager-and-above only settings (e.g. hiding the line after #5 from singers)
const isDjOnly = req => !!(req.kj && req.kj.role === "dj" && !req.kj.admin && !req.kj.owner);
const TOP_MSG = "The singer on stage and the next " + LOCK_TOP + " are locked. You can only remove them, not move them.";
// DJ moves and adds go to any spot, locked or not. Taking a locked singer's spot locks the new singer too,
// so the locked group stays locked (the locked singers behind them each move down one).
async function djPlace(id, spot, kjName, fresh) {
  const act = await db.active(), all = act.filter(r => r.status === "queued"), me = all.find(r => r.id === id);
  if (!me) return { locked: false };
  const q = all.filter(r => r.id !== id), minI = Math.min(LOCK_TOP, q.length);
  if (!fresh && all.findIndex(r => r.id === id) < LOCK_TOP) return { error: TOP_MSG };
  let i = Math.min(Math.max((parseInt(spot, 10) || q.length + 1) - 1, 0), q.length);
  if (i < minI) { if (!fresh) return { error: "The next " + LOCK_TOP + " spots are locked. Pick spot " + (minI + 1) + " or later." }; i = minI; }
  const at = all.findIndex(r => r.id === id), paid = await paidIds(), wasLocked = i < at && !!(q[i] && paid.has(q[i].id));   // only moving UP into a locked spot
  q.splice(i, 0, me);
  for (let k = 0; k < q.length; k++) await db.setPos(q[k].id, k + 1);
  if (wasLocked && !paid.has(id)) { await djLock(me, true, kjName); return { locked: true }; }
  return { locked: false };
}
async function placeAt(id, spot, fresh) {
  // locked spots: a singer who paid keeps their spot number. Anyone moved, added, or paid in ahead of
  // them flows around them (the singer just above slides to just below); a paid spot never changes
  // except moving up as people ahead sing. A paid singer can be moved up, never down.
  const act = await db.active(), all = act.filter(r => r.status === "queued"), me = act.find(r => r.id === id);
  if (!me) return;
  const N = all.length, at = all.findIndex(r => r.id === id), paid = await paidIds();
  if (at < 0) return;
  if (!fresh && at < LOCK_TOP) return;   // the next LOCK_TOP are locked in place
  let i = Math.min(Math.max((parseInt(spot, 10) || N) - 1, 0), N - 1);
  if (paid.has(id) && !fresh) i = Math.min(i, at);
  const pins = new Map(); all.forEach((r, k) => { if (r.id !== id && paid.has(r.id)) pins.set(k, r); });
  // nobody jumps a locked spot: you can't land ahead of a locked singer who is ahead of you
  { const orig = fresh ? N : at; pins.forEach((r, k) => { if (k < orig) i = Math.max(i, k + 1); }); if (orig > 0) i = Math.max(i, Math.min(LOCK_TOP, orig)); i = Math.min(i, N - 1); }   // nobody jumps into the locked top spots
  while (pins.has(i) && i < N - 1) i++;          // that spot is locked: take the next open one behind it
  while (pins.has(i) && i > 0) i--;
  const out = new Array(N); pins.forEach((r, k) => { out[k] = r; }); out[i] = me;
  const rest = all.filter(r => r.id !== id && !pins.has(all.indexOf(r)));
  for (let k = 0, j = 0; k < N; k++) if (!out[k]) out[k] = rest[j++];
  for (let k = 0; k < N; k++) await db.setPos(out[k].id, k + 1);
}
// DJ/staff add a singer by hand (for guests without the app), optionally at a spot in line
// "Add a singer": find people who have signed up before (name match), newest first, with their last song
app.get("/api/kj/people", wrap(async (req, res) => {
  const q = String(req.query.q || "").trim().toLowerCase().slice(0, 30);
  if (q.length < 2) return res.json({ people: [] });
  const rows = await db.history({ q, limit: 300 }), seen = new Map();
  for (const r of rows) { const k = String(r.name || "").toLowerCase(); if (!k.includes(q) || seen.has(k)) continue; seen.set(k, { name: r.name, song: r.song, artist: r.artist || "", at: r.done_at }); if (seen.size >= 8) break; }
  for (const r of await db.active()) { const k = String(r.name || "").toLowerCase(); if (k.includes(q) && !seen.has(k)) seen.set(k, { name: r.name, song: r.song, artist: r.artist || "", inLine: true }); }
  res.json({ people: [...seen.values()].slice(0, 8) });
}));
app.post("/api/kj/add", wrap(async (req, res) => {
  const name = cleanName(req.body.name, 30), song = clean(req.body.song, 80), artist = clean(req.body.artist, 60);
  if (!name) return res.status(400).json({ error: "Enter the singer's name." });
  if (!song) return res.status(400).json({ error: "Enter the song." });
  const row = await db.add({ name, song, artist, device: "kj-" + crypto.randomBytes(6).toString("hex"), via: "dj" });
  let auto = false;
  if (req.body.spot) auto = (await djPlace(row.id, req.body.spot, req.kj.name, true)).locked;
  if (req.body.lock && !auto) await djLock(row, true, req.kj.name);
  res.json({ ok: true, id: row.id, autoLocked: auto });
}));
app.post("/api/kj/:id/:action", wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10), action = req.params.action, row = await db.get(id);
  if (!row) return res.status(404).json({ error: "That singer isn't on the list anymore." });
  if (action === "lock" || action === "unlock") {
    if (row.status !== "queued") return res.status(400).json({ error: "Only singers waiting in line can be locked." });
    if (action === "unlock" && !(await getBumps()).some(b => b.sid === id && b.status === "approved" && b.manual)) return res.status(409).json({ error: row.name + " paid for this spot, so it stays locked." });
    await djLock(row, action === "lock", req.kj.name); return res.json({ ok: true });
  }
  if (action === "remove") await db.setStatus(id, "removed");
  else if (action === "done") await db.setStatus(id, "done");
  else if (action === "up") {
    const list = await db.active(), cur = list.find(r => r.status === "up"), q = list.filter(r => r.status === "queued");
    if (cur || !q.length || q[0].id !== id) return res.status(409).json({ error: TOP_MSG + " Use Done, next singer." });
    if (cur && cur.id !== id) await db.setStatus(cur.id, "queued");
    await db.setStatus(id, "up"); await markUp(id);
  } else if (action === "raise" || action === "lower") {
    const q = (await db.active()).filter(r => r.status === "queued"), i = q.findIndex(r => r.id === id);
    const j = action === "raise" ? i - 1 : i + 1;
    if (i < LOCK_TOP || j < LOCK_TOP) return res.status(409).json({ error: TOP_MSG });
    if (i > -1 && j >= 0 && j < q.length) { const r = await djPlace(id, j + 1, req.kj.name); if (r.locked) return res.json({ ok: true, autoLocked: true, note: row.name + " moved into the locked group, so their spot is locked too." }); }
  } else if (action === "repeatok" || action === "repeatno") {
    if (row.status !== "queued") return res.status(400).json({ error: "They're not waiting in line." });
    if (action === "repeatok") { await idSetPut("repeat_ok", id, true); await idSetPut("repeat_ask", id, false); await setNoSong(id, false); }
    else { await idSetPut("repeat_ask", id, true); await setNoSong(id, true); }
  } else if (action === "nosong" || action === "hassong") {
    if (row.status !== "queued" && row.status !== "up") return res.status(400).json({ error: "They're not in line." });
    await setNoSong(id, action === "nosong");
  } else if (action === "readd") {
    // undo an accidental skip: back into line (next up by default)
    if (row.status === "up" || row.status === "queued") return res.status(400).json({ error: "They're already in line." });
    await db.setStatus(id, "queued"); await djPlace(id, req.body.spot || LOCK_TOP + 1, req.kj.name, true);
  } else if (action === "move") {
    if (row.status !== "queued") return res.status(400).json({ error: "Only singers waiting in line can be moved." });
    const r = await djPlace(id, req.body.spot, req.kj.name);
    if (r.error) return res.status(409).json({ error: r.error });
    if (r.locked) return res.json({ ok: true, autoLocked: true, note: row.name + " took a locked spot, so their spot is locked too." });
  } else return res.status(400).json({ error: "Unknown action." });
  res.json({ ok: true });
}));
app.post("/api/kj-open", kjAuth, auditKj, wrap(async (req, res) => {
  await db.setSetting("open", req.body.open ? "yes" : "no");
  if (req.body.open) { const day = barDay().date; let cur = null; try { cur = JSON.parse((await db.getSetting("open_at")) || "null"); } catch (e) {} if (!cur || cur.night !== day) await db.setSetting("open_at", JSON.stringify({ night: day, at: Date.now() })); }
  res.json({ ok: true });
}));
// Lyrics in Apple Music: find the exact song so the guest lands on it, not on a search page.
// Uses Apple's public iTunes Search API (no key). Cached, and falls back to search if it fails.
const appleSongs = new Map();
app.get("/api/applesong", wrap(async (req, res) => {
  const q = String(req.query.q || "").replace(/\s+/g, " ").trim().slice(0, 140);
  if (!q) return res.json({ url: null });
  if (appleSongs.has(q)) return res.json({ url: appleSongs.get(q) });
  let url = null;
  try {
    const r = await fetch("https://itunes.apple.com/search?media=music&entity=song&limit=1&country=us&term=" + encodeURIComponent(q), { signal: AbortSignal.timeout(3500) });
    if (r.ok) { const j = await r.json(); const t = j && j.results && j.results[0]; if (t && /^https:\/\/music\.apple\.com\//.test(t.trackViewUrl || "")) url = t.trackViewUrl.replace(/[?&]uo=\d+/, ""); }
  } catch (e) {}
  if (appleSongs.size > 3000) appleSongs.clear();
  if (url) appleSongs.set(q, url);
  res.set("Cache-Control", "public, max-age=86400").json({ url });
}));
// song search for the sign-up box: every song Apple Music knows (our own list only has the karaoke favorites)
const songSearchCache = new Map(), songHits = new Map();
// MusicBrainz asks for at most one request a second and a real user agent
let mbNext = 0;
async function mbSearch(query) {
  const wait = mbNext - Date.now(); mbNext = Math.max(Date.now(), mbNext) + 1100;
  if (wait > 4000) return [];
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  try {
    const r = await fetch("https://musicbrainz.org/ws/2/recording?fmt=json&limit=40&query=" + encodeURIComponent(query), { headers: { "User-Agent": "DiveKaraoke/1.0 ( https://the-dive-karaoke.onrender.com )", Accept: "application/json" }, signal: AbortSignal.timeout(4000) });
    if (!r.ok) return [];
    const j = await r.json(), out = [];
    (j.recordings || []).sort((x, y) => (y.score || 0) - (x.score || 0)).forEach(x => {
      const a = (x["artist-credit"] || []).map(c => (c.name || (c.artist && c.artist.name) || "") + (c.joinphrase || "")).join("").trim();
      if (x.title && a && !/\b(karaoke|tribute|made famous|in the style of|instrumental)\b/i.test(x.title + " " + a)) out.push({ t: x.title, a });
    });
    return out;
  } catch (e) { return []; }
}
// the songs sung most here (all time), so the song suggestions can list them first
const popCache = new Map();
app.get("/api/popular", wrap(async (req, res) => {
  const c = popCache.get(T()); if (c && Date.now() - c.t < 600000) return res.json({ songs: c.v });
  const m = new Map();
  for (const r of await db.sungSince(0)) { const t = String(r.song || "").trim(), a = String(r.artist || "").trim(); if (!t) continue; const k = (t + "|" + a).toLowerCase(), x = m.get(k) || { t, a, n: 0 }; x.n++; m.set(k, x); }
  // songs typed without an artist count toward the same song with its artist; junk (one or two letters) is dropped
  for (const [k, x] of [...m]) { if (x.a) continue; const twin = [...m.values()].filter(y => y.a && y.t.toLowerCase() === x.t.toLowerCase()).sort((p, q) => q.n - p.n)[0]; if (twin) { twin.n += x.n; m.delete(k); } }
  const v = [...m.values()].filter(x => x.a && x.t.length >= 2).sort((x, y) => y.n - x.n).slice(0, 400); popCache.set(T(), { t: Date.now(), v }); res.json({ songs: v });
}));
// every artist who recorded a song title (Run -> George Strait, Matt Nathanson & Sugarland, ...): for "pick the song, then the artist"
const titleCache = new Map();
app.get("/api/titlesearch", wrap(async (req, res) => {
  const q = String(req.query.q || "").replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim().slice(0, 80), k = q.toLowerCase();
  if (k.length < 2) return res.json({ songs: [] });
  if (titleCache.has(k)) return res.json({ songs: titleCache.get(k) });
  const t = Date.now(), l = (songHits.get(req.ip) || []).filter(x => t - x < 60000);
  if (l.length >= 240) return res.json({ songs: [] }); l.push(t); songHits.set(req.ip, l);
  const base = v => String(v || "").replace(/\s*[\(\[][^\)\]]*[\)\]]/g, "").replace(/\s*-\s*(remaster(ed)?|live|single version|radio edit).*$/i, "").trim().toLowerCase();
  const out = [], seen = new Set();
  try {
    const r = await fetch("https://itunes.apple.com/search?media=music&entity=song&country=us&limit=200&attribute=songTerm&term=" + encodeURIComponent(q), { signal: AbortSignal.timeout(4000) });
    if (r.ok) for (const x of ((await r.json()).results || [])) {
      if (base(x.trackName) !== base(q) || /\b(karaoke|tribute|made famous|in the style of|instrumental|originally performed)\b/i.test(x.trackName + " " + x.artistName)) continue;
      let a = String(x.artistName || "").trim(); const ft = /[\(\[](?:feat\.?|ft\.?|featuring|with) ([^\)\]]+)[\)\]]/i.exec(String(x.trackName || ""));
      if (ft && !a.toLowerCase().includes(ft[1].toLowerCase())) a += " & " + ft[1].trim();
      const key = a.toLowerCase(); if (!a || seen.has(key)) continue; seen.add(key); out.push({ t: String(x.trackName).replace(/\s*[\(\[][^\)\]]*[\)\]]/g, "").trim().slice(0, 80), a: a.slice(0, 60) });
    }
  } catch (e) {}
  if (out.length) { if (titleCache.size > 3000) titleCache.clear(); titleCache.set(k, out); }
  res.json({ songs: out });
}));
app.get("/api/songsearch", wrap(async (req, res) => {
  const q = String(req.query.q || "").replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 80);
  const by = req.query.by === "artist", ck = (by ? "a:" : "s:") + q;
  if (q.length < 2) return res.json({ songs: [] });
  if (songSearchCache.has(ck)) return res.json({ songs: songSearchCache.get(ck) });
  const t = Date.now(), l = (songHits.get(req.ip) || []).filter(x => t - x < 60000);
  if (l.length >= 240) return res.json({ songs: [] }); l.push(t); songHits.set(req.ip, l);
  const clean = v => String(v || "").replace(/\s*[\(\[](feat\.?|ft\.?|remaster[^\)\]]*|live[^\)\]]*|radio edit|single version|album version)[^\)\]]*[\)\]]/gi, "").replace(/\s*-\s*(remaster(ed)?|live|single version|radio edit).*$/i, "").trim();
  const out = [], seen = new Set();
  // a featured singer stays with the song: "Run (feat. Sugarland)" by Matt Nathanson -> artist "Matt Nathanson & Sugarland"
  const add = (t, a) => { const ft = /[\(\[](?:feat\.?|ft\.?|featuring|with) ([^\)\]]+)[\)\]]/i.exec(String(t || "")); if (ft && a && !String(a).toLowerCase().includes(ft[1].toLowerCase())) a = a + " & " + ft[1].trim(); t = clean(t).slice(0, 80); a = String(a || "").trim().slice(0, 60); const k = (t + "|" + a).toLowerCase(); if (t && a && !seen.has(k)) { seen.add(k); out.push({ t, a }); } };
  // Apple Music's catalog + MusicBrainz (the open music database) for artists who aren't on Apple Music, like Garth Brooks
  const junk = x => /\b(karaoke|tribute|made famous|in the style of|instrumental|originally performed)\b/i.test(x.t + " " + x.a);
  const apple = (async () => {
    try {
      const r = await fetch("https://itunes.apple.com/search?media=music&entity=song&country=us&limit=" + (by ? "200&attribute=artistTerm" : "60") + "&term=" + encodeURIComponent(q), { signal: AbortSignal.timeout(3500) });
      let list = r.ok ? ((await r.json()).results || []).map(x => ({ t: x.trackName, a: x.artistName })).filter(x => !junk(x)) : [];
      // a whole artist: also their songs as a featured singer on someone else's track
      if (by) { try { const r2 = await fetch("https://itunes.apple.com/search?media=music&entity=song&country=us&limit=100&term=" + encodeURIComponent(q), { signal: AbortSignal.timeout(3500) }); if (r2.ok) list = list.concat(((await r2.json()).results || []).map(x => ({ t: x.trackName, a: x.artistName })).filter(x => !junk(x) && (x.a + " " + x.t).toLowerCase().includes(q))); } catch (e) {} }
      return list;
    } catch (e) { return []; }
  })();
  const open = mbSearch(by ? 'artist:"' + q.replace(/"/g, "") + '"' : q.replace(/[:"()\[\]{}^~*?\\/!+-]/g, " "));
  const [A, M] = await Promise.all([apple, open]);
  A.slice(0, 5).forEach(x => add(x.t, x.a)); M.slice(0, 30).forEach(x => add(x.t, x.a)); A.slice(5).forEach(x => add(x.t, x.a));
  out.splice(by ? 250 : 60);
  if (songSearchCache.size > 5000) songSearchCache.clear();
  if (!A.length || !out.length) return res.set("Cache-Control", "no-store").json({ songs: out });   // Apple didn't answer: try again next time
  songSearchCache.set(ck, out);
  res.set("Cache-Control", "public, max-age=86400").json({ songs: out });
}));
// the staff list page is owner-only: The Dive uses its own list PIN (STAFF_LIST_PIN in Render, never in code);
// other bars and DJs use their owner PIN
const listTries = new Map();
/* ---------- Bar Owner app (/bar): tips, move-ups, close the DJ's night ----------
   Opens with the bar owner PIN (The Dive: the owner list PIN, never the house PIN) or a manager's own login. */
const barTries = new Map();
async function barAuth(req, res) {
  const t = Date.now(), l = (barTries.get(tryKey(req)) || []).filter(x => t - x < 600000);
  if (l.length >= 10) { res.status(429).json({ error: "Too many tries. Wait 10 minutes." }); return null; }
  const pin = String(req.headers["x-bar-pin"] || "").replace(/\D/g, ""); let nm = ""; try { nm = decodeURIComponent(String(req.headers["x-bar-name"] || "")); } catch (e) {}
  if (pin) {
    if (await pinIs("bar", pin)) {
      const starting = await pinIsStarting("bar");
      if (starting && req.method === "POST" && !/^\/api\/bar\/(pin|phone)$/.test(req.path)) { res.status(403).json({ error: "Set your own Bar Owner PIN first.", needNewPin: true }); return null; }
      return { name: "Owner", owner: true, starting };
    }
    if (T() === "dive" && await pinIs("list", pin)) return { name: "App owner", owner: true };
    const who = await whoIs(pin, nm);
    if (who && who.pick) { res.status(409).json({ error: "Tap your name.", names: who.pick }); return null; }
    if (who && who.manager && who.own) return { name: who.name, manager: true };
  }
  l.push(t); barTries.set(tryKey(req), l); res.status(401).json({ error: "Wrong PIN. Use the owner PIN or your manager login." }); return null;
}
app.get("/api/bar", wrap(async (req, res) => {
  const who = await barAuth(req, res); if (!who) return;
  if (who.starting) return res.json({ who, mustSetPin: true, ownerPhone: maskPhone(await recoveryPhone("bar")) });
  await djIdleCheck();
  const djNow = await djSession(), s = await tipState(), all = await getTips(barDay().date), act = await db.active(), off = await tipsOff();
  const byDj = {}; all.forEach(x => { byDj[x.to] = Math.round(((byDj[x.to] || 0) + x.amount) * 100) / 100; });
  res.json({
    audit: await auditView(), djLog: await djLogView(), moneyOff: await moneyOff(), who, ownerPhone: who.owner ? maskPhone(await recoveryPhone("bar")) : "",
    dj: djNow ? { name: djNow.name, since: djNow.since || null } : null, tipsStopped: !!(djNow && off && off.name === djNow.name && off.night === barDay().date),
    state: { lyrics: (await db.getSetting("lyrics")) !== "off", multi: (await db.getSetting("multi")) === "on", open: (await db.getSetting("open")) !== "no",
      geofence: geofenceActive(await db.getSetting("geofence")), pause: await pauseState(), band: await bandPauseOn(), queue: await (async () => { const paid = await paidIds(); return (await withPhotosKJ(act.map(kjRow), act)).map(r => paid.has(r.id) ? { ...r, paid: true } : r); })(), done: (await tonightDone()).map(kjRow) },
    signups: await signupStats(), phones: await phoneStats(), bump: { on: await bumpOn(), price: await bumpPrice(), list: (await getBumps()).slice().reverse() },
    tips: { on: s.on, host: s.on ? s.host : null, tonight: all.slice().reverse(), byDj, total: Math.round(all.reduce((a, x) => a + x.amount, 0) * 100) / 100 },
    history: await tipStats(30)
  });
}));
app.post("/api/bar/close-dj", wrap(async (req, res) => {
  const who = await barAuth(req, res); if (!who) return;
  const ds = await endDj(null, (who.owner ? "The bar owner" : who.name) + " closed your DJ session."); if (ds) audit(who.name, who.owner ? "bar owner" : "manager", "Closed " + ds.name + "'s DJ night (Bar Owner app)"); res.json({ ok: true, closed: ds ? ds.name : null });
}));
app.post("/api/bar/tips", wrap(async (req, res) => {
  const who = await barAuth(req, res); if (!who) return;
  audit(who.name, who.owner ? "bar owner" : "manager", req.body.on ? "Turned tips back on" : "Stopped tips tonight");
  const ds = await djSession(), s = await tipState();
  if (req.body.on) { await setTipsOff(null); return res.json({ ok: true }); }
  const name = s.on ? s.host : ds ? ds.name : null; if (!name) return res.json({ ok: true });
  if ((await db.getSetting("tip_host")) === name) await db.setSetting("tip_host", "");
  await setTipsOff(name); res.json({ ok: true });
}));
app.post("/api/bar/bump", wrap(async (req, res) => {
  const who = await barAuth(req, res); if (!who) return;
  if (req.body.price != null) {
    const v = parseInt(req.body.price, 10); if (!(v >= 1 && v <= 50)) return res.status(400).json({ error: "Pick $1 to $50 a spot." });
    await db.setSetting("bump_price", String(v)); audit(who.name, who.owner ? "bar owner" : "manager", "Lock-your-spot price set to $" + v + " a spot");
    if (req.body.on == null) return res.json({ ok: true, price: v });
  }
  audit(who.name, who.owner ? "bar owner" : "manager", "Move-ups " + (req.body.on ? "on" : "off"));
  await db.setSetting("bump", req.body.on ? "on" : "off");
  if (!req.body.on) { const all = await getBumps(); all.forEach(b => { if (b.status === "pending") { b.status = "canceled"; b.by = (who.owner ? "owner" : who.name) + " turned move-ups off"; } }); await saveBumps(all); }
  res.json({ ok: true });
}));
// the bar owner changes their own PIN and recovery phone (managers can't)
app.post("/api/bar/pin", wrap(async (req, res) => {
  const who = await barAuth(req, res); if (!who) return;
  if (!who.owner) return res.status(403).json({ error: "Only the bar owner can change this PIN." });
  const pin = String(req.body.pin || "").replace(/\D/g, "");
  if (pin.length < 4 || pin.length > 8) return res.status(400).json({ error: "PIN must be 4 to 8 digits." });
  if (T() === "dive" && pin === startPin("bar")) return res.status(409).json({ error: "That's the starting PIN. Pick your own." });
  if (T() !== "dive" && TEN().pinHash && pinMatches(pin, TEN().pinHash)) return res.status(409).json({ error: "That's your bar's account PIN. Pick a different one for the Bar Owner app." });
  if (pin === TEMP_PIN || isDevPin(pin) || (await getHosts()).some(h => h.pin === pin)) return res.status(409).json({ error: "That PIN is taken. Pick another." });
  await setOwnerPin("bar", pin); audit(who.name, "bar owner", "Changed the Bar Owner PIN"); res.json({ ok: true });
}));
async function recoveryPhone(kind) { return (await db.getSetting("recover:" + kind)) || ""; }
const maskPhone = p => p ? "•••-•••-" + p.slice(-4) : "";
app.post("/api/bar/phone", wrap(async (req, res) => {
  const who = await barAuth(req, res); if (!who) return;
  if (!who.owner) return res.status(403).json({ error: "Only the bar owner can set this." });
  const ph = normPhone(req.body.phone); if (!ph) return res.status(400).json({ error: "Enter a 10-digit phone number." });
  await db.setSetting("recover:bar", ph); audit(who.name, "bar owner", "Saved the Bar Owner Forgot-PIN phone"); res.json({ ok: true, phone: maskPhone(ph) });
}));
// app owner list + house PIN recovery phones (set while signed in)
// every owner-list PIN check counts wrong tries (10 per 10 minutes per address)
async function listPinOk(req, res, pin) {
  const t = Date.now(), l = (listTries.get(tryKey(req)) || []).filter(x => t - x < 600000);
  if (l.length >= 10) { res.status(429).json({ error: "Too many tries. Wait 10 minutes." }); return false; }
  if (await pinIs("list", pin)) return true;
  l.push(t); listTries.set(tryKey(req), l); res.status(401).json({ error: "Wrong PIN." }); return false;
}
app.post("/api/staff-list/phone", wrap(async (req, res) => {
  if (!(await listPinOk(req, res, req.body.pin))) return;
  const ph = normPhone(req.body.phone); if (!ph) return res.status(400).json({ error: "Enter a 10-digit phone number." });
  await db.setSetting("recover:list", ph); audit("App owner", "app owner", "Saved the owner list Forgot-PIN phone"); res.json({ ok: true, phone: maskPhone(ph) });
}));
app.post("/api/staff-list/info", wrap(async (req, res) => {
  if (!(await listPinOk(req, res, req.body.pin))) return;
  res.json({ phone: maskPhone(await recoveryPhone("list")) });
}));
/* ---------- Forgot PIN: a code texted to the phone on file, then a new PIN ----------
   kind: house | list | bar | host (a DJ or staff login, by name). Answers the same whether or not the phone matches. */
const forgotHits = new Map();
async function forgotTarget(kind, name) {
  if (PIN_KINDS.includes(kind)) return { phone: await recoveryPhone(kind) };
  if (kind === "host") { const h = (await getHosts()).find(x => x.name.toLowerCase() === String(name || "").trim().toLowerCase()); return h ? { phone: h.phone || "", host: h } : { phone: "" }; }
  return null;
}
app.post("/api/forgot/start", wrap(async (req, res) => {
  if (!TW_READY) return res.status(503).json({ error: "Texting isn't set up. Ask the owner to reset your PIN." });
  const kind = String(req.body.kind || ""), ph = normPhone(req.body.phone);
  if (!ph) return res.status(400).json({ error: "Enter the 10-digit phone number on file." });
  const t = Date.now(), k = kind + "|" + tryKey(req), l = (forgotHits.get(k) || []).filter(x => t - x < 600000);
  if (l.length >= 3) return res.status(429).json({ error: "Too many tries. Wait 10 minutes." }); l.push(t); forgotHits.set(k, l);
  const tg = await forgotTarget(kind, req.body.name); if (!tg) return res.status(400).json({ error: "Unknown login." });
  if (tg.phone && tg.phone === ph) {
    const r = await twilio("Verifications", { To: ph, Channel: "sms" });
    if (!r.ok) console.error("forgot pin text", r.status, r.body && r.body.message);
  }
  res.json({ ok: true, msg: "If that number is on file, a code is on its way." });
}));
app.post("/api/forgot/finish", wrap(async (req, res) => {
  if (!TW_READY) return res.status(503).json({ error: "Texting isn't set up." });
  const kind = String(req.body.kind || ""), ph = normPhone(req.body.phone), code = String(req.body.code || "").replace(/\D/g, ""), pin = String(req.body.pin || "").replace(/\D/g, "");
  const t = Date.now(), k = "f|" + tryKey(req), l = (forgotHits.get(k) || []).filter(x => t - x < 600000);
  if (l.length >= 8) return res.status(429).json({ error: "Too many tries. Wait 10 minutes." }); l.push(t); forgotHits.set(k, l);
  if (!ph || code.length < 4) return res.status(400).json({ error: "Enter the code from your text." });
  if (pin.length < 4 || pin.length > 8) return res.status(400).json({ error: "New PIN must be 4 to 8 digits." });
  const tg = await forgotTarget(kind, req.body.name);
  if (!tg || !tg.phone || tg.phone !== ph) return res.status(400).json({ error: "That code didn't work." });
  const r = await twilio("VerificationCheck", { To: ph, Code: code });
  if (!r.ok || r.body.status !== "approved") return res.status(400).json({ error: "That code didn't work. Check it or send a new one." });
  const hosts = await getHosts();
  if (pin === TEMP_PIN || (kind !== "host" && hosts.some(h => h.pin === pin)) || (kind === "host" && (hosts.some(h => h.pin === pin && h.name !== tg.host.name) || await pinIs("house", pin))))
    return res.status(409).json({ error: "That PIN is taken. Pick another." });
  if (kind === "host") { const me = hosts.find(h => h.name === tg.host.name); me.pin = pin; me.own = true; await db.setSetting("hosts", JSON.stringify(hosts)); }
  else await setOwnerPin(kind, pin);
  audit(kind === "host" ? tg.host.name : ({ house: "House PIN", list: "App owner", bar: "Bar owner" })[kind], kind, "Reset a forgotten PIN by text code");
  res.json({ ok: true });
}));
// host page: each login (and the house PIN) can save the phone used for "Forgot PIN"
app.post("/api/kj/my-phone", wrap(async (req, res) => {
  const ph = normPhone(req.body.phone); if (!ph) return res.status(400).json({ error: "Enter a 10-digit phone number." });
  if (req.kj.admin) { await db.setSetting("recover:house", ph); return res.json({ ok: true, phone: maskPhone(ph) }); }
  const hosts = await getHosts(), me = hosts.find(h => h.name === req.kj.name); if (!me) return res.status(404).json({ error: "Login not found." });
  me.phone = ph; await db.setSetting("hosts", JSON.stringify(hosts)); res.json({ ok: true, phone: maskPhone(ph) });
}));
async function auditView() {
  let ns = []; try { ns = JSON.parse((await db.getSetting("audit_nights")) || "[]"); } catch (e) {}
  let out = []; for (const n of ns.slice(-7).reverse()) { out = out.concat((await getAudit(n)).slice().reverse()); if (out.length > 800) break; }
  return out.slice(0, 800);
}
async function djLogView() {
  await djIdleCheck();
  const log = (await getDjLog()).slice().reverse(), ds = await djSession();
  if (ds) { const now = await djNightSummary(ds, Date.now()); now.live = true; now.how = "on now"; now.last = ds.last || ds.since; log.unshift(now); }
  return log.slice(0, 300);
}
// one button (Bar Owner app or the app owner's live view): kill tips and lock-your-spot now, or turn them back on.
// Spots people already paid for stay locked.
async function setMoney(on, who) {
  await db.setSetting("money_off", on ? "" : "on");
  if (!on) { const all = await getBumps(); all.forEach(b => { if (b.status === "pending") { b.status = "canceled"; b.by = who + " turned tips & move-ups off"; } }); await saveBumps(all); }
  else { await setTipsOff(null); }   // tips back on does NOT turn paid move-ups back on (Steve stopped those 2026-11-20); that has its own switch
}
app.post("/api/bar/money", wrap(async (req, res) => { const who = await barAuth(req, res); if (!who) return; await setMoney(!!req.body.on, who.name); audit(who.name, who.owner ? "bar owner" : "manager", req.body.on ? "Turned tips & lock-your-spot back on" : "Killed all tips & lock-your-spot"); res.json({ ok: true, off: !req.body.on }); }));
app.post("/api/watch/money", wrap(async (req, res) => {
  if (!(await listPinOk(req, res, req.headers["x-watch-pin"]))) return;
  await setMoney(!!req.body.on, "App owner"); audit("App owner", "app owner", req.body.on ? "Turned tips & lock-your-spot back on" : "Killed all tips & lock-your-spot"); res.json({ ok: true, off: !req.body.on });
}));
// owner's live view (/watch): opens with the owner list PIN, never the house PIN
app.get("/api/watch", wrap(async (req, res) => {
  const t = Date.now(), l = (listTries.get(tryKey(req)) || []).filter(x => t - x < 600000);
  if (l.length >= 10) return res.status(429).json({ error: "Too many tries. Wait 10 minutes." });
  const ok = await pinIs("list", req.headers["x-watch-pin"]);
  if (!ok) { l.push(t); listTries.set(tryKey(req), l); return res.status(401).json({ error: "Wrong PIN." }); }
  await djIdleCheck();
  const djNow = await djSession(), s = await tipState(), all = await getTips(barDay().date), act = await db.active();
  const byDj = {}; all.forEach(x => { byDj[x.to] = Math.round(((byDj[x.to] || 0) + x.amount) * 100) / 100; });
  res.json({
    state: { djOn: djNow ? djNow.name : null, lyrics: (await db.getSetting("lyrics")) !== "off", multi: (await db.getSetting("multi")) === "on", open: (await db.getSetting("open")) !== "no",
      geofence: geofenceActive(await db.getSetting("geofence")), pause: await pauseState(), band: await bandPauseOn(), queue: await (async () => { const paid = await paidIds(); return (await withPhotosKJ(act.map(kjRow), act)).map(r => paid.has(r.id) ? { ...r, paid: true } : r); })(), done: (await tonightDone()).map(kjRow) },
    audit: await auditView(), djLog: await djLogView(), moneyOff: await moneyOff(), signups: await signupStats(), phones: await phoneStats(), bump: { on: await bumpOn(), price: await bumpPrice(), list: (await getBumps()).slice().reverse() },
    tips: { on: s.on, host: s.on ? s.host : null, tonight: all.slice().reverse(), byDj, total: Math.round(all.reduce((a, x) => a + x.amount, 0) * 100) / 100 }
  });
}));
app.post("/api/staff-list", wrap(async (req, res) => {
  const t = Date.now(), l = (listTries.get(tryKey(req)) || []).filter(x => t - x < 600000);
  if (l.length >= 10) return res.status(429).json({ ok: false, error: "Too many tries. Wait 10 minutes." });
  const ok = await pinIs("list", req.body.pin);
  if (!ok) { l.push(t); listTries.set(tryKey(req), l); return res.status(401).json({ ok: false, error: "Wrong PIN." }); }
  res.json({ ok: true });
}));
// Owner app: change the owner PIN (the "list" PIN that opens /owner, /watch, Analytics). Needs the current one.
// The new PIN is kept hashed in settings and wins over STAFF_LIST_PIN in Render.
app.post("/api/owner/pin", wrap(async (req, res) => {
  const t = Date.now(), l = (listTries.get(tryKey(req)) || []).filter(x => t - x < 600000);
  if (l.length >= 10) return res.status(429).json({ error: "Too many tries. Wait 10 minutes." });
  if (!(await pinIs("list", req.body.current))) { l.push(t); listTries.set(tryKey(req), l); return res.status(401).json({ error: "The current owner PIN isn't right." }); }
  const pin = String(req.body.pin || "").replace(/\D/g, "");
  if (pin.length < 4 || pin.length > 8) return res.status(400).json({ error: "New PIN must be 4 to 8 digits." });
  if (pin === TEMP_PIN || isDevPin(pin) || (await getHosts()).some(h => h.pin === pin) || await pinIs("house", pin)) return res.status(409).json({ error: "That PIN is taken. Pick another." });
  await setOwnerPin("list", pin); audit("App owner", "owner", "Changed the owner PIN"); res.json({ ok: true });
}));
app.post("/api/kj-lyrics", kjAuth, auditKj, wrap(async (req, res) => {
  await db.setSetting("lyrics", req.body.on ? "on" : "off"); res.json({ ok: true });
}));
// hide singers after #5 in the singer app (on unless a manager or above turns it off); KJ page, staff views and TV keep the full line
app.post("/api/kj-mask", kjAuth, auditKj, wrap(async (req, res) => {
  if (isDjOnly(req)) return res.status(403).json({ error: "Only a manager or the owner can change this." });
  await db.setSetting("mask_line", req.body.on ? "on" : "off"); res.json({ ok: true });
}));
app.post("/api/kj-multi", kjAuth, auditKj, wrap(async (req, res) => {
  await db.setSetting("multi", req.body.on ? "on" : "off"); res.json({ ok: true });
}));
app.post("/api/kj-geofence", kjAuth, wrap(async (req, res) => {
  res.status(403).json({ error: "The location check is always on. Singers must be at the bar to sign up." });
}));
app.post("/api/kj-photoreview", kjAuth, auditKj, wrap(async (req, res) => {
  await db.setSetting("photo_review", req.body.on ? "on" : "off"); res.json({ ok: true });
}));
app.post("/api/kj-phone", kjAuth, auditKj, wrap(async (req, res) => {
  await db.setSetting("phone_signin", req.body.on ? "on" : "off"); res.json({ ok: true });
}));
app.post("/api/kj-pause", kjAuth, auditKj, wrap(async (req, res) => {
  const m = Number(req.body.minutes);
  await db.setSetting("paused", m === 0 ? "off" : m > 0 ? String(Date.now() + Math.min(m, 240) * 60000) : "on");
  res.json({ ok: true });
}));
// Start a new night remembers exactly who it cleared, so an accidental tap can be undone (for 6 hours, or until the 4 AM shutdown)
const NN_UNDO_MS = 6 * 3600000;
async function nnUndoInfo(){ try { const u = JSON.parse((await db.getSetting("newnight_undo")) || "null"); return u && Date.now() - u.at < NN_UNDO_MS && u.rows.length ? u : null; } catch(e){ return null; } }
app.post("/api/kj-newnight", kjAuth, auditKj, wrap(async (req, res) => {
  const keep = (await db.allSignups()).filter(r => ["up", "queued", "done"].includes(r.status)).map(r => ({ id: r.id, s: r.status, d: r.device }));
  // a second tap (or a second device) clears nothing new: keep the first snapshot so Undo still brings the line back
  if (keep.length) await db.setSetting("newnight_undo", JSON.stringify({ at: Date.now(), rows: keep }));
  await db.newNight(); res.json({ ok: true, undo: keep.length });
}));
app.post("/api/kj-newnight-undo", kjAuth, wrap(async (req, res) => {
  const u = await nnUndoInfo(); if (!u) return res.status(400).json({ error: "Nothing to undo. Undo works for 6 hours after Start a new night." });
  const act = await db.active(); let upNow = act.some(r => r.status === "up");   // never put two people on stage
  const inLine = new Set(act.map(r => r.device));                                  // signed up again after the clear: don't list them twice
  let n = 0;
  for (const r of u.rows) {
    if (r.s !== "done" && r.d && inLine.has(r.d)) continue;
    const st = r.s === "up" && upNow ? "queued" : r.s; if (st === "up") upNow = true;
    await db.unarchive(r.id, st); n++;
  }
  await db.setSetting("newnight_undo", "");
  audit((req.kj && req.kj.name) || "KJ", "kj", "Undid Start a new night: " + n + " sign-ups put back");
  res.json({ ok: true, restored: n });
}));

/* ---------- QR code ---------- */
app.get("/qr.svg", wrap(async (req, res) => {
  const svg = await QRCode.toString(siteUrl(req) + BASE() + "/?at=" + TEN().qr, { type: "svg", margin: 1, errorCorrectionLevel: "M", color: { dark: "#0a0c0a", light: "#ffffff" } });
  res.type("image/svg+xml").set("Cache-Control", "public, max-age=3600").send(svg);
}));
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
app.get("/s/:id", wrap(async (req, res) => {
  const r = await db.get(parseInt(req.params.id, 10)), base = siteUrl(req) + BASE();
  if (!r || !r.public) return res.redirect(BASE() + "/wall");
  const stars = r.likes ? "❤️ " + r.likes + (r.likes === 1 ? " like" : " likes") : "";
  const title = `${r.name} sang ${r.song} at The Dive on 495`;
  res.type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc((stars ? stars + " · " : "") + "Karaoke night at The Dive on 495, McAllen, TX. Scan to sing!")}">
<meta property="og:image" content="${esc(base)}/og.png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta name="twitter:card" content="summary_large_image"><meta property="og:url" content="${esc(base)}/s/${r.id}"><meta property="og:type" content="website">
<link rel="icon" href="/logo.png"><style>body{margin:0;background:#0a0c0a;color:#eef3ee;font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;padding:24px;box-sizing:border-box;text-align:center}
img{width:160px;filter:drop-shadow(0 0 20px rgba(57,181,74,.55))}h1{font-family:Georgia,serif;font-size:28px;margin:16px 0 4px}.s{color:#ff6b8a;font-size:24px;font-weight:700;margin-top:6px}p{color:#9fae9f}a{display:inline-block;margin-top:14px;background:#39b54a;color:#041206;font-weight:700;text-decoration:none;padding:12px 22px;border-radius:999px}</style></head>
<body><main><img src="/logo.png" alt="The Dive on 495"><h1>${esc(r.name)}</h1><div>sang <b>${esc(r.song)}</b>${r.artist ? " – " + esc(r.artist) : ""}</div><div class="s">${stars}</div>
<p>Karaoke at The Dive on 495 · McAllen, TX</p><a href="/wall">See the wall of fame</a></main></body></html>`.replace(/<html[\s\S]*$/, h => brand(h, TEN(), BASE())));
}));
app.get("/api/url", (req, res) => res.json({ url: siteUrl(req) + BASE() + "/" }));

/* ---------- new bar / DJ sign-up (main site only: /start) ---------- */
const startHits = new Map();
const HEX = v => /^#[0-9a-f]{6}$/i.test(String(v || "")) ? String(v).toLowerCase() : null;
function mixHex(a, b, k) { const p = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)); const x = p(a), y = p(b); return "#" + x.map((v, i) => Math.round(v + (y[i] - v) * k).toString(16).padStart(2, "0")).join(""); }
// a bar's or KJ's own colors: accent (buttons, headings), text, background, and the banners (shout-out bar, ads, band break)
function themeCss(th) {
  if (!th) return "";
  const bg = th.bg || "#0a0c0a", ink = th.text || "#eef3ee", ac = th.accent || "#39b54a", bn = th.banner || mixHex(bg, ac, 0.18), bt = th.bannerText || ink;
  return "<style id=\"barTheme\">:root{--wall:" + bg + ";--panel:" + mixHex(bg, ink, 0.06) + ";--panel-2:" + mixHex(bg, ink, 0.1) + ";--line:" + mixHex(bg, ink, 0.18) + ";--green:" + ac + ";--green-hi:" + mixHex(ac, "#ffffff", 0.25) + ";--ink:" + ink + ";--ink-2:" + mixHex(ink, bg, 0.35) + "}" +
    "body{background:" + bg + "}.shoutbar,.bandbar,.promo{background:" + bn + "!important;color:" + bt + "!important;border-color:" + mixHex(bn, bt, 0.25) + "!important}.shoutbar .tk,.promo b,.promo span{color:" + bt + "!important}.logo{filter:drop-shadow(0 0 22px " + ac + "88)!important}</style>";
}
function cleanTenantFields(b, t) {
  if (b.theme === null) delete t.theme;
  else if (b.theme && typeof b.theme === "object") { const th = {}; ["accent", "text", "bg", "banner", "bannerText"].forEach(k => { const v = HEX(b.theme[k]); if (v) th[k] = v; }); t.theme = Object.keys(th).length ? th : undefined; if (!t.theme) delete t.theme; }
  if (b.name !== undefined) { const n = cleanName(b.name, 50); if (n) t.name = n; }
  if (b.short !== undefined) t.short = cleanName(b.short, 24) || t.name;
  if (b.city !== undefined) t.city = cleanName(b.city, 40);
  if (b.address !== undefined) t.address = cleanName(b.address, 100);
  if (b.email !== undefined) t.email = clean(b.email, 120).toLowerCase();
  if (b.lat !== undefined && b.lng !== undefined) {
    const lat = Number(b.lat), lng = Number(b.lng);
    if (b.lat === "" || b.lat === null) { t.lat = null; t.lng = null; }
    else if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) { t.lat = lat; t.lng = lng; }
  }
  if (b.radius !== undefined) t.radius = Math.min(1000, Math.max(50, Number(b.radius) || 150));
  if (b.venue !== undefined) t.venue = cleanName(b.venue, 60);
  if (b.tz !== undefined) { try { new Intl.DateTimeFormat("en-US", { timeZone: String(b.tz) }); t.tz = String(b.tz).slice(0, 60); } catch (e) { return "Pick a time zone from the list."; } }
  if (b.tags) t.tags = Object.fromEntries(["Facebook", "Instagram", "TikTok"].map(k => [k, cleanName(b.tags[k] || "", 60)]).filter(([, v]) => v));
  if (b.logo !== undefined) {
    if (!b.logo) t.logo = "";
    else if (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(b.logo) && b.logo.length < 600000) t.logo = b.logo;
    else return "That logo didn't work. Try a PNG or JPG under 400 KB.";
  }
  return null;
}
app.get("/api/start/check", wrap(async (req, res) => {
  const slug = slugify(req.query.slug);
  if (slug.length < 3) return res.json({ ok: false, slug, error: "Use at least 3 letters or numbers." });
  if (RESERVED.has(slug) || await db.getTenant(slug)) return res.json({ ok: false, slug, error: "That web name is taken. Try another." });
  res.json({ ok: true, slug });
}));
app.post("/api/start", wrap(async (req, res) => {
  if (!TEN().house) return res.status(400).json({ error: "Start from the main sign-up page." });
  const ip = tryKey(req), now = Date.now(), l = (startHits.get(ip) || []).filter(x => now - x < 3600e3);
  if (l.length >= 5) return res.status(429).json({ error: "Too many sign-ups from here. Try again in an hour." });
  const b = req.body || {};
  const type = b.type === "dj" ? "dj" : "bar";
  const name = cleanName(b.name, 50); if (!name) return res.status(400).json({ error: type === "dj" ? "Enter your DJ business name." : "Enter the bar's name." });
  const slug = slugify(b.slug || name);
  if (slug.length < 3) return res.status(400).json({ error: "Pick a web name with at least 3 letters or numbers." });
  if (RESERVED.has(slug) || await db.getTenant(slug)) return res.status(409).json({ error: "That web name is taken. Try another." });
  const email = clean(b.email, 120).toLowerCase(); if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "Enter a good email address." });
  const pin = String(b.pin || "").replace(/\D/g, ""); if (pin.length < 4 || pin.length > 8) return res.status(400).json({ error: "Pick an owner PIN of 4 to 8 digits." });
  if (b.agree !== true) return res.status(400).json({ error: "Check the box to agree to the service terms." });
  const t = { slug, type, name, short: name, pinHash: hashPin(pin), qr: crypto.randomBytes(4).toString("hex"), radius: 150, plan: null, created: new Date().toISOString(), agreedAt: new Date().toISOString(), agreedIp: ip };
  const err = cleanTenantFields({ ...b, name: undefined, short: b.short || name }, t); if (err) return res.status(400).json({ error: err });
  l.push(now); startHits.set(ip, l);
  // plan: a code from Stemo, otherwise the 14-day free trial
  let note = "";
  const code = clean(b.code, 40).toUpperCase();
  if (code) {
    const j = await myApps("/api/v1/redeem-tenant", { tenant: tkey(slug), tenantName: name, code });
    if (!j) return res.status(503).json({ error: "We couldn't check the code right now. Try again, or leave the code blank to start the free trial." });
    if (!j.ok) return res.status(400).json({ error: j.error || "That code didn't work." });
    t.plan = { plan: "pro", expires_on: j.expires_on ? String(j.expires_on).slice(0, 10) : null, source: "code" }; note = "Code applied: " + j.days + " days.";
  } else {
    const j = await myApps("/api/v1/trial", { tenant: tkey(slug), tenantName: name, days: TRIAL_DAYS });
    t.plan = j && j.ok && j.plan === "pro" ? { plan: "pro", expires_on: String(j.expires_on).slice(0, 10), source: j.source || "trial" } : { plan: "pro", expires_on: addDays(TRIAL_DAYS), source: "trial" };
    note = "Your " + TRIAL_DAYS + "-day free trial has started.";
  }
  await saveTenant(t);
  console.log(`New ${type}: ${name} (/b/${slug})`);
  res.json({ ok: true, slug, base: "/b/" + slug, note, plan: planSummary(t) });
}));

/* ---------- bar / DJ owner settings (/b/<slug>/setup) ---------- */
async function ownerAuth(req, res) {
  const t = TEN(); if (t.house) { res.status(400).json({ error: "The Dive is set up in Render." }); return null; }
  const ip = tryKey(req), now = Date.now(), l = (pinTries.get(ip) || []).filter(x => now - x < 600000);
  if (l.length >= 20) { res.status(429).json({ error: "Too many wrong PINs. Wait 10 minutes." }); return null; }
  const fresh = await db.getTenant(t.slug);
  if (!fresh || !pinMatches(String(req.headers["x-kj-pin"] || ""), fresh.pinHash)) { l.push(now); pinTries.set(ip, l); res.status(401).json({ error: "Wrong owner PIN." }); return null; }
  return fresh;
}
const ownerView = (t, req) => ({ theme: t.theme || null, slug: t.slug, type: t.type || "bar", name: t.name, short: t.short, city: t.city || "", address: t.address || "", email: t.email || "",
  lat: t.lat ?? null, lng: t.lng ?? null, radius: t.radius || 150, tz: t.tz || "America/Chicago", venue: t.venue || "", tags: t.tags || {}, logo: t.logo || "", hasLogo: !!t.logo,
  plan: planSummary(t), price: PRICE_TEXT, cardReady: !!(STRIPE.key && STRIPE.price), paid: !!(t.stripe && t.stripe.customer), hostLimit: HOST_LIMIT,
  links: { app: siteUrl(req) + BASE() + "/", kj: siteUrl(req) + BASE() + "/kj", tv: siteUrl(req) + BASE() + "/tv", poster: siteUrl(req) + BASE() + "/poster", staff: siteUrl(req) + BASE() + "/owner" } });
app.post("/api/setup/me", wrap(async (req, res) => { const t = await ownerAuth(req, res); if (t) res.json(ownerView(t, req)); }));
app.post("/api/setup/save", wrap(async (req, res) => {
  const t = await ownerAuth(req, res); if (!t) return;
  const b = req.body || {};
  const err = cleanTenantFields(b, t); if (err) return res.status(400).json({ error: err });
  if (b.newPin) { const p = String(b.newPin).replace(/\D/g, ""); if (p.length < 4 || p.length > 8) return res.status(400).json({ error: "New PIN must be 4 to 8 digits." }); t.pinHash = hashPin(p); }
  await saveTenant(t); res.json({ ok: true, ...ownerView(t, req) });
}));
app.post("/api/setup/code", wrap(async (req, res) => {
  const t = await ownerAuth(req, res); if (!t) return;
  const code = clean((req.body || {}).code, 40).toUpperCase(); if (!code) return res.status(400).json({ error: "Enter the code." });
  const j = await myApps("/api/v1/redeem-tenant", { tenant: tkey(t.slug), tenantName: t.name, code });
  if (!j) return res.status(503).json({ error: "We couldn't check the code right now. Try again in a minute." });
  if (!j.ok) return res.status(400).json({ error: j.error || "That code didn't work." });
  t.plan = { plan: "pro", expires_on: j.expires_on ? String(j.expires_on).slice(0, 10) : null, source: "code" }; await saveTenant(t);
  res.json({ ok: true, message: "Code applied: " + j.days + " days added.", ...ownerView(t, req) });
}));
app.post("/api/billing/checkout", wrap(async (req, res) => {
  const t = await ownerAuth(req, res); if (!t) return;
  if (!STRIPE.key || !STRIPE.price) return res.status(400).json({ error: "Card payments aren't turned on yet. Ask Stemo Enterprises for a code." });
  const back = siteUrl(req) + BASE() + "/setup";
  const form = { mode: "subscription", "line_items[0][price]": STRIPE.price, "line_items[0][quantity]": "1", success_url: back + "?paid=1", cancel_url: back,
    client_reference_id: t.slug, "metadata[tenant]": t.slug, "subscription_data[metadata][tenant]": t.slug, allow_promotion_codes: "true" };
  if (t.stripe && t.stripe.customer) form.customer = t.stripe.customer; else if (t.email) form.customer_email = t.email;
  try { const s = await stripeApi("checkout/sessions", form); res.json({ url: s.url }); }
  catch (e) { console.error("checkout:", e.message); res.status(502).json({ error: "Card checkout isn't working right now: " + e.message }); }
}));
app.post("/api/billing/portal", wrap(async (req, res) => {
  const t = await ownerAuth(req, res); if (!t) return;
  if (!STRIPE.key || !(t.stripe && t.stripe.customer)) return res.status(400).json({ error: "There's no card subscription to manage yet." });
  try { const s = await stripeApi("billing_portal/sessions", { customer: t.stripe.customer, return_url: siteUrl(req) + BASE() + "/setup" }); res.json({ url: s.url }); }
  catch (e) { res.status(502).json({ error: "Billing page isn't working right now: " + e.message }); }
}));

/* ---------- for My Apps (the manager office): list and manage bars ---------- */
function platformAuth(req, res) {
  const k = String(req.headers["x-platform-key"] || "");
  if (!PLATFORM_KEY || k.length !== PLATFORM_KEY.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(PLATFORM_KEY))) { res.status(401).json({ error: "Wrong platform key." }); return false; }
  return true;
}
app.get("/api/platform/bars", wrap(async (req, res) => {
  if (!platformAuth(req, res)) return;
  const [list, counts] = [await db.listTenants(), await db.tenantCounts()];
  const out = [];
  for (const t of list) {
    const hosts = await ctx.run({ t: t.slug, tenant: t, base: "/b/" + t.slug }, () => getHosts());
    out.push({ slug: t.slug, key: tkey(t.slug), type: t.type || "bar", name: t.name, city: t.city || "", email: t.email || "", created: t.created || t.created_at,
      hosts: hosts.length, songs: (counts[t.slug] || {}).songs || 0, lastSong: (counts[t.slug] || {}).last || null, plan: planSummary(t), disabled: !!t.disabled,
      url: siteUrl(req) + "/b/" + t.slug + "/", kj: siteUrl(req) + "/b/" + t.slug + "/kj", bar: siteUrl(req) + "/b/" + t.slug + "/bar" });
  }
  res.json({ bars: out, house: { name: DIVE.name, songs: (counts.dive || {}).songs || 0 }, signup: siteUrl(req) + "/start" });
}));
app.post("/api/platform/bars/:slug", wrap(async (req, res) => {
  if (!platformAuth(req, res)) return;
  const t = await db.getTenant(req.params.slug); if (!t) return res.status(404).json({ error: "No such bar." });
  const b = req.body || {};
  if (b.action === "disable") t.disabled = true;
  else if (b.action === "enable") t.disabled = false;
  else if (b.action === "pin") { const p = String(b.pin || "").replace(/\D/g, ""); if (p.length < 4 || p.length > 8) return res.status(400).json({ error: "PIN must be 4 to 8 digits." }); t.pinHash = hashPin(p); }
  else if (b.action === "plan") { t.plan = { plan: b.plan === "pro" ? "pro" : "free", expires_on: b.expires_on ? String(b.expires_on).slice(0, 10) : null, source: b.source || "manual" }; }
  else return res.status(400).json({ error: "Unknown action." });
  await saveTenant(t); planChecked.delete(t.slug); res.json({ ok: true, plan: planSummary(t) });
}));

/* ---------- DJs (and bars): "I'm at a new venue tonight" ---------- */
app.post("/api/kj/venue", wrap(async (req, res) => {
  const cur = TEN(); if (cur.house) return res.status(400).json({ error: "The Dive's location is set in Render." });
  const t = await db.getTenant(cur.slug), b = req.body || {};
  const err = cleanTenantFields({ venue: b.venue, lat: b.lat, lng: b.lng }, t); if (err) return res.status(400).json({ error: err });
  await saveTenant(t); res.json({ ok: true, venue: t.venue, hasSpot: t.lat != null });
}));

/* ---------- pages ---------- */
// HTML pages: sent as-is for The Dive, re-branded for other bars and DJs
const PAGES = { "/": "index.html", "/kj": "kj.html", "/poster": "poster.html", "/tent": "tent.html", "/terms": "terms.html", "/owner": "staff.html", "/watch": "watch.html", "/bar": "bar.html", "/setup": "setup.html", "/start": "start.html" };
// extra pages that each install as their own app (own name + icon)
const APPS = {
  "/stats": { file: "stats.html", key: "stats", name: "The Dive Analytics", short: "Dive Stats" },
  "/ads": { file: "ads.html", key: "ads", name: "The Dive Ads", short: "Dive Ads" },
  "/wheel": { file: "wheel.html", key: "wheel", name: "The Dive Spin Wheel", short: "Dive Wheel" },
  "/tv": { file: "tv.html", key: "tv", name: "The Dive TV Screen", short: "Dive TV" },
  "/history": { file: "history.html", key: "history", name: "The Dive Customer History", short: "Dive History" },
  "/wall": { file: "wall.html", key: "wall", name: "The Dive Wall of Fame", short: "Dive Fame" }
};
Object.entries(APPS).forEach(([route, a]) => {
  app.get("/m/" + a.key + ".json", (req, res) => {
    const t = TEN(), B = BASE(), j = { id: B + route, name: a.name, short_name: a.short, start_url: B + route, scope: B + route, display: "standalone",
      background_color: "#0a0c0a", theme_color: "#0a0c0a",
      icons: [{ src: B + "/" + a.key + "-icon-192.png", sizes: "192x192", type: "image/png" }, { src: B + "/" + a.key + "-icon-512.png", sizes: "512x512", type: "image/png" }] };
    if (!t.house) { j.name = a.name.replace("The Dive", t.short); j.short_name = a.short.replace("Dive", t.short); j.icons.forEach(i => { i.sizes = "any"; }); }
    res.type("application/manifest+json").json(j);
  });
  ["-icon-192.png", "-icon-512.png", "-apple-touch-icon.png"].forEach(sfx => app.get("/" + a.key + sfx, (req, res) => sendLogo(req, res, a.key + sfx)));
  app.get(route, (req, res) => sendPage(req, res, a.file, a));
});
// the owner's list lives at /owner; staff, DJs and guests only get the group links the owner sends (/links/dj ...)
const LINK_GROUPS = ["customers", "dj", "bar"];
app.get("/staff", (req, res) => { const g = String(req.query.for || ""); res.redirect(301, BASE() + (LINK_GROUPS.includes(g) ? "/links/" + g : "/owner")); });
// group pages get their own title + link preview (iMessage etc.), never the owner's name or app
const LINK_META = { customers: ["Karaoke Links", "Sign up to sing, the Wall of Fame, and our terms."], dj: ["DJ Links", "Links and how-to for DJs."], bar: ["Bar Owner Links", "Tips, move-ups and closing the night, for the bar owner and managers."] };
app.get("/links/:group", (req, res) => {
  const g = req.params.group; if (!LINK_GROUPS.includes(g)) return res.redirect(BASE() + "/");
  const t = TEN(), key = t.slug + "|links/" + g + "|" + (t.v || 0) + "|" + req.get("host");
  let h = pageCache.get(key);
  if (h == null) {
    const [title, desc] = LINK_META[g], short = t.short || t.name || "The Dive", full = esc(short + " " + title), site = siteUrl(req) + BASE();
    h = rawPage("staff.html")
      .replace(/<title>[^<]*<\/title>/, "<title>" + full + "</title>")
      .replace(/<link rel="manifest"[^>]*>\s*/, "").replace(/<link rel="apple-touch-icon"[^>]*>\s*/, '<link rel="apple-touch-icon" href="/apple-touch-icon.png">\n')
      .replace(/<meta name="apple-mobile-web-app-title"[^>]*>/, '<meta name="apple-mobile-web-app-title" content="' + full + '">')
      .replace('<h1 id="pageTitle">Karaoke Owner List</h1>', '<h1 id="pageTitle">' + esc(title) + '</h1>')
      .replace("</head>", '<meta property="og:title" content="' + full + '">\n<meta property="og:description" content="' + esc(desc) + '">\n<meta property="og:image" content="' + site + '/og.png">\n<meta property="og:url" content="' + site + '/links/' + g + '">\n<meta name="description" content="' + esc(desc) + '">\n</head>');
    if (!t.house) h = brand(h, t, BASE(), req.get("host"));
    pageCache.set(key, h);
  }
  res.type("html").set("Cache-Control", "no-cache").send(h);
});
// The Dive's public website (menu, hours, live from the stage): only for The Dive itself
app.get("/owner", (req, res) => sendPage(req, res, TEN().house ? "owner.html" : "staff.html"));
app.get("/owner/links", (req, res) => sendPage(req, res, "staff.html"));
app.get("/owner/team", (req, res) => sendPage(req, res, "team.html"));
app.get("/manager", (req, res) => { if (!TEN().house) return res.redirect(BASE() + "/"); sendPage(req, res, "manager.html"); });
app.get("/menu-admin", (req, res) => { if (!TEN().house) return res.redirect(BASE() + "/"); sendPage(req, res, "menuadmin.html"); });
app.get("/site", (req, res) => { if (!TEN().house) return res.redirect(BASE() + "/"); sendPage(req, res, "site.html"); });
Object.entries(PAGES).forEach(([route, file]) => app.get(route, (req, res) => {
  if (route === "/start" && !TEN().house) return res.redirect("/start");          // sign-up is only on the main site
  if (route === "/setup" && TEN().house) return res.redirect("/kj");             // The Dive is set up in Render
  sendPage(req, res, file);
}));
// manifests + service worker carry paths, so they're re-branded too
["/manifest.json", "/kj-manifest.json", "/staff-manifest.json"].forEach(r => app.get(r, (req, res) => {
  if (TEN().house) return res.sendFile(path.join(__dirname, r.slice(1)));
  const t = TEN(); let j = JSON.parse(brand(fs.readFileSync(path.join(__dirname, r.slice(1)), "utf8"), t, BASE(), req.get("host")));
  (j.icons || []).forEach(i => { i.sizes = "any"; delete i.purpose; });
  res.type("application/manifest+json").json(j);
}));
app.get("/sw.js", (req, res) => sendPage(req, res, "sw.js", null, "application/javascript"));
app.get("/update.js", (req, res) => res.type("application/javascript").set("Cache-Control", "no-cache").sendFile(path.join(__dirname, "update.js")));
app.get("/forgot.js", (req, res) => res.type("application/javascript").set("Cache-Control", "no-cache").sendFile(path.join(__dirname, "forgot.js")));
app.get("/zoom.js", (req, res) => res.type("application/javascript").sendFile(path.join(__dirname, "zoom.js")));
app.get("/install.js", (req, res) => res.type("application/javascript").sendFile(path.join(__dirname, "install.js")));
app.get(["/og.png", "/og-square.png"], (req, res) => TEN().house ? res.set("Cache-Control", "public, max-age=86400").sendFile(path.join(__dirname, req.path.slice(1))) : sendLogo(req, res, "logo.png"));
app.get("/default-logo.png", (req, res) => res.sendFile(path.join(__dirname, "default-logo.png")));
app.get("/songs.json", (req, res) => res.sendFile(path.join(__dirname, "songs.json")));
["/logo.png", "/icon-192.png", "/icon-512.png", "/icon-maskable.png", "/apple-touch-icon.png", "/kj-icon-192.png", "/kj-icon-512.png", "/kj-apple-touch-icon.png",
 "/staff-icon-192.png", "/staff-icon-512.png", "/staff-apple-touch-icon.png"].forEach(r => app.get(r, (req, res) => sendLogo(req, res, r.slice(1))));
app.get("/healthz", (req, res) => res.send("ok"));

db.init().then(async () => {
  if (!SESSION_SECRET) { SESSION_SECRET = await db.getSetting("session_secret"); if (!SESSION_SECRET) { SESSION_SECRET = crypto.randomBytes(32).toString("hex"); await db.setSetting("session_secret", SESSION_SECRET); } }
  // one time (Steve 2026-11-20): paid "Lock your spot" move-ups were stopped but came back on when tips were turned back on; switch them off again
  if (!(await db.getSetting("fix:bump_off_20261120"))) { await db.setSetting("bump", "off"); await db.setSetting("fix:bump_off_20261120", "1"); console.log("Paid move-ups switched off (one-time fix)"); }
  // one-time READ-ONLY audit (Steve 2026-12-01: "I never sang Hey, Good Lookin'"): where did that song come from? Writes nothing, only logs.
  if (db.auditRows) try {
    const short = d => { d = String(d || ""); return d.startsWith("c") && /^c\d+$/.test(d) ? "account " + d : d.startsWith("kj-") ? "DJ-added " + d.slice(0, 9) : "phone " + d.slice(0, 8); };
    const hits = await db.auditRows(`SELECT id, tenant, name, song, device, status, via, created_at, done_at FROM signups WHERE song ILIKE 'hey, good lookin%' OR song ILIKE 'hey good lookin%' ORDER BY id`, []);
    for (const h of hits) {
      console.log("AUDIT hit", JSON.stringify({ id: h.id, tenant: h.tenant, name: h.name, song: h.song, owner: short(h.device), status: h.status, via: h.via, created: h.created_at, done: h.done_at }));
      const same = await db.auditRows(`SELECT id, name, song, device, via, created_at, done_at FROM signups WHERE tenant=$1 AND device=$2 ORDER BY created_at`, [h.tenant, h.device]);
      console.log("AUDIT owner " + short(h.device) + " has " + same.length + " songs: " + same.map(r => "#" + r.id + " " + String(r.created_at).slice(4, 21) + " [" + r.name + "] " + r.song + " via=" + (r.via || "-")).join(" | ").slice(0, 3500));
      const night = await db.auditRows(`SELECT id, name, song, device, via, created_at FROM signups WHERE tenant=$1 AND created_at BETWEEN $2::timestamptz - interval '40 minutes' AND $2::timestamptz + interval '10 minutes' ORDER BY created_at`, [h.tenant, h.created_at]);
      console.log("AUDIT around sign-up: " + night.map(r => "#" + r.id + " " + String(r.created_at).slice(16, 21) + " [" + r.name + "] " + r.song + " " + short(r.device) + " via=" + (r.via || "-")).join(" | ").slice(0, 3500));
      if (/^c\d+$/.test(h.device)) { const c = await db.customer(Number(h.device.slice(1))); console.log("AUDIT account", JSON.stringify({ id: c && c.id, name: c && c.name, phoneLast4: c && String(c.phone || "").slice(-4), created: c && c.created_at })); }
    }
    const fix = (await nameFixLog()).filter(x => (x.rows || []).some(r => hits.some(h => h.id === r.id)));
    console.log("AUDIT name-fix log entries touching it: " + JSON.stringify(fix.map(x => ({ at: x.at, by: x.by, kind: x.kind, text: x.text }))).slice(0, 2000));
  } catch (e) { console.log("AUDIT failed", e.message); }
  console.log("Photo reading (menus + band lists): " + (process.env.ANTHROPIC_API_KEY ? "ON (ANTHROPIC_API_KEY is set)" : "OFF (ANTHROPIC_API_KEY not set)"));
  await setupTwilio();
  console.log(TW_READY ? "Twilio ready. Phone sign-in switch: " + ((await db.getSetting("phone_signin")) || process.env.PHONE_SIGNIN || "on") : "Phone sign-in: off (set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN)");
}).then(() => app.listen(PORT, () => console.log(`Dive sign-up running on port ${PORT}`)));
