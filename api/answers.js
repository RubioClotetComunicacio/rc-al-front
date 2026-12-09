// Respostes del joc «Qui és qui?».
// Es guarden a Upstash Redis (Vercel → Storage → Upstash for Redis, connectat al projecte).
// GET  /api/answers  → { ok, people: [{ name, answers: { id: text } }] }
// POST /api/answers  { name, answers: { id: text } } → desa (o substitueix) les respostes d'aquesta persona

const KEY = "qeq:answers";
const MAX_PEOPLE = 80;
const MAX_NAME = 40;
const MAX_ANSWER = 200;
const IDS = ["concert", "talent", "petit", "feina", "mania", "fugir", "sopar", "canco", "aprendre", "secret"];

function redisConf() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url, token } : null;
}

async function redis(conf, cmd) {
  const r = await fetch(conf.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${conf.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(j.error || `Redis ${r.status}`);
  return j.result;
}

const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const keyOf = name => name.toLocaleLowerCase("ca").normalize("NFD").replace(/[̀-ͯ]/g, "");

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const conf = redisConf();
  if (!conf) return res.status(503).json({ ok: false, error: "no-storage" });

  try {
    if (req.method === "GET") {
      const flat = (await redis(conf, ["HGETALL", KEY])) || [];
      const people = [];
      for (let i = 1; i < flat.length; i += 2) {
        try { const p = JSON.parse(flat[i]); people.push({ name: p.name, answers: p.answers }); } catch (e) {}
      }
      return res.status(200).json({ ok: true, people });
    }

    if (req.method === "POST") {
      let body = req.body;
      if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }
      const name = clean(body && body.name, MAX_NAME);
      if (!name) return res.status(400).json({ ok: false, error: "name" });
      const answers = {};
      for (const id of IDS) {
        const a = clean(body.answers && body.answers[id], MAX_ANSWER);
        if (a) answers[id] = a;
      }
      if (Object.keys(answers).length < 3) return res.status(400).json({ ok: false, error: "few" });
      const field = keyOf(name);
      const exists = await redis(conf, ["HEXISTS", KEY, field]);
      if (!exists && (await redis(conf, ["HLEN", KEY])) >= MAX_PEOPLE) return res.status(409).json({ ok: false, error: "full" });
      await redis(conf, ["HSET", KEY, field, JSON.stringify({ name, answers, t: Date.now() })]);
      return res.status(200).json({ ok: true });
    }

    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ ok: false, error: "method" });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "storage" });
  }
};
