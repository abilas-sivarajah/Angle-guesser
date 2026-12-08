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

   Redis-Schlüssel:
     sf:p:<promptId>                    Hash  <antwort-id> → Anzahl, _total → Summe
     sf:u:<dateKey>:<promptId>          Set   Geräte-IDs, die heute schon gezählt wurden (läuft ab) */
"use strict";

const KATEGORIEN = require("../seltenfund/kategorien.js");
const createSeltenfund = require("../seltenfund/logik.js");
const SF = createSeltenfund(KATEGORIEN);

const TOTAL_FIELD = "_total";
const SEEN_TTL = 3 * 86400;     // Sekunden
const MAX_IDS = 10;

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
      const { dateKey, promptId, entryId, clientId } = readBody(req);
      const prompt = SF.getPrompt(String(promptId || ""));
      if(!prompt || !SF.isValidEntry(prompt, String(entryId || "")) || !dateOk(dateKey)
         || typeof clientId !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(clientId)){
        return res.status(400).json({ error:"ungültige Anfrage" });
      }
      if(!cfg) return res.status(200).json({ configured:false });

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
