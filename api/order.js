"use strict";

const crypto = require("crypto");

/**
 * كشري زمان — order intake.
 *
 * The site posts the order here. This function validates it, then delivers it
 * to the shop's WhatsApp. The customer never sees a WhatsApp step.
 *
 * Required environment variables (set in the Vercel project, never in the repo):
 *   WA_TO              receiving WhatsApp number, digits with country code (e.g. 201503396683)
 *   WA_TRANSPORT       callmebot | greenapi | ultramsg | cloudapi   (default: callmebot)
 *   CALLMEBOT_APIKEY   when WA_TRANSPORT=callmebot
 *   GREENAPI_ID, GREENAPI_TOKEN         when WA_TRANSPORT=greenapi
 *   ULTRAMSG_INSTANCE, ULTRAMSG_TOKEN   when WA_TRANSPORT=ultramsg
 *   WA_PHONE_NUMBER_ID, WA_TOKEN        when WA_TRANSPORT=cloudapi
 *
 * Optional second channel, used only if the WhatsApp send fails:
 *   TG_BOT_TOKEN, TG_CHAT_ID
 *
 * Supabase (optional but recommended):
 *   SUPABASE_URL           https://xxxx.supabase.co
 *   SUPABASE_SERVICE_KEY   service_role key — server only, never in the browser
 * When set, the order is saved (orders + order_items), prices are taken from the
 * database instead of the browser, and the customer gets a short order number.
 *
 * Every order is also written to the function log as one JSON line (kz_order),
 * so a failed send is never a lost order.
 */

const HOTLINE = process.env.KZ_HOTLINE || "15419";
const WA_TO = String(process.env.WA_TO || "").replace(/[^\d]/g, "");
const TRANSPORT = String(process.env.WA_TRANSPORT || "callmebot").toLowerCase();
const WA_TIMEOUT_MS = 6000;
const TG_TIMEOUT_MS = 3500;
const MAX_BODY = 16 * 1024;

/* ---- Supabase: السعر الحقيقي وسجل الطلبات ---- */
const SB_URL = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "";

/* كل استدعاء لـSupabase ليه سقف وقت. من غيره، لو Supabase علّق، الفانكشن
   بيقف لحد ما فيرسل يقتله (١٠ ثواني افتراضي) والطلب يضيع من غير ما يتسجل
   ومن غير ما إشعار يتبعت. السقف هنا عشان كل مرحلة تفشل بسرعة وتكمّل. */
const SB_TIMEOUT_MS = Number(process.env.KZ_SB_TIMEOUT_MS) || 2500;

async function sb(p, init) {
  init = init || {};
  const headers = Object.assign(
    { apikey: SB_KEY, authorization: "Bearer " + SB_KEY, "content-type": "application/json" },
    init.headers || {}
  );
  const ms = Number(init.timeoutMs) > 0 ? Number(init.timeoutMs) : SB_TIMEOUT_MS;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  let r;
  let text = "";
  try {
    r = await fetch(SB_URL + p, {
      method: init.method || "GET",
      headers,
      body: init.body,
      signal: ctl.signal,
    });
    text = await r.text();
  } catch (e) {
    const aborted = e && (e.name === "AbortError" || /abort/i.test(String((e && e.message) || "")));
    throw new Error(aborted ? "supabase timeout " + ms + "ms " + p : "supabase fetch failed " + String((e && e.message) || e));
  } finally {
    clearTimeout(timer);
  }
  if (!r.ok) throw new Error("supabase " + r.status + " " + String(text).slice(0, 160));
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/* السعر والاسم والحالة بيتقروا من الداتابيز، مش من المتصفح.
   المتصفح بيبعت الـ id والكمية؛ لو الـ id مش موجود (صفحة قديمة) بنطابق بالاسم.
   أي صنف مش موجود أو مش متاح = الطلب بيترفض برسالة عربية. */
function normName(v) {
  return String(v == null ? "" : v).replace(/\s+/g, " ").trim().toLowerCase();
}

/* المنيو بيتقري مرة واحدة لكل نسخة من الفانكشن وبيتخزن في الميموري
   لمدة قصيرة، بدل ما نضرب Supabase في كل أوردر. لو صنف مش لاقيه،
   بنجبر تحديث مرة واحدة قبل ما نرفض الطلب. */
const MENU_TTL_MS = 60 * 1000;
let MENU_CACHE = { at: 0, rows: null };

async function menuRows(force) {
  const now = Date.now();
  if (!force && MENU_CACHE.rows && now - MENU_CACHE.at < MENU_TTL_MS) return MENU_CACHE.rows;
  const rows = await sb("/rest/v1/menu_items?select=id,name,price,available");
  if (Array.isArray(rows) && rows.length) MENU_CACHE = { at: now, rows };
  return rows;
}

async function priceFromDb(order, force) {
  const rows = await menuRows(force);
  if (!Array.isArray(rows) || !rows.length) return null;
  const byId = new Map();
  const byName = new Map();
  for (const r of rows) {
    if (r && r.id != null) byId.set(String(r.id), r);
    const k = normName(r && r.name);
    if (k && !byName.has(k)) byName.set(k, r);
  }
  const missing = [];
  const lines = [];
  let total = 0;
  for (const l of order.lines) {
    const row = (l.id && byId.get(String(l.id))) || byName.get(normName(l.name)) || null;
    if (!row) {
      missing.push(l.name);
      continue;
    }
    if (row.available === false) {
      missing.push(row.name);
      continue;
    }
    const price = Number(row.price);
    if (!Number.isFinite(price) || price < 0) {
      missing.push(row.name);
      continue;
    }
    const lineTotal = price * l.qty;
    total += lineTotal;
    lines.push({ id: row.id, name: row.name, qty: l.qty, price, lineTotal });
  }
  if (missing.length) return { unavailable: [...new Set(missing)] };
  if (!lines.length) return null;
  return { lines, total, source: "db" };
}

/* سجل الطلب — لو فشل، الطلب لسه بيوصل واتساب/تليجرام وبيتكتب في اللوج.
   مفيش فحص تكرار قبل الحفظ: المفتاح اللي جاي من الواجهة بيتحفظ مع الصف،
   والفهرس الفريد على raw->>idempotency_key هو اللي بيمنع التكرار، فالتكرار
   بيكلف صفر استدعاءات زيادة في الحالة العادية. */
async function saveOrder(order, idemKey) {
  if (!SB_URL || !SB_KEY) return null;

  const row = {
    ref: randomRef(),
    customer_name: order.name,
    phone: order.phone,
    mode: order.mode,
    branch: order.branch || null,
    address: order.address || null,
    notes: order.notes || null,
    subtotal: order.total,
    delivered_via: null,
    raw: { lines: order.lines, at: stamp(), idempotency_key: idemKey || null },
  };

  const insert = () =>
    sb("/rest/v1/orders?select=id,ref", {
      method: "POST",
      body: JSON.stringify(row),
      headers: { prefer: "return=representation" },
      timeoutMs: 3000,
    });

  try {
    const saved = await insert();
    const id = saved && saved[0] && saved[0].id;
    if (!id) return null;
    return { id, ref: saved[0].ref || row.ref, reused: false };
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (!/409|duplicate|23505/i.test(msg)) throw e;

    // ٤٠٩: يا إما نفس المفتاح اتحفظ قبل كده، يا إما تصادم في رقم الطلب.
    if (idemKey) {
      const found = await sb(
        "/rest/v1/orders?select=id,ref&raw-%3E%3Eidempotency_key=eq." +
          encodeURIComponent(idemKey) +
          "&limit=1",
        { timeoutMs: 2000 }
      ).catch(() => null);
      if (found && found[0] && found[0].id) {
        return { id: found[0].id, ref: found[0].ref || "", reused: true };
      }
    }
    row.ref = randomRef();
    const retry = await insert();
    const id = retry && retry[0] && retry[0].id;
    if (!id) return null;
    return { id, ref: retry[0].ref || row.ref, reused: false };
  }
}

/* سطور الأصناف — استدعاء واحد، بيشتغل بالتوازي مع إرسال الإشعار. */
async function saveOrderItems(orderId, lines) {
  if (!SB_URL || !SB_KEY || !orderId) return;
  try {
    await sb("/rest/v1/order_items", {
      method: "POST",
      body: JSON.stringify(
        lines.map((l) => ({ order_id: orderId, item_id: l.id || null, name: l.name, price: l.price, qty: l.qty }))
      ),
      timeoutMs: 3000,
    });
  } catch (e) {
    // الطلب نفسه محفوظ؛ سطور الأصناف بس هي اللي فشلت
    console.log(JSON.stringify({ kz_order_items_failed: String((e && e.message) || e) }));
  }
}

const hits = new Map();

function limited(ip) {
  const now = Date.now();
  const rec = hits.get(ip) || { n: 0, t: now };
  if (now - rec.t > 60_000) {
    rec.n = 0;
    rec.t = now;
  }
  rec.n += 1;
  hits.set(ip, rec);
  if (hits.size > 500) hits.clear();
  return rec.n > 12;
}

function stamp() {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Cairo",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date());
  } catch {
    return new Date().toISOString();
  }
}

const REF_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function randomRef() {
  let s = "";
  for (let i = 0; i < 5; i++) s += REF_ALPHABET[Math.floor(Math.random() * REF_ALPHABET.length)];
  return "KZ-" + s;
}

function money(n) {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function clean(s, max) {
  return String(s == null ? "" : s).replace(/\s+/g, " ").trim().slice(0, max);
}

function normalise(raw) {
  const errs = [];
  const name = clean(raw.name, 60);
  const phone = String(raw.phone || "").replace(/[\s-]/g, "");
  const mode = raw.mode === "pickup" ? "pickup" : "delivery";
  const branch = clean(raw.branch, 60) || "الفرع الأول";
  const address = clean(raw.address, 240);
  const notes = clean(raw.notes, 240);

  if (name.length < 2) errs.push("name");
  if (!/^01[0125]\d{8}$/.test(phone)) errs.push("phone");
  if (mode === "delivery" && address.length < 6) errs.push("address");

  const items = Array.isArray(raw.items) ? raw.items.slice(0, 60) : [];
  const lines = [];
  let total = 0;
  for (const it of items) {
    const qty = Math.trunc(Number(it && it.qty));
    const itemName = clean(it && it.name, 80);
    if (!itemName || !Number.isFinite(qty) || qty < 1 || qty > 99) continue;
    // سعر المتصفح مش مصدر ثقة: بناخده للفحص بس، والسعر الحقيقي من الداتابيز.
    const sentPrice = Number(it && it.price);
    const price = Number.isFinite(sentPrice) && sentPrice >= 0 && sentPrice <= 5000 ? sentPrice : 0;
    const lineTotal = qty * price;
    total += lineTotal;
    lines.push({ id: clean(it && it.id, 40) || null, name: itemName, qty, price, lineTotal });
  }
  if (!lines.length) errs.push("items");

  return { errs, name, phone, mode, branch, address, notes, lines, total };
}

function buildText(o, id) {
  const sep = "──────────";
  const out = [
    "🍽️ طلب جديد من موقع كشري زمان",
    `رقم الطلب: ${id}`,
    sep,
    ...o.lines.map((l) => `• ${l.qty} × ${l.name}: ${money(l.lineTotal)} ج.م`),
    sep,
    `الإجمالي: ${money(o.total)} ج.م (بدون التوصيل)`,
    sep,
    `الاسم: ${o.name}`,
    `الموبايل: ${o.phone}`,
    `الطريقة: ${o.mode === "delivery" ? "توصيل" : "استلام من الفرع"}`,
    `الفرع: ${o.branch}`,
    o.mode === "delivery" ? `العنوان: ${o.address}` : "",
    o.notes ? `ملاحظات: ${o.notes}` : "",
    "الدفع: كاش عند الاستلام",
    sep,
    `الوقت: ${stamp()}`,
  ].filter(Boolean);
  return out.join("\n");
}

async function withTimeout(url, init, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms || WA_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: ctl.signal });
    const text = await res.text();
    return { status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

const BAD = /invalid|error|not allowed|blocked|denied|forbidden|limit|unauthor|insufficient|invalid api/i;

async function sendWhatsApp(text) {
  if (!WA_TO) return { ok: false, channel: "whatsapp", reason: "WA_TO is not set" };

  if (TRANSPORT === "callmebot") {
    const key = process.env.CALLMEBOT_APIKEY;
    if (!key) return { ok: false, channel: "whatsapp", reason: "CALLMEBOT_APIKEY is not set" };
    const url =
      "https://api.callmebot.com/whatsapp.php?phone=" +
      encodeURIComponent("+" + WA_TO) +
      "&text=" +
      encodeURIComponent(text) +
      "&apikey=" +
      encodeURIComponent(key);
    const r = await withTimeout(url, { method: "GET" });
    const ok = r.status === 200 && !BAD.test(r.text);
    return { ok, channel: "whatsapp:callmebot", status: r.status, reason: ok ? undefined : r.text.slice(0, 200) };
  }

  if (TRANSPORT === "greenapi") {
    const id = process.env.GREENAPI_ID;
    const token = process.env.GREENAPI_TOKEN;
    if (!id || !token) return { ok: false, channel: "whatsapp", reason: "GREENAPI_ID/GREENAPI_TOKEN not set" };
    const url = `https://api.green-api.com/waInstance${id}/sendMessage/${token}`;
    const r = await withTimeout(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chatId: `${WA_TO}@c.us`, message: text }),
    });
    let ok = false;
    try {
      const j = JSON.parse(r.text);
      ok = r.status === 200 && Boolean(j.idMessage);
    } catch {
      ok = false;
    }
    return { ok, channel: "whatsapp:greenapi", status: r.status, reason: ok ? undefined : r.text.slice(0, 200) };
  }

  if (TRANSPORT === "ultramsg") {
    const inst = process.env.ULTRAMSG_INSTANCE;
    const token = process.env.ULTRAMSG_TOKEN;
    if (!inst || !token) return { ok: false, channel: "whatsapp", reason: "ULTRAMSG_INSTANCE/ULTRAMSG_TOKEN not set" };
    const url = `https://api.ultramsg.com/${inst}/messages/chat`;
    const r = await withTimeout(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token, to: "+" + WA_TO, body: text }).toString(),
    });
    let ok = false;
    try {
      const j = JSON.parse(r.text);
      ok = r.status === 200 && (j.sent === "true" || j.sent === true || Boolean(j.id));
    } catch {
      ok = false;
    }
    return { ok, channel: "whatsapp:ultramsg", status: r.status, reason: ok ? undefined : r.text.slice(0, 200) };
  }

  if (TRANSPORT === "cloudapi") {
    const pid = process.env.WA_PHONE_NUMBER_ID;
    const token = process.env.WA_TOKEN;
    if (!pid || !token) return { ok: false, channel: "whatsapp", reason: "WA_PHONE_NUMBER_ID/WA_TOKEN not set" };
    const url = `https://graph.facebook.com/v21.0/${pid}/messages`;
    const r = await withTimeout(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: WA_TO,
        type: "text",
        text: { preview_url: false, body: text },
      }),
    });
    let ok = false;
    try {
      const j = JSON.parse(r.text);
      ok = r.status === 200 && Boolean(j.messages && j.messages[0] && j.messages[0].id);
    } catch {
      ok = false;
    }
    return { ok, channel: "whatsapp:cloudapi", status: r.status, reason: ok ? undefined : r.text.slice(0, 200) };
  }

  return { ok: false, channel: "whatsapp", reason: `unknown WA_TRANSPORT "${TRANSPORT}"` };
}

let cachedChatId = "";
let lastUpdateDiag = "not attempted";
let seenChatsDiagDone = false;

/* إشعارات الطلبات بتروح على TG_CHAT_ID وبس، ومفيش أي بديل.
   قبل كده كان الكود بياخد رقم آخر واحد كلّم البوت، يعني أي حد يبعت للبوت
   كلمة يبقى هو اللي يستقبل طلبات المطعم بدل صاحب المطعم. */
async function telegramChatId() {
  if (cachedChatId) return cachedChatId;
  const fromEnv = String(process.env.TG_CHAT_ID || "").trim();
  if (fromEnv) {
    cachedChatId = fromEnv;
    return cachedChatId;
  }
  lastUpdateDiag = "TG_CHAT_ID is not set";
  console.log(
    JSON.stringify({
      kz_tg_chat_id_missing: true,
      hint: "set TG_CHAT_ID to the shop owner's Telegram chat id; orders are not sent to Telegram until it is set",
    })
  );
  await logSeenChatsOnce();
  return "";
}

/* تشخيص فقط: بيسجل أرقام الشاتات اللي كلمت البوت، عشان يبان رقم صاحب المطعم.
   الأرقام دي مش بتستخدم كهدف للإشعارات — الهدف هو TG_CHAT_ID بس. */
async function logSeenChatsOnce() {
  if (seenChatsDiagDone) return;
  seenChatsDiagDone = true;
  const token = process.env.TG_BOT_TOKEN;
  if (!token) return;
  try {
    const r = await withTimeout(`https://api.telegram.org/bot${token}/getUpdates?limit=20`, { method: "GET" }, TG_TIMEOUT_MS);
    const j = JSON.parse(r.text);
    const ups = Array.isArray(j.result) ? j.result : [];
    const seen = [];
    for (const u of ups) {
      const m = u.message || u.edited_message || u.channel_post || u.my_chat_member;
      const c = m && m.chat;
      if (c && c.id != null && !seen.some((x) => x.id === String(c.id))) {
        seen.push({ id: String(c.id), type: c.type || null });
      }
    }
    let bot = null;
    try {
      const me = await withTimeout(`https://api.telegram.org/bot${token}/getMe`, { method: "GET" }, TG_TIMEOUT_MS);
      const mj = JSON.parse(me.text);
      if (mj && mj.ok && mj.result && mj.result.username) bot = "@" + mj.result.username;
    } catch {}
    console.log(JSON.stringify({ kz_tg_chats_seen: { bot, count: seen.length, chats: seen } }));
  } catch (e) {
    console.log(JSON.stringify({ kz_tg_chats_seen_failed: String((e && e.message) || e) }));
  }
}

async function sendTelegram(text) {
  const token = process.env.TG_BOT_TOKEN;
  if (!token) return { ok: false, channel: "telegram", reason: "TG_BOT_TOKEN is not set" };
  const chat = await telegramChatId();
  if (!chat) return { ok: false, channel: "telegram", reason: `no chat id yet: ${lastUpdateDiag}` };
  const r = await withTimeout(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
  }, TG_TIMEOUT_MS);
  let ok = false;
  let messageId = null;
  try {
    const j = JSON.parse(r.text);
    ok = r.status === 200 && j.ok === true;
    if (ok && j.result && j.result.message_id) messageId = j.result.message_id;
  } catch {
    ok = false;
  }
  // لو الإرسال فشل (زي "chat not found"): بنسجل الشاتات اللي كلمت البوت مرة واحدة للتشخيص
  if (!ok) await logSeenChatsOnce();
  return { ok, channel: "telegram", status: r.status, messageId, reason: ok ? undefined : r.text.slice(0, 200) };
}

/* سقف الوقت الكلي قبل قناة الاحتياطي. الأسوأ: 2.5 تسعير + 1.5 تكرار +
   3 حفظ + 3 سطور + 3.5 تليجرام ≈ 13.5 ثانية، وبعدها بنسيب الاحتياطي
   لو عدّينا 15 ثانية. maxDuration في vercel.json = 30. */
const FALLBACK_BUDGET_MS = 15000;

module.exports = async function handler(req, res) {
  const t0 = Date.now();
  res.setHeader("cache-control", "no-store");

  if (req.method !== "POST") {
    res.status(405).json({ ok: false, error: "method_not_allowed" });
    return;
  }

  const xff = (req.headers["x-forwarded-for"] || "").toString().split(",").map((x) => x.trim()).filter(Boolean);
  const ip =
    (req.headers["x-real-ip"] || "").toString().trim() ||
    xff[xff.length - 1] ||
    (req.socket && req.socket.remoteAddress) ||
    "unknown";
  if (limited(ip)) {
    res.status(429).json({ ok: false, error: "too_many_requests" });
    return;
  }

  let raw = req.body;
  if (Buffer.isBuffer(raw)) raw = raw.toString("utf8");
  if (typeof raw === "string") {
    if (raw.length > MAX_BODY) {
      res.status(413).json({ ok: false, error: "too_large" });
      return;
    }
    try {
      raw = JSON.parse(raw);
    } catch {
      res.status(400).json({ ok: false, error: "bad_json" });
      return;
    }
  }
  // فيرسل بيفك الـJSON قبل ما الفانكشن تشوفه، فالفحص لازم يبقى على الجسم
  // بعد التحويل لكائن، مش على raw.length.
  if (raw && typeof raw === "object" && Buffer.byteLength(JSON.stringify(raw), "utf8") > MAX_BODY) {
    res.status(413).json({ ok: false, error: "too_large" });
    return;
  }
  if (!raw || typeof raw !== "object") {
    res.status(400).json({ ok: false, error: "bad_body" });
    return;
  }

  const order = normalise(raw);
  if (order.errs.length) {
    res.status(400).json({ ok: false, error: "invalid", fields: order.errs });
    return;
  }

  let priced = null;
  try {
    priced = await priceFromDb(order, false);
  } catch (e) {
    console.log(JSON.stringify({ kz_pricing_failed: String((e && e.message) || e) }));
  }
  if (priced && priced.unavailable && priced.unavailable.length) {
    // ممكن الكاش قديم وصنف جديد اتضاف: تحديث واحد قبل ما نرفض الطلب
    try {
      const fresh = await priceFromDb(order, true);
      if (fresh && !(fresh.unavailable && fresh.unavailable.length)) priced = fresh;
    } catch (e) {
      console.log(JSON.stringify({ kz_pricing_refresh_failed: String((e && e.message) || e) }));
    }
  }
  if (priced && priced.unavailable && priced.unavailable.length) {
    const list = priced.unavailable.join("، ");
    res.status(409).json({
      ok: false,
      error: "item_unavailable",
      items: priced.unavailable,
      message: "الأصناف دي مش متاحة دلوقتي: " + list + ". شيلها من السلة وجرب تاني، أو كلمنا على " + HOTLINE + ".",
    });
    return;
  }

  if (priced && priced.lines && priced.lines.length) {
    // السعر والإجمالي من الداتابيز. أي فرق عن اللي المتصفح بعته بيتسجل في اللوج.
    const sentItems = Array.isArray(raw.items) ? raw.items : [];
    const sentTotal = Number(raw.total);
    const diffs = [];
    for (const it of sentItems) {
      const nm = clean(it && it.name, 80);
      const sent = Number(it && it.price);
      const mine = priced.lines.find((l) => normName(l.name) === normName(nm));
      if (mine && Number.isFinite(sent) && sent !== mine.price) {
        diffs.push({ name: nm, sent, db: mine.price });
      }
    }
    const totalMismatch = Number.isFinite(sentTotal) && sentTotal !== priced.total;
    if (diffs.length || totalMismatch) {
      console.log(
        JSON.stringify({
          kz_price_mismatch: {
            phone: order.phone,
            sent_total: Number.isFinite(sentTotal) ? sentTotal : null,
            db_total: priced.total,
            lines: diffs,
          },
        })
      );
    }
    order.lines = priced.lines;
    order.total = priced.total;
  } else {
    // الداتابيز مش متاحة: بنكمل بأسعار المتصفح، وبنكتب ده صريح في اللوج
    console.log(JSON.stringify({ kz_pricing_db_unavailable: true, client_total: order.total }));
  }

  // مفتاح التكرار من الواجهة: نفس المفتاح = نفس الطلب. لو مفيش مفتاح
  // (صفحة قديمة)، بنكمل من غيره والمفتاح يبقى null.
  const idemKey = clean(raw.idempotency_key, 64) || null;

  // الحفظ الأول: الطلب يبقى محفوظ في الداتابيز قبل أي محاولة إرسال.
  // الإرسال (واتساب/تليجرام) ممكن ياخد ثواني أو يفشل، ومينفعش يفشل الطلب نفسه.
  let savedOrder = null;
  let saveError = null;
  try {
    savedOrder = await saveOrder(order, idemKey);
  } catch (e) {
    saveError = String((e && e.message) || e);
  }
  const saved = Boolean(savedOrder && savedOrder.id);
  const duplicate = Boolean(savedOrder && savedOrder.reused);
  const id = (savedOrder && savedOrder.ref) || randomRef();

  // تكرار بنفس المفتاح: مفيش أوردر جديد، ومفيش إشعار تاني.
  if (duplicate) {
    console.log(JSON.stringify({ kz_duplicate: { id, order_id: savedOrder.id, key: idemKey, at: stamp() } }));
    res.status(200).json({ ok: true, id, ref: id, order_id: savedOrder.id, saved: true, notified: false, via: null, duplicate: true });
    return;
  }

  const text = buildText(order, id);

  // سطور الأصناف بتمشي بالتوازي مع إرسال الإشعار، مش وراه.
  const itemsP = saved ? saveOrderItems(savedOrder.id, order.lines) : Promise.resolve(null);

  const primaryIsTelegram = TRANSPORT === "telegram";
  let primary;
  try {
    primary = primaryIsTelegram ? await sendTelegram(text) : await sendWhatsApp(text);
  } catch (e) {
    primary = { ok: false, channel: TRANSPORT, reason: String((e && e.message) || e) };
  }

  // لو الوقت اللي فات خلاص قرب من سقف الفانكشن، بنسيب قناة الاحتياطي
  // عشان الرد يطلع للعميل بدل ما الفانكشن تتقتل قبل ما ترد.
  const spent = Date.now() - t0;
  let fallback = null;
  if (!primary.ok && spent < FALLBACK_BUDGET_MS) {
    try {
      fallback = primaryIsTelegram ? await sendWhatsApp(text) : await sendTelegram(text);
    } catch (e) {
      fallback = { ok: false, channel: primaryIsTelegram ? "whatsapp" : "telegram", reason: String((e && e.message) || e) };
    }
    if (fallback && !fallback.ok && /is not set|not configured|unknown WA_TRANSPORT/.test(String(fallback.reason || ""))) fallback = null;
  }

  const delivered = primary.ok || Boolean(fallback && fallback.ok);

  await itemsP;

  const orderId = savedOrder ? savedOrder.id : null;
  const via = primary.ok ? primary.channel : fallback && fallback.ok ? fallback.channel : null;

  // نسجّل قناة الإرسال على الطلب لو الإرسال نجح (بعد الحفظ)
  if (orderId && via) {
    try {
      await sb("/rest/v1/orders?id=eq." + encodeURIComponent(orderId), {
        method: "PATCH",
        body: JSON.stringify({ delivered_via: via }),
        headers: { prefer: "return=minimal" },
      });
    } catch (e) {
      console.log(JSON.stringify({ kz_delivered_via_failed: String((e && e.message) || e) }));
    }
  }

  // One durable line per order: the order itself plus how delivery went.
  console.log(
    JSON.stringify({
      kz_order: {
        id,
        at: stamp(),
        name: order.name,
        phone: order.phone,
        mode: order.mode,
        branch: order.branch,
        address: order.address,
        notes: order.notes,
        items: order.lines,
        total: order.total,
        order_id: orderId,
        save_error: saveError,
      },
      delivery: { primary, fallback, delivered },
    })
  );

  // الطلب محفوظ = الطلب وصل. فشل إشعار واتساب/تليجرام بيتسجل في اللوج
  // وبينزل على لوحة التحكم، ومينفعش يبان للعميل كأن الطلب ضاع.
  const ok = saved || delivered;
  res.status(ok ? 200 : 502).json({
    ok,
    id,
    ref: id,
    order_id: orderId,
    saved,
    notified: delivered,
    via,
    duplicate,
    message: ok
      ? undefined
      : "الطلب ما وصلش. جرب تاني، أو كلمنا على " + HOTLINE + " ونعملك الطلب على التليفون.",
  });
};
