// «Qui és qui?» en directe.
// Un mòbil porta el joc (llança la pregunta) i la resta hi responen des del seu.
// Es guarda a Upstash Redis (Vercel → Storage → Upstash for Redis, connectat al projecte).
//
// GET  /api/live                      → { ok, now, state, count, answers? }
//        state = { id, qid, ends } o null; answers només surten quan s'ha acabat el temps
// POST /api/live { action: "start", qid, secs }        → llança una pregunta nova
// POST /api/live { action: "answer", id, name, text }  → desa (o corregeix) una resposta
// POST /api/live { action: "end" }                     → acaba el temps ara
// POST /api/live { action: "stop" }                    → tanca la partida

const STATE = "live:state";
const ansKey = id => `live:ans:${id}`;
const QIDS = ["concert", "petit", "feina", "mania", "plat", "secret"];
const TTL = 60 * 60 * 48; // les dades s'esborren soles al cap de 2 dies
const GRACE = 4000;       // marge per a respostes enviades just al final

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
const keyOf = n => n.toLocaleLowerCase("ca").normalize("NFD").replace(/[̀-ͯ]/g, "");
async function getState(c) {
  const s = await redis(c, ["GET", STATE]);
  try { return s ? JSON.parse(s) : null; } catch (e) { return null; }
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const c = conf();
  if (!c) return res.status(503).json({ ok: false, error: "no-storage" });
  const now = Date.now();
  try {
    if (req.method === "GET") {
      const state = await getState(c);
      if (!state) return res.status(200).json({ ok: true, now, state: null, count: 0 });
      const count = await redis(c, ["HLEN", ansKey(state.id)]);
      const out = { ok: true, now, state, count };
      if (now >= state.ends) {
        const flat = (await redis(c, ["HGETALL", ansKey(state.id)])) || [];
        out.answers = [];
        for (let i = 1; i < flat.length; i += 2) {
          try { const a = JSON.parse(flat[i]); out.answers.push({ name: a.name, text: a.text }); } catch (e) {}
        }
      }
      return res.status(200).json(out);
    }

    if (req.method !== "POST") { res.setHeader("Allow", "GET, POST"); return res.status(405).json({ ok: false }); }
    let b = req.body;
    if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = {}; } }
    b = b || {};

    if (b.action === "start") {
      if (!QIDS.includes(b.qid)) return res.status(400).json({ ok: false, error: "qid" });
      const secs = Math.min(300, Math.max(20, Number(b.secs) || 90));
      const state = { id: now.toString(36) + Math.random().toString(36).slice(2, 6), qid: b.qid, ends: now + secs * 1000 };
      await redis(c, ["SET", STATE, JSON.stringify(state), "EX", TTL]);
      return res.status(200).json({ ok: true, now, state });
    }
    if (b.action === "answer") {
      const state = await getState(c);
      if (!state || state.id !== b.id) return res.status(409).json({ ok: false, error: "round" });
      if (now > state.ends + GRACE) return res.status(409).json({ ok: false, error: "late" });
      const name = clean(b.name, 40), text = clean(b.text, 200);
      if (!name || !text) return res.status(400).json({ ok: false, error: "empty" });
      if ((await redis(c, ["HLEN", ansKey(state.id)])) >= 80 && !(await redis(c, ["HEXISTS", ansKey(state.id), keyOf(name)])))
        return res.status(409).json({ ok: false, error: "full" });
      await redis(c, ["HSET", ansKey(state.id), keyOf(name), JSON.stringify({ name, text })]);
      await redis(c, ["EXPIRE", ansKey(state.id), TTL]);
      return res.status(200).json({ ok: true });
    }
    if (b.action === "end") {
      const state = await getState(c);
      if (state && now < state.ends) { state.ends = now; await redis(c, ["SET", STATE, JSON.stringify(state), "EX", TTL]); }
      return res.status(200).json({ ok: true, now, state });
    }
    if (b.action === "stop") {
      await redis(c, ["DEL", STATE]);
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ ok: false, error: "action" });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "storage" });
  }
};
