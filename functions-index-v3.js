// functions/index.js (v3)  — Firebase Cloud Functions, Node 20, Blaze plan
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const crypto = require("crypto");

admin.initializeApp();
const db = admin.firestore();
const FV = admin.firestore.FieldValue;
const TS = admin.firestore.Timestamp;
const BOT_TOKEN = defineSecret("BOT_TOKEN");
const ADMIN_KEY = defineSecret("ADMIN_KEY");

const SAFE_TOTAL = 13;            // 4x4 board with 3 mines => 13 safe tiles
const MULT_STEP = 1.3, MULT_CAP = 25;
const DEF = {
  botUsername: "", minWd: 15, reward: { channel: 2, referral: 3 }, channels: [],
  game: { minBet: 1, winChance: 0.005 },
};
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type,x-admin-key",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
};
const CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const rand = (n = 8) => Array.from(crypto.randomBytes(n), (b) => CHARS[b % CHARS.length]).join("");
const err = (m) => { throw new Error(m); };
const money = (n) => Math.round(n * 100) / 100;
const entry = (n, a) => ({ t: Date.now(), a, n, k: rand() });
const multAt = (k) => (k <= 0 ? 1 : Math.min(MULT_CAP, money(Math.pow(MULT_STEP, k))));
const chance = () => crypto.randomInt(1e9) / 1e9;
const ALL = Array.from({ length: 16 }, (_, i) => i);
function pickMines(exclude, n = 3) {
  const pool = ALL.filter((t) => !exclude.includes(t)), out = [];
  while (out.length < n && pool.length) out.push(pool.splice(crypto.randomInt(pool.length), 1)[0]);
  return out;
}

/* ---------- config (Firestore config/app, edited from admin Setup tab) ---------- */
async function getCfg() {
  const s = await db.doc("config/app").get();
  const d = s.exists ? s.data() : {};
  return { ...DEF, ...d, game: { ...DEF.game, ...(d.game || {}) } };
}
function clean(b) {
  const channels = (b.channels || []).filter((c) => c.name && c.chat).slice(0, 10)
    .map((c, i) => ({ id: i + 1, name: String(c.name).slice(0, 40), url: String(c.url || "").slice(0, 200), chat: String(c.chat).trim() }));
  return {
    botUsername: String(b.botUsername || "").replace("@", "").trim(),
    minWd: Math.max(1, +b.minWd || 15),
    reward: { channel: +b.reward?.channel || 2, referral: +b.reward?.referral || 3 },
    channels,
    game: {
      minBet: Math.max(0.5, +b.game?.minBet || 1),
      winChance: Math.min(0.5, Math.max(0.0001, +b.game?.winChance || 0.005)),
    },
  };
}
const publicCfg = (c) => ({ botUsername: c.botUsername, minWd: c.minWd, reward: c.reward, game: c.game,
  channels: c.channels.map(({ id, name, url }) => ({ id, name, url })) });

/* ---------- Telegram Mini App initData check (proves who the user is) ---------- */
function verifyInit(initData) {
  const p = new URLSearchParams(initData || "");
  const hash = p.get("hash");
  if (!hash) err("Open this app inside Telegram");
  p.delete("hash");
  const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN.value()).digest();
  const sig = crypto.createHmac("sha256", secret).update(check).digest("hex");
  if (sig !== hash) err("Telegram login invalid. Reopen the app.");
  if (Date.now() / 1000 - Number(p.get("auth_date")) > 86400) err("Session expired. Reopen the app.");
  return JSON.parse(p.get("user"));
}

/* ---------- real channel membership check ---------- */
async function tgStatus(chat, uid) {
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN.value()}/getChatMember?chat_id=${encodeURIComponent(chat)}&user_id=${uid}`);
  const j = await r.json();
  if (!j.ok) err("Bot cannot check this channel. Make the bot an admin there.");
  return j.result.status;
}

/* ---------- user ---------- */
async function getOrCreate(tu, start) {
  const u = "tg" + tu.id, ref = db.doc(`users/${u}`);
  if (!(await ref.get()).exists) {
    let referrer = "";
    if (start && /^[A-Z0-9]{4,12}$/.test(start)) {
      const rc = await db.doc(`refcodes/${start}`).get();
      if (rc.exists && rc.data().username !== u) referrer = rc.data().username;
    }
    const code = rand(7);
    const name = [tu.first_name, tu.last_name].filter(Boolean).join(" ").slice(0, 40) || u;
    await db.runTransaction(async (t) => {
      if ((await t.get(ref)).exists) return;
      t.set(ref, { username: u, displayName: name, refCode: code, referrerUser: referrer, referralRewarded: false,
        balance: 0, totalEarned: 0, totalRefers: 0, totalWithdrawn: 0, tasks: {}, wdIds: [], history: [],
        tg: { id: tu.id, username: tu.username || "" }, createdAt: FV.serverTimestamp() });
      t.set(db.doc(`refcodes/${code}`), { username: u });
    });
  }
  return { u, d: (await ref.get()).data() };
}

function publicUser(u, d) {
  const tasks = d.tasks || {};
  return {
    id: u, displayName: d.displayName, refCode: d.refCode, balance: d.balance || 0,
    totalEarned: d.totalEarned || 0, totalWithdrawn: d.totalWithdrawn || 0, totalRefers: d.totalRefers || 0,
    hasReferrer: !!d.referrerUser, referralRewarded: !!d.referralRewarded,
    verified: Object.keys(tasks).filter((k) => tasks[k]?.verified).map((k) => Number(k.slice(1))),
    history: (d.history || []).slice(-20).reverse(),
  };
}

async function gameView(gameId) {
  if (!gameId) return null;
  const s = await db.doc(`games/${gameId}`).get();
  if (!s.exists || s.data().status !== "active") return null;
  const g = s.data();
  return { id: gameId, bet: g.bet, picks: g.picks, mult: multAt(g.picks.length) };
}

/* ---------- actions ---------- */
async function me(cfg, b) {
  const tu = verifyInit(b.initData);
  const { u, d } = await getOrCreate(tu, b.start);
  const snaps = await Promise.all((d.wdIds || []).slice(-15).map((id) => db.doc(`withdrawals/${id}`).get()));
  const withdrawals = snaps.filter((s) => s.exists).map((s) => {
    const w = s.data();
    return { amount: w.amount, upi: w.upi, status: w.status, at: w.createdAt?.toDate?.().toISOString() || "" };
  }).reverse();
  return { cfg: publicCfg(cfg), user: publicUser(u, d), withdrawals, game: await gameView(d.activeGame) };
}

async function claim(cfg, b) {
  const tu = verifyInit(b.initData), u = "tg" + tu.id;
  const ch = cfg.channels.find((c) => c.id === Number(b.ch));
  if (!ch) err("Channel not found");
  const st = await tgStatus(ch.chat, tu.id);
  if (!["member", "administrator", "creator"].includes(st)) err("Join the channel first, then verify");

  const r = cfg.reward.channel, ref = db.doc(`users/${u}`);
  await db.runTransaction(async (t) => {
    const s = await t.get(ref);
    if (!s.exists) err("Open the app again to set up your account");
    const d = s.data(), tasks = d.tasks || {};
    if (tasks[`c${ch.id}`]?.verified) err("Already verified");
    const allDone = cfg.channels.every((c) => c.id === ch.id || tasks[`c${c.id}`]?.verified);
    const rewardRef = allDone && d.referrerUser && !d.referralRewarded;
    t.update(ref, {
      [`tasks.c${ch.id}`]: { verified: true, verifiedAt: TS.now() },
      balance: FV.increment(r), totalEarned: FV.increment(r),
      history: FV.arrayUnion(entry(`Joined ${ch.name}`, r)),
      ...(rewardRef ? { referralRewarded: true } : {}),
    });
    if (rewardRef) {
      const rr = cfg.reward.referral;
      t.update(db.doc(`users/${d.referrerUser}`), {
        balance: FV.increment(rr), totalEarned: FV.increment(rr), totalRefers: FV.increment(1),
        history: FV.arrayUnion(entry("Referral reward", rr)),
      });
    }
  });
  return { ok: true, credited: r };
}

async function withdraw(cfg, b) {
  const tu = verifyInit(b.initData), u = "tg" + tu.id;
  const amount = money(Number(b.amount)), upi = String(b.upi || "").trim();
  if (!(amount >= cfg.minWd)) err(`Minimum withdrawal is ₹${cfg.minWd}`);
  if (!/^[a-zA-Z0-9._-]{2,64}@[a-zA-Z]{2,32}$/.test(upi)) err("Enter a valid UPI ID");
  const ref = db.doc(`users/${u}`), id = rand(20).toLowerCase();
  await db.runTransaction(async (t) => {
    const s = await t.get(ref);
    if (!s.exists) err("Account not found");
    if ((s.data().balance || 0) < amount) err("Not enough balance");
    if (s.data().activeGame) err("Finish your current game first");
    t.update(ref, { balance: FV.increment(-amount), wdIds: FV.arrayUnion(id) });
    t.set(db.doc(`withdrawals/${id}`), { username: u, upi, amount, status: "Pending", createdAt: FV.serverTimestamp() });
  });
  return { ok: true };
}

/* ---------- 4x4 mines game (outcome decided on the server, never sent to the client) ---------- */
async function gameStart(cfg, b) {
  const tu = verifyInit(b.initData), u = "tg" + tu.id;
  const bet = money(Number(b.bet)), g = cfg.game;
  if (!(bet >= g.minBet)) err(`Minimum bet is ₹${g.minBet}`);
  const ref = db.doc(`users/${u}`), gid = rand(20).toLowerCase();
  const won = chance() < g.winChance;
  await db.runTransaction(async (t) => {
    const s = await t.get(ref);
    if (!s.exists) err("Open the app again");
    const d = s.data();
    if (d.activeGame) err("Finish your current game first");
    if ((d.balance || 0) < bet) err("Not enough balance");
    t.update(ref, { balance: FV.increment(-bet), activeGame: gid });
    t.set(db.doc(`games/${gid}`), { username: u, bet, won, picks: [], status: "active", createdAt: FV.serverTimestamp() });
  });
  return { game: { id: gid, bet, picks: [], mult: 1 } };
}

async function gameReveal(b) {
  const tu = verifyInit(b.initData), u = "tg" + tu.id;
  const tile = Number(b.tile);
  if (!Number.isInteger(tile) || tile < 0 || tile > 15) err("Invalid tile");
  const gref = db.doc(`games/${String(b.gameId || "")}`), uref = db.doc(`users/${u}`);
  return db.runTransaction(async (t) => {
    const gs = await t.get(gref);
    if (!gs.exists || gs.data().username !== u) err("Game not found");
    const g = gs.data();
    if (g.status !== "active") err("This game is already finished");
    if (g.picks.includes(tile)) err("Tile already open");

    if (!g.won) {                                   // losing round: the tile is a mine
      const mines = [tile, ...pickMines([tile], 2)];
      t.update(gref, { status: "lost" });
      t.update(uref, { activeGame: FV.delete(), history: FV.arrayUnion(entry("Mines: bet lost", -g.bet)) });
      return { lost: true, tile, mines };
    }

    const picks = [...g.picks, tile], mult = multAt(picks.length);
    if (picks.length >= SAFE_TOTAL) {               // board cleared: auto cashout
      const payout = money(g.bet * mult), profit = money(payout - g.bet);
      t.update(gref, { picks, status: "cashed", payout });
      t.update(uref, { activeGame: FV.delete(), balance: FV.increment(payout),
        totalEarned: FV.increment(profit), history: FV.arrayUnion(entry(`Mines win ${mult}x`, profit)) });
      return { cashed: true, payout, mult, mines: pickMines(picks, 3) };
    }
    t.update(gref, { picks });
    return { safe: true, tile, mult };
  });
}

async function gameCashout(b) {
  const tu = verifyInit(b.initData), u = "tg" + tu.id;
  const gref = db.doc(`games/${String(b.gameId || "")}`), uref = db.doc(`users/${u}`);
  return db.runTransaction(async (t) => {
    const gs = await t.get(gref);
    if (!gs.exists || gs.data().username !== u) err("Game not found");
    const g = gs.data();
    if (g.status !== "active") err("This game is already finished");
    if (!g.picks.length) err("Open at least one tile before cashing out");
    const mult = multAt(g.picks.length), payout = money(g.bet * mult), profit = money(payout - g.bet);
    t.update(gref, { status: "cashed", payout });
    t.update(uref, { activeGame: FV.delete(), balance: FV.increment(payout),
      totalEarned: FV.increment(profit), history: FV.arrayUnion(entry(`Mines win ${mult}x`, profit)) });
    return { cashed: true, payout, mult, mines: pickMines(g.picks, 3) };
  });
}

/* ---------- HTTP entry point: https://asia-south1-earn-app-7e02b.cloudfunctions.net/api ---------- */
exports.api = onRequest(
  { region: "asia-south1", secrets: [BOT_TOKEN, ADMIN_KEY], invoker: "public" },
  async (req, res) => {
    Object.entries(CORS).forEach(([k, v]) => res.set(k, v));
    if (req.method === "OPTIONS") return res.status(204).end();
    try {
      const cfg = await getCfg();
      const path = req.path.replace(/\/$/, "");

      if (req.method === "GET" && path === "/config") return res.json(publicCfg(cfg));

      if (path === "/admin/config") {
        if (req.get("x-admin-key") !== ADMIN_KEY.value()) return res.status(401).json({ error: "Wrong admin key" });
        if (req.method === "GET") return res.json(cfg);
        const next = clean({ ...cfg, ...(req.body || {}) });
        await db.doc("config/app").set(next);
        return res.json({ ok: true, cfg: next });
      }

      if (req.method !== "POST") return res.status(404).json({ error: "Not found" });
      const b = req.body || {};
      if (path === "/me") return res.json(await me(cfg, b));
      if (path === "/claim") return res.json(await claim(cfg, b));
      if (path === "/withdraw") return res.json(await withdraw(cfg, b));
      if (path === "/game/start") return res.json(await gameStart(cfg, b));
      if (path === "/game/reveal") return res.json(await gameReveal(b));
      if (path === "/game/cashout") return res.json(await gameCashout(b));
      return res.status(404).json({ error: "Not found" });
    } catch (e) {
      return res.status(400).json({ error: e.message || "Server error" });
    }
  }
);
      
