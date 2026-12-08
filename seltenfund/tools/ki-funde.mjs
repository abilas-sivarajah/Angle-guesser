#!/usr/bin/env node
/* SELTENFUND – von der KI angenommene (oder abgelehnte) Antworten aus Redis auflisten,
   damit gute Funde in kategorien.js übernommen werden können.

   Zugangsdaten wie in Vercel: KV_REST_API_URL und KV_REST_API_TOKEN
   (z. B. mit `vercel env pull .env.local`, dann `node --env-file=.env.local seltenfund/tools/ki-funde.mjs`).

   Aufruf:
     node seltenfund/tools/ki-funde.mjs            angenommene Wörter je Kategorie, mit Anzahl Nennungen
     node seltenfund/tools/ki-funde.mjs --nein     abgelehnte Wörter (zum Prüfen, ob die KI zu streng war)

   Übernommene Wörter bleiben in Redis stehen – das schadet nicht: Steht ein Wort in kategorien.js,
   wird es direkt erkannt und die KI gar nicht mehr gefragt. */
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const KATEGORIEN = require("../kategorien.js");

const url = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/+$/, "");
const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
if(!url || !token){
  console.error("KV_REST_API_URL und KV_REST_API_TOKEN fehlen (siehe Kommentar oben im Skript).");
  process.exit(1);
}
const wantNo = process.argv.includes("--nein");

async function pipeline(commands){
  const r = await fetch(url + "/pipeline", {
    method:"POST", headers:{ Authorization:`Bearer ${token}`, "Content-Type":"application/json" }, body:JSON.stringify(commands),
  });
  if(!r.ok) throw new Error(`Redis HTTP ${r.status}`);
  return (await r.json()).map(x => { if(x.error) throw new Error(x.error); return x.result; });
}
const pairs = flat => { const out = []; for(let i = 0; i + 1 < (flat || []).length; i += 2) out.push([flat[i], flat[i + 1]]); return out; };

// Nennungen einer KI-Antwort über alle Aufgaben der Kategorie (Basis + Buchstaben) summieren
const verdicts = await pipeline(KATEGORIEN.map(c => ["HGETALL", `sf:ki:${c.id}`]));
const promptIds = KATEGORIEN.flatMap(c => [c.id, ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map(l => `${c.id}-${l}`)]);
const counts = await pipeline(promptIds.map(id => ["HGETALL", `sf:p:${id}`]));
const mentions = new Map();
promptIds.forEach((id, i) => pairs(counts[i]).forEach(([field, n]) => {
  if(!field.startsWith("ki_")) return;
  const key = id.split("-")[0] + ":" + field.slice(3);
  mentions.set(key, (mentions.get(key) || 0) + Number(n));
}));

let total = 0;
KATEGORIEN.forEach((c, i) => {
  const rows = pairs(verdicts[i]).map(([key, raw]) => {
    let v = {};
    try{ v = JSON.parse(raw); }catch(e){}
    return { key, name:v.name || key, ok:!!v.ok, quelle:v.quelle || "?", datum:v.datum || "", n:mentions.get(`${c.id}:${key}`) || 0 };
  }).filter(r => r.ok !== wantNo).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name, "de"));
  if(!rows.length) return;
  total += rows.length;
  console.log(`\n${c.emoji} ${c.noun} (${c.id}) – ${rows.length} ${wantNo ? "abgelehnt" : "angenommen"}`);
  rows.forEach(r => console.log(`  ${r.name.padEnd(28)} ${String(r.n).padStart(4)}× genannt   ${r.quelle}, ${r.datum}`));
  if(!wantNo) console.log(`  → zum Einfügen: ${rows.map(r => r.name).join(", ")}`);
});
if(!total) console.log(wantNo ? "Keine abgelehnten Wörter gespeichert." : "Noch keine von der KI angenommenen Wörter.");
