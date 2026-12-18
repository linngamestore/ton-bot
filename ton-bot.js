// Telegram Stars / TON / Premium shop bot - Cloudflare Worker
// Extra secrets for TON auto-send: TON_MNEMONIC (hot wallet 24 words), TONCENTER_KEY (optional)
import { TonClient, WalletContractV4, WalletContractV5R1, internal, toNano, fromNano, Address, SendMode } from "@ton/ton";
import { mnemonicToPrivateKey, mnemonicValidate, keyPairFromSeed } from "@ton/crypto";

// @ton/crypto browser build expects `window` (not defined in Workers)
globalThis.window = globalThis;
// Bindings needed: KV namespace "DB"; secrets BOT_TOKEN, ADMIN_ID, WEBHOOK_SECRET

// Packages only. Prices are NOT hard-coded: the admin sets MMK rates (⚙️ Rate button)
// and every price is calculated from those rates, so one rate change updates everything.
const PRICES = {
  stars: [
    { id: "s50", label: "⭐ 50 Stars", qty: 50 },
    { id: "s100", label: "⭐ 100 Stars", qty: 100 },
    { id: "s500", label: "⭐ 500 Stars", qty: 500 },
  ],
  ton: [
    { id: "t1", label: "💎 1 TON", ton: 1, qty: 1 },
    { id: "t5", label: "💎 5 TON", ton: 5, qty: 5 },
  ],
  premium: [
    { id: "p3", label: "👑 Premium 3 လ", months: 3, stars: 1000 },
    { id: "p6", label: "👑 Premium 6 လ", months: 6, stars: 1500 },
    { id: "p12", label: "👑 Premium 12 လ", months: 12, stars: 2500 },
  ],
};

// Rates the admin can set (all in MMK)
const RATE_KEYS = {
  star: { label: "⭐ 1 Star", ask: "⭐ Star 1 ခုရဲ့ ရောင်းစျေး" },
  ton: { label: "💎 1 TON", ask: "💎 TON 1 ခုရဲ့ ရောင်းစျေး" },
  p3: { label: "👑 Premium 3 လ", ask: "👑 Premium 3 လ ရောင်းစျေး" },
  p6: { label: "👑 Premium 6 လ", ask: "👑 Premium 6 လ ရောင်းစျေး" },
  p12: { label: "👑 Premium 12 လ", ask: "👑 Premium 12 လ ရောင်းစျေး" },
};
const DEFAULT_CFG = { star: 0, ton: 0, p3: 0, p6: 0, p12: 0 };
const getCfg = async (env) => ({ ...DEFAULT_CFG, ...((await env.DB.get("cfg", "json")) || {}) });
const fmt = (n) => "ကျပ် " + n.toLocaleString("en-US");
const round100 = (n) => Math.ceil(n / 100) * 100;
// MMK price of a package, or 0 when its rate isn't set yet
const quote = (cfg, kind, p) =>
  kind === "stars" ? round100(p.qty * cfg.star) : kind === "ton" ? round100(p.qty * cfg.ton) : cfg["p" + p.months] || 0;

const PAY_INFO = "💳 KBZPay / WavePay: 09xxxxxxxxx (နာမည်)\nငွေလွှဲပြီး screenshot ပို့ပေးပါ။";

const api = (env, method, body) =>
  fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then((r) => r.json());

const send = (env, chat_id, text, extra = {}) =>
  api(env, "sendMessage", { chat_id, text, parse_mode: "HTML", ...extra });

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---------- rich (table grid) messages ----------
// Every list below is sent as a native Telegram table (same look as /hotwallet). If Telegram refuses the rich
// message, the old <pre> text version is sent instead, so nothing is ever lost.
const rpara = (t, bold) => ({ type: "paragraph", text: bold ? { type: "bold", text: String(t) } : String(t) });
const rcell = (t, h) => ({ text: String(t), align: "left", valign: "middle", ...(h ? { is_header: true } : {}) });
const rtable = (heads, rows) => ({ type: "table", is_bordered: true, is_compact: true, cells: [heads.map((h) => rcell(h, true)), ...rows.map((r) => r.map((c) => rcell(c)))] });
const rbuttons = (rows) => (rows || []).filter((r) => Array.isArray(r) && r.length).map((row) => ({ type: "buttons", align: "center", buttons: row }));
const plain = (h) => String(h).replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
async function sendRich(env, chat_id, blocks, classic, extra = {}) {
  const rows = extra.reply_markup && extra.reply_markup.inline_keyboard;
  if (!extra.reply_markup || rows) {
    try {
      const r = await api(env, "sendRichMessage", { chat_id, rich_message: { blocks: [...blocks, ...rbuttons(rows)] } });
      if (r && r.ok) return r;
      console.error("rich send failed, classic fallback", JSON.stringify(r || null).slice(0, 200));
    } catch (e) { console.error("rich send error", e); }
  }
  return send(env, chat_id, classic, extra);
}

// ---------- compact receipt (max ~28 chars wide so it never wraps on a phone) ----------
const shortAddr = (s) => (s.length > 18 ? s.slice(0, 6) + "..." + s.slice(-6) : s);
const itemName = (o) =>
  o.product === "premium" ? `Premium ${o.months}m` : o.product === "ton" ? `${o.ton} TON` : `${(o.label.match(/\d+/) || [""])[0]} Stars`;
const STATUS = { pending: "⏳ pending", sending: "📤 sending", approved: "🛠 in progress", check: "⚠️ check", done: "✅ done", rejected: "❌ rejected" };
const receiptTable = (o) => {
  const rows = [
    ["Item", itemName(o)],
    ["Price", o.price.replace("ကျပ် ", "") + " MMK"],
    ["User", o.username ? "@" + o.username : String(o.uid)],
    ["To", o.product === "premium" ? "own account" : shortAddr(o.target)],
    ["Status", STATUS[o.status] || o.status],
  ];
  return "<pre>" + rows.map(([k, v]) => k.padEnd(6) + ": " + esc(v)).join("\n") + "</pre>";
};
// Admin card: table + full target (tap-to-copy). Customer card: table only.
const adminCard = (o) =>
  `🧾 <b>Order #${o.id}</b>\n` + receiptTable(o) + (o.product === "premium" ? "" : `<code>${esc(o.target)}</code>`);
const userCard = (o, head) => `${head}\n` + receiptTable(o);

// Edit the admin's original message in place (new status, buttons removed)
const refreshCard = async (env, q, o) => {
  const photo = !!q.message.photo; // cards made before the table version are photo captions (no table possible there)
  if (!photo) {
    const r = await api(env, "editMessageText", {
      chat_id: q.message.chat.id,
      message_id: q.message.message_id,
      rich_message: { blocks: [...adminRich(o), ...rbuttons(cardRows(o))] },
    });
    if (r && (r.ok || /not modified/i.test(r.description || ""))) return r;
    console.error("rich card edit failed, classic fallback", JSON.stringify(r || null).slice(0, 200));
  }
  return api(env, photo ? "editMessageCaption" : "editMessageText", {
    chat_id: q.message.chat.id,
    message_id: q.message.message_id,
    [photo ? "caption" : "text"]: adminCard(o),
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: cardRows(o) },
  });
};

const mainMenu = {
  reply_markup: {
    inline_keyboard: [
      [{ text: "⭐ Telegram Stars", callback_data: "prod:stars" }],
      [{ text: "💎 TON", callback_data: "prod:ton" }],
      [{ text: "👑 Telegram Premium", callback_data: "prod:premium" }],
    ],
  },
};

// Bottom keyboard (ReplyKeyboard) - always visible under the chat box
// Blue keyboard buttons (Bot API 9.4 button style "primary")
const blueKb = (rows) => rows.map((r) => r.map((t) => ({ text: t, style: "primary" })));
const userKb = {
  reply_markup: {
    keyboard: blueKb([
      ["🛒 ဝယ်မယ်", "📋 စျေးနှုန်း"],
      ["📦 ကျွန်တော့် Order", "📞 Admin"],
      ["ℹ️ Features"],
    ]),
    resize_keyboard: true,
    is_persistent: true,
  },
};
const adminKb = {
  reply_markup: {
    keyboard: blueKb([
      ["📋 စျေးနှုန်း", "💰 Balance"],
      ["⚙️ Rate သတ်မှတ်", "📌 Pin Update"],
      ["ℹ️ Features", "🔗 Connect"],
    ]),
    resize_keyboard: true,
    is_persistent: true,
  },
};

// Telegram has no real table support -> monospaced <pre> block
const priceTable = (cfg) => {
  const name = (p) => (p.months ? `Premium ${p.months}m` : p.label.replace(/[^\x20-\x7E]/g, "").trim());
  const money = (kind, p) => {
    const n = quote(cfg, kind, p);
    return n ? n.toLocaleString("en-US") + " MMK" : "-";
  };
  const section = (title, kind) =>
    `<b>${title}</b>\n<pre>` + PRICES[kind].map((p) => `${name(p).padEnd(12)}${money(kind, p)}`).join("\n") + "</pre>";
  return (
    "📋 <b>စျေးနှုန်းစာရင်း</b>\n\n" +
    section("⭐ Stars", "stars") + "\n" +
    section("💎 TON", "ton") + "\n" +
    section("👑 Premium", "premium") +
    "\n" + latestLine(cfg) +
    "\n<blockquote expandable>ငွေပေးချေပြီး screenshot ပို့ရင် Admin က စစ်ဆေးပြီး ပို့ပေးပါမယ်။ ပုံမှန် 5-30 မိနစ်အတွင်း ရပါမယ်။</blockquote>"
  );
};

// ---------- pinned, self-updating messages ----------
const stamp = (ts = Date.now()) =>
  new Date(ts).toLocaleString("en-GB", { timeZone: "Asia/Yangon", hour12: false, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
// "latest time": when the admin last changed a rate
const latestLine = (cfg) => `🕒 Rate update: ${cfg.updated ? stamp(cfg.updated) : "-"}`;

const pkgName = (p) => (p.months ? `Premium ${p.months}m` : p.label.replace(/[^\x20-\x7E]/g, "").trim());
const priceRich = (cfg) => {
  // ONE compact table (emoji in front of each row instead of a heading + header row per section)
  const icon = { stars: "⭐", ton: "💎", premium: "👑" };
  const rows = [];
  for (const kind of ["stars", "ton", "premium"]) {
    for (const p of PRICES[kind]) {
      const n = quote(cfg, kind, p);
      rows.push([`${icon[kind]} ${pkgName(p)}`, n ? n.toLocaleString("en-US") + " MMK" : "-"]);
    }
  }
  return [
    rpara("📋 စျေးနှုန်းစာရင်း", true),
    rtable(["Package", "Price"], rows),
    rpara(latestLine(cfg)),
    { type: "details", summary: "ℹ️ ငွေပေးချေပုံ", blocks: [rpara("ငွေပေးချေပြီး screenshot ပို့ရင် Admin က စစ်ဆေးပြီး ပို့ပေးပါမယ်။ ပုံမှန် 5-30 မိနစ်အတွင်း ရပါမယ်။")] },
  ];
};
const rateRows = (cfg) => {
  const v = (n) => (n ? n.toLocaleString("en-US") + " MMK" : "not set");
  return [["1 Star", v(cfg.star)], ["1 TON", v(cfg.ton)], ["Prem 3m", v(cfg.p3)], ["Prem 6m", v(cfg.p6)], ["Prem 12m", v(cfg.p12)]];
};
const rateRich = (cfg, title) => [rpara(title, true), rtable(["Item", "Rate"], rateRows(cfg)), rpara(latestLine(cfg))];
const ordersRich = (os) => (os.length ? [rtable(["#", "Item", "Status"], os.map((o) => [`#${o.id}`, o.product, STATUS[o.status] || o.status]))] : [rpara("မရှိသေးပါ")]);
const receiptRows = (o) => [
  ["Item", itemName(o)],
  ["Price", o.price.replace("ကျပ် ", "") + " MMK"],
  ["User", o.username ? "@" + o.username : String(o.uid)],
  ["To", o.product === "premium" ? "own account" : shortAddr(o.target)],
  ["Status", STATUS[o.status] || o.status],
];
const receiptRich = (o, head) => [rpara(plain(head)), rtable([`Order #${o.id}`, ""], receiptRows(o))];
// "Show On TonViewer" (TON orders only) + "Copy Address" buttons that sit INSIDE the order message
const tonviewerRow = (o) => (o.product === "ton" && o.target ? [{ text: "🔍 Show On TonViewer", url: `https://tonviewer.com/${encodeURIComponent(o.target)}` }] : null);
function cardRows(o) {
  const rows = [];
  const tv = tonviewerRow(o);
  if (tv) rows.push(tv);
  if (o.product !== "premium" && o.target) rows.push([{ text: "📋 Copy Address", copy_text: { text: String(o.target) } }]);
  return rows;
}
// Admin order details as a table grid (full wallet address, order time, status)
const adminRich = (o) => {
  const placed = parseInt(o.id, 36);
  const rows = [
    ["Item", itemName(o)],
    ["Price", o.price.replace("ကျပ် ", "") + " MMK"],
    ["User", o.username ? "@" + o.username : String(o.uid)],
    ["Wallet", o.product === "premium" ? "own account" : String(o.target)],
    ...(Number.isFinite(placed) && placed > 1e12 ? [["Placed", stamp(placed)]] : []),
    ["Status", STATUS[o.status] || o.status],
  ];
  return [rpara(`🧾 Order #${o.id}`, true), rtable(["Field", "Details"], rows)];
};
const sendCard = (env, chat, o, head) => {
  const tv = tonviewerRow(o);
  return sendRich(env, chat, receiptRich(o, head), userCard(o, head), tv ? { reply_markup: { inline_keyboard: [tv] } } : {});
};

const rateTable = (cfg) => {
  const v = (n) => (n ? n.toLocaleString("en-US") + " MMK" : "not set");
  const rows = [["1 Star", v(cfg.star)], ["1 TON", v(cfg.ton)], ["Prem 3m", v(cfg.p3)], ["Prem 6m", v(cfg.p6)], ["Prem 12m", v(cfg.p12)]];
  return "<pre>" + rows.map(([k, x]) => k.padEnd(9) + x).join("\n") + "</pre>";
};

// Admin pin: Star balance + hot wallet balance + current MMK rates
async function adminDash(env, cfg) {
  const b = await api(env, "getMyStarBalance", {});
  const stars = b.ok ? `${b.result.amount} ⭐` : "-";
  let ton = "-";
  if (env.TON_MNEMONIC) {
    try {
      const { contract } = await getWallet(env);
      ton = fromNano(await contract.getBalance()).replace(/(\.\d{3})\d+$/, "$1") + " TON"; // 3 decimals, never rounded up
    } catch {}
  }
  const text = `📌 <b>Balance & Rate</b>\n<pre>Bot Stars  : ${stars}\nHot wallet : ${ton}</pre>\n⚙️ <b>MMK Rate</b>\n${rateTable(cfg)}\n${latestLine(cfg)}\n🔄 Checked ${stamp()}`;
  const blocks = [
    rpara("📌 Balance & Rate", true),
    rtable(["Item", "Value"], [["Bot Stars", stars], ["Hot wallet", ton]]),
    rpara("⚙️ MMK Rate", true),
    rtable(["Item", "Rate"], rateRows(cfg)),
    rpara(latestLine(cfg)),
    rpara("🔄 Checked " + stamp()),
  ];
  return { text, blocks };
}
// Customer pin (channel): price list only
const customerDash = (cfg) => ({ text: priceTable(cfg), blocks: priceRich(cfg) });

// Edit the pinned message in place; if it was deleted, send + pin a new one
async function upsertPin(env, key, chat_id, p) {
  const text = typeof p === "string" ? p : p.text;
  const blocks = typeof p === "string" ? null : p.blocks;
  const saved = await env.DB.get(`pin:${key}`, "json");
  if (saved) {
    const r = blocks
      ? await api(env, "editMessageText", { chat_id, message_id: saved.message_id, rich_message: { blocks } })
      : await api(env, "editMessageText", { chat_id, message_id: saved.message_id, text, parse_mode: "HTML" });
    if (r.ok || /not modified/i.test(r.description || "")) return;
  }
  // first time as a table (the old pin was a plain text message) or the pin was deleted: send a new one and pin it
  let s = blocks ? await api(env, "sendRichMessage", { chat_id, rich_message: { blocks }, disable_notification: true }) : null;
  if (!s || !s.ok) s = await api(env, "sendMessage", { chat_id, text, parse_mode: "HTML", disable_notification: true });
  if (!s.ok) return;
  await api(env, "pinChatMessage", { chat_id, message_id: s.result.message_id, disable_notification: true });
  if (saved) await api(env, "deleteMessage", { chat_id, message_id: saved.message_id }); // remove the old text pin
  await env.DB.put(`pin:${key}`, JSON.stringify({ message_id: s.result.message_id }));
}
async function refreshPins(env) {
  const cfg = await getCfg(env);
  await upsertPin(env, "admin", env.ADMIN_ID, await adminDash(env, cfg));
  if (env.CHANNEL_ID) await upsertPin(env, "channel", env.CHANNEL_ID, customerDash(cfg));
}
const touchPins = (env) => refreshPins(env).catch(() => {});

// ---------- features / help ----------
const featuresText = (isAdmin) =>
  "ℹ️ <b>Bot Features</b>\n\n" +
  "🛒 <b>ဝယ်မယ်</b> - ⭐ Stars၊ 💎 TON၊ 👑 Premium ဝယ်ယူ\n" +
  "📋 <b>စျေးနှုန်း</b> - MMK စျေးစာရင်း + Rate update အချိန်\n" +
  "📦 <b>Order</b> - မိမိ order နဲ့ status ကြည့်\n" +
  "🧾 <b>Receipt</b> - Status ပြောင်းတိုင်း table receipt ရ\n" +
  "📞 <b>Admin</b> - ဆက်သွယ်ရန်\n\n" +
  "👥 <b>Group မှာ</b>: 📋 စျေးနှုန်း / 📈 Rate ကြည့်လို့ရပါတယ်။ ဝယ်ချင်ရင် ဒီ bot ထဲမှာ 🛒 ဝယ်မယ် နှိပ်ပါ။" +
  (isAdmin
    ? "\n\n🔐 <b>Admin</b>\n" +
      "💰 Balance (Stars + TON) · /pending\n" +
      "⚙️ Rate သတ်မှတ် (<code>/setrate star 112</code>) - စျေးအားလုံး auto ပြောင်း\n" +
      "📌 Pin Update - Star/TON balance + rate pin (၁၀ မိနစ်တစ်ခါ auto)\n" +
      "🔗 Connect - Group ID ထည့်ပြီး group ချိတ်၊ panel ပြန်တင်၊ ဖြုတ်\n" +
      "💎 TON ဝယ်/ပို့: <code>5 UQ...wallet</code> (amount + wallet address) → Hot wallet ကနေ ပို့ပြီး order status ပြ\n" +
      "🔐 Group ခွင့်ပြု: group ထဲမှာ <code>/allowgroup</code> (သို့) ဒီမှာ <code>/allowgroup &lt;id&gt;</code> · <code>/removegroup</code> · <code>/groups</code>\n" +
      "🔐 Group ထဲမှာ Admin ပဲ: <code>/shop</code> (quote ခလုတ်) · <code>/ton 5 UQ..</code> · <code>5 UQ..</code> (TON တန်းပို့) · member message ကို Reply လုပ်ရင် သူ့အတွက် quote\n" +
      "✅ Approve → Premium auto gift၊ TON auto send၊ Stars manual\n" +
      "💎 TON တန်းပို့: <code>5 UQ...address</code> (ပမာဏ + address ပို့ရုံ)\n" +
      "<code>/hotwallet</code> · <code>/balance</code> · <code>/setup</code> (command menu)"
    : "");

// ---------- group support: quotes ----------
const MIN_TON = 0.5, MAX_TON = 1000, MIN_STARS = 50, MAX_STARS = 10000;

async function botName(env) {
  let n = await env.DB.get("botname");
  if (!n) {
    const r = await api(env, "getMe", {});
    n = r.ok ? r.result.username : "";
    if (n) await env.DB.put("botname", n);
  }
  return n;
}

async function groupQuote(env, m, me, cfg, spec) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  await env.DB.put(`q:${id}`, JSON.stringify({ ...spec, uid: m.from.id }), { expirationTtl: 3600 });
  const rows = [
    ["Item", spec.item],
    ["Price", spec.price.toLocaleString("en-US") + " MMK"],
    ...(spec.rate ? [["Rate", spec.rate]] : []),
    ["For", spec.product === "premium" ? "own account" : shortAddr(spec.target)],
    ["Updated", cfg.updated ? stamp(cfg.updated) : "-"],
  ];
  const table = "<pre>" + rows.map(([k, v]) => k.padEnd(8) + ": " + esc(v)).join("\n") + "</pre>";
  const full = spec.product === "premium" ? "" : `<code>${esc(spec.target)}</code>\n`;
  return send(env, m.chat.id, `🧮 <b>Quote</b> - ${esc(m.from.first_name || "")}\n${table}${full}⏳ Quote သက်တမ်း ၁ နာရီ`, {
    reply_parameters: { message_id: m.message_id },
    reply_markup: { inline_keyboard: [[{ text: "💳 Order လုပ်မယ်", url: `https://t.me/${me}?start=q_${id}` }]] },
  });
}

// ---------- group panel (buttons) ----------
const mention = (u) => `<a href="tg://user?id=${u.id}">${esc(u.first_name || "User")}</a>`;
const isNum = (a) => /^\d+([.,]\d{1,2})?$/.test(a || "");
const money = (n) => n.toLocaleString("en-US");

// The pinned group panel is PUBLIC: price viewing only. Quotes / TON sending are Admin-only (/shop buttons or commands).
const panelKb = {
  inline_keyboard: [[{ text: "📋 စျေးနှုန်း", callback_data: "g:price" }, { text: "📈 Rate", callback_data: "g:rate" }]],
};
const shopKb = {
  inline_keyboard: [[{ text: "⭐ Stars", callback_data: "g:stars" }, { text: "💎 TON", callback_data: "g:ton" }, { text: "👑 Premium", callback_data: "g:prem" }]],
};
async function postPanel(env, chat) {
  const r = await send(env, chat, "📋 <b>Stars · TON · Premium</b>\nစျေးနှုန်းကြည့်ရန် ခလုတ်နှိပ်ပါ 👇", { reply_markup: panelKb });
  if (r.ok) await api(env, "pinChatMessage", { chat_id: chat, message_id: r.result.message_id, disable_notification: true });
  return r;
}
const postShop = (env, chat) => send(env, chat, "🔐 <b>Admin</b> - quote ထုတ်ရန်:", { reply_markup: shopKb });

// ---- Allowed groups: the bot only works in a group whose ID the Admin has allowed ----
// Add:  /allowgroup  (typed by the Admin inside the group)  or  /allowgroup <id>  (in the bot's private chat)
// Remove: /removegroup  or  /removegroup <id>.  List: /groups.  Optional secret ALLOWED_GROUP_IDS="-100123,-100456" also works.
async function allowedGroups(env) {
  const g = (await env.DB.get("allowedgroups", "json")) || {};
  String(env.ALLOWED_GROUP_IDS || "").split(/[\s,]+/).filter(Boolean).forEach((id) => { if (!g[id]) g[id] = "(ALLOWED_GROUP_IDS)"; });
  return g;
}
const groupAllowed = async (env, id) => !!(await allowedGroups(env))[String(id)];
async function allowGroup(env, id, title) {
  const g = (await env.DB.get("allowedgroups", "json")) || {};
  g[String(id)] = title || String(id);
  await env.DB.put("allowedgroups", JSON.stringify(g));
}
async function blockGroup(env, id) {
  const g = (await env.DB.get("allowedgroups", "json")) || {};
  const had = !!g[String(id)];
  delete g[String(id)];
  await env.DB.put("allowedgroups", JSON.stringify(g));
  return had;
}
const answerCb = (env, q, text, alert) => api(env, "answerCallbackQuery", { callback_query_id: q.id, ...(text ? { text, show_alert: !!alert } : {}) });
// Bot added to a group that is not allowed: stay silent there, ask the Admin in private.
const tellAdminNewGroup = (env, chat) =>
  send(env, env.ADMIN_ID, `👥 Bot ကို group ထဲ ထည့်ထားပါတယ်\n<b>${esc(chat.title || "")}</b>\n<code>${chat.id}</code>\nခွင့်မပြုမချင်း group ထဲမှာ ဘာမှမလုပ်ပါဘူး။`, {
    reply_markup: { inline_keyboard: [[{ text: "✅ ဒီ group ကို ခွင့်ပြုမယ်", callback_data: `gallow:${chat.id}` }]] },
  });

// ---- quote builders (used by buttons, replies and commands) ----
async function quoteTon(env, m, me, cfg, num, addr) {
  const chat = m.chat.id;
  if (!isNum(num) || !addr) return send(env, chat, "ပုံစံ: <code>5 UQ...wallet</code> (amount နဲ့ wallet address)");
  const amount = Number(num.replace(",", "."));
  if (amount < MIN_TON || amount > MAX_TON) return send(env, chat, `TON ${MIN_TON} ကနေ ${MAX_TON} ကြားပဲ ရပါတယ်။`);
  try {
    Address.parse(addr);
  } catch {
    return send(env, chat, "❌ Wallet address မှားနေပါတယ်။");
  }
  const n = quote(cfg, "ton", { qty: amount });
  if (!n) return send(env, chat, "⚠️ TON စျေးကို မသတ်မှတ်ရသေးပါ။");
  return groupQuote(env, m, me, cfg, {
    product: "ton", label: `💎 ${amount} TON`, item: `${amount} TON`, qty: amount, ton: amount, target: addr, price: n,
    rate: `${money(cfg.ton)}/TON`,
  });
}
async function quoteStars(env, m, me, cfg, num, user) {
  const chat = m.chat.id;
  user = user || (m.from.username ? "@" + m.from.username : "");
  if (!/^\d+$/.test(num || "") || !/^@?[A-Za-z0-9_]{4,32}$/.test(user)) return send(env, chat, "ပုံစံ: <code>100 @username</code>");
  user = "@" + user.replace(/^@/, "");
  const qty = Number(num);
  if (qty < MIN_STARS || qty > MAX_STARS) return send(env, chat, `Stars ${MIN_STARS} ကနေ ${MAX_STARS} ကြားပဲ ရပါတယ်။`);
  const n = quote(cfg, "stars", { qty });
  if (!n) return send(env, chat, "⚠️ Stars စျေးကို မသတ်မှတ်ရသေးပါ။");
  return groupQuote(env, m, me, cfg, {
    product: "stars", label: `⭐ ${qty} Stars`, item: `${qty} Stars`, qty, target: user, price: n,
    rate: `${money(cfg.star)}/Star`,
  });
}
async function quotePremium(env, m, me, cfg, months) {
  const p = PRICES.premium.find((x) => x.months === Number(months));
  if (!p) return send(env, m.chat.id, "Premium က 3 / 6 / 12 လ ပဲ ရပါတယ်။");
  const n = quote(cfg, "premium", p);
  if (!n) return send(env, m.chat.id, "⚠️ Premium စျေးကို မသတ်မှတ်ရသေးပါ။");
  return groupQuote(env, m, me, cfg, {
    product: "premium", label: p.label, item: `Premium ${p.months}m`, months: p.months, stars: p.stars, target: String(m.from.id), price: n,
  });
}

// ForceReply prompt: only the person who tapped is asked (selective), and replies reach the bot even with privacy mode on
async function askReply(env, q, pending, text, placeholder) {
  await env.DB.put(`gp:${q.message.chat.id}:${q.from.id}`, JSON.stringify(pending), { expirationTtl: 600 });
  return send(env, q.message.chat.id, `${mention(q.from)} ${text}`, {
    reply_markup: { force_reply: true, selective: true, input_field_placeholder: placeholder },
  });
}

// Button taps in a group
async function onGroupCb(env, q, a, b) {
  const chat = q.message.chat.id;
  if (!(await groupAllowed(env, chat))) return answerCb(env, q, "⛔ ဒီ group ကို Admin ခွင့်မပြုထားပါ", true);
  if (String(q.from.id) !== String(env.ADMIN_ID) && a !== "price" && a !== "rate") return answerCb(env, q, "🔐 Admin ပဲ သုံးလို့ရပါတယ်", true);
  await answerCb(env, q);
  const me = await botName(env);
  const cfg = await getCfg(env);
  const pm = { chat: q.message.chat, from: q.from, message_id: q.message.message_id };
  const rows3 = (btns) => {
    const out = [];
    for (let i = 0; i < btns.length; i += 3) out.push(btns.slice(i, i + 3));
    return out;
  };

  if (a === "price") return sendRich(env, chat, priceRich(cfg), priceTable(cfg));
  if (a === "rate") return sendRich(env, chat, rateRich(cfg, "📈 MMK Rate"), "📈 <b>MMK Rate</b>\n" + rateTable(cfg) + latestLine(cfg));
  if (a === "help") return send(env, chat, featuresText(false));

  if (a === "stars") {
    const btns = [50, 100, 250, 500, 1000].map((n) => {
      const p = quote(cfg, "stars", { qty: n });
      return { text: p ? `${n}⭐ ${money(p)}` : `${n}⭐`, callback_data: `g:s:${n}` };
    });
    return send(env, chat, `⭐ ${mention(q.from)} Stars ပမာဏ ရွေးပါ:`, {
      reply_markup: { inline_keyboard: [...rows3(btns), [{ text: "✍️ တခြားပမာဏ / တခြားသူအတွက်", callback_data: "g:so" }]] },
    });
  }
  if (a === "ton") {
    const btns = [1, 2, 5, 10, 20, 50].map((n) => {
      const p = quote(cfg, "ton", { qty: n });
      return { text: p ? `${n} TON ${money(p)}` : `${n} TON`, callback_data: `g:t:${n}` };
    });
    return send(env, chat, `💎 ${mention(q.from)} TON ပမာဏ ရွေးပါ:`, {
      reply_markup: { inline_keyboard: [...rows3(btns), [{ text: "✍️ တခြားပမာဏ", callback_data: "g:to" }]] },
    });
  }
  if (a === "prem") {
    const btns = PRICES.premium.map((p) => {
      const n = quote(cfg, "premium", p);
      return { text: n ? `${p.months} လ ${money(n)}` : `${p.months} လ`, callback_data: `g:p:${p.months}` };
    });
    return send(env, chat, `👑 ${mention(q.from)} Premium ရွေးပါ:`, { reply_markup: { inline_keyboard: [btns] } });
  }

  if (a === "s") {
    if (q.from.username) return quoteStars(env, pm, me, cfg, b, "@" + q.from.username);
    return askReply(env, q, { kind: "stars", qty: b }, `Stars ${esc(b)} ခု လက်ခံမယ့် @username ကို ဒီ message ကို Reply လုပ်ပို့ပါ။`, "@username");
  }
  if (a === "so") return askReply(env, q, { kind: "stars" }, "Stars ပမာဏနဲ့ @username ကို Reply လုပ်ပို့ပါ။ ဥပမာ: 100 @username", "100 @username");
  if (a === "t") return askReply(env, q, { kind: "ton", amount: b }, `<b>${esc(b)} TON</b> လက်ခံမယ့် wallet address ကို ဒီ message ကို Reply လုပ်ပို့ပါ။`, "UQ...");
  if (a === "to") return askReply(env, q, { kind: "ton" }, "TON ပမာဏနဲ့ wallet address ကို Reply လုပ်ပို့ပါ။ ဥပမာ: 5 UQ...", "5 UQ...");
  if (a === "p") return quotePremium(env, pm, me, cfg, b);
}

const DIRECT_SEND_RE = /^(?:\/sendton(?:@\w+)?\s+)?(\d+(?:[.,]\d+)?)\s+([A-Za-z0-9_\-]{48})$/;
async function onGroup(env, m) {
  const me = await botName(env);
  const isAdmin = String(m.from.id) === String(env.ADMIN_ID);
  // bot just added to a group: panel only if the group is allowed, otherwise ask the Admin (in private)
  if (m.new_chat_members && m.new_chat_members.some((u) => u.is_bot && (u.username || "").toLowerCase() === me.toLowerCase())) {
    if (await groupAllowed(env, m.chat.id)) return postPanel(env, m.chat.id);
    return tellAdminNewGroup(env, m.chat);
  }
  const text = (m.text || "").trim();
  if (!text) return;
  const chat = m.chat.id;
  const isCmd = text.startsWith("/");
  const rt = m.reply_to_message;
  const replyToBot = !!(rt && rt.from && rt.from.is_bot && (rt.from.username || "").toLowerCase() === me.toLowerCase());
  const direct = isAdmin && !isCmd ? text.match(DIRECT_SEND_RE) : null;
  // Nothing here is for the bot: no KV read, no reply (a busy group costs nothing)
  if (!isCmd && !(isAdmin && (replyToBot || direct))) return;

  const [head, ...args] = text.split(/\s+/);
  const [cmd, tag] = isCmd ? head.slice(1).toLowerCase().split("@") : [""];
  if (tag && tag !== me.toLowerCase()) return; // meant for another bot

  // ---- group management: Admin only, works even before the group is allowed ----
  if (isAdmin && (cmd === "allowgroup" || cmd === "addgroup")) {
    await allowGroup(env, chat, m.chat.title);
    await send(env, chat, `✅ ဒီ group ကို ခွင့်ပြုပြီးပါပြီ။\n<code>${chat}</code>`);
    return postPanel(env, chat);
  }
  if (isAdmin && (cmd === "removegroup" || cmd === "blockgroup")) {
    await blockGroup(env, chat);
    return send(env, chat, "⛔ ဒီ group ကို ခွင့်ပြုချက် ပြန်ရုပ်ပါပြီ။ ဒီကနေ bot ဘာမှမလုပ်တော့ပါ။");
  }
  if (isAdmin && cmd === "groupid") return send(env, chat, `Group ID: <code>${chat}</code>`);

  // ---- every other action needs an allowed group ----
  if (!(await groupAllowed(env, chat))) return;
  const cfg = await getCfg(env);

  // everyone: PRICE VIEW only
  if (cmd === "price" || cmd === "prices") return sendRich(env, chat, priceRich(cfg), priceTable(cfg));
  if (cmd === "rate") return sendRich(env, chat, rateRich(cfg, "📈 MMK Rate"), "📈 <b>MMK Rate</b>\n" + rateTable(cfg) + latestLine(cfg));
  if (!isAdmin) return; // members get nothing else

  // ---- Admin only below ----
  // reply to one of our ForceReply prompts (button flow)
  if (replyToBot && !isCmd) {
    const key = `gp:${chat}:${m.from.id}`;
    const p = await env.DB.get(key, "json");
    if (p) {
      await env.DB.delete(key);
      const parts = text.split(/\s+/);
      if (p.kind === "ton") {
        if (p.amount) return quoteTon(env, m, me, cfg, String(p.amount), parts[0]);
        const num = parts.find(isNum);
        return quoteTon(env, m, me, cfg, num, parts.find((x) => x !== num));
      }
      if (p.kind === "stars") {
        if (p.qty) return quoteStars(env, m, me, cfg, String(p.qty), parts[0]);
        const num = parts.find((x) => /^\d+$/.test(x));
        return quoteStars(env, m, me, cfg, num, parts.find((x) => x !== num));
      }
      return;
    }
  }
  // "5 UQ...wallet"  or  "/sendton 5 UQ...wallet"  -> hot wallet sends TON right away
  const dm = direct || (isCmd && cmd === "sendton" ? text.match(DIRECT_SEND_RE) : null);
  if (dm) return adminSendTon(env, chat, m.message_id, dm[1], dm[2]);
  if (isCmd && cmd === "sendton") return send(env, chat, "ပုံစံ: <code>/sendton 5 UQ...wallet</code>");

  if (cmd === "start" || cmd === "panel" || cmd === "help") return postPanel(env, chat);
  if (cmd === "shop") return postShop(env, chat);
  // quotes: reply to a member's message and the quote is made FOR that member (so only they can order from it)
  const target = rt && rt.from && !rt.from.is_bot ? { ...m, from: rt.from } : m;
  if (cmd === "ton") {
    const num = args.find(isNum);
    return quoteTon(env, target, me, cfg, num, args.find((x) => x !== num));
  }
  if (cmd === "stars") {
    const num = args.find((x) => /^\d+$/.test(x));
    return quoteStars(env, target, me, cfg, num, args.find((x) => x !== num));
  }
  if (cmd === "premium") return quotePremium(env, target, me, cfg, args[0]);
}

// /start q_<id> from a group quote's "Order" button
async function startFromQuote(env, chat, uid, id, kb) {
  const s = await env.DB.get(`q:${id}`, "json");
  if (!s) return send(env, chat, "⏳ Quote သက်တမ်းကုန်သွားပါပြီ။ Group မှာ ပြန်တောင်းပါ။", kb);
  if (s.uid !== uid) return send(env, chat, "⚠️ ဒီ quote က တခြားသူ့အတွက်ပါ။ ကိုယ်တိုင် group မှာ ပြန်တောင်းပါ။", kb);
  const n = quote(await getCfg(env), s.product, s);
  if (!n) return send(env, chat, "⚠️ ဒီ package ရဲ့ စျေးကို မသတ်မှတ်ရသေးပါ။", kb);
  const st = {
    step: "pay", product: s.product, label: s.label, target: s.target, price: fmt(n),
    ...(s.product === "ton" ? { ton: s.ton } : {}),
    ...(s.product === "premium" ? { months: s.months, stars: s.stars } : {}),
  };
  await setState(env, uid, st);
  const changed = n !== s.price ? "\n⚠️ Rate ပြောင်းသွားလို့ စျေးအသစ်နဲ့ပါ။" : "";
  const to = s.product === "premium" ? "(သင့် account ကိုပဲ ပေးပါမယ်)" : `<code>${esc(s.target)}</code>`;
  return send(env, chat, `${esc(s.label)}\nစျေးနှုန်း: ${st.price}${changed}\n${to}\n\n${PAY_INFO}`, kb);
}

async function saveRate(env, chat, key, raw) {
  const n = Number(String(raw || "").replace(/,/g, ""));
  if (!RATE_KEYS[key] || !Number.isFinite(n) || n <= 0)
    return send(env, chat, "❌ ဂဏန်းမှန်မှန် ပို့ပါ။ ဥပမာ: 120 (သို့) /setrate star 120");
  const cfg = await getCfg(env);
  cfg[key] = Math.round(n);
  cfg.updated = Date.now();
  await env.DB.put("cfg", JSON.stringify(cfg));
  await send(env, chat, `✅ ${RATE_KEYS[key].label} = <b>${cfg[key].toLocaleString("en-US")} MMK</b>\nစျေးအားလုံး အလိုအလျောက် ပြောင်းသွားပါပြီ။`);
  return touchPins(env);
}

async function listOrders(env, filter) {
  const { keys } = await env.DB.list({ prefix: "ord:", limit: 1000 });
  const all = await Promise.all(keys.map((k) => env.DB.get(k.name, "json")));
  return all.filter((o) => o && filter(o)).slice(-10);
}
const ordersTable = (os) =>
  os.length
    ? "<pre>" + os.map((o) => `#${o.id} ${o.product.padEnd(7)} ${o.status}`).join("\n") + "</pre>"
    : "မရှိသေးပါ";

const getState = async (env, uid) => (await env.DB.get(`st:${uid}`, "json")) || {};
const setState = (env, uid, s) => env.DB.put(`st:${uid}`, JSON.stringify(s), { expirationTtl: 3600 });

export default {
  // cron (every 10 min): keeps the pinned Star balance / rates fresh
  async scheduled(event, env, ctx) {
    ctx.waitUntil(refreshPins(env));
  },
  async fetch(request, env) {
    if (request.method !== "POST") return new Response("ok");
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET)
      return new Response("forbidden", { status: 403 });
    const update = await request.json();
    try {
      if (update.callback_query) await onCallback(env, update.callback_query);
      else if (update.message) await onMessage(env, update.message);
    } catch (e) {
      console.log("error", e && e.message);
    }
    return new Response("ok");
  },
};

// Hot wallet sends `amount` TON to `addr` (amount + wallet address is all that is needed). Admin only - callers check that.
async function adminSendTon(env, chat, msgId, amountRaw, addr) {
  const amount = Number(String(amountRaw).replace(",", "."));
  if (!(amount > 0) || amount > MAX_TON) return send(env, chat, `❌ ပမာဏ မှားနေပါတယ် (0 ထက်ကြီး၊ ${MAX_TON} အောက်)`);
  try { Address.parse(addr); } catch { return send(env, chat, "❌ Wallet address မမှန်ပါ။ ပြန်စစ်ပါ။"); }
  // duplicate-update guard (Telegram may redeliver while we wait for the chain)
  const dupKey = `asend:${chat}:${msgId}`;
  if (await env.DB.get(dupKey)) return;
  await env.DB.put(dupKey, "1", { expirationTtl: 3600 });

  const id = Date.now().toString(36);
  const order = { id, uid: env.ADMIN_ID, username: "", product: "ton", label: `💎 ${amount} TON`, ton: amount, qty: amount, target: addr, price: "ကျပ် -", status: "sending", admin: true };
  await env.DB.put(`ord:${id}`, JSON.stringify(order));
  const tv = [{ text: "🔍 Show On TonViewer", url: `https://tonviewer.com/${encodeURIComponent(addr)}` }];
  const card = (note) => {
    const rows = [["Item", `${amount} TON`], ["To", addr], ["Status", STATUS[order.status] || order.status], ["Time", stamp()], ...(note ? [["Note", note]] : [])];
    return {
      blocks: [rpara(`🧾 TON Order #${id}`, true), rtable(["Field", "Details"], rows)],
      html: `🧾 <b>TON Order #${id}</b>\n<pre>` + rows.map(([k, v]) => k.padEnd(7) + ": " + esc(v)).join("\n") + "</pre>",
    };
  };
  const first = card();
  const sent = await sendRich(env, chat, first.blocks, first.html, { reply_markup: { inline_keyboard: [tv] } });
  const mid = sent && sent.ok && sent.result ? sent.result.message_id : 0;
  // show the new status on the SAME card (falls back to a new message if Telegram refuses the edit)
  const show = async (note) => {
    const c = card(note);
    if (mid) {
      const r = await api(env, "editMessageText", { chat_id: chat, message_id: mid, rich_message: { blocks: [...c.blocks, ...rbuttons([tv])] } });
      if (r && (r.ok || /not modified/i.test(r.description || ""))) return;
    }
    await sendRich(env, chat, c.blocks, c.html, { reply_markup: { inline_keyboard: [tv] } });
  };
  try {
    await sendTon(env, addr, amount, `Order ${id}`);
  } catch (e) {
    order.status = e.safe ? "rejected" : "check";
    await env.DB.put(`ord:${id}`, JSON.stringify(order));
    return show(e.safe
      ? `${e.message} - ဘာမှမပို့ရသေးပါ၊ ပြန်ပို့လို့ရပါတယ်။`
      : `${e.message} - ပို့မပို့ မသေချာပါ။ TonViewer မှာ အရင်စစ်ပါ၊ ပြန်မပို့ပါနဲ့။`);
  }
  order.status = "done";
  await env.DB.put(`ord:${id}`, JSON.stringify(order));
  await touchPins(env);
  return show();
}

// 🔗 Connect: asks for a group ID, connects it, posts the (price-only) panel there. Connected groups are listed here,
// each with "📌 re-post panel" and "❌ disconnect".
async function connectMenu(env, chat, uid) {
  await setState(env, uid, { step: "connect" });
  const g = await allowedGroups(env);
  const list = Object.entries(g);
  const blocks = [
    rpara("🔗 Connect", true),
    ...(list.length ? [rtable(["Group", "ID"], list.map(([id, t]) => [String(t).slice(0, 30), id]))] : [rpara("Connect လုပ်ထားတဲ့ group မရှိသေးပါ")]),
    rpara("Connect လုပ်မယ့် Group ID ကို ပို့ပါ (ဥပမာ -1001234567890)"),
    rpara("Group ID သိဖို့: Bot ကို group ထဲထည့်ပြီး group ထဲမှာ /groupid ရိုက်ပါ။"),
  ];
  const kb = list.slice(0, 10).map(([id, t]) => [{ text: `📌 ${String(t).slice(0, 20)}`, callback_data: `gpost:${id}` }, { text: "❌ Disconnect", callback_data: `gdisc:${id}` }]);
  const classic = "🔗 <b>Connect</b>\n" + (list.length ? "<pre>" + list.map(([id, t]) => `${esc(String(t).slice(0, 30))}\n  ${id}`).join("\n") + "</pre>\n" : "Connect လုပ်ထားတဲ့ group မရှိသေးပါ\n") +
    "Connect လုပ်မယ့် Group ID ကို ပို့ပါ (ဥပမာ <code>-1001234567890</code>)\nGroup ID သိဖို့: group ထဲမှာ /groupid ရိုက်ပါ။";
  return sendRich(env, chat, blocks, classic, kb.length ? { reply_markup: { inline_keyboard: kb } } : {});
}
async function connectGroup(env, chat, uid, gid) {
  const r = await api(env, "getChat", { chat_id: gid });
  if (!r.ok || r.result.type === "private") return send(env, chat, `❌ Connect မရပါ - Group ID မမှန်ပါ (သို့) Bot က အဲ့ group ထဲမှာ မရှိသေးပါ။\nBot ကို group ထဲ အရင်ထည့်ပြီး ID ပြန်ပို့ပါ။\n${esc((r && r.description) || "")}`);
  await allowGroup(env, r.result.id, r.result.title);
  await setState(env, uid, {});
  const pr = await postPanel(env, r.result.id);
  const rows = [["Group", r.result.title || "-"], ["ID", String(r.result.id)], ["Panel", pr.ok ? "📌 pinned ✅" : "⚠️ မတင်နိုင်ပါ - Bot ကို group admin လုပ်ပါ"], ["Status", "✅ Successfully Connected"]];
  return sendRich(env, chat, [rpara("🔗 Connect", true), rtable(["Field", "Details"], rows)],
    "🔗 <b>Connect</b>\n<pre>" + rows.map(([k, v]) => k.padEnd(7) + ": " + esc(v)).join("\n") + "</pre>");
}

async function onMessage(env, m) {
  if (m.chat.type !== "private") return m.from && !m.from.is_bot ? onGroup(env, m) : undefined;
  const uid = m.from.id;
  const chat = m.chat.id;
  const text = m.text || "";

  const isAdmin = String(uid) === String(env.ADMIN_ID);

  if (text === "/start" || text.startsWith("/start ")) {
    await setState(env, uid, {});
    const kb = isAdmin ? adminKb : userKb;
    const payload = text.slice(7).trim();
    if (payload.startsWith("q_")) return startFromQuote(env, chat, uid, payload.slice(2), kb);
    return send(env, chat, "မင်္ဂလာပါ! 👋\n⭐ Stars၊ 💎 TON၊ 👑 Premium ဝယ်ယူနိုင်ပါတယ်။\nအသုံးပြုနည်းကို ℹ️ Features မှာ ကြည့်ပါ။", kb);
  }
  if (text === "ℹ️ Features" || text === "/help") return send(env, chat, featuresText(isAdmin));
  if (isAdmin && text === "/setup") {
    const r = await api(env, "setMyCommands", {
      commands: [
        { command: "start", description: "Bot စတင်ရန်" },
        { command: "price", description: "စျေးနှုန်းစာရင်း" },
        { command: "rate", description: "MMK rate နဲ့ update အချိန်" },
        { command: "ton", description: "TON quote: /ton 5 wallet" },
        { command: "stars", description: "Stars quote: /stars 100 @user" },
        { command: "premium", description: "Premium quote: /premium 3" },
        { command: "help", description: "Features ကြည့်ရန်" },
      ],
    });
    return send(env, chat, r.ok ? "✅ Command menu သတ်မှတ်ပြီးပါပြီ။" : `⚠️ ${esc(r.description)}`);
  }
  if (text === "🛒 ဝယ်မယ်") return send(env, chat, "ဘာဝယ်ချင်ပါသလဲ?", mainMenu);
  if (text === "📋 စျေးနှုန်း") { const c = await getCfg(env); return sendRich(env, chat, priceRich(c), priceTable(c)); }
  if (text === "📞 Admin") return send(env, chat, "Admin ကို ဆက်သွယ်ရန်: @your_admin_username");
  if (text === "📦 ကျွန်တော့် Order") {
    const os = await listOrders(env, (o) => o.uid === uid);
    return sendRich(env, chat, [rpara("📦 သင့် Order များ", true), ...ordersRich(os)], "📦 <b>သင့် Order များ</b>\n" + ordersTable(os));
  }
  if (isAdmin && (text === "/balance" || text === "💰 Balance" || text === "💰 Star Balance")) {
    const r = await api(env, "getMyStarBalance", {});
    const stars = r.ok ? `${r.result.amount} ⭐` : "-";
    let ton = "-", addr = "";
    if (env.TON_MNEMONIC) {
      try {
        const w = await getWallet(env);
        addr = w.wallet.address.toString({ bounceable: false });
        ton = fromNano(await w.contract.getBalance()).replace(/(\.\d{3})\d+$/, "$1") + " TON"; // 3 decimals, never rounded up
      } catch {}
    }
    const rows = [["⭐ Bot Stars", stars], ["💎 Hot wallet", ton]];
    return sendRich(env, chat,
      [rpara("💰 Balance", true), rtable(["Wallet", "Balance"], rows), ...(r.ok ? [] : [rpara(`⚠️ Stars: ${r.description || "error"}`)])],
      "💰 <b>Balance</b>\n<pre>" + rows.map(([k, v]) => k.padEnd(14) + esc(v)).join("\n") + "</pre>",
      addr ? { reply_markup: { inline_keyboard: [[{ text: "🔍 Show On TonViewer", url: `https://tonviewer.com/${encodeURIComponent(addr)}` }]] } } : {});
  }
  if (isAdmin && (text === "/groups" || text.startsWith("/allowgroup") || text.startsWith("/removegroup"))) {
    const [c, gid] = text.trim().split(/\s+/);
    if (c === "/allowgroup" && gid) {
      const r = await api(env, "getChat", { chat_id: gid });
      if (!r.ok) return send(env, chat, `❌ Group ID မမှန်ပါ (သို့) Bot က အဲ့ group ထဲမှာ မရှိသေးပါ။\n${esc(r.description || "")}`);
      await allowGroup(env, r.result.id, r.result.title);
      const pr = await postPanel(env, r.result.id);
      return send(env, chat, `✅ ခွင့်ပြုပြီးပါပြီ: <b>${esc(r.result.title || "")}</b>\n<code>${r.result.id}</code>${pr.ok ? "" : "\n⚠️ Panel မတင်နိုင်ပါ - Bot ကို admin လုပ်ပေးပါ"}`);
    }
    if (c === "/removegroup" && gid) {
      const had = await blockGroup(env, gid);
      return send(env, chat, had ? `⛔ ခွင့်ပြုချက် ရုပ်ပြီးပါပြီ: <code>${esc(gid)}</code>` : "ဒီ ID က ခွင့်ပြုထားတဲ့ စာရင်းထဲမှာ မရှိပါ။");
    }
    const g = await allowedGroups(env);
    const rows = Object.entries(g).map(([id, title]) => [String(title).slice(0, 30), id]);
    return sendRich(env, chat,
      [rpara("👥 ခွင့်ပြုထားတဲ့ Group များ", true), ...(rows.length ? [rtable(["Group", "ID"], rows)] : [rpara("မရှိသေးပါ")]), rpara("ထည့်: /allowgroup <id> · ဖြုတ်: /removegroup <id>")],
      "👥 <b>ခွင့်ပြုထားတဲ့ Group များ</b>\n" + (rows.length ? "<pre>" + rows.map(([t, id]) => `${esc(t)}\n  ${id}`).join("\n") + "</pre>" : "မရှိသေးပါ") + "\nထည့်: /allowgroup &lt;id&gt; · ဖြုတ်: /removegroup &lt;id&gt;");
  }
  if (isAdmin && (text === "🔗 Connect" || text === "👥 Group Panel")) return connectMenu(env, chat, uid);
  if (isAdmin && text === "📌 Pin Update") {
    await refreshPins(env);
    return send(env, chat, "✅ Pin message update ပြီးပါပြီ။ (Chat အပေါ်ဆုံးမှာ ကြည့်ပါ)");
  }
  if (isAdmin && text === "⚙️ Rate သတ်မှတ်") {
    const cfg = await getCfg(env);
    const rows = Object.entries(RATE_KEYS).map(([k, v]) => [{ text: v.label, callback_data: `rate:${k}` }]);
    return sendRich(env, chat, [...rateRich(cfg, "⚙️ MMK Rate"), rpara("ပြောင်းချင်တာ ရွေးပါ:")], "⚙️ <b>MMK Rate</b>\n" + rateTable(cfg) + "ပြောင်းချင်တာ ရွေးပါ:", { reply_markup: { inline_keyboard: rows } });
  }
  if (isAdmin && text.startsWith("/setrate")) {
    const [, k, v] = text.trim().split(/\s+/);
    return saveRate(env, chat, k, v);
  }
  if (isAdmin && text === "/hotwallet") {
    try {
      const list = await walletReport(env);
      const act = list.find((w) => w.active) || list[0];
      if (act.error) throw new Error(act.error);
      const addr = act.addr, balStr = act.bal;
      const name = (w) => (w.ver === "v5" ? "W5" : "V4R2") + (w.active ? " ✅ bot uses this" : "");
      // Native Telegram table (Bot API 10.1 rich message)
      let html = "<h3>🔥 Hot Wallet</h3>" +
        '<table bordered compact>' +
        `<tr><td>Wallet</td><td>${esc(name(act))}</td></tr>` +
        `<tr><td rowspan="3" valign="middle">Address</td><td><code>${esc(addr.slice(0, 16))}</code></td></tr>` +
        `<tr><td><code>${esc(addr.slice(16, 32))}</code></td></tr>` +
        `<tr><td><code>${esc(addr.slice(32))}</code></td></tr>` +
        `<tr><td>Balance</td><td><b>${esc(balStr)}</b> TON</td></tr></table>`;
      const other = list.find((w) => !w.active);
      let warn = "";
      if (other && !other.error) {
        html += `<p><b>${esc(name(other))}</b> (same 24 words, different address)</p>` +
          '<table bordered compact>' +
          `<tr><td rowspan="3" valign="middle">Address</td><td><code>${esc(other.addr.slice(0, 16))}</code></td></tr>` +
          `<tr><td><code>${esc(other.addr.slice(16, 32))}</code></td></tr>` +
          `<tr><td><code>${esc(other.addr.slice(32))}</code></td></tr>` +
          `<tr><td>Balance</td><td><b>${esc(other.bal)}</b> TON</td></tr></table>`;
        if (Number(other.bal) > Number(balStr)) {
          warn = `⚠️ ${other.ver === "v4" ? "V4R2" : "W5"} wallet မှာ ${other.bal} TON ရှိနေပါတယ် (Bot သုံးနေတဲ့ wallet မှာ ${balStr} TON ပဲရှိ)။ ဒီ address ကို ဖြည့်ထားတာဆိုရင် Worker secret TON_WALLET_VERSION=${other.ver === "v4" ? "v4" : "v5"} ထည့်ပြီး deploy လုပ်ပါ။`;
          html += `<p>${esc(warn)}</p>`;
        }
      }
      html += "<p>ဒီ address ကို TON ဖြည့်ပါ</p>" +
        // buttons inside the message bubble
        `<tg-button-row align="center"><tg-button type="copy_text" style="primary" text="${esc(addr)}">📋 Copy Address</tg-button></tg-button-row>` +
        `<tg-button-row align="center"><tg-button type="copy_text" style="success" text="${esc(balStr)}">📋 Copy Balance</tg-button></tg-button-row>`;
      const kb = {
        inline_keyboard: [
          [{ text: "📋 Copy Address", copy_text: { text: addr } }],
          [{ text: "📋 Copy Balance", copy_text: { text: balStr } }],
        ],
      };
      const r = await api(env, "sendRichMessage", { chat_id: chat, rich_message: { html } });
      if (r && r.ok) return;
      // fallback: old text box if rich messages are unavailable
      const w1 = 24;
      const a1 = addr.slice(0, 24), a2 = addr.slice(24);
      const row = (x) => "│ " + x.padEnd(w1) + " │";
      const line = "─".repeat(w1 + 2);
      const table = ["┌" + line + "┐", row("🔥 HOT WALLET (TON)"), "├" + line + "┤", row("Address"), row(a1), row(a2), "├" + line + "┤", row("Balance"), row(balStr + " TON"), "└" + line + "┘"].join("\n");
      return send(env, chat, `<pre>${esc(table)}</pre>${warn ? "\n" + esc(warn) : ""}\nဒီ address ကို TON ဖြည့်ပါ`, { reply_markup: kb });
    } catch (e) {
      return send(env, chat, `⚠️ ${esc(e.message)}`);
    }
  }
  // Admin direct send: "5 UQ..." or "/sendton 5 UQ..." -> hot wallet sends TON immediately
  if (isAdmin) {
    const mm = text.trim().match(DIRECT_SEND_RE);
    if (mm) return adminSendTon(env, chat, m.message_id, mm[1], mm[2]);
  }
  if (isAdmin && (text === "🧾 Pending" || text === "/pending")) {
    const os = await listOrders(env, (o) => ["pending", "approved", "check"].includes(o.status));
    return sendRich(env, chat, [rpara("🧾 Pending Orders", true), ...ordersRich(os)], "🧾 <b>Pending Orders</b>\n" + ordersTable(os));
  }

  const st = await getState(env, uid);

  if (st.step === "connect" && isAdmin && text) {
    const gid = text.trim();
    if (!/^-?\d{5,}$/.test(gid)) return send(env, chat, "❌ Group ID က ဂဏန်းပဲ ဖြစ်ရပါမယ် (ဥပမာ -1001234567890)။ ပြန်ပို့ပါ။");
    return connectGroup(env, chat, uid, gid);
  }
  if (st.step === "setrate" && isAdmin && text) {
    await setState(env, uid, {});
    return saveRate(env, chat, st.key, text);
  }

  if (st.step === "target" && text) {
    st.target = text.trim();
    if (st.product === "ton") {
      try {
        Address.parse(st.target);
      } catch {
        return send(env, chat, "❌ Wallet address မှားနေပါတယ်။ ပြန်စစ်ပြီး ပို့ပါ။");
      }
    }
    st.step = "pay";
    await setState(env, uid, st);
    return send(env, chat, `${st.label}\nစျေးနှုန်း: ${st.price}\n\n${PAY_INFO}`);
  }

  if (st.step === "pay" && m.photo) {
    const id = Date.now().toString(36);
    const order = { id, uid, username: m.from.username || "", ...st, status: "pending" };
    await env.DB.put(`ord:${id}`, JSON.stringify(order));
    await setState(env, uid, {});
    await sendCard(env, chat, order, `✅ <b>Order #${id}</b> လက်ခံပြီးပါပြီ။ Admin စစ်ဆေးပြီး ဆောင်ရွက်ပေးပါမယ်။`);
    const fileId = m.photo[m.photo.length - 1].file_id;
    // 1) the payment screenshot  2) the order details as a table card (rich message) with the buttons inside it
    await api(env, "sendPhoto", { chat_id: env.ADMIN_ID, photo: fileId, caption: `🧾 Order #${id} · payment screenshot` });
    return sendRich(env, env.ADMIN_ID, adminRich(order), adminCard(order), {
      reply_markup: {
        inline_keyboard: [[
          { text: "✅ Approve", callback_data: `ok:${id}` },
          { text: "❌ Reject", callback_data: `no:${id}` },
        ], ...cardRows(order)],
      },
    });
  }

  return send(env, chat, "/start နှိပ်ပြီး ပြန်စပါ။");
}

async function onCallback(env, q) {
  const uid = q.from.id;
  const chat = q.message.chat.id;
  const [act, a, b] = q.data.split(":");
  if (act === "g") return onGroupCb(env, q, a, b); // answers the tap itself (it can show a popup)
  await api(env, "answerCallbackQuery", { callback_query_id: q.id });

  if (act === "prod") {
    const cfg = await getCfg(env);
    const rows = PRICES[a].map((p) => {
      const n = quote(cfg, a, p);
      return [{ text: n ? `${p.label} - ${n.toLocaleString("en-US")} MMK` : `${p.label} - မသတ်မှတ်ရသေး`, callback_data: `pkg:${a}:${p.id}` }];
    });
    return send(env, chat, "Package ရွေးပါ:", { reply_markup: { inline_keyboard: rows } });
  }

  if (act === "pkg") {
    const p = PRICES[a].find((x) => x.id === b);
    const n = quote(await getCfg(env), a, p);
    if (!n) return send(env, chat, "⚠️ ဒီ package ရဲ့ စျေးကို မသတ်မှတ်ရသေးပါ။ Admin ကို ဆက်သွယ်ပါ။");
    const st = { step: "target", product: a, ...p, price: fmt(n) }; // price is locked at order time
    if (a === "premium") {
      st.target = String(uid); // Premium is gifted to the buyer's own account
      st.step = "pay";
      await setState(env, uid, st);
      return send(env, chat, `${p.label}\nစျေးနှုန်း: ${st.price}\n(သင့် account ကိုပဲ Premium ပေးပါမယ်)\n\n${PAY_INFO}`);
    }
    await setState(env, uid, st);
    const ask = a === "stars" ? "Stars လက်ခံမယ့် @username ကို ပို့ပါ:" : "သင့် TON wallet address ကို ပို့ပါ:";
    return send(env, chat, ask);
  }

  // ---- admin actions ----
  if (String(uid) !== String(env.ADMIN_ID)) return;

  if (act === "gallow") {
    const r = await api(env, "getChat", { chat_id: a });
    await allowGroup(env, a, r.ok ? r.result.title : a);
    const pr = await postPanel(env, a);
    return send(env, chat, `✅ ခွင့်ပြုပြီးပါပြီ: <b>${esc(r.ok ? r.result.title || "" : a)}</b>${pr.ok ? "" : "\n⚠️ Panel မတင်နိုင်ပါ - Bot ကို group admin လုပ်ပေးပါ"}`);
  }
  if (act === "gdisc") {
    const had = await blockGroup(env, a);
    return send(env, chat, had ? `⛔ Disconnect လုပ်ပြီးပါပြီ: <code>${esc(a)}</code>` : "ဒီ group က Connect မလုပ်ထားပါ။");
  }
  if (act === "gpost") {
    const r = await postPanel(env, a);
    return send(env, chat, r.ok ? "✅ Group ထဲ panel တင်ပြီးပါပြီ။" : `⚠️ ${esc(r.description)}\n(Bot က group ထဲမှာ ရှိသေးလား စစ်ပါ)`);
  }

  if (act === "rate") {
    if (!RATE_KEYS[a]) return;
    await setState(env, uid, { step: "setrate", key: a });
    return send(env, chat, `${RATE_KEYS[a].ask} (MMK) ကို ဂဏန်းနဲ့ ပို့ပါ။ ဥပမာ: 120`);
  }

  const order = await env.DB.get(`ord:${b || a}`, "json");
  if (!order) return;

  if (act === "no") {
    order.status = "rejected";
    await env.DB.put(`ord:${order.id}`, JSON.stringify(order));
    await sendCard(env, order.uid, order, `❌ <b>Order #${order.id}</b> ကို ငြင်းပယ်လိုက်ပါတယ်။ Admin ကို ဆက်သွယ်ပါ။`);
    return refreshCard(env, q, order);
  }

  if (act === "ok") {
    if (order.status !== "pending")
      return send(env, chat, `Order #${order.id} ကို ကိုင်ပြီးသားပါ (${order.status})`);

    if (order.product === "ton") {
      order.status = "sending"; // lock: prevents double send
      await env.DB.put(`ord:${order.id}`, JSON.stringify(order));
      try {
        await sendTon(env, order.target, order.ton, `Order ${order.id}`);
      } catch (e) {
        // safe errors happen before anything is broadcast -> can retry; others need a manual check
        order.status = e.safe ? "pending" : "check";
        await env.DB.put(`ord:${order.id}`, JSON.stringify(order));
        return send(env, chat, e.safe
          ? `⚠️ ${esc(e.message)}\nပြင်ပြီး Approve ပြန်နှိပ်နိုင်ပါတယ်။`
          : `⚠️ TON ပို့ရာမှာ error: ${esc(e.message)}\n⚠️ ပြန်မပို့ခင် tonviewer.com မှာ hot wallet ရဲ့ transaction ကို အရင်စစ်ပါ (ထပ်ပို့မိမှာ စိုးလို့ ပိတ်ထားပါတယ်)။`);
      }
      order.status = "done";
      await env.DB.put(`ord:${order.id}`, JSON.stringify(order));
      await sendCard(env, order.uid, order, `🎉 <b>Order #${order.id}</b> ပို့ပြီးပါပြီ! (blockchain မှာ ၁ မိနစ်ခန့် ကြာနိုင်ပါတယ်)`);
      await touchPins(env);
      return refreshCard(env, q, order);
    }

    if (order.product === "premium") {
      const bal = await api(env, "getMyStarBalance", {});
      if (bal.ok && bal.result.amount < order.stars)
        return send(env, chat, `⚠️ Bot Stars မလုံလောက်ပါ (လိုအပ်: ${order.stars} ⭐၊ ရှိ: ${bal.result.amount} ⭐)\nStars ဖြည့်ပြီးမှ ပြန် Approve လုပ်ပါ။`);
      const r = await api(env, "giftPremiumSubscription", {
        user_id: order.uid,
        month_count: order.months,
        star_count: order.stars,
        text: "ဝယ်ယူအားပေးမှုအတွက် ကျေးဇူးတင်ပါတယ်!",
      });
      if (!r.ok) return send(env, chat, `⚠️ Premium gift မအောင်မြင်: ${r.description}\n(Bot မှာ Stars လုံလောက်လား စစ်ပါ)`);
      order.status = "done";
      await env.DB.put(`ord:${order.id}`, JSON.stringify(order));
      await sendCard(env, order.uid, order, `🎉 <b>Order #${order.id}</b> - Premium ${order.months} လ ပို့ပြီးပါပြီ!`);
      await touchPins(env);
      return refreshCard(env, q, order);
    }
    // Stars / TON: fulfil manually (Fragment / your wallet), then press Done
    order.status = "approved";
    await env.DB.put(`ord:${order.id}`, JSON.stringify(order));
    await refreshCard(env, q, order);
    return sendRich(env, chat,
      [rpara(`🛠 Order #${order.id} - ${itemName(order)}`, true), rtable(["Field", "Details"], [["Item", itemName(order)], ["Wallet", String(order.target)]]), rpara("Fragment / wallet ကနေ ပို့ပြီးရင် Done နှိပ်ပါ။")],
      `🛠 <b>Order #${order.id}</b> - ${esc(itemName(order))}\n<code>${esc(order.target)}</code>\nFragment / wallet ကနေ ပို့ပြီးရင် Done နှိပ်ပါ။`,
      { reply_markup: { inline_keyboard: [[{ text: "✔️ Done", callback_data: `done:${order.id}` }], ...cardRows(order)] } });
  }

  if (act === "done") {
    order.status = "done";
    await env.DB.put(`ord:${order.id}`, JSON.stringify(order));
    await sendCard(env, order.uid, order, `🎉 <b>Order #${order.id}</b> ပို့ပြီးပါပြီ!`);
    return refreshCard(env, q, order);
  }
}

// ---------- BIP39 (12/24 words) -> ed25519 key, path m/44'/607'/0' ----------
async function hmac512(keyBytes, dataBytes) {
  const k = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, dataBytes));
}
async function bip39Seed(words) {
  const enc = new TextEncoder();
  const pw = await crypto.subtle.importKey("raw", enc.encode(words.join(" ").normalize("NFKD")), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-512", salt: enc.encode("mnemonic"), iterations: 2048 }, pw, 512));
}
async function slip10Ed25519(seed, path) {
  let I = await hmac512(new TextEncoder().encode("ed25519 seed"), seed);
  let key = I.slice(0, 32), chain = I.slice(32);
  for (const idx of path) {
    const data = new Uint8Array(37);
    data.set(key, 1);
    new DataView(data.buffer).setUint32(33, (idx | 0x80000000) >>> 0);
    I = await hmac512(chain, data);
    key = I.slice(0, 32);
    chain = I.slice(32);
  }
  return key;
}

// ---------- TON hot wallet ----------
async function getWallet(env, forceVer) {
  if (!env.TON_MNEMONIC) throw new Error("TON_MNEMONIC secret မထည့်ရသေးပါ");
  const words = env.TON_MNEMONIC.trim().split(/\s+/);
  let key;
  if (words.length === 24 && (await mnemonicValidate(words))) key = await mnemonicToPrivateKey(words); // classic TON 24 words
  else if (words.length === 12 || words.length === 24) key = keyPairFromSeed(Buffer.from(await slip10Ed25519(await bip39Seed(words), [44, 607, 0]))); // BIP39 (Keeper new wallets)
  else throw new Error("TON_MNEMONIC စာလုံး ၁၂ (သို့) ၂၄ လုံး ဖြစ်ရပါမယ်");
  // Default W5 (V5R1, current Tonkeeper). Set secret TON_WALLET_VERSION=v4 to use the old V4R2 wallet.
  const useV4 = forceVer ? forceVer === "v4" : String(env.TON_WALLET_VERSION || "").toLowerCase().startsWith("v4");
  const wallet = useV4
    ? WalletContractV4.create({ workchain: 0, publicKey: key.publicKey })
    : WalletContractV5R1.create({ workchain: 0, publicKey: key.publicKey });
  const client = new TonClient({
    endpoint: "https://toncenter.com/api/v2/jsonRPC",
    apiKey: env.TONCENTER_KEY || undefined,
  });
  return { key, wallet, contract: client.open(wallet), ver: useV4 ? "v4" : "v5" };
}

// Balance of BOTH wallet versions made from the same 24 words (W5 and V4R2 have different addresses). If TON was sent
// to the address of the version the bot is NOT using, the bot still shows the old balance - this makes that visible.
async function walletReport(env) {
  const active = String(env.TON_WALLET_VERSION || "").toLowerCase().startsWith("v4") ? "v4" : "v5";
  const list = [];
  for (const ver of ["v5", "v4"]) {
    try {
      const w = await getWallet(env, ver);
      list.push({ ver, active: ver === active, addr: w.wallet.address.toString({ bounceable: false }), bal: fromNano(await w.contract.getBalance()) });
    } catch (e) {
      list.push({ ver, active: ver === active, error: e.message });
    }
    if (ver === "v5" && !env.TONCENTER_KEY) await new Promise((r) => setTimeout(r, 1200)); // toncenter without a key allows 1 request/second
  }
  return list;
}

async function sendTon(env, to, amountTon, comment) {
  const { key, contract } = await getWallet(env);
  const value = toNano(String(amountTon));
  const bal = await contract.getBalance();
  if (bal < value + toNano("0.05")) {
    const err = new Error(`Hot wallet balance မလုံလောက်ပါ (${fromNano(bal)} TON)`);
    err.safe = true;
    throw err;
  }
  const seqno = await contract.getSeqno();
  await contract.sendTransfer({
    secretKey: key.secretKey,
    seqno,
    sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
    messages: [internal({ to: Address.parse(to), value, bounce: false, body: comment })],
  });
  // wait (up to ~30s) until the wallet seqno increases, so back-to-back orders don't collide
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    if ((await contract.getSeqno()) > seqno) return;
  }
}
