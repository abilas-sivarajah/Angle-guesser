/* SELTENFUND – Spiellogik, die Browser (seltenfund/index.html) und Server (api/seltenfund.js) teilen:
   Antworten erkennen, Tagesaufgaben auswählen, Seltenheit und Punkte berechnen.

   Nutzung:  const SF = createSeltenfund(KATEGORIEN);
   Läuft im Browser (setzt window.createSeltenfund) und in Node (module.exports). */
(function(root, factory){
  if(typeof module === "object" && module.exports) module.exports = factory;
  else root.createSeltenfund = factory;
})(typeof self !== "undefined" ? self : this, function createSeltenfund(KATEGORIEN){
  "use strict";

  /* ================= Stellschrauben ================= */
  const PROMPTS_PER_DAY = 7;
  const MIN_LETTER = 8;       // Buchstaben-Aufgabe („… mit K“) nur, wenn mindestens so viele Antworten passen
  const LETTER_SHARE = 0.6;   // Anteil der Tagesaufgaben mit Anfangsbuchstaben
  const ZIPF = 1.2;           // wie steil die Startschätzung abfällt (Rang 1 häufig, hintere Ränge selten)
  const PRIOR = 20;           // so viele „Stimmen“ ist die Startschätzung wert, bis echte Antworten sie ablösen
  const P_MIN = 1 / 1000;     // Anteil, ab dem es die vollen 100 Punkte gibt (1 von 1000)
  const REAL_FROM = 20;       // ab so vielen anderen Antworten werden echte Prozente angezeigt
  const KI_PREFIX = "ki_";    // Antwort-IDs, die nicht in der Liste stehen, aber von der KI angenommen wurden
  const KI_EST = 1 / 2000;    // Startschätzung für solche Antworten
  const KI_MAX = 69;          // höchstens „Selten“, bis die Antwort in kategorien.js steht (gegen Wort-Fischen)

  const TIERS = [
    { min:88, name:"Legendär",     cls:"t4", emoji:"🟨" },
    { min:70, name:"Episch",       cls:"t3", emoji:"🟪" },
    { min:50, name:"Selten",       cls:"t2", emoji:"🟦" },
    { min:30, name:"Ungewöhnlich", cls:"t1", emoji:"🟩" },
    { min:0,  name:"Gewöhnlich",   cls:"t0", emoji:"⬜" },
  ];

  /* ================= Text normalisieren ================= */
  const ARTICLE = /^(der|die|das|den|dem|des|ein|eine|einen|einem|einer)\s+/;
  // Gibt die Suchschlüssel eines Textes zurück: [mit ä→ae, mit ä→a] (doppelte entfernt).
  function keys(text){
    let t = String(text || "").toLowerCase().trim().replace(/\s+/g, " ").replace(ARTICLE, "").replace(/ß/g, "ss");
    const clean = s => s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]/g, "");
    const a = clean(t.replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue"));
    const b = clean(t);
    return a === b ? (a ? [a] : []) : [a, b].filter(Boolean);
  }
  const initial = term => { const k = keys(term); return k.length ? k[k.length - 1][0].toUpperCase() : ""; };

  // Varianten für Mehrzahl und weibliche Formen: „Tulpen“ → „tulpe“, „Lehrerin“ → „lehrer“
  const SUFFIXES = ["innen", "in", "en", "n", "e", "s", "er"];
  function suffixVariants(k){
    const out = [];
    SUFFIXES.forEach(s => { if(k.length - s.length >= 3 && k.endsWith(s)) out.push(k.slice(0, -s.length)); });
    return out;
  }

  // Levenshtein mit Abbruch, sobald max überschritten ist
  function distance(a, b, max){
    if(Math.abs(a.length - b.length) > max) return max + 1;
    let prev = Array.from({ length:b.length + 1 }, (_, j) => j);
    for(let i = 1; i <= a.length; i++){
      const cur = [i];
      let rowMin = i;
      for(let j = 1; j <= b.length; j++){
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        if(cur[j] < rowMin) rowMin = cur[j];
      }
      if(rowMin > max) return max + 1;
      prev = cur;
    }
    return prev[b.length];
  }
  const tolerance = len => len < 5 ? 0 : len < 9 ? 1 : 2;

  /* ================= Kategorien aufbereiten ================= */
  const CATS = KATEGORIEN.map(c => {
    const entries = c.items.split(",").map(s => s.trim()).filter(Boolean).map((raw, rank) => {
      const terms = raw.split("|").map(s => s.trim()).filter(Boolean);
      return { id:keys(terms[0])[0], name:terms[0], terms, rank, inits:new Set(terms.map(initial)) };
    });
    const index = new Map();     // Suchschlüssel → {e, term, init}
    entries.forEach(e => e.terms.forEach(term => {
      const init = initial(term);
      keys(term).forEach(k => { if(!index.has(k)) index.set(k, { e, term, init }); });
    }));
    const byId = new Map(entries.map(e => [e.id, e]));
    return { id:c.id, emoji:c.emoji, noun:c.noun, entries, index, byId };
  });

  const PROMPTS = new Map();
  CATS.forEach(cat => {
    const base = { id:cat.id, cat, letter:null, valid:cat.entries };
    PROMPTS.set(base.id, base);
    cat.base = base;
    cat.letterPrompts = [];
    for(let i = 0; i < 26; i++){
      const L = String.fromCharCode(65 + i);
      const valid = cat.entries.filter(e => e.inits.has(L));
      if(valid.length < MIN_LETTER) continue;
      const p = { id:`${cat.id}-${L}`, cat, letter:L, valid };
      PROMPTS.set(p.id, p);
      cat.letterPrompts.push(p);
    }
  });
  PROMPTS.forEach(p => { p.validIds = new Set(p.valid.map(e => e.id)); });
  const promptText = p => `Nenne ${p.cat.noun}${p.letter ? ` mit ${p.letter}` : ""}`;

  /* ================= Zufall & Tagesaufgaben ================= */
  function hashStr(s){
    let h = 2166136261;
    for(let i = 0; i < s.length; i++){ h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function mulberry32(a){
    return function(){
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function shuffle(arr, rnd){
    for(let i = arr.length - 1; i > 0; i--){
      const j = Math.floor(rnd() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }
  // sieben Aufgaben aus sieben verschiedenen Kategorien.
  // Pro Kategorie wird immer gleich viel Zufall verbraucht und das ganze Alphabet gemischt; genommen wird der
  // erste Buchstabe, der genug Antworten hat. So verschieben neue Antworten in kategorien.js die Tagesaufgaben
  // (fast) nie – nur eine neue Kategorie ändert die Auswahl.
  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
  function pickPrompts(rnd){
    return shuffle(CATS.slice(), rnd).slice(0, PROMPTS_PER_DAY).map(cat => {
      const wantLetter = rnd() < LETTER_SHARE;
      const order = shuffle(ALPHABET.slice(), rnd);
      if(!wantLetter) return cat.base;
      const L = order.find(l => cat.letterPrompts.some(p => p.letter === l));
      return L ? PROMPTS.get(`${cat.id}-${L}`) : cat.base;
    });
  }
  const dailyPrompts = dateKey => pickPrompts(mulberry32(hashStr("seltenfund-" + dateKey)));
  const randomPrompts = () => pickPrompts(Math.random);

  /* ================= Antwort erkennen ================= */
  // → {ok:true, entry, term, fuzzy} oder {ok:false, reason:"leer"|"unbekannt"|"buchstabe", entry?}
  function match(prompt, input){
    const cat = prompt.cat;
    const ks = keys(input);
    if(!ks.length) return { ok:false, reason:"leer" };
    const fits = hit => !prompt.letter || hit.init === prompt.letter;

    let hit = null, fuzzy = false;
    for(const k of ks){ if(cat.index.has(k)){ hit = cat.index.get(k); break; } }
    if(!hit){
      for(const k of ks){
        for(const v of suffixVariants(k)){ if(cat.index.has(v)){ hit = cat.index.get(v); break; } }
        if(hit) break;
      }
    }
    if(!hit){
      // Tippfehler: nächster Eintrag innerhalb der Toleranz; bei Gleichstand passender Buchstabe, dann bekannter
      let best = null, bestScore = Infinity;
      const k = ks[0], max = tolerance(k.length);
      if(max > 0){
        cat.index.forEach((h, key) => {
          const d = distance(k, key, max);
          if(d > max) return;
          const score = d * 10000 + (fits(h) ? 0 : 5000) + h.e.rank;
          if(score < bestScore){ bestScore = score; best = h; }
        });
      }
      if(best){ hit = best; fuzzy = true; }
    }
    if(!hit) return { ok:false, reason:"unbekannt" };
    if(!fits(hit)) return { ok:false, reason:"buchstabe", entry:hit.e };
    return { ok:true, entry:hit.e, term:hit.term, fuzzy };
  }

  /* ================= KI-Prüfung (Antworten außerhalb der Liste) ================= */
  // Nur Begriffe, die wie ein Wort aussehen, gehen an die KI: Buchstaben, Leerzeichen, Bindestrich, Apostroph, max. 3 Wörter.
  function kiText(input){
    const t = String(input || "").trim().replace(/\s+/g, " ").replace(ARTICLE, "");
    if(t.length < 2 || t.length > 40 || !/^[A-Za-zÀ-ÖØ-öø-ÿß' -]+$/.test(t) || !/[A-Za-zÀ-ÖØ-öø-ÿß]{2}/.test(t)) return null;
    if(t.split(" ").length > 3) return null;   // höchstens drei Wörter – Sätze und Anweisungen gehen nicht an die KI
    return t.charAt(0).toUpperCase() + t.slice(1);
  }
  const kiEntryId = text => KI_PREFIX + keys(text)[0];
  const isKiId = id => typeof id === "string" && id.startsWith(KI_PREFIX) && /^ki_[a-z0-9]{2,60}$/.test(id);
  const letterOk = (prompt, text) => !prompt.letter || initial(text) === prompt.letter;
  // „ein Tier“ → „Tier“, „eine deutsche Stadt“ → „deutsche Stadt“
  const categoryName = cat => cat.noun.replace(/^(ein|eine|einen)\s+/, "");

  /* ================= Seltenheit & Punkte ================= */
  const estCache = new Map();
  // Startschätzung: Anteil je Antwort aus der Reihenfolge in der Liste (Zipf-Verteilung)
  function estimate(prompt){
    if(estCache.has(prompt.id)) return estCache.get(prompt.id);
    const w = prompt.valid.map(e => 1 / Math.pow(e.rank + 1, ZIPF));
    const sum = w.reduce((a, b) => a + b, 0);
    const m = new Map(prompt.valid.map((e, i) => [e.id, w[i] / sum]));
    estCache.set(prompt.id, m);
    return m;
  }
  const pointsFor = p => Math.max(1, Math.min(100, Math.round(100 * Math.log(1 / p) / Math.log(1 / P_MIN))));
  const tierFor = points => TIERS.find(t => points >= t.min);

  // stats: {total, counts:{entryId:n}} vom Server oder null; includesSelf: eigene Antwort steckt schon drin
  function rarity(prompt, entryId, stats, includesSelf){
    const ki = isKiId(entryId);
    const est = ki ? KI_EST : (estimate(prompt).get(entryId) || 0);
    let same = 0, others = 0;
    if(stats){
      same = (stats.counts && stats.counts[entryId]) || 0;
      others = stats.total || 0;
      if(includesSelf){ same = Math.max(0, same - 1); others = Math.max(0, others - 1); }
    }
    const p = (same + PRIOR * est) / (others + PRIOR);
    const points = ki ? Math.min(KI_MAX, pointsFor(p)) : pointsFor(p);
    return { p, points, tier:tierFor(points), same, others, real:others >= REAL_FROM, ki };
  }

  // häufigste Antworten – echte Zahlen, sobald genug da sind, sonst die Schätzung
  function topAnswers(prompt, stats, n){
    const real = !!stats && (stats.total || 0) >= REAL_FROM;
    const est = estimate(prompt);
    const share = e => real ? ((stats.counts[e.id] || 0) / stats.total) : est.get(e.id);
    return prompt.valid.slice().sort((a, b) => share(b) - share(a) || a.rank - b.rank)
      .slice(0, n).filter(e => share(e) > 0).map(e => ({ entry:e, share:share(e), real }));
  }
  // seltene Antworten, die möglich gewesen wären (aus dem seltensten Drittel, ohne die eigene)
  function rareOptions(prompt, stats, n, rnd, excludeId){
    const pOf = e => rarity(prompt, e.id, stats, false).p;
    const sorted = prompt.valid.filter(e => e.id !== excludeId).sort((a, b) => pOf(a) - pOf(b));
    const pool = sorted.slice(0, Math.max(n, Math.ceil(sorted.length / 3)));
    return shuffle(pool, rnd || Math.random).slice(0, n);
  }

  return {
    PROMPTS_PER_DAY, TIERS, CATS,
    keys, match, promptText, dailyPrompts, randomPrompts,
    getPrompt:id => PROMPTS.get(id) || null,
    allPrompts:() => Array.from(PROMPTS.values()),
    isValidEntry:(prompt, entryId) => !!prompt && prompt.validIds.has(entryId),
    estimate, rarity, pointsFor, tierFor, topAnswers, rareOptions, hashStr, mulberry32,
    kiText, kiEntryId, isKiId, letterOk, categoryName, initial, KI_MAX,
  };
});
