// Telegram Stars / TON / Premium shop bot - Cloudflare Worker
// Extra secrets for TON auto-send: TON_MNEMONIC (hot wallet 24 words), TONCENTER_KEY (optional)
// Optional secrets for Stars auto-buy via Fragment (unofficial web API): FRAGMENT_COOKIE, FRAGMENT_HASH. Without them Stars stay manual.
import { TonClient, WalletContractV4, WalletContractV5R1, internal, toNano, fromNano, Address, SendMode, Cell, beginCell, storeStateInit } from "@ton/ton";
import { mnemonicToPrivateKey, mnemonicValidate, keyPairFromSeed } from "@ton/crypto";

// @ton/crypto browser build expects `window` (not defined in Workers)
globalThis.window = globalThis;
// Bindings needed: KV namespace "DB"; secrets BOT_TOKEN, ADMIN_ID, WEBHOOK_SECRET

// Packages only. Prices are NOT hard-coded: the admin sets MMK rates (Rate button)
// and every price is calculated from those rates, so one rate change updates everything.
const PRICES = {
  stars: [
    { id: "s50", label: "50 Stars", qty: 50 },
    { id: "s100", label: "100 Stars", qty: 100 },
    { id: "s500", label: "500 Stars", qty: 500 },
  ],
  ton: [
    { id: "t1", label: "1 TON", ton: 1, qty: 1 },
    { id: "t5", label: "5 TON", ton: 5, qty: 5 },
  ],
  premium: [
    { id: "p3", label: "Premium 3 လ", months: 3, stars: 1000 },
    { id: "p6", label: "Premium 6 လ", months: 6, stars: 1500 },
    { id: "p12", label: "Premium 12 လ", months: 12, stars: 2500 },
  ],
};

// Rates the admin can set (all in MMK)
const RATE_KEYS = {
  star: { label: "1 Star", ask: "Star 1 ခုရဲ့ ရောင်းစျေး" },
  ton: { label: "1 TON", ask: "TON 1 ခုရဲ့ ရောင်းစျေး" },
  p3: { label: "Premium 3 လ", ask: "Premium 3 လ ရောင်းစျေး" },
  p6: { label: "Premium 6 လ", ask: "Premium 6 လ ရောင်းစျေး" },
  p12: { label: "Premium 12 လ", ask: "Premium 12 လ ရောင်းစျေး" },
};
const DEFAULT_CFG = { star: 0, ton: 0, p3: 0, p6: 0, p12: 0 };
const getCfg = async (env) => ({ ...DEFAULT_CFG, ...((await env.DB.get("cfg", "json")) || {}) });
const fmt = (n) => "ကျပ် " + n.toLocaleString("en-US");
const round100 = (n) => Math.ceil(n / 100) * 100;
// MMK price of a package, or 0 when its rate isn't set yet
const quote = (cfg, kind, p) =>
  kind === "stars" ? round100(p.qty * cfg.star) : kind === "ton" ? round100(p.qty * cfg.ton) : cfg["p" + p.months] || 0;

const PAY_INFO = "<b>ငွေပေးချေရန်</b>\nKBZPay / WavePay: 09xxxxxxxxx (နာမည်)\nငွေလွှဲပြီးရင် screenshot ပို့ပေးပါ။";

const api = (env, method, body) =>
  fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then((r) => r.json());

const send = (env, chat_id, text, extra = {}) =>
  api(env, "sendMessage", { chat_id, text, parse_mode: "HTML", ...extra });

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// One voice for every notice: icon + bold title, then an optional detail line (callers escape dynamic text).
const notice = (title, detail) => `<b>${title}</b>` + (detail ? `\n${detail}` : "");
const N = { ok: notice, err: notice, warn: notice, info: notice };

// ---------- admins ----------
// ADMIN_ID (secret) = Owner: always an admin, cannot be removed. More admins are added INSIDE the bot
// (Admin စီမံ / /addadmin <id>) and stored in KV key "admins". Optional secret ADMIN_IDS="111,222" = extra permanent admins.
const isOwner = (env, id) => String(id) === String(env.ADMIN_ID);
const kvAdmins = async (env) => ((await env.DB.get("admins", "json")) || []).map(String);
async function getAdmins(env) {
  const fromEnv = String(env.ADMIN_IDS || "").split(/[\s,]+/).filter(Boolean);
  return [...new Set([String(env.ADMIN_ID), ...fromEnv, ...(await kvAdmins(env))])];
}
const isAdminId = async (env, id) => (await getAdmins(env)).includes(String(id));
// run fn(adminId) for every admin; one admin failing (e.g. never pressed /start) never blocks the others
async function eachAdmin(env, fn) {
  for (const id of await getAdmins(env)) {
    try { await fn(id); } catch (e) { console.error("admin notify failed", id, e && e.message); }
  }
}

async function adminsMenu(env, chat, uid) {
  await setState(env, uid, { step: "addadmin" });
  const all = await getAdmins(env);
  const extra = await kvAdmins(env);
  const role = (id) => (isOwner(env, id) ? "Owner" : extra.includes(id) ? "Admin" : "Admin (secret)");
  const rows = all.map((id) => [id, role(id)]);
  const owner = isOwner(env, uid);
  const blocks = [
    rpara("Admins", true),
    rtable(["ID", "Role"], rows),
    rpara("Admin အသစ်ထည့်ရန် သူ့ Telegram ID ကို ပို့ပါ (ဥပမာ 123456789)"),
    rpara("ID မသိရင် အဲ့လူကို ဒီ Bot မှာ /myid ရိုက်ခိုင်းပါ။ (သူက Bot ကို /start အရင်နှိပ်ထားရပါမယ်)"),
  ];
  const kb = owner ? extra.slice(0, 10).map((id) => [{ text: `${id} ဖြုတ်မယ်`, callback_data: `adel:${id}` }]) : [];
  const classic = "<b>Admins</b>\n<pre>" + rows.map(([id, r]) => `${id}  ${r}`).join("\n") + "</pre>\nAdmin အသစ်ထည့်ရန် Telegram ID ပို့ပါ (သို့) <code>/addadmin 123456789</code>\nID မသိရင် အဲ့လူကို Bot မှာ /myid ရိုက်ခိုင်းပါ။";
  return sendRich(env, chat, blocks, classic, kb.length ? { reply_markup: { inline_keyboard: kb } } : {});
}
async function addAdmin(env, chat, by, raw) {
  const id = String(raw || "").trim();
  if (!/^\d{5,15}$/.test(id))
    return send(env, chat, N.err("Telegram ID မမှန်ပါ", "ဂဏန်းသက်သက် ပြန်ပို့ပါ (ဥပမာ <code>123456789</code>)။\nID မသိရင် အဲ့လူကို ဒီ Bot မှာ <code>/myid</code> ရိုက်ခိုင်းပါ။"));
  await setState(env, by, {});
  if ((await getAdmins(env)).includes(id)) return send(env, chat, N.info("Admin ဖြစ်ပြီးသားပါ", "ထပ်ထည့်စရာ မလိုပါ။"));
  const list = await kvAdmins(env);
  list.push(id);
  await env.DB.put("admins", JSON.stringify(list));
  await setAdminCommands(env, id);
  const r = await send(env, id, "<b>Admin အဖြစ် ခန့်အပ်ပါပြီ</b>\nအောက်က ခလုတ်တွေနဲ့ Bot ကို စီမံနိုင်ပါပြီ။", adminKb);
  return send(env, chat, N.ok("Admin ထည့်ပြီးပါပြီ", `<code>${id}</code>`) + (r && r.ok ? "" : "\n\n" + N.warn("သူ့ဆီ message မပို့နိုင်ပါ", "Bot ကို /start နှိပ်ခိုင်းပါ။ နှိပ်ပြီးမှ order နဲ့ သတိပေးချက်တွေ ရပါမယ်။")));
}
async function removeAdmin(env, chat, by, raw) {
  if (!isOwner(env, by)) return send(env, chat, N.err("ခွင့်မရှိပါ", "Admin ဖြုတ်ခွင့်က Owner (ADMIN_ID) ပဲ ရှိပါတယ်။"));
  const id = String(raw || "").trim();
  const list = await kvAdmins(env);
  if (!list.includes(id)) return send(env, chat, N.err("စာရင်းထဲ မတွေ့ပါ", "ဒီ ID က Bot ထဲက ထည့်ထားတဲ့ Admin မဟုတ်ပါ။\n(Owner / secret Admin ကို ဒီကနေ မဖြုတ်နိုင်ပါ)"));
  await env.DB.put("admins", JSON.stringify(list.filter((x) => x !== id)));
  await clearAdminCommands(env, id);
  await send(env, id, N.warn("Admin ခွင့်ပြုချက် ရုပ်သိမ်းပါပြီ", "ယခုမှစ၍ Customer menu ကိုပဲ သုံးနိုင်ပါမယ်။"), userKb);
  return send(env, chat, N.ok("Admin ဖြုတ်ပြီးပါပြီ", `<code>${esc(id)}</code>`));
}

// ---------- command menu (the "Menu" button next to the input box) ----------
// Customers see a short menu; every admin's own chat gets an extended menu with Hot wallet - no typing needed.
const CMD_PRIVATE = [
  { command: "start", description: "Bot စတင်ရန်" },
  { command: "price", description: "စျေးနှုန်းစာရင်း" },
  { command: "rate", description: "MMK rate နဲ့ update အချိန်" },
  { command: "myid", description: "ကိုယ့် Telegram ID" },
  { command: "help", description: "Features ကြည့်ရန်" },
];
const CMD_GROUP = [
  { command: "price", description: "စျေးနှုန်းစာရင်း" },
  { command: "rate", description: "MMK rate" },
  { command: "ton", description: "TON quote: /ton 5 wallet" },
  { command: "stars", description: "Stars quote: /stars 100 @user" },
  { command: "premium", description: "Premium quote: /premium 3" },
  { command: "help", description: "Features ကြည့်ရန်" },
];
const CMD_ADMIN = [
  { command: "start", description: "Bot စတင်ရန်" },
  { command: "balance", description: "Balance" },
];
const setAdminCommands = (env, id) =>
  api(env, "setMyCommands", { commands: CMD_ADMIN, scope: { type: "chat", chat_id: Number(id) } }).catch(() => null);
const clearAdminCommands = (env, id) =>
  api(env, "deleteMyCommands", { scope: { type: "chat", chat_id: Number(id) } }).catch(() => null);
async function setupCommands(env) {
  const a = await api(env, "setMyCommands", { commands: CMD_PRIVATE, scope: { type: "all_private_chats" } });
  const g = await api(env, "setMyCommands", { commands: CMD_GROUP, scope: { type: "all_group_chats" } });
  await api(env, "setMyCommands", { commands: CMD_PRIVATE }); // default scope
  await api(env, "setChatMenuButton", { menu_button: { type: "commands" } }); // show the "Menu" button
  for (const id of await getAdmins(env)) await setAdminCommands(env, id);
  return a.ok && g.ok;
}

// ---------- settings: a 2nd keyboard layer (Settings), everything by buttons ----------
// Stored in KV key "settings": { footer, pay, contact, welcome, lowton }
const getSettings = async (env) => (await env.DB.get("settings", "json")) || {};
const payInfo = async (env) => {
  const v = (await getSettings(env)).pay;
  return v ? "<b>ငွေပေးချေရန်</b>\n" + esc(v) : PAY_INFO;
};
const settingsKb = () => ({
  reply_markup: {
    keyboard: blueKb([
      ["Receipt Footer", "Receipt ကြည့်"],
      ["Payment Info", "Admin Contact"],
      ["Welcome စာ", "Low TON"],
      ["Fragment", "Admin စီမံ"],
      ["Connect", "Back"],
    ]),
    resize_keyboard: true,
    is_persistent: true,
  },
});
const SET_ITEMS = { "Receipt Footer": "footer", "Payment Info": "pay", "Admin Contact": "contact", "Welcome စာ": "welcome", "Low TON": "lowton" };
// pressing any of these buttons cancels a half-finished "send me the new value" step
const ADMIN_LABELS = new Set([
  "စျေးနှုန်း", "Balance", "Hot Wallet", "Pending", "Rate သတ်မှတ်", "Pin Update", "Features", "Settings", "Back",
  "Receipt Footer", "Receipt ကြည့်", "Payment Info", "Admin Contact", "Welcome စာ", "Low TON", "Fragment", "Admin စီမံ", "Connect",
]);

async function settingsMenu(env, chat) {
  const st = await getSettings(env);
  const short = (v) => (v ? String(v).replace(/\s+/g, " ").slice(0, 40) : "-");
  const low = Number(st.lowton) > 0 ? st.lowton : Number(env.LOW_TON_ALERT) > 0 ? env.LOW_TON_ALERT : 2;
  const rows = [["Footer", short(st.footer)], ["Payment", short(st.pay)], ["Contact", short(st.contact)], ["Welcome", short(st.welcome)], ["Low TON", low + " TON"], ["Fragment", (await fragConfig(env)) ? "on" : "-"]];
  await detailCard(env, chat, "Settings", rows);
  return send(env, chat, "ပြောင်းလိုတာကို အောက်က ခလုတ်ကနေ ရွေးပါ", settingsKb());
}

async function settingPrompt(env, chat, key) {
  const st = await getSettings(env);
  const low = Number(st.lowton) > 0 ? st.lowton : Number(env.LOW_TON_ALERT) > 0 ? env.LOW_TON_ALERT : 2;
  const P = {
    footer: ["Receipt Footer", st.footer || "-", "Stars receipt အောက်ဆုံးမှာ ပေါ်စေချင်တဲ့ စာကို ပို့ပါ (ဥပမာ: MyShop Stars)။ ======= စာ ======= ပုံစံကို auto ပတ်ပေးပါမယ် (= ပါပြီးသားစာဆိုရင် အဲ့အတိုင်းပဲ)။ ဖျက်ချင်ရင် - ပို့ပါ။"],
    pay: ["Payment Info", st.pay || plain(PAY_INFO), "Customer တွေ ငွေလွှဲရမယ့် အချက်အလက်ကို ပို့ပါ (ဥပမာ: KBZPay / WavePay: 09xxxxxxxxx (နာမည်))။ စာကြောင်းခွဲလို့ရပါတယ်။ မူလစာပြန်သုံးချင်ရင် - ပို့ပါ။"],
    contact: ["Admin Contact", st.contact || "@your_admin_username", "Customer တွေ ဆက်သွယ်ရမယ့် @username ကို ပို့ပါ။"],
    welcome: ["Welcome စာ", st.welcome || "(မူလစာ)", "/start နှိပ်ရင် Customer ကို ပြမယ့် စာကို ပို့ပါ။ မူလစာပြန်သုံးချင်ရင် - ပို့ပါ။"],
    lowton: ["Low TON alert", low + " TON", "Hot wallet မှာ TON ဘယ်လောက် (သို့) အောက်ရောက်ရင် Admin အားလုံးကို သတိပေးမလဲ။ ဂဏန်းပို့ပါ (ဥပမာ 2)။"],
  }[key];
  return detailCard(env, chat, P[0], [["လက်ရှိ", P[1]]], P[2]);
}

async function saveSetting(env, chat, uid, key, val) {
  const cur = await getSettings(env);
  const clear = val === "-";
  if (key === "lowton") {
    const n = Number(val.replace(",", "."));
    if (!(n > 0 && n < 1000000)) return send(env, chat, N.err("ဂဏန်း မမှန်ပါ", "ဥပမာ <code>2</code> လို ဂဏန်းပဲ ပို့ပါ။"));
    cur.lowton = n;
    await env.DB.delete("lowton"); // re-arm the alert for the new limit
  } else if (key === "contact") {
    if (!clear && !/^@?[A-Za-z0-9_]{4,32}$/.test(val)) return send(env, chat, N.err("@username မမှန်ပါ", "ဥပမာ <code>@myshop_admin</code>"));
    cur.contact = clear ? "" : "@" + val.replace(/^@/, "");
  } else {
    cur[key] = clear ? "" : val.slice(0, 600);
  }
  await env.DB.put("settings", JSON.stringify(cur));
  await setState(env, uid, {});
  await send(env, chat, clear ? N.ok("ဖျက်ပြီးပါပြီ", "မူလအတိုင်း ပြန်သုံးပါမယ်။") : N.ok("သိမ်းပြီးပါပြီ"), settingsKb());
  if (key === "footer") return previewReceipts(env, chat);
}

async function previewReceipts(env, chat) {
  const st = await getSettings(env);
  const o = { id: "SAMPLE", username: "customer", target: "@username", qty: 100, price: "ကျပ် 1,200" };
  await send(env, chat, "<b>Customer မြင်ရမယ့် receipt</b>");
  await sendStarReceipt(env, chat, o, st, { name: "Sample Name" });
  await send(env, chat, "<b>Admin မြင်ရမယ့် receipt</b>");
  return sendStarReceipt(env, chat, o, st, { name: "Sample Name", nano: "2026100000", admin: true, before: "17061500000", after: "15023000000" });
}

// ---------- Stars receipt ----------
const ton4 = (n) => fromNano(n).replace(/(\.\d{4})\d+$/, "$1");
const footerLine = (st) => {
  const f = String((st && st.footer) || "").trim();
  return f ? (f.includes("=") ? f : `======= ${f} =======`) : "";
};
// Stars receipt rows. Customer version: Status, Last Update, Customer, Recipient, Stars, Price.
// Admin version also has TON (Fragment cost), hot wallet Before/After and the network fee.
function starRows(o, { name, nano, before, after, admin } = {}) {
  const un = String(o.target || "").replace(/^@/, "");
  const rows = [
    ["Status", STATUS.done],
    ["Last Update", stamp()],
    ["Customer", o.username ? "@" + o.username : String(o.uid == null ? "-" : o.uid)],
    ["Recipient", name ? `${name} (@${un})` : `@${un}`],
    ["Stars", String(o.qty)],
  ];
  if (o.price) rows.push(["Price", String(o.price).replace("ကျပ် ", "") + " MMK"]);
  if (admin && nano) rows.splice(4, 0, ["TON", ton4(nano) + " TON"]); // TON goes right before Stars
  if (admin && before != null) {
    rows.push(["Before", ton4(before) + " TON"], ["After", after != null ? ton4(after) + " TON" : "?"]);
    if (after != null && nano) {
      const fee = BigInt(before) - BigInt(after) - BigInt(nano);
      if (fee >= 0n) rows.push(["Network fee", ton4(fee) + " TON"]);
    }
  }
  rows.unshift(["Type", "Telegram Stars"]);
  return rows;
}
const starHead = (o) => `Stars Receipt - ${o.qty} Stars ပို့ပြီးပါပြီ!`;
function starReceipt(o, st, opts = {}) {
  const f = footerLine(st);
  return `<b>${esc(starHead(o))}</b>\n<pre>` + starRows(o, opts).map(([k, v]) => k.padEnd(11) + ": " + esc(v)).join("\n") + "</pre>" + (f ? "\n" + esc(f) : "");
}
// Same receipt as a native table (starReceipt() is the <pre> fallback)
function sendStarReceipt(env, chat, o, st, opts = {}, extra = {}) {
  const f = footerLine(st);
  return sendRich(env, chat, [rpara(starHead(o)), rtable([`Order #${o.id}`, ""], starRows(o, opts)), ...(f ? [rpara(f)] : [])], starReceipt(o, st, opts), extra);
}

// ---------- TON transaction receipt (kept separate from the Stars receipt) ----------
const tonHead = (o) => `TON Transaction - ${o.ton} TON ပို့ပြီးပါပြီ!`;
function tonRows(o, admin) {
  const rows = [
    ["Type", "TON transfer"],
    ["Status", STATUS.done],
    ["Last Update", stamp()],
    ["Customer", o.username ? "@" + o.username : String(o.uid == null ? "-" : o.uid)],
    ["To", admin ? String(o.target) : shortAddr(String(o.target))],
    ["Amount", o.ton + " TON"],
  ];
  if (o.price && /\d/.test(o.price)) rows.push(["Price", String(o.price).replace("ကျပ် ", "") + " MMK"]);
  return rows;
}
function sendTonReceipt(env, chat, o, admin) {
  const rows = tonRows(o, admin);
  const tv = [{ text: "View on Ton Viewer", url: `https://tonviewer.com/${encodeURIComponent(o.target)}` }];
  return sendRich(env, chat, [rpara(tonHead(o)), rtable([`Order #${o.id}`, ""], rows)],
    `<b>${esc(tonHead(o))}</b>\n<pre>` + rows.map(([k, v]) => k.padEnd(11) + ": " + esc(v)).join("\n") + "</pre>",
    { reply_markup: { inline_keyboard: [tv] } });
}

// ---------- low TON alert ----------
// When the hot wallet balance is <= LOW_TON (default 2 TON) every admin gets ONE alert. The flag is cleared once the
// balance goes back above the limit, so a refill re-arms it. Optional secret LOW_TON_ALERT overrides the 2.
async function lowTonCheck(env, nano, addr) {
  const stg = await getSettings(env);
  const limit = Number(stg.lowton) > 0 ? Number(stg.lowton) : Number(env.LOW_TON_ALERT) > 0 ? Number(env.LOW_TON_ALERT) : 2;
  const exact = fromNano(nano);
  const flagged = await env.DB.get("lowton");
  if (Number(exact) > limit) {
    if (flagged) await env.DB.delete("lowton");
    return;
  }
  if (flagged) return;
  await env.DB.put("lowton", "1"); // set first so two overlapping checks don't alert twice
  const shown = exact.replace(/(\.\d{3})\d+$/, "$1");
  const msg = `Hot wallet မှာ TON <b>${shown}</b> ပဲ ကျန်ပါတော့တယ်။ TON ဖြည့်ပေးပါ။`;
  const rows = [["Hot wallet", shown + " TON"], ["Alert at", limit + " TON"]];
  await eachAdmin(env, (id) =>
    sendRich(env, id, [rpara("TON ကျန်နည်းပါပြီ", true), rtable(["Item", "Value"], rows), rpara(plain(msg))],
      "<b>TON ကျန်နည်းပါပြီ</b>\n" + msg,
      { reply_markup: { inline_keyboard: [[{ text: "Copy Address", copy_text: { text: addr } }]] } }));
}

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
      const r = await api(env, "sendRichMessage", { chat_id, rich_message: { blocks: [...blocks, ...rbuttons(rows)] }, ...(extra.reply_parameters ? { reply_parameters: extra.reply_parameters } : {}) });
      if (r && r.ok) return r;
      console.error("rich send failed, classic fallback", JSON.stringify(r || null).slice(0, 200));
    } catch (e) { console.error("rich send error", e); }
  }
  return send(env, chat_id, classic, extra);
}

// One look for every detail view: a native table (Field | Details) + optional note + optional inline buttons.
// If Telegram refuses the rich message, sendRich falls back to the <pre> version.
function detailCard(env, chat, title, rows, note, extra = {}) {
  const pre = "<pre>" + rows.map(([k, v]) => String(k).padEnd(9) + ": " + esc(String(v))).join("\n") + "</pre>";
  return sendRich(env, chat,
    [rpara(title, true), rtable(["Field", "Details"], rows), ...(note ? [rpara(note)] : [])],
    `<b>${esc(title)}</b>\n${pre}` + (note ? "\n" + esc(note) : ""), extra);
}

// ---------- compact receipt (max ~28 chars wide so it never wraps on a phone) ----------
const shortAddr = (s) => (s.length > 18 ? s.slice(0, 6) + "..." + s.slice(-6) : s);
const itemName = (o) =>
  o.product === "premium" ? `Premium ${o.months}m` : o.product === "ton" ? `${o.ton} TON` : `${(o.label.match(/\d+/) || [""])[0]} Stars`;
const STATUS = { pending: "Pending", sending: "Sending", approved: "In progress", check: "Check", done: "Successfully", rejected: "Rejected" };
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
  `<b>Order #${o.id}</b>\n` + receiptTable(o) + (o.product === "premium" ? "" : `<code>${esc(o.target)}</code>`);
const userCard = (o, head) => `${head}\n` + receiptTable(o) + (o.product === "premium" ? "" : `<code>${esc(o.target)}</code>`);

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
      [{ text: "Telegram Stars", callback_data: "prod:stars" }],
      [{ text: "TON", callback_data: "prod:ton" }],
      [{ text: "Telegram Premium", callback_data: "prod:premium" }],
    ],
  },
};

// Bottom keyboard (ReplyKeyboard) - always visible under the chat box
// Blue keyboard buttons (Bot API 9.4 button style "primary")
const blueKb = (rows) => rows.map((r) => r.map((t) => ({ text: t, style: "primary" })));
const userKb = {
  reply_markup: {
    keyboard: blueKb([
      ["ဝယ်မယ်", "စျေးနှုန်း"],
      ["ကျွန်တော့် Order", "Admin"],
      ["Features"],
    ]),
    resize_keyboard: true,
    is_persistent: true,
  },
};
const adminKb = {
  reply_markup: {
    keyboard: blueKb([
      ["စျေးနှုန်း", "Balance"],
      ["Hot Wallet", "Rate သတ်မှတ်"],
      ["Pin Update", "Features"],
      ["Settings"],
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
    "<b>စျေးနှုန်းစာရင်း</b>\n\n" +
    section("Stars", "stars") + "\n" +
    section("TON", "ton") + "\n" +
    section("Premium", "premium") +
    "\n" + latestLine(cfg) +
    "\n<blockquote expandable>ငွေပေးချေပြီး screenshot ပို့ရင် Admin က စစ်ဆေးပြီး ပို့ပေးပါမယ်။ ပုံမှန် 5-30 မိနစ်အတွင်း ရပါမယ်။</blockquote>"
  );
};

// ---------- pinned, self-updating messages ----------
const stamp = (ts = Date.now()) =>
  new Date(ts).toLocaleString("en-GB", { timeZone: "Asia/Yangon", hour12: false, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
// "latest time": when the admin last changed a rate
const latestLine = (cfg) => `Rate update: ${cfg.updated ? stamp(cfg.updated) : "-"}`;

const pkgName = (p) => (p.months ? `Premium ${p.months}m` : p.label.replace(/[^\x20-\x7E]/g, "").trim());
const priceRich = (cfg) => {
  // ONE compact table (emoji in front of each row instead of a heading + header row per section)
  const rows = [];
  for (const kind of ["stars", "ton", "premium"]) {
    for (const p of PRICES[kind]) {
      const n = quote(cfg, kind, p);
      rows.push([pkgName(p), n ? n.toLocaleString("en-US") + " MMK" : "-"]);
    }
  }
  return [
    rpara("စျေးနှုန်းစာရင်း", true),
    rtable(["Package", "Price"], rows),
    rpara(latestLine(cfg)),
    { type: "details", summary: "ငွေပေးချေပုံ", blocks: [rpara("ငွေပေးချေပြီး screenshot ပို့ရင် Admin က စစ်ဆေးပြီး ပို့ပေးပါမယ်။ ပုံမှန် 5-30 မိနစ်အတွင်း ရပါမယ်။")] },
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
  ["To", o.product === "premium" ? "own account" : String(o.target)],
  ["Status", STATUS[o.status] || o.status],
];
const receiptRich = (o, head) => [rpara(plain(head)), rtable([`Order #${o.id}`, ""], receiptRows(o))];
// "Show On TonViewer" (TON orders only) + "Copy Address" buttons that sit INSIDE the order message
const tonviewerRow = (o) => (o.product === "ton" && o.target ? [{ text: "Show On TonViewer", url: `https://tonviewer.com/${encodeURIComponent(o.target)}` }] : null);
function cardRows(o) {
  const rows = [];
  const tv = tonviewerRow(o);
  if (tv) rows.push(tv);
  if (o.product !== "premium" && o.target) rows.push([{ text: "Copy Address", copy_text: { text: String(o.target) } }]);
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
  return [rpara(`Order #${o.id}`, true), rtable(["Field", "Details"], rows)];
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
  const stars = b.ok ? `${b.result.amount} Stars` : "-";
  let ton = "-";
  if (env.TON_MNEMONIC) {
    try {
      const { wallet, contract } = await getWallet(env);
      const nano = await contract.getBalance();
      ton = fromNano(nano).replace(/(\.\d{3})\d+$/, "$1") + " TON"; // 3 decimals, never rounded up
      await lowTonCheck(env, nano, wallet.address.toString({ bounceable: false })); // runs after every send, every 10 min (cron) and on Pin Update
    } catch {}
  }
  const text = `<b>Balance & Rate</b>\n<pre>Bot Stars  : ${stars}\nHot wallet : ${ton}</pre>\n<b>MMK Rate</b>\n${rateTable(cfg)}\n${latestLine(cfg)}\nChecked ${stamp()}`;
  const blocks = [
    rpara("Balance & Rate", true),
    rtable(["Item", "Value"], [["Bot Stars", stars], ["Hot wallet", ton]]),
    rpara("MMK Rate", true),
    rtable(["Item", "Rate"], rateRows(cfg)),
    rpara(latestLine(cfg)),
    rpara("Checked " + stamp()),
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
  const dash = await adminDash(env, cfg); // built once, pinned for every admin (Owner keeps the original "admin" pin key)
  for (const id of await getAdmins(env)) {
    try { await upsertPin(env, isOwner(env, id) ? "admin" : `admin:${id}`, id, dash); } catch (e) { console.error("pin failed", id, e && e.message); }
  }
  if (env.CHANNEL_ID) await upsertPin(env, "channel", env.CHANNEL_ID, customerDash(cfg));
}
const touchPins = (env) => refreshPins(env).catch(() => {});

// ---------- features / help ----------
const featuresText = (isAdmin) =>
  "<b>Bot Features</b>\n\n" +
  "<b>Customer</b>\n" +
  "• <b>ဝယ်မယ်</b> — Stars · TON · Premium\n" +
  "• <b>စျေးနှုန်း</b> — MMK စျေးစာရင်း + Rate update အချိန်\n" +
  "• <b>Order</b> — မိမိ order နဲ့ status ကြည့်ရန်\n" +
  "• <b>Receipt</b> — Status ပြောင်းတိုင်း table receipt ရမယ်\n" +
  "• <b>Admin</b> — ဆက်သွယ်ရန်\n" +
  "• <b>Group</b> — စျေးနှုန်း / Rate ကြည့်နိုင်ပါတယ်။ ဝယ်ချင်ရင် ဒီ Bot မှာ ဝယ်မယ် နှိပ်ပါ။" +
  (isAdmin
    ? "\n\n<b>Admin</b>\n" +
      "• <b>Balance</b> · <b>Hot Wallet</b> · <b>Pin Update</b> (၁၀ မိနစ်တစ်ခါ auto)\n" +
      "• <b>Rate သတ်မှတ်</b> — စျေးအားလုံး auto ပြောင်း\n" +
      "• <b>Settings</b> — Receipt Footer · Payment Info · Admin Contact · Welcome စာ · Low TON · Fragment · Admin စီမံ · Connect (ခလုတ်တွေနဲ့ပဲ)\n" +
      "• <b>Approve</b> — Premium auto gift · TON auto send · Stars auto (Fragment ထည့်ထားရင်၊ မဟုတ်ရင် manual)\n" +
      "• <b>TON တန်းပို့</b> — <code>5 UQ...address</code> (ပမာဏ + address)\n" +
      "• <b>Low TON</b> — Hot wallet 2 TON (သို့) အောက်ရောက်ရင် Admin အားလုံးကို auto သတိပေး\n" +
      "• <b>Admin အများကြီး</b> — Admin စီမံ ခလုတ်ကနေ ထည့်/ကြည့် (ဖြုတ်ခွင့် Owner ပဲ) · <code>/myid</code> နဲ့ ကိုယ့် ID ကြည့်\n" +
      "• <b>Group</b> — group ထဲမှာ <code>/allowgroup</code> · <code>/removegroup</code> · <code>/shop</code> · <code>/ton 5 UQ..</code> · member message ကို Reply လုပ်ရင် သူ့အတွက် quote\n" +
      "• <b>Menu ခလုတ်</b> — input box ဘေးမှာ Start · Balance (/start နှိပ်ရင် auto ပေါ်၊ <code>/setup</code> နဲ့ ပြန်သတ်မှတ်)"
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
  const richRows = rows.map(([k, v]) => (k === "For" && spec.product !== "premium" ? [k, String(spec.target)] : [k, v]));
  const who = m.from.first_name || "";
  return sendRich(env, m.chat.id,
    [rpara(`Quote - ${who}`, true), rtable(["Field", "Details"], richRows), rpara("Quote သက်တမ်း ၁ နာရီ")],
    `<b>Quote</b> - ${esc(who)}\n${table}${full}Quote သက်တမ်း ၁ နာရီ`, {
      reply_parameters: { message_id: m.message_id },
      reply_markup: { inline_keyboard: [[{ text: "Order လုပ်မယ်", url: `https://t.me/${me}?start=q_${id}` }]] },
    });
}

// ---------- group panel (buttons) ----------
const mention = (u) => `<a href="tg://user?id=${u.id}">${esc(u.first_name || "User")}</a>`;
const isNum = (a) => /^\d+([.,]\d{1,2})?$/.test(a || "");
const money = (n) => n.toLocaleString("en-US");

// The pinned group panel is PUBLIC: price viewing only. Quotes / TON sending are Admin-only (/shop buttons or commands).
const panelKb = {
  inline_keyboard: [[{ text: "စျေးနှုန်း", callback_data: "g:price" }, { text: "Rate", callback_data: "g:rate" }]],
};
const shopKb = {
  inline_keyboard: [[{ text: "Stars", callback_data: "g:stars" }, { text: "TON", callback_data: "g:ton" }, { text: "Premium", callback_data: "g:prem" }]],
};
async function postPanel(env, chat) {
  const r = await send(env, chat, "<b>Stars · TON · Premium</b>\nစျေးနှုန်းကြည့်ရန် ခလုတ်နှိပ်ပါ", { reply_markup: panelKb });
  if (r.ok) await api(env, "pinChatMessage", { chat_id: chat, message_id: r.result.message_id, disable_notification: true });
  return r;
}
const postShop = (env, chat) => send(env, chat, "<b>Admin Panel</b>\nQuote ထုတ်ချင်တာကို ရွေးပါ", { reply_markup: shopKb });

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
  eachAdmin(env, (id) => send(env, id, `<b>Group အသစ်ထဲ ထည့်ထားပါတယ်</b>\n${esc(chat.title || "")}\n<code>${chat.id}</code>\n\nခွင့်မပြုမချင်း Bot က ဘာမှ မလုပ်ပါဘူး။`, {
    reply_markup: { inline_keyboard: [[{ text: "ဒီ group ကို ခွင့်ပြုမယ်", callback_data: `gallow:${chat.id}` }]] },
  }));

// ---- quote builders (used by buttons, replies and commands) ----
async function quoteTon(env, m, me, cfg, num, addr) {
  const chat = m.chat.id;
  if (!isNum(num) || !addr) return send(env, chat, N.info("TON ပို့ပုံစံ", "<code>5 UQ...wallet</code>\n(ပမာဏ + wallet address)"));
  const amount = Number(num.replace(",", "."));
  if (amount < MIN_TON || amount > MAX_TON) return send(env, chat, N.err("ပမာဏ မမှန်ပါ", `TON ${MIN_TON} ကနေ ${MAX_TON} ကြားပဲ ရပါတယ်။`));
  try {
    Address.parse(addr);
  } catch {
    return send(env, chat, N.err("Wallet address မမှန်ပါ", "ပြန်စစ်ပြီး ပို့ပါ။"));
  }
  const n = quote(cfg, "ton", { qty: amount });
  if (!n) return send(env, chat, N.warn("TON စျေး မသတ်မှတ်ရသေးပါ", "Admin က Rate သတ်မှတ်ဖို့ လိုပါတယ်။"));
  return groupQuote(env, m, me, cfg, {
    product: "ton", label: `${amount} TON`, item: `${amount} TON`, qty: amount, ton: amount, target: addr, price: n,
    rate: `${money(cfg.ton)}/TON`,
  });
}
async function quoteStars(env, m, me, cfg, num, user) {
  const chat = m.chat.id;
  user = user || (m.from.username ? "@" + m.from.username : "");
  if (!/^\d+$/.test(num || "") || !/^@?[A-Za-z0-9_]{4,32}$/.test(user)) return send(env, chat, N.info("Stars quote ပုံစံ", "<code>100 @username</code>"));
  user = "@" + user.replace(/^@/, "");
  const qty = Number(num);
  if (qty < MIN_STARS || qty > MAX_STARS) return send(env, chat, N.err("ပမာဏ မမှန်ပါ", `Stars ${MIN_STARS} ကနေ ${MAX_STARS} ကြားပဲ ရပါတယ်။`));
  const n = quote(cfg, "stars", { qty });
  if (!n) return send(env, chat, N.warn("Stars စျေး မသတ်မှတ်ရသေးပါ", "Admin က Rate သတ်မှတ်ဖို့ လိုပါတယ်။"));
  return groupQuote(env, m, me, cfg, {
    product: "stars", label: `${qty} Stars`, item: `${qty} Stars`, qty, target: user, price: n,
    rate: `${money(cfg.star)}/Star`,
  });
}
async function quotePremium(env, m, me, cfg, months) {
  const p = PRICES.premium.find((x) => x.months === Number(months));
  if (!p) return send(env, m.chat.id, N.err("Premium ကာလ မမှန်ပါ", "3 / 6 / 12 လ ပဲ ရပါတယ်။"));
  const n = quote(cfg, "premium", p);
  if (!n) return send(env, m.chat.id, N.warn("Premium စျေး မသတ်မှတ်ရသေးပါ", "Admin က Rate သတ်မှတ်ဖို့ လိုပါတယ်။"));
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
  if (!(await groupAllowed(env, chat))) return answerCb(env, q, "ဒီ group ကို Admin ခွင့်မပြုထားပါ", true);
  if (a !== "price" && a !== "rate" && !(await isAdminId(env, q.from.id))) return answerCb(env, q, "Admin ပဲ သုံးလို့ရပါတယ်", true);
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
  if (a === "rate") return sendRich(env, chat, rateRich(cfg, "MMK Rate"), "<b>MMK Rate</b>\n" + rateTable(cfg) + latestLine(cfg));
  if (a === "help") return send(env, chat, featuresText(false));

  if (a === "stars") {
    const btns = [50, 100, 250, 500, 1000].map((n) => {
      const p = quote(cfg, "stars", { qty: n });
      return { text: p ? `${n}${money(p)}` : `${n}`, callback_data: `g:s:${n}` };
    });
    return send(env, chat, `${mention(q.from)} Stars ပမာဏ ရွေးပါ:`, {
      reply_markup: { inline_keyboard: [...rows3(btns), [{ text: "တခြားပမာဏ / တခြားသူအတွက်", callback_data: "g:so" }]] },
    });
  }
  if (a === "ton") {
    const btns = [1, 2, 5, 10, 20, 50].map((n) => {
      const p = quote(cfg, "ton", { qty: n });
      return { text: p ? `${n} TON ${money(p)}` : `${n} TON`, callback_data: `g:t:${n}` };
    });
    return send(env, chat, `${mention(q.from)} TON ပမာဏ ရွေးပါ:`, {
      reply_markup: { inline_keyboard: [...rows3(btns), [{ text: "တခြားပမာဏ", callback_data: "g:to" }]] },
    });
  }
  if (a === "prem") {
    const btns = PRICES.premium.map((p) => {
      const n = quote(cfg, "premium", p);
      return { text: n ? `${p.months} လ ${money(n)}` : `${p.months} လ`, callback_data: `g:p:${p.months}` };
    });
    return send(env, chat, `${mention(q.from)} Premium ရွေးပါ:`, { reply_markup: { inline_keyboard: [btns] } });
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

// "5 UQ...48chars" -> TON, "100 @username" -> Stars. The AMOUNT decides: STARS_FROM (50) and above = Stars, below = TON.
const STARS_FROM = 50;
const DIRECT_SEND_RE = /^(?:\/send(?:ton|stars)?(?:@\w+)?\s+)?(\d+(?:[.,]\d+)?)\s+(@[A-Za-z0-9_]{4,32}|[A-Za-z0-9_\-]{48})$/;
async function onGroup(env, m) {
  const me = await botName(env);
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
  const maybeDirect = !isCmd ? text.match(DIRECT_SEND_RE) : null;
  // Nothing here is for the bot: no KV read, no reply (a busy group costs nothing)
  if (!isCmd && !replyToBot && !maybeDirect) return;
  const isAdmin = await isAdminId(env, m.from.id);
  const direct = isAdmin ? maybeDirect : null;
  if (!isCmd && !(isAdmin && (replyToBot || direct))) return;

  const [head, ...args] = text.split(/\s+/);
  const [cmd, tag] = isCmd ? head.slice(1).toLowerCase().split("@") : [""];
  if (tag && tag !== me.toLowerCase()) return; // meant for another bot

  // ---- group management: Admin only, works even before the group is allowed ----
  if (isAdmin && (cmd === "allowgroup" || cmd === "addgroup")) {
    await allowGroup(env, chat, m.chat.title);
    await send(env, chat, N.ok("Group ခွင့်ပြုပြီးပါပြီ", `<code>${chat}</code>`));
    return postPanel(env, chat);
  }
  if (isAdmin && (cmd === "removegroup" || cmd === "blockgroup")) {
    await blockGroup(env, chat);
    return send(env, chat, N.warn("Group ခွင့်ပြုချက် ရုပ်သိမ်းပါပြီ", "ဒီ group ထဲမှာ Bot ဘာမှ မလုပ်တော့ပါ။"));
  }
  if (isAdmin && cmd === "groupid") return send(env, chat, `Group ID: <code>${chat}</code>`);

  // ---- every other action needs an allowed group ----
  if (!(await groupAllowed(env, chat))) return;
  const cfg = await getCfg(env);

  // everyone: PRICE VIEW only
  if (cmd === "price" || cmd === "prices") return sendRich(env, chat, priceRich(cfg), priceTable(cfg));
  if (cmd === "rate") return sendRich(env, chat, rateRich(cfg, "MMK Rate"), "<b>MMK Rate</b>\n" + rateTable(cfg) + latestLine(cfg));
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
  const isSendCmd = isCmd && /^send(ton|stars)?$/.test(cmd);
  const dm = direct || (isSendCmd ? text.match(DIRECT_SEND_RE) : null);
  if (dm) return adminQuickSend(env, chat, m.message_id, dm[1], dm[2]);
  if (isSendCmd) return send(env, chat, N.info("ပို့ပုံစံ", `TON (${STARS_FROM} အောက်): <code>5 UQ...wallet</code>\nStars (${STARS_FROM} နဲ့အထက်): <code>100 @username</code>`));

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
  if (!s) return send(env, chat, N.warn("Quote သက်တမ်းကုန်ပါပြီ", "Group မှာ quote ပြန်တောင်းပါ။"), kb);
  if (s.uid !== uid) return send(env, chat, N.err("ဒီ quote က သင့်အတွက် မဟုတ်ပါ", "ကိုယ်တိုင် group မှာ quote ပြန်တောင်းပါ။"), kb);
  const n = quote(await getCfg(env), s.product, s);
  if (!n) return send(env, chat, N.warn("စျေး မသတ်မှတ်ရသေးပါ", "ဒီ package ရဲ့ စျေးကို Admin က သတ်မှတ်ဖို့ လိုပါတယ်။"), kb);
  const st = {
    step: "pay", product: s.product, label: s.label, target: s.target, price: fmt(n),
    ...(s.product === "ton" ? { ton: s.ton } : {}),
    ...(s.product === "premium" ? { months: s.months, stars: s.stars } : {}),
  };
  await setState(env, uid, st);
  const changed = n !== s.price ? "\nRate ပြောင်းသွားလို့ စျေးအသစ်နဲ့ပါ။" : "";
  const to = s.product === "premium" ? "(သင့် account ကိုပဲ ပေးပါမယ်)" : `<code>${esc(s.target)}</code>`;
  const rows = [["Item", s.label], ["Price", String(st.price).replace("ကျပ် ", "") + " MMK"], ["To", s.product === "premium" ? "own account" : String(s.target)]];
  if (changed) rows.push(["Note", "Rate ပြောင်းသွားလို့ စျေးအသစ်နဲ့ပါ"]);
  await detailCard(env, chat, "Order အချက်အလက်", rows);
  return send(env, chat, await payInfo(env), kb);
}

async function saveRate(env, chat, key, raw) {
  const n = Number(String(raw || "").replace(/,/g, ""));
  if (!RATE_KEYS[key] || !Number.isFinite(n) || n <= 0)
    return send(env, chat, N.err("ဂဏန်း မမှန်ပါ", "ဥပမာ <code>120</code> လို ဂဏန်းပဲ ပို့ပါ။"));
  const cfg = await getCfg(env);
  cfg[key] = Math.round(n);
  cfg.updated = Date.now();
  await env.DB.put("cfg", JSON.stringify(cfg));
  await send(env, chat, N.ok("Rate update ပြီးပါပြီ", `${RATE_KEYS[key].label} = <b>${cfg[key].toLocaleString("en-US")} MMK</b>\nစျေးအားလုံး auto ပြောင်းသွားပါပြီ။`));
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

// Shown right after the customer sends a wallet address / @username, so they can check it before paying (table + pay info)
async function sendAddrEcho(env, chat, st, fixed) {
  const ton = st.product === "ton";
  const rows = [["Item", st.label], ["Price", String(st.price).replace("ကျပ် ", "") + " MMK"], [ton ? "Wallet address" : "Username", String(st.target)]];
  if (!ton && st.tname) rows.push(["Name", st.tname]);
  await detailCard(env, chat, (fixed ? "ပြင်ပြီးပါပြီ - " : "") + "မှန်မမှန် စစ်ပါ", rows, `မှားနေရင် မှန်တဲ့ ${ton ? "address" : "@username"} ကို ပြန်ပို့ပါ`);
  return send(env, chat, await payInfo(env));
}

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

// Admin quick send. The amount decides what it is, so TON and Stars can never be mixed up:
//   below 50  -> TON, needs a wallet address     (5 UQ...)
//   50 and up -> Stars, needs an @username       (100 @username)
async function adminQuickSend(env, chat, msgId, amountRaw, target) {
  const amount = Number(String(amountRaw).replace(",", "."));
  const isUser = target.startsWith("@");
  if (amount >= STARS_FROM) {
    if (!isUser || !Number.isInteger(amount))
      return send(env, chat, N.err(`${STARS_FROM} နဲ့အထက်က Stars ပါ`, `Stars: <code>100 @username</code> (@username နဲ့ ကိန်းပြည့်)\nTON ပို့ချင်ရင် ${STARS_FROM} အောက် ပမာဏပဲ ရပါတယ် - ဘာမှ မပို့ရသေးပါ။`));
    return adminSendStars(env, chat, msgId, amount, target);
  }
  if (isUser) return send(env, chat, N.err(`${STARS_FROM} အောက်က TON ပါ`, `TON: <code>5 UQ...wallet</code> (wallet address လိုပါတယ်)\nStars က ${STARS_FROM} နဲ့အထက်ပဲ ရပါတယ် - ဘာမှ မပို့ရသေးပါ။`));
  return adminSendTon(env, chat, msgId, amountRaw, target);
}

// Admin Stars quick send via Fragment: finds the user (name shown in the receipt), then pays from the hot wallet.
async function adminSendStars(env, chat, msgId, qty, user) {
  if (qty > MAX_STARS) return send(env, chat, N.err("ပမာဏ မမှန်ပါ", `Stars ${MIN_STARS} ကနေ ${MAX_STARS} ကြားပဲ ရပါတယ်။`));
  if (!(await fragConfig(env))) return send(env, chat, N.warn("Fragment session မထည့်ရသေးပါ", "Settings → Fragment ကနေ အရင်ထည့်ပါ။"));
  const dupKey = `asend:${chat}:${msgId}`;
  if (await env.DB.get(dupKey)) return;
  await env.DB.put(dupKey, "1", { expirationTtl: 3600 });
  const id = Date.now().toString(36);
  const order = { id, uid: env.ADMIN_ID, username: "", product: "stars", label: `${qty} Stars`, qty, target: user, price: "ကျပ် -", status: "pending", admin: true };
  await env.DB.put(`ord:${id}`, JSON.stringify(order));
  let fq;
  try {
    fq = await fragmentQuote(env, order);
    await env.DB.put(`fq:${id}`, JSON.stringify(fq), { expirationTtl: 900 });
  } catch (e) {
    order.status = "rejected";
    await env.DB.put(`ord:${id}`, JSON.stringify(order));
    return send(env, chat, N.err("Stars မပို့နိုင်ပါ", `${esc(e.message)}\nဘာမှ မပေးရသေးပါ။`));
  }
  const why = fragAutoBlock(env, await getCfg(env), order, fq);
  if (why) {
    await send(env, chat, N.warn("Auto မပို့သေးပါ", `${esc(why)}\nစစ်ပြီးမှ Pay နှိပ်ပါ။`));
    return fragQuoteCard(env, chat, order, fq, true);
  }
  return fragmentFulfil(env, chat, null, order, fq);
}

// Hot wallet sends `amount` TON to `addr` (amount + wallet address is all that is needed). Admin only - callers check that.
async function adminSendTon(env, chat, msgId, amountRaw, addr) {
  const amount = Number(String(amountRaw).replace(",", "."));
  if (!(amount > 0) || amount > MAX_TON) return send(env, chat, N.err("ပမာဏ မမှန်ပါ", `0 ထက်ကြီးပြီး ${MAX_TON} TON အောက် ဖြစ်ရပါမယ်။`));
  try { Address.parse(addr); } catch { return send(env, chat, N.err("Wallet address မမှန်ပါ", "ပြန်စစ်ပြီး ပို့ပါ။")); }
  // duplicate-update guard (Telegram may redeliver while we wait for the chain)
  const dupKey = `asend:${chat}:${msgId}`;
  if (await env.DB.get(dupKey)) return;
  await env.DB.put(dupKey, "1", { expirationTtl: 3600 });

  const id = Date.now().toString(36);
  const order = { id, uid: env.ADMIN_ID, username: "", product: "ton", label: `${amount} TON`, ton: amount, qty: amount, target: addr, price: "ကျပ် -", status: "sending", admin: true };
  await env.DB.put(`ord:${id}`, JSON.stringify(order));
  const tv = [{ text: "Show On TonViewer", url: `https://tonviewer.com/${encodeURIComponent(addr)}` }];
  const card = (note) => {
    const rows = [["Item", `${amount} TON`], ["To", addr], ["Status", STATUS[order.status] || order.status], ["Time", stamp()], ...(note ? [["Note", note]] : [])];
    return {
      blocks: [rpara(`TON Transaction #${id}`, true), rtable(["Field", "Details"], rows)],
      html: `<b>TON Transaction #${id}</b>\n<pre>` + rows.map(([k, v]) => k.padEnd(7) + ": " + esc(v)).join("\n") + "</pre>",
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

// Connect: asks for a group ID, connects it, posts the (price-only) panel there. Connected groups are listed here,
// each with "re-post panel" and "disconnect".
async function connectMenu(env, chat, uid) {
  await setState(env, uid, { step: "connect" });
  const g = await allowedGroups(env);
  const list = Object.entries(g);
  const blocks = [
    rpara("Connect", true),
    ...(list.length ? [rtable(["Group", "ID"], list.map(([id, t]) => [String(t).slice(0, 30), id]))] : [rpara("Connect လုပ်ထားတဲ့ group မရှိသေးပါ")]),
    rpara("Connect လုပ်မယ့် Group ID ကို ပို့ပါ (ဥပမာ -1001234567890)"),
    rpara("Group ID သိဖို့: Bot ကို group ထဲထည့်ပြီး group ထဲမှာ /groupid ရိုက်ပါ။"),
  ];
  const kb = list.slice(0, 10).map(([id, t]) => [{ text: `${String(t).slice(0, 20)}`, callback_data: `gpost:${id}` }, { text: "Disconnect", callback_data: `gdisc:${id}` }]);
  const classic = "<b>Connect</b>\n" + (list.length ? "<pre>" + list.map(([id, t]) => `${esc(String(t).slice(0, 30))}\n  ${id}`).join("\n") + "</pre>\n" : "Connect လုပ်ထားတဲ့ group မရှိသေးပါ\n") +
    "Connect လုပ်မယ့် Group ID ကို ပို့ပါ (ဥပမာ <code>-1001234567890</code>)\nGroup ID သိဖို့: group ထဲမှာ /groupid ရိုက်ပါ။";
  return sendRich(env, chat, blocks, classic, kb.length ? { reply_markup: { inline_keyboard: kb } } : {});
}
async function connectGroup(env, chat, uid, gid) {
  const r = await api(env, "getChat", { chat_id: gid });
  if (!r.ok || r.result.type === "private") return send(env, chat, N.err("Connect မရပါ", `Group ID မမှန်ပါ (သို့) Bot က အဲ့ group ထဲ မရှိသေးပါ။\nBot ကို group ထဲ အရင်ထည့်ပြီး ID ပြန်ပို့ပါ။\n${esc((r && r.description) || "")}`));
  await allowGroup(env, r.result.id, r.result.title);
  await setState(env, uid, {});
  const pr = await postPanel(env, r.result.id);
  const rows = [["Group", r.result.title || "-"], ["ID", String(r.result.id)], ["Panel", pr.ok ? "pinned" : "မတင်နိုင်ပါ - Bot ကို group admin လုပ်ပါ"], ["Status", "Successfully Connected"]];
  return sendRich(env, chat, [rpara("Connect", true), rtable(["Field", "Details"], rows)],
    "<b>Connect</b>\n<pre>" + rows.map(([k, v]) => k.padEnd(7) + ": " + esc(v)).join("\n") + "</pre>");
}

async function onMessage(env, m) {
  if (m.chat.type !== "private") return m.from && !m.from.is_bot ? onGroup(env, m) : undefined;
  const uid = m.from.id;
  const chat = m.chat.id;
  const text = m.text || "";

  const isAdmin = await isAdminId(env, uid);

  if (text === "/start" || text.startsWith("/start ")) {
    await setState(env, uid, {});
    const kb = isAdmin ? adminKb : userKb;
    if (isAdmin) await setAdminCommands(env, uid); // Hot wallet etc. appear in the Menu button automatically
    const payload = text.slice(7).trim();
    if (payload.startsWith("q_")) return startFromQuote(env, chat, uid, payload.slice(2), kb);
    const wl = (await getSettings(env)).welcome;
    return send(env, chat, wl ? esc(wl) : "<b>ကြိုဆိုပါတယ်!</b>\nStars · TON · Premium ကို ဒီမှာ ဝယ်ယူနိုင်ပါတယ်။\n\n<b>ဝယ်မယ်</b> ကိုနှိပ်ပြီး စတင်ပါ။ အသုံးပြုနည်းကို Features မှာ ကြည့်ပါ။", kb);
  }
  if (text === "Features" || text === "/help") return send(env, chat, featuresText(isAdmin));
  if (text === "/myid") return send(env, chat, `<b>သင့် Telegram ID</b>\n<code>${uid}</code>`);
  if (isAdmin && ADMIN_LABELS.has(text)) await setState(env, uid, {}); // a button press cancels any half-finished step
  if (isAdmin && text === "Settings") return settingsMenu(env, chat);
  if (isAdmin && text === "Back") return send(env, chat, "Main menu", adminKb);
  if (isAdmin && SET_ITEMS[text]) {
    await setState(env, uid, { step: "setset", key: SET_ITEMS[text] });
    return settingPrompt(env, chat, SET_ITEMS[text]);
  }
  if (isAdmin && text === "Receipt ကြည့်") return previewReceipts(env, chat);
  if (isAdmin && (text === "Admin စီမံ" || text === "/admins")) return adminsMenu(env, chat, uid);
  if (isAdmin && text.startsWith("/addadmin")) {
    const id = text.trim().split(/\s+/)[1];
    return id ? addAdmin(env, chat, uid, id) : adminsMenu(env, chat, uid);
  }
  if (isAdmin && text.startsWith("/removeadmin")) return removeAdmin(env, chat, uid, text.trim().split(/\s+/)[1]);
  // Fragment (Stars auto) - the Fragment button opens an inline menu; the old commands still work too
  if (isAdmin && text === "Fragment") return fragMenu(env, chat);
  if (isAdmin && text === "/fragsetup") return fragHelp(env, chat);
  if (isAdmin && text.startsWith("/setfragment")) {
    const body = text.replace(/^\/setfragment(?:@\w+)?\s*/, "");
    return body ? saveFragment(env, chat, m, body) : fragHelp(env, chat);
  }
  if (isAdmin && text === "/clearfragment") {
    await env.DB.delete("fragment");
    return send(env, chat, N.ok("Fragment session ဖျက်ပြီးပါပြီ", "Secret ထည့်ထားရင် အဲ့ဒါကို ဆက်သုံးပါမယ်။"));
  }
  if (isAdmin && text.startsWith("/fragcheck")) return fragTest(env, chat, text.trim().split(/\s+/)[1]);
  if (isAdmin && text === "/setup") {
    const ok = await setupCommands(env);
    return send(env, chat, ok ? N.ok("Command menu သတ်မှတ်ပြီးပါပြီ", "Input box ဘေးက Menu ခလုတ်မှာ ပေါ်ပါပြီ။") : N.err("Command menu သတ်မှတ်လို့ မရပါ"));
  }
  if (text === "ဝယ်မယ်") return send(env, chat, "<b>ဘာဝယ်ချင်ပါသလဲ?</b>\nအောက်က ရွေးပါ", mainMenu);
  if (text === "စျေးနှုန်း") { const c = await getCfg(env); return sendRich(env, chat, priceRich(c), priceTable(c)); }
  if (text === "Admin") return send(env, chat, `<b>Admin ကို ဆက်သွယ်ရန်</b>\n${esc((await getSettings(env)).contact || "@your_admin_username")}`);
  if (text === "ကျွန်တော့် Order") {
    const os = await listOrders(env, (o) => o.uid === uid);
    return sendRich(env, chat, [rpara("သင့် Order များ", true), ...ordersRich(os)], "<b>သင့် Order များ</b>\n" + ordersTable(os));
  }
  if (isAdmin && (text === "/balance" || text === "Balance" || text === "Star Balance")) {
    const r = await api(env, "getMyStarBalance", {});
    const stars = r.ok ? `${r.result.amount} Stars` : "-";
    let ton = "-", addr = "";
    if (env.TON_MNEMONIC) {
      try {
        const w = await getWallet(env);
        addr = w.wallet.address.toString({ bounceable: false });
        ton = fromNano(await w.contract.getBalance()).replace(/(\.\d{3})\d+$/, "$1") + " TON"; // 3 decimals, never rounded up
      } catch {}
    }
    const rows = [["Bot Stars", stars], ["Hot wallet", ton]];
    return sendRich(env, chat,
      [rpara("Balance", true), rtable(["Wallet", "Balance"], rows), ...(r.ok ? [] : [rpara(`Stars: ${r.description || "error"}`)])],
      "<b>Balance</b>\n<pre>" + rows.map(([k, v]) => k.padEnd(14) + esc(v)).join("\n") + "</pre>",
      addr ? { reply_markup: { inline_keyboard: [[{ text: "Show On TonViewer", url: `https://tonviewer.com/${encodeURIComponent(addr)}` }]] } } : {});
  }
  if (isAdmin && (text === "/groups" || text.startsWith("/allowgroup") || text.startsWith("/removegroup"))) {
    const [c, gid] = text.trim().split(/\s+/);
    if (c === "/allowgroup" && gid) {
      const r = await api(env, "getChat", { chat_id: gid });
      if (!r.ok) return send(env, chat, N.err("Group ID မမှန်ပါ", `Bot က အဲ့ group ထဲ မရှိသေးနိုင်ပါ။\n${esc(r.description || "")}`));
      await allowGroup(env, r.result.id, r.result.title);
      const pr = await postPanel(env, r.result.id);
      return send(env, chat, N.ok("Group ခွင့်ပြုပြီးပါပြီ", `<b>${esc(r.result.title || "")}</b>\n<code>${r.result.id}</code>`) + (pr.ok ? "" : "\n\n" + N.warn("Panel မတင်နိုင်ပါ", "Bot ကို group admin လုပ်ပေးပါ။")));
    }
    if (c === "/removegroup" && gid) {
      const had = await blockGroup(env, gid);
      return send(env, chat, had ? N.ok("ခွင့်ပြုချက် ရုပ်သိမ်းပြီးပါပြီ", `<code>${esc(gid)}</code>`) : N.err("စာရင်းထဲ မတွေ့ပါ", "ဒီ ID က ခွင့်ပြုထားတဲ့ Group မဟုတ်ပါ။"));
    }
    const g = await allowedGroups(env);
    const rows = Object.entries(g).map(([id, title]) => [String(title).slice(0, 30), id]);
    return sendRich(env, chat,
      [rpara("ခွင့်ပြုထားတဲ့ Group များ", true), ...(rows.length ? [rtable(["Group", "ID"], rows)] : [rpara("မရှိသေးပါ")]), rpara("ထည့်: /allowgroup <id> · ဖြုတ်: /removegroup <id>")],
      "<b>ခွင့်ပြုထားတဲ့ Group များ</b>\n" + (rows.length ? "<pre>" + rows.map(([t, id]) => `${esc(t)}\n  ${id}`).join("\n") + "</pre>" : "မရှိသေးပါ") + "\nထည့်: /allowgroup &lt;id&gt; · ဖြုတ်: /removegroup &lt;id&gt;");
  }
  if (isAdmin && (text === "Connect" || text === "Group Panel")) return connectMenu(env, chat, uid);
  if (isAdmin && text === "Pin Update") {
    await refreshPins(env);
    return send(env, chat, N.ok("Pin update ပြီးပါပြီ", "Chat အပေါ်ဆုံးမှာ ကြည့်ပါ။"));
  }
  if (isAdmin && text === "Rate သတ်မှတ်") {
    const cfg = await getCfg(env);
    const rows = Object.entries(RATE_KEYS).map(([k, v]) => [{ text: v.label, callback_data: `rate:${k}` }]);
    return sendRich(env, chat, [...rateRich(cfg, "MMK Rate"), rpara("ပြောင်းချင်တာ ရွေးပါ:")], "<b>MMK Rate</b>\n" + rateTable(cfg) + "ပြောင်းချင်တာ ရွေးပါ:", { reply_markup: { inline_keyboard: rows } });
  }
  if (isAdmin && text.startsWith("/setrate")) {
    const [, k, v] = text.trim().split(/\s+/);
    return saveRate(env, chat, k, v);
  }
  if (isAdmin && (text === "/hotwallet" || text === "Hot Wallet")) {
    try {
      const list = await walletReport(env);
      const act = list.find((w) => w.active) || list[0];
      if (act.error) throw new Error(act.error);
      const addr = act.addr, balStr = act.bal;
      const name = (w) => (w.ver === "v5" ? "W5" : "V4R2") + (w.active ? " bot uses this" : "");
      // Native Telegram table (Bot API 10.1 rich message)
      let html = "<h3>Hot Wallet</h3>" +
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
          warn = `${other.ver === "v4" ? "V4R2" : "W5"} wallet မှာ ${other.bal} TON ရှိနေပါတယ် (Bot သုံးနေတဲ့ wallet မှာ ${balStr} TON ပဲရှိ)။ ဒီ address ကို ဖြည့်ထားတာဆိုရင် Worker secret TON_WALLET_VERSION=${other.ver === "v4" ? "v4" : "v5"} ထည့်ပြီး deploy လုပ်ပါ။`;
          html += `<p>${esc(warn)}</p>`;
        }
      }
      html += "<p>ဒီ address ကို TON ဖြည့်ပါ</p>" +
        // buttons inside the message bubble
        `<tg-button-row align="center"><tg-button type="copy_text" style="primary" text="${esc(addr)}">Copy Address</tg-button></tg-button-row>` +
        `<tg-button-row align="center"><tg-button type="copy_text" style="success" text="${esc(balStr)}">Copy Balance</tg-button></tg-button-row>`;
      const kb = {
        inline_keyboard: [
          [{ text: "Copy Address", copy_text: { text: addr } }],
          [{ text: "Copy Balance", copy_text: { text: balStr } }],
        ],
      };
      const r = await api(env, "sendRichMessage", { chat_id: chat, rich_message: { html } });
      if (r && r.ok) return;
      // fallback: old text box if rich messages are unavailable
      const w1 = 24;
      const a1 = addr.slice(0, 24), a2 = addr.slice(24);
      const row = (x) => "│ " + x.padEnd(w1) + " │";
      const line = "─".repeat(w1 + 2);
      const table = ["┌" + line + "┐", row("HOT WALLET (TON)"), "├" + line + "┤", row("Address"), row(a1), row(a2), "├" + line + "┤", row("Balance"), row(balStr + " TON"), "└" + line + "┘"].join("\n");
      return send(env, chat, `<pre>${esc(table)}</pre>${warn ? "\n" + esc(warn) : ""}\nဒီ address ကို TON ဖြည့်ပါ`, { reply_markup: kb });
    } catch (e) {
      return send(env, chat, `${esc(e.message)}`);
    }
  }
  // Admin direct send: "5 UQ..." or "/sendton 5 UQ..." -> hot wallet sends TON immediately
  if (isAdmin) {
    const mm = text.trim().match(DIRECT_SEND_RE);
    if (mm) return adminQuickSend(env, chat, m.message_id, mm[1], mm[2]);
  }
  if (isAdmin && (text === "Pending" || text === "/pending")) {
    const os = await listOrders(env, (o) => ["pending", "approved", "check"].includes(o.status));
    return sendRich(env, chat, [rpara("Pending Orders", true), ...ordersRich(os)], "<b>Pending Orders</b>\n" + ordersTable(os));
  }

  const st = await getState(env, uid);

  if (st.step === "connect" && isAdmin && text) {
    const gid = text.trim();
    if (!/^-?\d{5,}$/.test(gid)) return send(env, chat, N.err("Group ID မမှန်ပါ", "ဂဏန်းပဲ ဖြစ်ရပါမယ် (ဥပမာ <code>-1001234567890</code>)။ ပြန်ပို့ပါ။"));
    return connectGroup(env, chat, uid, gid);
  }
  if (st.step === "addadmin" && isAdmin && text) return addAdmin(env, chat, uid, text);
  if (st.step === "setset" && isAdmin && text) return saveSetting(env, chat, uid, st.key, text.trim());
  if (st.step === "fragset" && isAdmin && text) { await setState(env, uid, {}); return saveFragment(env, chat, m, text); }
  if (st.step === "fragtest" && isAdmin && text) { await setState(env, uid, {}); return fragTest(env, chat, text.trim()); }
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
        return send(env, chat, N.err("Wallet address မမှန်ပါ", "ပြန်စစ်ပြီး ပို့ပါ။"));
      }
    } else if (st.product === "stars") {
      if (!/^@?[A-Za-z0-9_]{4,32}$/.test(st.target)) return send(env, chat, N.err("@username မမှန်ပါ", "ဥပမာ <code>@myname</code> - ပြန်ပို့ပါ။"));
      st.target = "@" + st.target.replace(/^@/, "");
      const chk = await checkStarsUser(env, st.target, st.qty);
      if (chk.ok === false) return send(env, chat, N.err("ဒီ username ကို Telegram မှာ ရှာမတွေ့ပါ", `${esc(st.target)}\nစာလုံးပေါင်း ပြန်စစ်ပြီး မှန်တဲ့ @username ပြန်ပို့ပါ။`));
      st.tname = chk.ok ? chk.name : "";
    }
    st.step = "pay";
    await setState(env, uid, st);
    return sendAddrEcho(env, chat, st, false);
  }

  // wrong address? sending a new one before the screenshot replaces it (and shows it again)
  if (st.step === "pay" && text && !text.startsWith("/") && (st.product === "ton" || st.product === "stars")) {
    const t = text.trim();
    let valid = false;
    if (st.product === "ton") { try { Address.parse(t); valid = true; } catch {} }
    else valid = /^@[A-Za-z0-9_]{4,32}$/.test(t);
    if (!valid) return send(env, chat, N.err("address / @username မမှန်ပါ", "ငွေလွှဲပြီးပြီဆိုရင် screenshot (ပုံ) ပို့ပါ။"));
    if (st.product === "stars") {
      const chk = await checkStarsUser(env, t, st.qty);
      if (chk.ok === false) return send(env, chat, N.err("ဒီ username ကို Telegram မှာ ရှာမတွေ့ပါ", `${esc(t)}\nစာလုံးပေါင်း ပြန်စစ်ပြီး ပြန်ပို့ပါ။`));
      st.tname = chk.ok ? chk.name : "";
    }
    st.target = t;
    await setState(env, uid, st);
    return sendAddrEcho(env, chat, st, true);
  }

  if (st.step === "pay" && m.photo) {
    const id = Date.now().toString(36);
    const order = { id, uid, username: m.from.username || "", ...st, status: "pending" };
    await env.DB.put(`ord:${id}`, JSON.stringify(order));
    await setState(env, uid, {});
    await sendCard(env, chat, order, `<b>Order #${id} လက်ခံပြီးပါပြီ</b>\nAdmin စစ်ဆေးပြီး ဆောင်ရွက်ပေးပါမယ်။`);
    const fileId = m.photo[m.photo.length - 1].file_id;
    // 1) the payment screenshot  2) the order details as a table card (rich message) with the buttons inside it
    await eachAdmin(env, async (aid) => {
      await api(env, "sendPhoto", { chat_id: aid, photo: fileId, caption: `Order #${id} · payment screenshot` });
      await sendRich(env, aid, adminRich(order), adminCard(order), {
        reply_markup: {
          inline_keyboard: [[
            { text: "Approve", callback_data: `ok:${id}` },
            { text: "Reject", callback_data: `no:${id}` },
          ], ...cardRows(order)],
        },
      });
    });
    return;
  }

  return send(env, chat, N.info("ပြန်စရန် လိုပါတယ်", "/start နှိပ်ပြီး ပြန်စပါ။"));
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
    return send(env, chat, "<b>Package ရွေးပါ</b>", { reply_markup: { inline_keyboard: rows } });
  }

  if (act === "pkg") {
    const p = PRICES[a].find((x) => x.id === b);
    const n = quote(await getCfg(env), a, p);
    if (!n) return send(env, chat, N.warn("စျေး မသတ်မှတ်ရသေးပါ", "ဒီ package ရဲ့ စျေးကို Admin က သတ်မှတ်ဖို့ လိုပါတယ်။ Admin ကို ဆက်သွယ်ပါ။"));
    const st = { step: "target", product: a, ...p, price: fmt(n) }; // price is locked at order time
    if (a === "premium") {
      st.target = String(uid); // Premium is gifted to the buyer's own account
      st.step = "pay";
      await setState(env, uid, st);
      await detailCard(env, chat, "Order အချက်အလက်", [["Item", p.label], ["Price", String(st.price).replace("ကျပ် ", "") + " MMK"], ["To", "own account"]]);
      return send(env, chat, await payInfo(env));
    }
    await setState(env, uid, st);
    const ask = a === "stars" ? "Stars လက်ခံမယ့် @username ကို ပို့ပါ:" : "သင့် TON wallet address ကို ပို့ပါ:";
    return send(env, chat, ask);
  }

  // ---- admin actions ----
  if (!(await isAdminId(env, uid))) return;

  if (act === "gallow") {
    const r = await api(env, "getChat", { chat_id: a });
    await allowGroup(env, a, r.ok ? r.result.title : a);
    const pr = await postPanel(env, a);
    return send(env, chat, N.ok("Group ခွင့်ပြုပြီးပါပြီ", `<b>${esc(r.ok ? r.result.title || "" : a)}</b>`) + (pr.ok ? "" : "\n\n" + N.warn("Panel မတင်နိုင်ပါ", "Bot ကို group admin လုပ်ပေးပါ။")));
  }
  if (act === "fr") {
    if (a === "set") {
      await setState(env, uid, { step: "fragset" });
      return send(env, chat, "<b>Fragment session</b>\nCookie-Editor က Export (JSON) လုပ်ထားတဲ့စာကို paste လုပ်ပို့ပါ။ (လမ်းညွှန်ကို ကြည့်ပါ)\nသင့်စာကို Bot က ချက်ချင်းဖျက်ပါမယ်။");
    }
    if (a === "test") {
      await setState(env, uid, { step: "fragtest" });
      return send(env, chat, "<b>Fragment စမ်းသပ်ခြင်း</b>\nစမ်းမယ့် @username ကို ပို့ပါ။ Quote ကြည့်ရုံပါ၊ ဘာမှ မပေးပါ။");
    }
    if (a === "help") return fragHelp(env, chat);
    if (a === "clear") {
      await env.DB.delete("fragment");
      return send(env, chat, N.ok("Fragment session ဖျက်ပြီးပါပြီ"));
    }
    return;
  }
  if (act === "adel") return removeAdmin(env, chat, uid, a);
  if (act === "gdisc") {
    const had = await blockGroup(env, a);
    return send(env, chat, had ? N.ok("Disconnect လုပ်ပြီးပါပြီ", `<code>${esc(a)}</code>`) : N.info("Connect မလုပ်ထားပါ", "ဒီ group က Connect စာရင်းထဲ မရှိပါ။"));
  }
  if (act === "gpost") {
    const r = await postPanel(env, a);
    return send(env, chat, r.ok ? N.ok("Group ထဲ panel တင်ပြီးပါပြီ") : N.warn("Panel မတင်နိုင်ပါ", `${esc(r.description)}\nBot က group ထဲမှာ ရှိသေးလား စစ်ပါ။`));
  }

  if (act === "rate") {
    if (!RATE_KEYS[a]) return;
    await setState(env, uid, { step: "setrate", key: a });
    return send(env, chat, `<b>${RATE_KEYS[a].ask}</b> (MMK)\nဂဏန်းနဲ့ ပို့ပါ။ ဥပမာ <code>120</code>`);
  }

  const order = await env.DB.get(`ord:${b || a}`, "json");
  if (!order) return;

  if (act === "fno") {
    await env.DB.delete(`fq:${order.id}`);
    return send(env, chat, N.warn("Quote ပယ်ဖျက်ပါပြီ", `Order #${order.id} - Approve ပြန်နှိပ်ရင် quote အသစ်ရပါမယ်။`));
  }
  if (act === "fpay") {
    if (order.status !== "pending") return send(env, chat, N.info(`Order #${order.id} ကိုင်ပြီးသားပါ`, `Status: ${STATUS[order.status] || order.status}`));
    const fq = await env.DB.get(`fq:${order.id}`, "json");
    if (!fq) return send(env, chat, N.warn("Quote သက်တမ်းကုန်ပါပြီ", "Order ရဲ့ Approve ကို ပြန်နှိပ်ပါ။"));
    return fragmentFulfil(env, chat, q, order, fq);
  }

  if (act === "no") {
    if (["done", "sending", "rejected"].includes(order.status))
      return send(env, chat, N.info(`Order #${order.id} ကိုင်ပြီးသားပါ`, `Status: ${STATUS[order.status] || order.status}`));
    order.status = "rejected";
    await env.DB.put(`ord:${order.id}`, JSON.stringify(order));
    await sendCard(env, order.uid, order, `<b>Order #${order.id} ငြင်းပယ်ခံရပါတယ်</b>\nအကြောင်းရင်း သိလိုရင် Admin ကို ဆက်သွယ်ပါ။`);
    return refreshCard(env, q, order);
  }

  if (act === "ok") {
    if (order.status !== "pending")
      return send(env, chat, N.info(`Order #${order.id} ကိုင်ပြီးသားပါ`, `Status: ${STATUS[order.status] || order.status}`));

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
          ? `${esc(e.message)}\nပြင်ပြီး Approve ပြန်နှိပ်နိုင်ပါတယ်။`
          : N.err("TON ပို့ရာမှာ error", `${esc(e.message)}\nပြန်မပို့ခင် tonviewer.com မှာ hot wallet ရဲ့ transaction ကို အရင်စစ်ပါ (ထပ်ပို့မိမှာ စိုးလို့ ပိတ်ထားပါတယ်)။`));
      }
      order.status = "done";
      await env.DB.put(`ord:${order.id}`, JSON.stringify(order));
      await sendTonReceipt(env, order.uid, order);
      await touchPins(env);
      return refreshCard(env, q, order);
    }

    if (order.product === "premium") {
      const bal = await api(env, "getMyStarBalance", {});
      if (bal.ok && bal.result.amount < order.stars)
        return send(env, chat, N.warn("Bot Stars မလုံလောက်ပါ", `လိုအပ်: ${order.stars} Stars · ရှိ: ${bal.result.amount} Stars\nStars ဖြည့်ပြီးမှ ပြန် Approve လုပ်ပါ။`));
      const r = await api(env, "giftPremiumSubscription", {
        user_id: order.uid,
        month_count: order.months,
        star_count: order.stars,
        text: "ဝယ်ယူအားပေးမှုအတွက် ကျေးဇူးတင်ပါတယ်!",
      });
      if (!r.ok) return send(env, chat, N.err("Premium gift မအောင်မြင်ပါ", `${esc(r.description || "")}\nBot မှာ Stars လုံလောက်လား စစ်ပါ။`));
      order.status = "done";
      await env.DB.put(`ord:${order.id}`, JSON.stringify(order));
      await sendCard(env, order.uid, order, `<b>Order #${order.id} - Premium ${order.months} လ ပို့ပြီးပါပြီ</b>`);
      await touchPins(env);
      return refreshCard(env, q, order);
    }
    // Stars via Fragment: quote, then pay + deliver automatically (a safety rule can still ask the admin to tap Pay)
    if (order.product === "stars" && (await fragConfig(env))) {
      let fq = null;
      try {
        fq = await fragmentQuote(env, order);
        await env.DB.put(`fq:${order.id}`, JSON.stringify(fq), { expirationTtl: 900 });
      } catch (e) {
        fq = null; // nothing was paid yet -> safe to fall back to the manual flow below
        await send(env, chat, N.warn("Fragment auto မရပါ", `${esc(e.message)}\nManual နည်းနဲ့ ဆက်သွားပါမယ်။ (cookie/hash သက်တမ်းကုန်နေနိုင်ပါတယ်)`));
      }
      if (fq) {
        const why = fragAutoBlock(env, await getCfg(env), order, fq);
        if (why) {
          await send(env, chat, N.warn("Auto မပို့သေးပါ", `${esc(why)}\nစစ်ပြီးမှ Pay နှိပ်ပါ။`));
          return fragQuoteCard(env, chat, order, fq, true);
        }
        return fragmentFulfil(env, chat, q, order, fq);
      }
    }
    // Stars / TON: fulfil manually (Fragment / your wallet), then press Done
    order.status = "approved";
    await env.DB.put(`ord:${order.id}`, JSON.stringify(order));
    await refreshCard(env, q, order);
    return sendRich(env, chat,
      [rpara(`Order #${order.id} - ${itemName(order)}`, true), rtable(["Field", "Details"], [["Item", itemName(order)], ["Wallet", String(order.target)]]), rpara("Fragment / wallet ကနေ ပို့ပြီးရင် Successfully နှိပ်ပါ။")],
      `<b>Order #${order.id}</b> - ${esc(itemName(order))}\n<code>${esc(order.target)}</code>\nFragment / wallet ကနေ ပို့ပြီးရင် Successfully နှိပ်ပါ။`,
      { reply_markup: { inline_keyboard: [[{ text: "Successfully", callback_data: `done:${order.id}` }], ...cardRows(order)] } });
  }

  if (act === "done") {
    if (order.status === "done" || order.status === "rejected")
      return send(env, chat, N.info(`Order #${order.id} ကိုင်ပြီးသားပါ`, `Status: ${STATUS[order.status] || order.status}`));
    order.status = "done";
    await env.DB.put(`ord:${order.id}`, JSON.stringify(order));
    if (order.product === "stars") await sendStarReceipt(env, order.uid, order, await getSettings(env));
    else if (order.product === "ton") await sendTonReceipt(env, order.uid, order);
    else await sendCard(env, order.uid, order, `<b>Order #${order.id} ပို့ပြီးပါပြီ</b>`);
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

// toncenter error -> readable text (the real reason is in the response body, not in e.message)
function tonErr(step, e) {
  const d = e && e.response && e.response.data;
  const why = d ? String(d.error || (typeof d === "string" ? d : JSON.stringify(d))).slice(0, 300) : (e && e.message) || String(e);
  return new Error(`[${step}] ${why}`);
}

async function sendTon(env, to, amountTon, comment) {
  const { key, contract } = await getWallet(env);
  const value = toNano(String(amountTon));
  // read-only calls: nothing has been broadcast yet, so retry and mark failures as safe
  const read = async (step, fn) => {
    for (let i = 0; ; i++) {
      try { return await fn(); } catch (e) {
        if (i >= 2) { const err = tonErr(step, e); err.safe = true; throw err; }
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  };
  const bal = await read("balance", () => contract.getBalance());
  if (bal < value + toNano("0.05")) {
    const err = new Error(`Hot wallet balance မလုံလောက်ပါ (${fromNano(bal)} TON)`);
    err.safe = true;
    throw err;
  }
  const seqno = await read("seqno", () => contract.getSeqno());
  let sendError = null;
  try {
    await contract.sendTransfer({
      secretKey: key.secretKey,
      seqno,
      sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
      messages: [internal({ to: Address.parse(to), value, bounce: false, body: comment })],
    });
  } catch (e) {
    sendError = tonErr("send", e); // may still have reached the network: confirm by seqno below
  }
  // wait (up to ~30s) until the wallet seqno increases; a failed poll must not fail the order
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    try { if ((await contract.getSeqno()) > seqno) return; } catch (e) { console.log("seqno poll", e && e.message); }
  }
  throw sendError || new Error("[confirm] 30s အတွင်း အတည်မပြုနိုင်ပါ");
}


// ---------- Stars via Fragment (UNOFFICIAL web API) ----------
// Telegram's Bot API cannot send Stars to a user, so Stars are bought on fragment.com (paid in TON from the hot wallet).
// Needs the Fragment web session of an account whose connected wallet is THIS hot wallet:
//   FRAGMENT_COOKIE = Cookie header of a logged-in fragment.com request, FRAGMENT_HASH = the "hash" in its /api?hash=... URL.
// Cookies expire; when Fragment refuses, the bot falls back to the manual Done flow, so orders are never blocked.
// Config comes from the bot itself (/setfragment, stored in KV - no laptop / secrets needed) or from the secrets above.
async function fragConfig(env) {
  const c = await env.DB.get("fragment", "json");
  if (c && c.cookie && c.hash) return c;
  return env.FRAGMENT_COOKIE && env.FRAGMENT_HASH ? { cookie: env.FRAGMENT_COOKIE, hash: env.FRAGMENT_HASH } : null;
}
// Run this on fragment.com/stars/buy (logged in): it copies the "/setfragment ..." message for you.
// Same browser family as the phone that exported the cookie (Firefox Android); Fragment ties the session to it
const FRAG_UA = "Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0";
const FRAG_BOOKMARKLET = String.raw`javascript:(async()=>{var h=(document.documentElement.innerHTML.match(/\/api\?hash=([0-9a-f]+)/)||[])[1];var c=document.cookie;if(!h){alert('hash not found - open fragment.com/stars/buy while logged in');return;}if(c.indexOf('stel_')<0){alert('cookies are hidden (HttpOnly) - this way does not work');return;}var t='/setfragment '+h+'|'+c;try{await navigator.clipboard.writeText(t);alert('Copied - paste it in the bot chat');}catch(e){prompt('Copy this and send it to the bot',t);}})()`;

async function fragRpc(env, method, params) {
  const cfg = await fragConfig(env);
  if (!cfg) throw new Error("Fragment session မထည့်ရသေးပါ (/fragsetup)");
  const r = await fetch(`https://fragment.com/api?hash=${encodeURIComponent(cfg.hash)}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
      accept: "application/json, text/javascript, */*; q=0.01",
      "x-requested-with": "XMLHttpRequest",
      origin: "https://fragment.com",
      referer: "https://fragment.com/stars/buy",
      "x-aj-referer": "https://fragment.com/stars/buy",
      "accept-language": "en-US,en;q=0.5",
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "cors",
      "user-agent": FRAG_UA,
      cookie: cfg.cookie,
    },
    body: new URLSearchParams({ method, ...params }).toString(),
  });
  let j;
  try { j = await r.json(); } catch { throw new Error(`Fragment ဖြေချက် မဖတ်နိုင်ပါ (HTTP ${r.status}) - cookie/hash မှားနေ (သို့) သက်တမ်းကုန်နေနိုင်`); }
  if (!j || j.error || j.ok === false) {
    const err = new Error(`[${method}] ` + String((j && j.error) || "Fragment error") + `\nHTTP ${r.status} · server: ${r.headers.get("server") || "-"} · cf-ray: ${r.headers.get("cf-ray") || "-"}\n${JSON.stringify(j).slice(0, 300)}`);
    err.fromFragment = true;
    throw err;
  }
  return j;
}

// Customer-side check: does this @username exist on Telegram, and what is its display name? (Nothing is paid.)
// Returns { ok:true, name } | { ok:false } (user not found) | { skipped:true } (no Fragment session / Fragment down -> never block the customer)
// t.me/<username> is public: it shows the display name for a real account and a "Contact @x" stub for an unused name.
// No login, cookie or Fragment session needed. Anything unclear -> { skipped:true } so customers are never blocked by a parsing problem.
async function tmeLookup(username) {
  const r = await fetch(`https://t.me/${encodeURIComponent(username)}`, { headers: { "user-agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36" } });
  if (!r.ok) return { skipped: true };
  const html = await r.text();
  const dec = (t) => String(t).replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0*39;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).trim();
  const og = (html.match(/<meta property="og:title" content="([^"]*)"/) || [])[1];
  const tt = (html.match(/<div class="tgme_page_title"[^>]*>([\s\S]*?)<\/div>/) || [])[1];
  const extra = dec((html.match(/<div class="tgme_page_extra"[^>]*>([\s\S]*?)<\/div>/) || [])[1] || "");
  if (tt) {
    if (/subscriber|member/i.test(extra)) return { ok: false }; // a channel / group can't receive Stars
    const name = dec(tt);
    return name ? { ok: true, name } : { skipped: true };
  }
  if (og && /^Telegram: Contact @/i.test(dec(og))) return { ok: false };
  return { skipped: true };
}
async function checkStarsUser(env, target, qty) {
  try {
    const t = await tmeLookup(String(target).replace(/^@/, ""));
    if (!t.skipped) return t;
  } catch (e) { console.log("tmeLookup failed", e && e.message); }
  if (!(await fragConfig(env))) return { skipped: true };
  try {
    const username = String(target).replace(/^@/, "");
    const found = await fragRpc(env, "searchStarsRecipient", { query: username, quantity: String(qty || 50) });
    const f = found && found.found;
    if (f && f.recipient) return { ok: true, name: String(f.name || "") };
    return { ok: false };
  } catch (e) {
    if (e && e.fromFragment && /no .*(user|account)|not found|not exist|invalid/i.test(e.message)) return { ok: false };
    console.log("checkStarsUser skipped", e && e.message);
    return { skipped: true };
  }
}

// Steps 1-3 only (find recipient, create request, get the payment quote). Nothing is paid here.
async function fragmentQuote(env, order) {
  const username = String(order.target).replace(/^@/, "");
  const qty = Number(order.qty);
  const found = await fragRpc(env, "searchStarsRecipient", { query: username, quantity: String(qty) });
  const rec = found.found && found.found.recipient;
  if (!rec) throw new Error("Fragment မှာ ဒီ username ကို ရှာမတွေ့ပါ");
  const init = await fragRpc(env, "initBuyStarsRequest", { recipient: rec, quantity: String(qty) });
  if (!init.req_id) throw new Error("Fragment request id မရပါ");
  const { key, wallet } = await getWallet(env);
  const account = {
    address: wallet.address.toRawString(),
    chain: "-239",
    walletStateInit: beginCell().store(storeStateInit(wallet.init)).endCell().toBoc().toString("base64"),
    publicKey: Buffer.from(key.publicKey).toString("hex"),
  };
  const device = { platform: "iphone", appName: "Tonkeeper", appVersion: "5.0.14", maxProtocolVersion: 2, features: ["SendTransaction", { name: "SendTransaction", maxMessages: 4 }] };
  const link = await fragRpc(env, "getBuyStarsLink", {
    id: init.req_id, transaction: "1", show_sender: "0", account: JSON.stringify(account), device: JSON.stringify(device),
  });
  const tx = link.transaction;
  const msg = tx && tx.messages && tx.messages[0];
  if (!msg || !msg.address || !msg.amount || !msg.payload) throw new Error("Fragment payment quote မရပါ (Fragment ထဲမှာ hot wallet ကို Connect လုပ်ထားလား စစ်ပါ)");
  return {
    reqId: init.req_id, username, qty,
    name: (found.found && found.found.name) || "",
    address: msg.address, nano: String(BigInt(msg.amount)), payload: msg.payload,
    validUntil: Number(tx.validUntil || tx.valid_until || 0),
  };
}

// Quote card for the admin: who gets the Stars, exact TON cost, rough profit. withPay=false -> test only.
async function fragQuoteCard(env, chat, o, fq, withPay) {
  const cfg = await getCfg(env);
  const tonCost = fromNano(fq.nano);
  const rows = [
    ["Item", `${fq.qty} Stars`],
    ["To", `@${fq.username}` + (fq.name ? ` (${fq.name})` : "")],
    ["Fragment", tonCost + " TON"],
  ];
  if (cfg.ton) rows.push(["≈ Cost", Math.round(Number(tonCost) * cfg.ton).toLocaleString("en-US") + " MMK"]);
  if (o) {
    rows.push(["Customer", o.price.replace("ကျပ် ", "") + " MMK"]);
    const paid = Number(String(o.price).replace(/[^\d]/g, ""));
    if (cfg.ton && paid) rows.push(["≈ Profit", (paid - Math.round(Number(tonCost) * cfg.ton)).toLocaleString("en-US") + " MMK"]);
  }
  rows.push(["Note", withPay ? "Pay နှိပ်မှ ပို့မယ်" : "Test only - ဘာမှမပေးပါ"]);
  const head = withPay ? `Order #${o.id} - Fragment quote` : "Fragment test quote";
  const kb = withPay ? { reply_markup: { inline_keyboard: [[{ text: `Pay ${tonCost} TON`, callback_data: `fpay:${o.id}` }, { text: "Cancel", callback_data: `fno:${o.id}` }]] } } : {};
  return sendRich(env, chat, [rpara(head, true), rtable(["Field", "Details"], rows)],
    `<b>${esc(head)}</b>\n<pre>` + rows.map(([k, v]) => k.padEnd(9) + ": " + esc(v)).join("\n") + "</pre>", kb);
}

// Step 4: pay Fragment's quote from the hot wallet (destination + payload come from Fragment).
async function sendFragmentPayment(env, fq) {
  let msg;
  try {
    msg = internal({ to: Address.parse(fq.address), value: BigInt(fq.nano), bounce: true, body: Cell.fromBase64(fq.payload) });
  } catch (e) {
    const err = new Error("Fragment payment data မှားနေပါတယ်: " + e.message);
    err.safe = true;
    throw err;
  }
  const { key, contract } = await getWallet(env);
  const value = BigInt(fq.nano);
  const bal = await contract.getBalance();
  if (bal < value + toNano("0.05")) {
    const err = new Error(`Hot wallet balance မလုံလောက်ပါ (${fromNano(bal)} TON၊ လိုအပ်: ${fromNano(value)} TON + fee)`);
    err.safe = true;
    throw err;
  }
  const seqno = await contract.getSeqno();
  await contract.sendTransfer({ secretKey: key.secretKey, seqno, sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, messages: [msg] });
  let sent = false;
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    if ((await contract.getSeqno()) > seqno) { sent = true; break; }
  }
  let after = null;
  if (sent) {
    try {
      if (!env.TONCENTER_KEY) await new Promise((r) => setTimeout(r, 1200)); // toncenter without a key: 1 request/second
      after = await contract.getBalance();
    } catch {}
  }
  return { before: bal, after };
}

// When to NOT pay automatically. Optional secrets: FRAGMENT_MAX_TON (max TON per order), FRAGMENT_CONFIRM=1 (always ask first).
// If the TON rate (Rate) is set, an order whose Fragment cost is higher than what the customer paid is also held back.
function fragAutoBlock(env, cfg, o, fq) {
  if (String(env.FRAGMENT_CONFIRM || "") === "1") return "FRAGMENT_CONFIRM=1 - Pay ကို ကိုယ်တိုင်နှိပ်ရန် သတ်မှတ်ထားပါတယ်";
  const cost = Number(fromNano(fq.nano));
  const max = Number(env.FRAGMENT_MAX_TON) || 0;
  if (max && cost > max) return `Fragment cost ${cost} TON က ကန့်သတ်ချက် ${max} TON ကျော်နေပါတယ်`;
  const paid = Number(String(o.price).replace(/[^\d]/g, ""));
  if (cfg.ton && paid && cost * cfg.ton > paid)
    return `Fragment cost (≈ ${Math.round(cost * cfg.ton).toLocaleString("en-US")} MMK) က customer ပေးတဲ့ ${paid.toLocaleString("en-US")} MMK ထက် များနေပါတယ် (ရှုံးမယ်)`;
  return "";
}

// Pay Fragment's quote from the hot wallet and tell the customer. The order is locked ("sending") first so it can never be paid twice.
async function fragmentFulfil(env, chat, q, order, fq) {
  if (fq.validUntil && fq.validUntil < Math.floor(Date.now() / 1000) + 20) {
    await env.DB.delete(`fq:${order.id}`);
    return send(env, chat, N.warn("Fragment quote သက်တမ်းကုန်တော့မှာပါ", "Order ရဲ့ Approve ပြန်နှိပ်ပြီး quote အသစ်ယူပါ။"));
  }
  order.status = "sending";
  await env.DB.put(`ord:${order.id}`, JSON.stringify(order));
  let pay;
  try {
    pay = await sendFragmentPayment(env, fq);
  } catch (e) {
    order.status = e.safe ? "pending" : "check";
    await env.DB.put(`ord:${order.id}`, JSON.stringify(order));
    if (!e.safe) {
      await env.DB.delete(`fq:${order.id}`);
      return send(env, chat, N.err("TON ပို့ရာမှာ error", `${esc(e.message)}\nပြန်မပို့ခင် tonviewer.com မှာ hot wallet ရဲ့ transaction ကို အရင်စစ်ပါ (ထပ်ပို့မိမှာ စိုးလို့ ပိတ်ထားပါတယ်)။`));
    }
    await send(env, chat, N.warn(esc(e.message), "ပြင်ပြီး Pay ပြန်နှိပ်ပါ (quote သက်တမ်းမကုန်သေးရင်)။"));
    return fragQuoteCard(env, chat, order, fq, true);
  }
  await env.DB.delete(`fq:${order.id}`);
  order.status = "done";
  await env.DB.put(`ord:${order.id}`, JSON.stringify(order));
  const stg = await getSettings(env);
  const { wallet } = await getWallet(env);
  const tv = [{ text: "View on Ton Viewer", url: `https://tonviewer.com/${wallet.address.toString({ bounceable: false })}` }];
  if (!order.admin) await sendStarReceipt(env, order.uid, order, stg, { name: fq.name }, { reply_markup: { inline_keyboard: [tv] } });
  await touchPins(env);
  await sendStarReceipt(env, chat, order, stg, { name: fq.name, nano: fq.nano, admin: true, before: pay.before, after: pay.after }, { reply_markup: { inline_keyboard: [tv] } });
  return q ? refreshCard(env, q, order) : undefined;
}

// ---------- Fragment menu (inline buttons, used by Fragment in Settings) ----------
async function fragMenu(env, chat) {
  const c = await env.DB.get("fragment", "json");
  const on = !!(await fragConfig(env));
  const rows = [
    ["Status", on ? "on" : "off"],
    ["Session", c ? stamp(c.at) : on ? "secret" : "-"],
    ["Auto pay", String(env.FRAGMENT_CONFIRM || "") === "1" ? "Pay ခလုတ်နဲ့ မေး" : "Approve နှိပ်တာနဲ့ auto"],
    ["Max TON", env.FRAGMENT_MAX_TON || "-"],
  ];
  return detailCard(env, chat, "Fragment (Stars auto)", rows, "Session ထည့်ထားမှ Approve နှိပ်တာနဲ့ Stars ကို auto ပို့ပါမယ်။", {
    reply_markup: { inline_keyboard: [
      [{ text: "Session ထည့်မယ်", callback_data: "fr:set" }, { text: "စမ်းမယ်", callback_data: "fr:test" }],
      [{ text: "လမ်းညွှန်", callback_data: "fr:help" }, { text: "ဖျက်မယ်", callback_data: "fr:clear" }],
    ] },
  });
}
async function fragHelp(env, chat) {
  return send(env, chat,
    "<b>Fragment session ထည့်နည်း (ဖုန်းနဲ့)</b>\n" +
    "Chrome က HttpOnly cookie ကို မပေးဖတ်လို့ Firefox နဲ့ လုပ်ရပါမယ်။\n" +
    "1) Firefox (Android) ကို install လုပ်ပါ → Menu → Add-ons → <b>Cookie-Editor</b> ကို ထည့်ပါ\n" +
    "2) Firefox မှာ fragment.com/stars/buy ကိုဖွင့်ပြီး Telegram နဲ့ login ဝင်ပါ (Connect Telegram)\n" +
    "3) Menu → Extensions → Cookie-Editor ကိုဖွင့်ပါ → <b>Export</b> (JSON) ကိုနှိပ်ပါ (clipboard ထဲ ရောက်ပါမယ်)\n" +
    "4) Bot မှာ Fragment → Session ထည့်မယ် → paste လုပ်ပို့ပါ (Bot က သင့်စာကို ချက်ချင်းဖျက်ပါမယ်)\n" +
    "5) စမ်းမယ် နဲ့ စမ်းကြည့်ပါ\n\n" +
    "Cookie ထဲမှာ <code>stel_ssid</code> <code>stel_token</code> ပါရင် မှန်ပါတယ်။");
}
async function saveFragment(env, chat, m, raw) {
  const body = String(raw).replace(/^\/setfragment(?:@\w+)?\s*/, "").trim();
  api(env, "deleteMessage", { chat_id: chat, message_id: m.message_id }).catch(() => {}); // the cookie must not stay in the chat
  // Accepted: "hash|cookie header", a plain cookie header, or the JSON that the Cookie-Editor extension exports.
  let hash = "", cookie = body;
  const bar = body.indexOf("|");
  if (bar > 0 && /^[0-9a-f]{8,64}$/i.test(body.slice(0, bar).trim())) { hash = body.slice(0, bar).trim(); cookie = body.slice(bar + 1).trim(); }
  if (cookie.startsWith("[")) {
    try {
      const list = JSON.parse(cookie).filter((c) => c && c.name && (!c.domain || String(c.domain).includes("fragment.com")));
      cookie = list.map((c) => `${c.name}=${c.value}`).join("; ");
    } catch {
      return send(env, chat, N.err("JSON မဖတ်နိုင်ပါ", "Cookie-Editor ရဲ့ Export ကို အပြည့်အစုံ ကူးပြီး ပြန်ပို့ပါ။"));
    }
  }
  if (cookie.indexOf("stel_") < 0) return send(env, chat, N.err("ပုံစံ မမှန်ပါ", "Fragment → လမ်းညွှန် အတိုင်း ပြန်လုပ်ပါ။"));
  if (!hash) {
    // with a complete cookie the page itself gives the right hash
    try {
      const r = await fetch("https://fragment.com/stars/buy", { headers: { cookie, "user-agent": FRAG_UA } });
      hash = ((await r.text()).match(/\/api\?hash=([0-9a-f]+)/) || [])[1] || "";
    } catch {}
    if (!hash) return send(env, chat, N.err("Hash မတွေ့ပါ", "Cookie မပြည့်စုံ (သို့) သက်တမ်းကုန်နေနိုင်ပါတယ်။ Fragment မှာ login ဝင်ထားတာ စစ်ပြီး Export ပြန်လုပ်ပါ။"));
  }
  await env.DB.put("fragment", JSON.stringify({ hash, cookie, at: Date.now() }));
  const names = cookie.split(";").map((x) => x.trim().split("=")[0]).filter(Boolean).join(", ");
  return send(env, chat, N.ok("Fragment session သိမ်းပြီးပါပြီ", `သင့်စာကို chat ထဲက ဖျက်ပြီးပါပြီ။\nCookie: <code>${esc(names)}</code>\nFragment → စမ်းမယ် နဲ့ စမ်းကြည့်ပါ။`));
}
async function fragTest(env, chat, un) {
  if (!(await fragConfig(env))) return send(env, chat, N.warn("Fragment session မထည့်ရသေးပါ", "Fragment ခလုတ်ကနေ ထည့်ပါ။"));
  if (!un || !/^@?[A-Za-z0-9_]{4,32}$/.test(un)) return send(env, chat, N.err("@username မမှန်ပါ", "ပြန်စစ်ပြီး ပို့ပါ။"));
  try {
    const fq = await fragmentQuote(env, { target: un, qty: 50 });
    return fragQuoteCard(env, chat, null, fq, false);
  } catch (e) {
    // diagnostics: cookie NAMES only (never values) + hash length, to see what the saved session is missing
    const c = await fragConfig(env);
    const names = c ? String(c.cookie).split(";").map((x) => x.trim().split("=")[0]).filter(Boolean).join(", ") : "-";
    // is the session still logged in when fetched from the Worker? (page shows Log Out / own hash)
    let login = "-";
    try {
      const r = await fetch("https://fragment.com/stars/buy", { headers: { cookie: c.cookie, "user-agent": FRAG_UA } });
      const t = await r.text();
      const h2 = (t.match(/\/api\?hash=([0-9a-f]+)/) || [])[1] || "";
      login = `HTTP ${r.status} · logged-in: ${/Log Out|logout/i.test(t) ? "yes" : "NO"} · hash ${h2 === c.hash ? "same" : "DIFFERENT"}`;
    } catch (x) { login = "fetch fail: " + esc(x.message); }
    return send(env, chat, `${esc(e.message)}\n\nCookie: <code>${esc(names)}</code>\nHash: ${c ? String(c.hash).length : 0} လုံး\nWorker view: ${login}`);
  }
}
