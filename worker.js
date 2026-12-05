// Cloudflare Worker: Telegram verification + rewards + withdrawals
// Bindings:  KV namespace  -> CONFIG
//            Secrets       -> BOT_TOKEN, ADMIN_KEY, FIREBASE_SA (full service-account JSON)
//            Variable      -> PROJECT_ID (e.g. earn-app-7e02b)

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type,x-admin-key",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
};
const DEF = { botUsername: "", minWd: 15, reward: { channel: 2, referral: 3 }, channels: [] };

const enc = (s) => new TextEncoder().encode(s);
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", ...CORS } });
const rand = (n = 8) => [...crypto.getRandomValues(new Uint8Array(n))].map((x) => "abcdefghijklmnopqrstuvwxyz0123456789"[x % 36]).join("");
const I = (n) => ({ integerValue: String(Math.trunc(n)) });
const S = (v) => ({ stringValue: String(v) });
const N = (f) => Number(f?.integerValue ?? f?.doubleValue ?? 0);
const str = (f) => f?.stringValue ?? "";
const hv = (note, a) => ({ mapValue: { fields: { t: I(Date.now()), a: I(a), n: S(note), k: S(rand()) } } });
const tasksOf = (f) => f?.tasks?.mapValue?.fields || {};
const hasDone = (tasks, id) => !!tasks[`c${id}`]?.mapValue?.fields?.verified?.booleanValue;
const base = (env) => `https://firestore.googleapis.com/v1/projects/${env.PROJECT_ID}/databases/(default)/documents`;
const docName = (env, p) => `projects/${env.PROJECT_ID}/databases/(default)/documents/${p}`;

/* ---------- config (stored in KV, edited from admin panel) ---------- */
async function getCfg(env) {
  const c = await env.CONFIG.get("cfg", "json");
  return c ? { ...DEF, ...c } : DEF;
}
function clean(b) {
  const channels = (b.channels || []).filter((c) => c.name && c.chat).slice(0, 10)
    .map((c, i) => ({ id: i + 1, name: String(c.name).slice(0, 40), url: String(c.url || "").slice(0, 200), chat: String(c.chat).trim() }));
  return {
    botUsername: String(b.botUsername || "").replace("@", "").trim(),
    minWd: Math.max(1, +b.minWd || 15),
    reward: { channel: +b.reward?.channel || 2, referral: +b.reward?.referral || 3 },
    channels,
  };
}

/* ---------- Firebase (service account -> access token) ---------- */
let tok = null, tokExp = 0;
const b64uBuf = (buf) => {
  let s = ""; new Uint8Array(buf).forEach((b) => (s += String.fromCharCode(b)));
  return btoa(s).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
};
const b64u = (s) => b64uBuf(enc(s));
const pemToBuf = (p) => Uint8Array.from(atob(p.replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0)).buffer;

async function gToken(env) {
  if (tok && Date.now() < tokExp - 60000) return tok;
  const sa = JSON.parse(env.FIREBASE_SA);
  const now = Math.floor(Date.now() / 1000);
  const h = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const p = b64u(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const key = await crypto.subtle.importKey("pkcs8", pemToBuf(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = b64uBuf(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc(`${h}.${p}`)));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${h}.${p}.${sig}`,
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("Firebase auth failed. Check FIREBASE_SA.");
  tok = j.access_token; tokExp = Date.now() + j.expires_in * 1000;
  return tok;
}
async function fsDoc(env, path) {
  const t = await gToken(env);
  const r = await fetch(`${base(env)}/${path}`, { headers: { authorization: "Bearer " + t } });
  if (r.status === 404) return null;
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || "Database error");
  return j;
}
async function fsCommit(env, writes) {
  const t = await gToken(env);
  const r = await fetch(`${base(env)}:commit`, {
    method: "POST", headers: { authorization: "Bearer " + t, "content-type": "application/json" },
    body: JSON.stringify({ writes }),
  });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error?.message || "Write failed, try again"); }
}

/* ---------- checks ---------- */
async function auth(env, b) {
  const c = await fsDoc(env, `credentials/${b.username}`);
  if (!c || str(c.fields.hash) !== b.token) throw new Error("Please login again");
  return b.username;
}

// Telegram Login Widget signature check
async function verifyTg(env, tg) {
  if (!tg || !tg.hash || !tg.id) return false;
  if (Date.now() / 1000 - Number(tg.auth_date) > 86400) return false;
  const check = Object.keys(tg).filter((k) => k !== "hash").sort().map((k) => `${k}=${tg[k]}`).join("\n");
  const secret = await crypto.subtle.digest("SHA-256", enc(env.BOT_TOKEN));
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc(check)));
  return [...mac].map((x) => x.toString(16).padStart(2, "0")).join("") === tg.hash;
}

// Is this Telegram user a member of the channel? Bot must be admin in that channel.
async function tgStatus(env, chat, uid) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getChatMember?chat_id=${encodeURIComponent(chat)}&user_id=${uid}`);
  const j = await r.json();
  if (!j.ok) throw new Error("Bot cannot check this channel. Make the bot an admin there.");
  return j.result.status;
}

/* ---------- actions ---------- */
async function claim(env, cfg, b) {
  const u = await auth(env, b);
  const ch = cfg.channels.find((c) => c.id === Number(b.ch));
  if (!ch) throw new Error("Channel not found");
  if (!(await verifyTg(env, b.tg))) throw new Error("Telegram connection expired. Connect again.");
  const st = await tgStatus(env, ch.chat, b.tg.id);
  if (!["member", "administrator", "creator"].includes(st)) throw new Error("Join the channel first, then verify");

  const f = (await fsDoc(env, `users/${u}`))?.fields || {};
  const tasks = tasksOf(f);
  if (hasDone(tasks, ch.id)) throw new Error("Already verified");

  const r = cfg.reward.channel;
  const allDone = cfg.channels.every((c) => c.id === ch.id || hasDone(tasks, c.id));
  const ref = str(f.referrerUser);
  const giveRef = allDone && ref && !f.referralRewarded?.booleanValue;

  const fields = {
    tasks: { mapValue: { fields: { [`c${ch.id}`]: { mapValue: { fields: {
      verified: { booleanValue: true }, verifiedAt: { timestampValue: new Date().toISOString() } } } } } } },
    tg: { mapValue: { fields: { id: S(b.tg.id), username: S(b.tg.username || "") } } },
  };
  const mask = [`tasks.c${ch.id}`, "tg"];
  if (giveRef) { fields.referralRewarded = { booleanValue: true }; mask.push("referralRewarded"); }

  const writes = [{
    update: { name: docName(env, `users/${u}`), fields },
    updateMask: { fieldPaths: mask },
    updateTransforms: [
      { fieldPath: "balance", increment: I(r) },
      { fieldPath: "totalEarned", increment: I(r) },
      { fieldPath: "history", appendMissingElements: { values: [hv(`Joined ${ch.name}`, r)] } },
    ],
  }];
  if (giveRef) writes.push({ transform: { document: docName(env, `users/${ref}`), fieldTransforms: [
    { fieldPath: "balance", increment: I(cfg.reward.referral) },
    { fieldPath: "totalEarned", increment: I(cfg.reward.referral) },
    { fieldPath: "totalRefers", increment: I(1) },
    { fieldPath: "history", appendMissingElements: { values: [hv(`Referral reward for ${u}`, cfg.reward.referral)] } },
  ] } });

  await fsCommit(env, writes);
  return { ok: true, credited: r };
}

async function withdraw(env, cfg, b) {
  const u = await auth(env, b);
  const amount = Math.floor(Number(b.amount));
  const upi = String(b.upi || "").trim();
  if (!(amount >= cfg.minWd)) throw new Error(`Minimum withdrawal is ₹${cfg.minWd}`);
  if (!/^[a-zA-Z0-9._-]{2,64}@[a-zA-Z]{2,32}$/.test(upi)) throw new Error("Enter a valid UPI ID");

  const d = await fsDoc(env, `users/${u}`);
  if (!d) throw new Error("Account not found");
  if (N(d.fields.balance) < amount) throw new Error("Not enough balance");

  const id = rand(20);
  await fsCommit(env, [
    { transform: { document: docName(env, `users/${u}`), fieldTransforms: [
        { fieldPath: "balance", increment: I(-amount) },
        { fieldPath: "wdIds", appendMissingElements: { values: [S(id)] } } ] },
      currentDocument: { updateTime: d.updateTime } },           // fails if balance changed meanwhile
    { update: { name: docName(env, `withdrawals/${id}`), fields: {
        username: S(u), upi: S(upi), amount: I(amount), status: S("Pending") } },
      currentDocument: { exists: false },
      updateTransforms: [{ fieldPath: "createdAt", setToServerValue: "REQUEST_TIME" }] },
  ]);
  return { ok: true };
}

/* ---------- router ---------- */
export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    const path = new URL(req.url).pathname;
    try {
      const cfg = await getCfg(env);

      if (req.method === "GET" && path === "/config") {
        return json({ botUsername: cfg.botUsername, minWd: cfg.minWd, reward: cfg.reward,
          channels: cfg.channels.map(({ id, name, url }) => ({ id, name, url })) });
      }

      if (path === "/admin/config") {
        if (req.headers.get("x-admin-key") !== env.ADMIN_KEY) return json({ error: "Wrong admin key" }, 401);
        if (req.method === "GET") return json(cfg);
        const next = clean(await req.json());
        await env.CONFIG.put("cfg", JSON.stringify(next));
        return json({ ok: true, cfg: next });
      }

      if (req.method !== "POST") return json({ error: "Not found" }, 404);
      const b = await req.json();
      if (path === "/claim") return json(await claim(env, cfg, b));
      if (path === "/withdraw") return json(await withdraw(env, cfg, b));
      return json({ error: "Not found" }, 404);
    } catch (e) {
      return json({ error: e.message || "Server error" }, 400);
    }
  },
};
