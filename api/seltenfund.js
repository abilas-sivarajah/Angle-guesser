/* SELTENFUND – optionale Server-Funktion (Vercel Function) für echte Seltenheit.

   Zählt anonym, welche Antwort wie oft genannt wurde, damit die Seltenheit aus echten Antworten
   entsteht statt aus der Startschätzung. Ohne Datenbank antwortet sie nur {configured:false},
   und das Spiel rechnet weiter mit der Schätzung – es funktioniert also auch ganz ohne.

   Datenbank: Upstash Redis (Vercel Marketplace). Die Integration setzt KV_REST_API_URL und
   KV_REST_API_TOKEN; alternativ gehen UPSTASH_REDIS_REST_URL und UPSTASH_REDIS_REST_TOKEN.

   GET  /api/seltenfund?ids=tiere,farben-B
        → {configured, stats:{<id>:{total, counts:{<antwort-id>:n}}}}
   POST /api/seltenfund  {dateKey, promptId, entryId, clientId}
        → {configured, counted, stats:{total, counts}}   (eine Stimme pro Gerät, Tag und Aufgabe)
   POST /api/seltenfund  {action:"pruefen", dateKey, promptId, answer, clientId}
        → {configured, ki, ok, entryId, name, reason?}   KI-Prüfung einer Antwort, die nicht in der Liste steht
          (Gemini, bei Ausfall Groq – siehe api/_ki.js). Braucht Redis, damit jedes Wort nur einmal geprüft wird.

   Redis-Schlüssel:
     sf:p:<promptId>                    Hash  <antwort-id> → Anzahl, _total → Summe
     sf:u:<dateKey>:<promptId>          Set   Geräte-IDs, die heute schon gezählt wurden (läuft ab)
     sf:ki:<kategorie>                  Hash  <suchschlüssel> → {"ok":true|false,"name":…,"quelle":…,"datum":…}
                                              (KI-Urteile – angenommene Wörter von hier in kategorien.js übernehmen)
     sf:kq:<dateKey>:<clientId>, sf:kg:<dateKey>   Zähler für die KI-Limits pro Gerät und insgesamt */
"use strict";

const KATEGORIEN = require("../seltenfund/kategorien.js");
const createSeltenfund = require("../seltenfund/logik.js");
const KI = require("./_ki.js");
const SF = createSeltenfund(KATEGORIEN);

const TOTAL_FIELD = "_total";
const SEEN_TTL = 3 * 86400;     // Sekunden
const MAX_IDS = 10;
const KI_PRO_GERAET = 15;       // KI-Prüfungen pro Gerät und Tag
const KI_TAGESLIMIT = () => Number(process.env.KI_TAGESLIMIT) || 800;

function redisConfig(){
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url:url.replace(/\/+$/, ""), token } : null;
}

// mehrere Redis-Befehle in einer Anfrage über die Upstash-REST-API
async function pipeline(cfg, commands){
  const r = await fetch(cfg.url + "/pipeline", {
    method:"POST",
    headers:{ Authorization:`Bearer ${cfg.token}`, "Content-Type":"application/json" },
    body:JSON.stringify(commands),
  });
  if(!r.ok) throw new Error(`Redis HTTP ${r.status}`);
  const out = await r.json();
  return out.map(x => {
    if(x && x.error) throw new Error(`Redis: ${x.error}`);
    return x ? x.result : null;
  });
}

// HGETALL liefert [feld, wert, feld, wert, …]
function toStats(flat){
  const counts = {};
  let total = 0;
  if(Array.isArray(flat)){
    for(let i = 0; i + 1 < flat.length; i += 2){
      const n = Number(flat[i + 1]) || 0;
      if(flat[i] === TOTAL_FIELD) total = n;
      else counts[flat[i]] = n;
    }
  }
  return { total, counts };
}

// Datum muss nahe an heute liegen (Zeitzonen der Spieler: ±1 Tag plus Puffer)
function dateOk(dateKey){
  if(typeof dateKey !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return false;
  const [y, m, d] = dateKey.split("-").map(Number);
  return Math.abs(Date.UTC(y, m - 1, d) - Date.now()) <= 50 * 3600 * 1000;
}

function readBody(req){
  if(req.body && typeof req.body === "object") return req.body;
  if(typeof req.body === "string"){
    try{ return JSON.parse(req.body); }catch(e){ return {}; }
  }
  return {};
}

const clientOk = id => typeof id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(id);

async function kiVerdict(cfg, prompt, text){
  const raw = (await pipeline(cfg, [["HGET", `sf:ki:${prompt.cat.id}`, SF.keys(text)[0]]]))[0];
  if(!raw) return null;
  try{ return JSON.parse(raw); }catch(e){ return null; }
}

// KI-Prüfung einer Antwort außerhalb der Liste
async function pruefen(cfg, body, res){
  const { dateKey, promptId, answer, clientId } = body;
  const prompt = SF.getPrompt(String(promptId || ""));
  if(!prompt || !dateOk(dateKey) || !clientOk(clientId)) return res.status(400).json({ error:"ungültige Anfrage" });
  const text = SF.kiText(answer);
  if(!text) return res.status(200).json({ configured:!!cfg, ki:true, ok:false, reason:"format" });
  if(!SF.letterOk(prompt, text)) return res.status(200).json({ configured:!!cfg, ki:true, ok:false, reason:"buchstabe" });
  const local = SF.match(prompt, text);
  if(local.ok) return res.status(200).json({ configured:!!cfg, ki:false, ok:true, entryId:local.entry.id, name:local.entry.name });
  if(!cfg) return res.status(200).json({ configured:false });
  if(!KI.kiConfigured()) return res.status(200).json({ configured:true, ki:false });

  const cached = await kiVerdict(cfg, prompt, text);
  const verdict = cached || await (async () => {
    const qKey = `sf:kq:${dateKey}:${clientId}`, gKey = `sf:kg:${dateKey}`;
    const [mine, , all] = await pipeline(cfg, [["INCR", qKey], ["EXPIRE", qKey, 2 * 86400], ["INCR", gKey], ["EXPIRE", gKey, 2 * 86400]]);
    if(Number(mine) > KI_PRO_GERAET || Number(all) > KI_TAGESLIMIT()) return { limit:true };
    const v = await KI.pruefe(SF.categoryName(prompt.cat), text);
    if(!v) return null;
    const stored = { ok:v.ok, name:text, quelle:v.quelle, datum:dateKey };
    await pipeline(cfg, [["HSET", `sf:ki:${prompt.cat.id}`, SF.keys(text)[0], JSON.stringify(stored)]]);
    return stored;
  })();

  if(!verdict) return res.status(200).json({ configured:true, ki:true, ok:null, reason:"fehler" });
  if(verdict.limit) return res.status(200).json({ configured:true, ki:true, ok:null, reason:"limit" });
  const name = verdict.ok && verdict.name ? verdict.name : text;
  return res.status(200).json({ configured:true, ki:true, ok:!!verdict.ok,
                                entryId:verdict.ok ? SF.kiEntryId(name) : null, name });
}

module.exports = async function handler(req, res){
  const cfg = redisConfig();
  try{
    if(req.method === "GET"){
      const ids = String((req.query && req.query.ids) || "").split(",").filter(Boolean).slice(0, MAX_IDS);
      const valid = ids.filter(id => SF.getPrompt(id));
      if(!cfg){
        res.setHeader("Cache-Control", "public, max-age=300");
        return res.status(200).json({ configured:false });
      }
      const results = valid.length ? await pipeline(cfg, valid.map(id => ["HGETALL", `sf:p:${id}`])) : [];
      const stats = {};
      valid.forEach((id, i) => { stats[id] = toStats(results[i]); });
      res.setHeader("Cache-Control", "public, s-maxage=30, stale-while-revalidate=120");
      return res.status(200).json({ configured:true, stats });
    }

    if(req.method === "POST"){
      res.setHeader("Cache-Control", "no-store");
      const body = readBody(req);
      if(body.action === "pruefen") return await pruefen(cfg, body, res);

      const { dateKey, promptId, entryId, clientId } = body;
      const prompt = SF.getPrompt(String(promptId || ""));
      const ki = SF.isKiId(entryId);
      if(!prompt || !(ki || SF.isValidEntry(prompt, String(entryId || ""))) || !dateOk(dateKey) || !clientOk(clientId)){
        return res.status(400).json({ error:"ungültige Anfrage" });
      }
      if(!cfg) return res.status(200).json({ configured:false });
      if(ki){
        // nur Wörter zählen, die die KI vorher angenommen hat und die zum Buchstaben passen
        const field = entryId.slice(3);
        const raw = (await pipeline(cfg, [["HGET", `sf:ki:${prompt.cat.id}`, field]]))[0];
        let v = null;
        try{ v = raw && JSON.parse(raw); }catch(e){}
        if(!v || !v.ok || !SF.letterOk(prompt, v.name)) return res.status(400).json({ error:"Antwort nicht geprüft" });
      }

      const seenKey = `sf:u:${dateKey}:${prompt.id}`;
      const hashKey = `sf:p:${prompt.id}`;
      const [added] = await pipeline(cfg, [["SADD", seenKey, clientId], ["EXPIRE", seenKey, SEEN_TTL]]);
      const counted = Number(added) === 1;
      const cmds = counted ? [["HINCRBY", hashKey, entryId, 1], ["HINCRBY", hashKey, TOTAL_FIELD, 1]] : [];
      cmds.push(["HGETALL", hashKey]);
      const out = await pipeline(cfg, cmds);
      return res.status(200).json({ configured:true, counted, stats:toStats(out[out.length - 1]) });
    }

    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error:"Methode nicht erlaubt" });
  }catch(err){
    console.error("seltenfund:", err);
    return res.status(502).json({ configured:true, error:"Datenbank nicht erreichbar" });
  }
};
