// «Qui és qui?» en directe. Una persona porta el control (i també juga):
// llança les preguntes, acaba el temps, ensenya els vots i revela qui és.
// Fases: answer (tothom respon) → reveal, resposta a resposta:
//   stage 0 tothom vota · stage 1 es veuen els vots · stage 2 es revela l'autor → summary
//
// GET  /api/live?name=X  → estat comú + el que pot veure aquest jugador
// POST /api/live { action, name, ... }
//   claim { force }                 passar a portar el control
//   start { qid, secs }             (control) llança una pregunta
//   answer { id, text }             resposta (es pot corregir fins al final)
//   end { id }                      (control) acaba el temps ara
//   vote { id, i, guess }           vot de qui és la resposta i
//   votes { id, i }                 (control) tanca la votació i ensenya els vots
//   reveal { id, i }                (control) revela l'autor; punts als que l'han encertat
//   next { id, i }                  (control) resposta següent
//   resetScores                     (control) classificació i preguntes fetes a zero
//   undo { id }                     (control) desfà l'últim pas (també els punts)
//   bots                            (control) mode prova: 3 jugadors ficticis responen o voten
//   react { emoji }                 reacció que surt flotant a tots els mòbils
//   final / lobby                   (control) ensenya el podi a tothom / torna a la llista de preguntes
//   start admet qid "custom" amb { text } per a una pregunta inventada al moment

const EMOJIS = ["😂", "😱", "🔥", "👏", "🤔", "❤️"];
const BOTS = ["Bot Pep", "Bot Rita", "Bot Lola"];
const BOT_TEXT = ["Una cosa molt secreta", "Pizza amb pinya", "Cantar a la dutxa", "Els dilluns al matí", "Un unicorn", "No ho diré mai", "Els Teletubbies", "Fer puzles de 5.000 peces"];
const QIDS = ["concert", "petit", "feina", "mania", "talent", "plat", "serie", "odi", "por", "altra", "dibuix", "secret"];
const TTL = 60 * 60 * 48;
const GRACE = 4000;
const K = {
  state: "qq:state",
  ans: id => `qq:ans:${id}`,
  order: id => `qq:order:${id}`,
  votes: (id, i) => `qq:votes:${id}:${i}`,
  award: (id, i) => `qq:award:${id}:${i}`,
  pts: "qq:pts",
  asked: "qq:asked",
  host: "qq:host",
  seen: "qq:seen",
  react: "qq:react",
  stats: "qq:stats",
};

// Funciona amb Upstash (KV_REST_API_URL / UPSTASH_REDIS_REST_URL) o amb qualsevol Redis (REDIS_URL / KV_URL).
let tcp = null;
function conf() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) return { url, token };
  const r = process.env.REDIS_URL || process.env.KV_URL;
  return r ? { redisUrl: r } : null;
}
async function redis(c, cmd) {
  if (c.redisUrl) {
    if (!tcp) {
      const { createClient } = require("redis");
      tcp = createClient({ url: c.redisUrl });
      tcp.on("error", () => {});
      await tcp.connect();
    }
    return tcp.sendCommand(cmd.map(String));
  }
  const r = await fetch(c.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${c.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(j.error || `Redis ${r.status}`);
  return j.result;
}

const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const keyOf = n => clean(n, 40).toLocaleLowerCase("ca").normalize("NFD").replace(/[̀-ͯ]/g, "");
const parse = s => { try { return s ? JSON.parse(s) : null; } catch (e) { return null; } };
const hash = flat => { const o = {}; for (let i = 0; flat && i < flat.length; i += 2) o[flat[i]] = flat[i + 1]; return o; };

async function getState(c) { return parse(await redis(c, ["GET", K.state])); }
async function putState(c, s) { await redis(c, ["SET", K.state, JSON.stringify(s), "EX", TTL]); }

// Quan s'acaba el temps, es fixa un únic ordre de respostes per a tothom.
async function advance(c, s, now) {
  if (!s || s.phase !== "answer" || now < s.ends) return s;
  const keys = Object.keys(hash(await redis(c, ["HGETALL", K.ans(s.id)])));
  for (let i = keys.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [keys[i], keys[j]] = [keys[j], keys[i]]; }
  await redis(c, ["SET", K.order(s.id), JSON.stringify(keys), "NX", "EX", TTL]);
  const order = parse(await redis(c, ["GET", K.order(s.id)])) || [];
  const fresh = await getState(c);
  if (fresh && fresh.id === s.id && fresh.phase === "answer") {
    Object.assign(fresh, order.length ? { phase: "reveal", i: 0, stage: 0 } : { phase: "summary" });
    await putState(c, fresh);
    return fresh;
  }
  return fresh;
}

async function applyDeltas(c, deltas, sign) {
  for (const d of deltas) {
    const k = keyOf(d.name);
    if (d.p) {
      const o = parse(await redis(c, ["HGET", K.pts, k])) || { name: d.name, p: 0 };
      o.p = Math.max(0, o.p + sign * d.p); o.name = d.name;
      await redis(c, ["HSET", K.pts, k, JSON.stringify(o)]);
    }
    const st = parse(await redis(c, ["HGET", K.stats, k])) || { name: d.name, right: 0, fooled: 0, guessed: 0, answers: 0 };
    for (const f of ["right", "fooled", "guessed", "answers"]) st[f] = Math.max(0, st[f] + sign * (d[f] || 0));
    await redis(c, ["HSET", K.stats, k, JSON.stringify(st)]);
  }
}

async function scores(c) {
  return Object.values(hash(await redis(c, ["HGETALL", K.pts])))
    .map(parse).filter(Boolean).sort((a, b) => b.p - a.p || a.name.localeCompare(b.name));
}

async function view(c, name, now) {
  let s = await advance(c, await getState(c), now);
  const me = keyOf(name);
  if (me) { await redis(c, ["HSET", K.seen, me, JSON.stringify({ name: clean(name, 40), t: now })]); await redis(c, ["EXPIRE", K.seen, TTL]); }
  const online = Object.values(hash(await redis(c, ["HGETALL", K.seen]))).map(parse)
    .filter(x => x && now - x.t < 15000).map(x => x.name).sort((a, b) => a.localeCompare(b));
  const host = parse(await redis(c, ["GET", K.host]));
  const out = { ok: true, now, state: null, scores: await scores(c), asked: (await redis(c, ["SMEMBERS", K.asked])) || [], host: host ? host.name : "", amHost: !!host && host.k === me, online };
  out.reacts = ((await redis(c, ["LRANGE", K.react, 0, 30])) || []).map(parse).filter(r => r && now - r.t < 8000);
  if (!s) return out;
  out.state = { id: s.id, qid: s.qid, qtext: s.qtext || "", ends: s.ends, phase: s.phase, i: s.i, stage: s.stage || 0 };
  if (s.phase === "final") {
    out.stats = Object.values(hash(await redis(c, ["HGETALL", K.stats]))).map(parse).filter(Boolean);
    return out;
  }
  const ans = hash(await redis(c, ["HGETALL", K.ans(s.id)]));
  const people = Object.entries(ans).map(([k, v]) => ({ k, ...parse(v) }));
  out.count = people.length;
  if (s.phase === "answer") {
    out.mine = ans[me] ? parse(ans[me]).text : "";
    out.answered = people.map(p => p.name);
    return out;
  }
  const order = parse(await redis(c, ["GET", K.order(s.id)])) || [];
  out.total = order.length;
  out.players = people.map(p => ({ k: p.k, name: p.name })).sort((a, b) => a.name.localeCompare(b.name));
  if (s.phase === "reveal") {
    const cur = people.find(p => p.k === order[s.i]);
    const votes = hash(await redis(c, ["HGETALL", K.votes(s.id, s.i)]));
    out.item = { text: cur ? cur.text : "", mine: order[s.i] === me };
    out.votes = Object.keys(votes).length;
    out.myVote = votes[me] ? parse(votes[me]).guess : "";
    if (s.stage >= 1) {
      const nameOf = k => (people.find(p => p.k === k) || {}).name || k;
      out.voteList = Object.values(votes).map(parse).filter(Boolean).map(v => ({ name: v.name, guess: nameOf(v.guess) }));
    }
    if (s.stage >= 2 && cur) {
      out.item.name = cur.name;
      out.item.right = Object.values(votes).map(parse).filter(v => v && v.guess === cur.k).map(v => v.name);
      out.item.fooled = Object.keys(votes).length > 0 && out.item.right.length === 0;
    }
  }
  if (s.phase === "summary") {
    out.all = order.map(k => people.find(p => p.k === k)).filter(Boolean).map(p => ({ name: p.name, text: p.text }));
  }
  return out;
}

// ---------- Rànquing compartit de RC al Front (?g=front) ----------
const FR = "qf:rank", FR_TTL = 60 * 60 * 24 * 7;
async function front(c, req, b) {
  if (req.method === "POST") {
    if (b.action === "put") {
      const id = clean(b.id, 40), n = clean(b.n, 40);
      if (!id || !n) return { ok: false };
      await redis(c, ["HSET", FR, id, JSON.stringify({ id, n, p: Math.max(0, Math.min(999, +b.p || 0)), d: Math.max(0, Math.min(600, +b.d || 0)), t: Date.now() })]);
      await redis(c, ["EXPIRE", FR, FR_TTL]);
    } else if (b.action === "del") await redis(c, ["HDEL", FR, clean(b.id, 40)]);
    else if (b.action === "reset") await redis(c, ["DEL", FR]);
  }
  const rank = Object.values(hash(await redis(c, ["HGETALL", FR]))).map(parse).filter(Boolean).sort((a, b) => b.p - a.p || a.t - b.t).slice(0, 200);
  return { ok: true, rank };
}

// ---------- Qui és més probable que…? (?g=prob) ----------
const MP = { state: "mp:state", votes: id => `mp:votes:${id}`, host: "mp:host", seen: "mp:seen", used: "mp:used", tally: i => `mp:tally:${i}` };
const GALA_TTL = 60 * 60 * 24 * 30, GALA_N = 13;
async function prob(c, req, b, now) {
  const me = keyOf(b.name), name = clean(b.name, 40);
  if (me) await redis(c, ["HSET", MP.seen, me, JSON.stringify({ name, t: now })]);
  let host = parse(await redis(c, ["GET", MP.host]));
  let s = parse(await redis(c, ["GET", MP.state]));
  if (req.method === "POST" && me) {
    const isHost = !!host && host.k === me;
    if (["start", "show", "lobby", "reset"].includes(b.action) && !isHost) return { ok: false, error: "host" };
    if (b.action === "claim" && (!host || b.force)) { host = { k: me, name }; await redis(c, ["SET", MP.host, JSON.stringify(host), "EX", TTL]); }
    if (b.action === "start") {
      const text = clean(b.text, 140);
      if (text) {
        s = { id: now.toString(36), text, idx: Number.isInteger(b.idx) ? b.idx : -1, phase: "vote" };
        await redis(c, ["SET", MP.state, JSON.stringify(s), "EX", TTL]);
        if (s.idx >= 0) { await redis(c, ["SADD", MP.used, s.idx]); await redis(c, ["EXPIRE", MP.used, TTL]); }
      }
    }
    if (b.action === "vote" && s && s.id === b.id && s.phase === "vote") {
      const t = clean(b.target, 40);
      if (t) {
        await redis(c, ["HSET", MP.votes(s.id), me, JSON.stringify({ name, t })]); await redis(c, ["EXPIRE", MP.votes(s.id), TTL]);
        if (s.idx >= 0 && s.idx < GALA_N) { await redis(c, ["HSET", MP.tally(s.idx), me, t]); await redis(c, ["EXPIRE", MP.tally(s.idx), GALA_TTL]); }
      }
    }
    if (b.action === "show" && s && s.id === b.id) { s.phase = "result"; await redis(c, ["SET", MP.state, JSON.stringify(s), "EX", TTL]); }
    if (b.action === "lobby" && s) { s.phase = "lobby"; await redis(c, ["SET", MP.state, JSON.stringify(s), "EX", TTL]); }
    if (b.action === "reset") { await redis(c, ["DEL", MP.used]); await redis(c, ["DEL", MP.state]); s = null; }
  }
  const online = Object.values(hash(await redis(c, ["HGETALL", MP.seen]))).map(parse).filter(v => v && now - v.t < 15000).map(v => v.name).sort((a, b) => a.localeCompare(b, "ca"));
  const out = { ok: true, now, host: host ? host.name : "", amHost: !!host && host.k === me, online, used: ((await redis(c, ["SMEMBERS", MP.used])) || []).map(Number), state: s };
  if (s && s.phase !== "lobby") {
    const votes = Object.values(hash(await redis(c, ["HGETALL", MP.votes(s.id)]))).map(parse).filter(Boolean);
    out.votes = votes.length;
    out.voted = votes.map(v => v.name);
    const mine = votes.find(v => keyOf(v.name) === me);
    out.myVote = mine ? mine.t : "";
  }
  return out;
}

// ---------- Premis RC: recompte secret per a la gala (?g=gala) ----------
async function gala(c, req, b) {
  if (req.method === "POST" && b.action === "wipe") {
    for (let i = 0; i < GALA_N; i++) await redis(c, ["DEL", MP.tally(i)]);
  }
  const tally = [];
  for (let i = 0; i < GALA_N; i++) {
    const h = hash(await redis(c, ["HGETALL", MP.tally(i)]));
    const cnt = {};
    for (const t of Object.values(h)) cnt[t] = (cnt[t] || 0) + 1;
    tally.push({ voters: Object.keys(h).length, cnt });
  }
  return { ok: true, tally };
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const c = conf();
  if (!c) return res.status(503).json({ ok: false, error: "no-storage" });
  const now = Date.now();
  try {
    const q = new URL(req.url, "http://x").searchParams;
    const g = (req.query && req.query.g) || q.get("g");
    if (g === "front" || g === "prob" || g === "gala") {
      let b = req.method === "POST" ? req.body : null;
      if (typeof b === "string") b = parse(b) || {};
      b = b || {};
      if (req.method === "GET") b.name = (req.query && req.query.name) || q.get("name") || "";
      const out = g === "front" ? await front(c, req, b) : g === "gala" ? await gala(c, req, b) : await prob(c, req, b, now);
      return res.status(out.ok ? 200 : 403).json(out);
    }
    if (req.method === "GET") {
      const name = (req.query && req.query.name) || new URL(req.url, "http://x").searchParams.get("name") || "";
      return res.status(200).json(await view(c, name, now));
    }
    if (req.method !== "POST") { res.setHeader("Allow", "GET, POST"); return res.status(405).json({ ok: false }); }
    let b = req.body;
    if (typeof b === "string") b = parse(b) || {};
    b = b || {};
    const s = await advance(c, await getState(c), now);
    const same = s && s.id === b.id;
    const me = keyOf(b.name), host = parse(await redis(c, ["GET", K.host]));
    const isHost = !!host && host.k === me;
    const HOST_ONLY = ["start", "end", "votes", "reveal", "next", "resetScores", "final", "lobby", "undo", "bots"];
    if (HOST_ONLY.includes(b.action) && !isHost) return res.status(403).json({ ok: false, error: "host" });

    switch (b.action) {
      case "claim": {
        const name = clean(b.name, 40);
        if (!name) return res.status(400).json({ ok: false });
        if (host && !b.force && host.k !== me) return res.status(409).json({ ok: false, error: "taken" });
        await redis(c, ["SET", K.host, JSON.stringify({ k: me, name }), "EX", TTL]);
        break;
      }
      case "start": {
        const qtext = b.qid === "custom" ? clean(b.text, 120) : "";
        if (!QIDS.includes(b.qid) && !qtext) return res.status(400).json({ ok: false, error: "qid" });
        if (s && s.phase === "answer" && !b.force) return res.status(409).json({ ok: false, error: "busy" });
        const secs = Math.min(300, Math.max(20, Number(b.secs) || 90));
        if (!qtext) await redis(c, ["SADD", K.asked, b.qid]);
        await putState(c, { id: now.toString(36) + Math.random().toString(36).slice(2, 6), qid: qtext ? "custom" : b.qid, qtext, ends: now + secs * 1000, phase: "answer" });
        break;
      }
      case "answer": {
        if (!same || s.phase !== "answer" || now > s.ends + GRACE) return res.status(409).json({ ok: false, error: "late" });
        const name = clean(b.name, 40), text = clean(b.text, 200);
        if (!name || !text) return res.status(400).json({ ok: false, error: "empty" });
        if ((await redis(c, ["HLEN", K.ans(s.id)])) >= 80 && !(await redis(c, ["HEXISTS", K.ans(s.id), keyOf(name)])))
          return res.status(409).json({ ok: false, error: "full" });
        await redis(c, ["HSET", K.ans(s.id), keyOf(name), JSON.stringify({ name, text })]);
        await redis(c, ["EXPIRE", K.ans(s.id), TTL]);
        break;
      }
      case "end": {
        if (same && s.phase === "answer" && now < s.ends) { s.ends = now; await putState(c, s); await advance(c, s, now); }
        break;
      }
      case "vote": {
        if (!same || s.phase !== "reveal" || s.i !== b.i || (s.stage || 0) > 0) return res.status(409).json({ ok: false, error: "late" });
        const name = clean(b.name, 40);
        if (!name || !b.guess) return res.status(400).json({ ok: false });
        await redis(c, ["HSET", K.votes(s.id, s.i), keyOf(name), JSON.stringify({ name, guess: keyOf(b.guess) })]);
        await redis(c, ["EXPIRE", K.votes(s.id, s.i), TTL]);
        break;
      }
      case "votes": {
        if (same && s.phase === "reveal" && s.i === b.i && !(s.stage > 0)) { s.stage = 1; await putState(c, s); }
        break;
      }
      case "reveal": {
        if (!same || s.phase !== "reveal" || s.i !== b.i || s.stage !== 1) break;
        const order = parse(await redis(c, ["GET", K.order(s.id)])) || [];
        const votes = Object.values(hash(await redis(c, ["HGETALL", K.votes(s.id, s.i)]))).map(parse).filter(Boolean);
        const right = votes.filter(v => v.guess === order[s.i]);
        const author = parse(await redis(c, ["HGET", K.ans(s.id), order[s.i]]));
        const deltas = right.map(v => ({ name: v.name, p: 1, right: 1 }));
        if (author) deltas.push({ name: author.name, p: votes.length && !right.length ? 1 : 0, fooled: votes.length && !right.length ? 1 : 0, guessed: right.length, answers: 1 });
        if (await redis(c, ["SET", K.award(s.id, s.i), JSON.stringify(deltas), "NX", "EX", TTL])) {
          await applyDeltas(c, deltas, 1);
          s.stage = 2; await putState(c, s);
        }
        break;
      }
      case "undo": {
        if (!same) break;
        if (s.phase === "summary") { const order = parse(await redis(c, ["GET", K.order(s.id)])) || []; if (order.length) Object.assign(s, { phase: "reveal", i: order.length - 1, stage: 2 }); }
        else if (s.phase === "reveal" && s.stage === 2) {
          const d = parse(await redis(c, ["GET", K.award(s.id, s.i)]));
          if (d) await applyDeltas(c, d, -1);
          await redis(c, ["DEL", K.award(s.id, s.i)]);
          s.stage = 1;
        }
        else if (s.phase === "reveal" && s.stage === 1) s.stage = 0;
        else if (s.phase === "reveal" && s.i > 0) Object.assign(s, { i: s.i - 1, stage: 2 });
        else break;
        await putState(c, s);
        break;
      }
      case "bots": {
        if (!s) break;
        if (s.phase === "answer" && now < s.ends) {
          for (const n of BOTS) await redis(c, ["HSET", K.ans(s.id), keyOf(n), JSON.stringify({ name: n, text: BOT_TEXT[Math.floor(Math.random() * BOT_TEXT.length)] })]);
          await redis(c, ["EXPIRE", K.ans(s.id), TTL]);
        } else if (s.phase === "reveal" && !(s.stage > 0)) {
          const keys = Object.keys(hash(await redis(c, ["HGETALL", K.ans(s.id)])));
          for (const n of BOTS) {
            const opts = keys.filter(k => k !== keyOf(n));
            if (opts.length) await redis(c, ["HSET", K.votes(s.id, s.i), keyOf(n), JSON.stringify({ name: n, guess: opts[Math.floor(Math.random() * opts.length)] })]);
          }
          await redis(c, ["EXPIRE", K.votes(s.id, s.i), TTL]);
        }
        break;
      }
      case "next": {
        if (!same || s.phase !== "reveal" || s.i !== b.i || s.stage !== 2) break;
        const order = parse(await redis(c, ["GET", K.order(s.id)])) || [];
        if (s.i + 1 < order.length) Object.assign(s, { i: s.i + 1, stage: 0 });
        else s.phase = "summary";
        await putState(c, s);
        break;
      }
      case "final": {
        if (!s || s.phase !== "answer") await putState(c, { id: "final" + now.toString(36), phase: "final" });
        break;
      }
      case "lobby": {
        if (s && s.phase === "final") await redis(c, ["DEL", K.state]);
        break;
      }
      case "react": {
        if (!EMOJIS.includes(b.emoji)) return res.status(400).json({ ok: false });
        await redis(c, ["LPUSH", K.react, JSON.stringify({ e: b.emoji, n: clean(b.name, 40), t: now, r: Math.random().toString(36).slice(2, 7) })]);
        await redis(c, ["LTRIM", K.react, 0, 40]);
        await redis(c, ["EXPIRE", K.react, TTL]);
        break;
      }
      case "resetScores": {
        await redis(c, ["DEL", K.pts]);
        await redis(c, ["DEL", K.asked]);
        await redis(c, ["DEL", K.stats]);
        break;
      }
      default: return res.status(400).json({ ok: false, error: "action" });
    }
    return res.status(200).json(await view(c, b.name || "", now));
  } catch (e) {
    return res.status(500).json({ ok: false, error: "storage" });
  }
};
