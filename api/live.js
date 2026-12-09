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
//   react { emoji }                 reacció que surt flotant a tots els mòbils
//   final / lobby                   (control) ensenya el podi a tothom / torna a la llista de preguntes
//   start admet qid "custom" amb { text } per a una pregunta inventada al moment

const EMOJIS = ["😂", "😱", "🔥", "👏", "🤔", "❤️"];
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
  if (s.phase === "final") return out;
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

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const c = conf();
  if (!c) return res.status(503).json({ ok: false, error: "no-storage" });
  const now = Date.now();
  try {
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
    const HOST_ONLY = ["start", "end", "votes", "reveal", "next", "resetScores", "final", "lobby"];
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
        if (await redis(c, ["SET", K.award(s.id, s.i), "1", "NX", "EX", TTL])) {
          const order = parse(await redis(c, ["GET", K.order(s.id)])) || [];
          const votes = Object.values(hash(await redis(c, ["HGETALL", K.votes(s.id, s.i)]))).map(parse).filter(Boolean);
          const add = async (name, n) => {
            const k = keyOf(name), old = parse(await redis(c, ["HGET", K.pts, k])) || { name, p: 0 };
            old.p += n; old.name = name;
            await redis(c, ["HSET", K.pts, k, JSON.stringify(old)]);
          };
          const right = votes.filter(v => v.guess === order[s.i]);
          for (const v of right) await add(v.name, 1);
          // si hi ha vots i ningú l'encerta, l'autor guanya un punt per haver-los enganyat
          if (votes.length && !right.length) {
            const a = parse(await redis(c, ["HGET", K.ans(s.id), order[s.i]]));
            if (a) await add(a.name, 1);
          }
          s.stage = 2; await putState(c, s);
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
        break;
      }
      default: return res.status(400).json({ ok: false, error: "action" });
    }
    return res.status(200).json(await view(c, b.name || "", now));
  } catch (e) {
    return res.status(500).json({ ok: false, error: "storage" });
  }
};
