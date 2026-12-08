/* Wortvorschläge für SELTENFUND über die Google-Autovervollständigung (Vercel Function).

   Der Browser darf suggestqueries.google.com nicht direkt abfragen (CORS), deshalb läuft die Anfrage
   über diese Funktion. Achtung: Das ist kein offizielles Google-API – Google kann es jederzeit ändern
   oder drosseln. Bei jedem Fehler antwortet die Funktion mit einer leeren Liste, das Spiel läuft dann
   einfach ohne Vorschläge weiter.

   GET /api/suggest?q=gir                 (deutsch, für SELTENFUND)
   GET /api/suggest?lang=en&q=gir         (englisch, für CONTEXTO)
       → {suggestions:["giraffe","girlitz",…]}

   Google liefert ganze Suchphrasen („giraffe größe“). Hier wird daraus nur das Wort vervollständigt,
   das gerade getippt wird: aus „gir“ wird „giraffe“, aus „rotes ri“ wird „rotes riesenkänguru“. */
"use strict";

const GOOGLE = "https://suggestqueries.google.com/complete/search";
const MAX_LEN = 60;          // wie maxlength im Eingabefeld
const MIN_LEN = 2;
const MAX_RESULTS = 6;
const TIMEOUT_MS = 2500;

const LANGS = { de:{ hl:"de", gl:"de" }, en:{ hl:"en", gl:"us" } };
const norm = s => s.toLocaleLowerCase();

// Phrasen von Google → Vervollständigungen des aktuell getippten Worts
function completions(query, phrases){
  const q = norm(query);
  const out = [];
  const seen = new Set();
  for(const raw of phrases){
    if(typeof raw !== "string") continue;
    const phrase = raw.trim().replace(/\s+/g, " ");
    if(!norm(phrase).startsWith(q)) continue;
    // bis zum Ende des Worts, in dem die Eingabe aufhört
    const end = phrase.indexOf(" ", query.length);
    const word = (end === -1 ? phrase : phrase.slice(0, end)).trim();
    const key = norm(word);
    if(word.length <= query.length || seen.has(key)) continue;   // nichts zu ergänzen
    seen.add(key);
    out.push(word);
    if(out.length >= MAX_RESULTS) break;
  }
  return out;
}

// Google antwortet je nach Anfrage in UTF-8 oder ISO-8859-1 – Umlaute nicht kaputt machen
async function readJson(r){
  const buf = await r.arrayBuffer();
  const type = r.headers.get("content-type") || "";
  const m = /charset=([^;]+)/i.exec(type);
  const charset = m ? m[1].trim().toLowerCase() : "utf-8";
  let text;
  try{ text = new TextDecoder(charset).decode(buf); }
  catch(e){ text = new TextDecoder("utf-8").decode(buf); }
  return JSON.parse(text);
}

async function googleSuggest(query, lang){
  const { hl, gl } = LANGS[lang];
  const params = new URLSearchParams({ client:"firefox", hl, gl, ie:"utf-8", oe:"utf-8", q:query });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try{
    const r = await fetch(`${GOOGLE}?${params}`, {
      signal:ctl.signal,
      headers:{ "User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0",
                "Accept-Language":`${hl}-${gl.toUpperCase()},${hl};q=0.9` },
    });
    if(!r.ok) return null;
    const data = await readJson(r);
    return Array.isArray(data) && Array.isArray(data[1]) ? data[1] : null;
  }finally{
    clearTimeout(timer);
  }
}

async function handler(req, res){
  if(req.method !== "GET"){
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error:"Methode nicht erlaubt" });
  }
  const lang = req.query && req.query.lang === "en" ? "en" : "de";
  const query = String((req.query && req.query.q) || "").replace(/\s+/g, " ").replace(/^\s+/, "").slice(0, MAX_LEN);
  if(query.trim().length < MIN_LEN){
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.status(200).json({ suggestions:[] });
  }
  try{
    const phrases = await googleSuggest(query, lang);
    if(!phrases){
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({ suggestions:[] });
    }
    // gleiche Anfragen kommen aus dem Vercel-Cache und gehen nicht noch einmal an Google
    res.setHeader("Cache-Control", "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800");
    return res.status(200).json({ suggestions:completions(query, phrases) });
  }catch(err){
    console.error("suggest:", err && err.message);
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ suggestions:[] });
  }
}

module.exports = handler;
module.exports.completions = completions;
