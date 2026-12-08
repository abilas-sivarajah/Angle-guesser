#!/usr/bin/env node
/* SELTENFUND – Antwortliste für eine Kategorie aus Wikidata ziehen.

   Holt alle Einträge einer Wikidata-Klasse mit deutschem Namen und deutschen Aliasen, sortiert nach
   Bekanntheit (Zahl der Wikipedia-Sprachversionen), und gibt sie im Format von kategorien.js aus:
     Name|Alias|Alias, Name, …

   Aufruf (Node 18+, keine Pakete nötig):
     node seltenfund/tools/wikidata.mjs <QID> [--modus instanz|unterklasse|beides] [--limit 300] [--min 5]

   Beispiele (QIDs vorher auf wikidata.org prüfen):
     node seltenfund/tools/wikidata.mjs Q34379 --modus beides      # Musikinstrumente
     node seltenfund/tools/wikidata.mjs Q3624078                   # souveräne Staaten
     node seltenfund/tools/wikidata.mjs Q349 --modus beides         # Sportarten

   --modus instanz      Einträge, die direkt „ist ein(e)“ <QID> sind (P31)        – Standard
   --modus unterklasse  alle Unterklassen von <QID> (P279+), z. B. Obstsorten
   --modus beides       Instanzen der Klasse und ihrer Unterklassen (kann bei großen Klassen zu lange dauern)
   --min                nur Einträge mit mindestens so vielen Wikipedia-Sprachversionen

   Die Ausgabe ist ein Vorschlag: durchsehen, Unpassendes löschen, dann in kategorien.js einfügen. */

const ENDPOINT = process.env.WIKIDATA_ENDPOINT || "https://query.wikidata.org/sparql";
const USER_AGENT = "SeltenfundListen/1.0 (https://github.com/abilas-sivarajah/angle-guesser)";

function parseArgs(argv){
  const out = { qid:null, modus:"instanz", limit:300, min:0 };
  for(let i = 0; i < argv.length; i++){
    const a = argv[i];
    if(a === "--modus") out.modus = argv[++i];
    else if(a === "--limit") out.limit = Number(argv[++i]);
    else if(a === "--min") out.min = Number(argv[++i]);
    else if(/^Q\d+$/.test(a)) out.qid = a;
    else throw new Error(`Unbekanntes Argument: ${a}`);
  }
  if(!out.qid) throw new Error("Bitte eine Wikidata-QID angeben, z. B. Q34379");
  if(!["instanz", "unterklasse", "beides"].includes(out.modus)) throw new Error("--modus muss instanz, unterklasse oder beides sein");
  if(!(out.limit > 0)) throw new Error("--limit muss eine Zahl > 0 sein");
  return out;
}

function buildQuery({ qid, modus, limit, min }){
  const path = { instanz:"wdt:P31", unterklasse:"wdt:P279+", beides:"wdt:P31/wdt:P279*" }[modus];
  return `
SELECT ?item ?label ?links (GROUP_CONCAT(DISTINCT ?alias; separator="|") AS ?aliases) WHERE {
  ?item ${path} wd:${qid} .
  ?item rdfs:label ?label . FILTER(LANG(?label) = "de")
  ?item wikibase:sitelinks ?links .
  ${min > 0 ? `FILTER(?links >= ${Math.floor(min)})` : ""}
  OPTIONAL { ?item skos:altLabel ?alias . FILTER(LANG(?alias) = "de") }
}
GROUP BY ?item ?label ?links
ORDER BY DESC(?links)
LIMIT ${Math.floor(limit)}`;
}

// Name säubern: Kommas und | würden das Listenformat zerbrechen, Klammerzusätze stören beim Raten
const tidy = s => String(s || "").replace(/\s*\([^)]*\)\s*/g, " ").replace(/[,|]/g, " ").replace(/\s+/g, " ").trim();
const key = s => s.toLowerCase().replace(/ß/g, "ss").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]/g, "");

function toItems(bindings){
  const seen = new Set();
  const items = [];
  for(const b of bindings){
    const name = tidy(b.label && b.label.value);
    if(!name || /^Q\d+$/.test(name) || name.length > 40 || seen.has(key(name))) continue;
    seen.add(key(name));
    const aliases = [];
    for(const raw of String((b.aliases && b.aliases.value) || "").split("|")){
      const a = tidy(raw), k = key(a);
      if(!a || a.length > 40 || !/[a-zäöü]/i.test(a) || seen.has(k)) continue;
      seen.add(k);
      aliases.push(a);
      if(aliases.length >= 4) break;
    }
    items.push([name, ...aliases].join("|"));
  }
  return items;
}

async function main(){
  const args = parseArgs(process.argv.slice(2));
  const url = `${ENDPOINT}?format=json&query=${encodeURIComponent(buildQuery(args))}`;
  const r = await fetch(url, { headers:{ Accept:"application/sparql-results+json", "User-Agent":USER_AGENT } });
  if(!r.ok) throw new Error(`Wikidata antwortet mit HTTP ${r.status} – bei Zeitüberschreitung --modus instanz oder --min verwenden`);
  const data = await r.json();
  const items = toItems(data.results.bindings);
  console.error(`${items.length} Einträge für ${args.qid} (${args.modus}), nach Bekanntheit sortiert:\n`);
  // in Zeilen à ~110 Zeichen, eingerückt wie in kategorien.js
  const lines = [];
  let line = "";
  for(const it of items){
    const part = (line ? " " : "") + it + ",";
    if(line && line.length + part.length > 110){ lines.push(line); line = it + ","; }
    else line += part;
  }
  if(line) lines.push(line);
  console.log(lines.map(l => "      " + l).join("\n").replace(/,$/, ""));
}

main().catch(err => { console.error("Fehler:", err.message); process.exit(1); });
