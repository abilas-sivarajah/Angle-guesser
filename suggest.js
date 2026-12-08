/* Wortvorschläge beim Tippen – gemeinsam für SELTENFUND und CONTEXTO.

   Holt Vervollständigungen des getippten Worts von /api/suggest (Google-Autovervollständigung) und zeigt sie
   als Liste unter dem Eingabefeld. ↑/↓ wählt aus und schreibt den Vorschlag ins Feld, Enter schickt wie gewohnt
   ab, Tab übernimmt den markierten (sonst den ersten) Vorschlag, Esc schließt, Klick übernimmt. Ohne Server oder wenn Google nicht antwortet, bleibt die Liste zu – oder
   zeigt, was `prepare` aus eigenen Daten liefert.

   const s = createSuggest({
     lang: "de" | "en",              // Sprache der Google-Vorschläge
     prepare: (q, words) => words,   // Google-Wörter prüfen/ergänzen (words ist [] wenn Google nichts liefert)
     format: (q, w) => w,            // Anzeige; Standard: Eingabe behalten und den Rest von w anhängen
   });
   s.attach(inputElement, ulElement);  // nach jedem Neuaufbau des Felds erneut aufrufen
   s.close();                          // z. B. beim Abschicken

   Das <ul> braucht role="listbox" und hidden; Aussehen per CSS (.sugg, li.on, li b). */
"use strict";

function createSuggest(opts){
  opts = opts || {};
  const API = "/api/suggest";
  const lang = opts.lang === "en" ? "en" : "de";
  const MIN = opts.minLen || 2, DELAY = opts.delay || 180, MAX = opts.max || 6;
  const prepare = opts.prepare || ((q, words) => words);
  const lc = s => s.toLocaleLowerCase(lang);
  const clean = s => s.replace(/\s+/g, " ").replace(/^\s+/, "");
  const format = opts.format || ((q, w) => q + w.slice(q.length));
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]));

  let input = null, list = null, items = [], sel = -1, typed = "", timer = 0, seq = 0, ctl = null;
  const cache = new Map();   // Google-Antworten pro Eingabe

  function mark(){
    if(!list) return;
    [...list.children].forEach((li, i) => li.classList.toggle("on", i === sel));
    if(sel >= 0) input.setAttribute("aria-activedescendant", `${list.id}-${sel}`);
    else input.removeAttribute("aria-activedescendant");
  }
  function close(){
    seq++;
    clearTimeout(timer);
    if(ctl){ ctl.abort(); ctl = null; }
    items = []; sel = -1;
    if(list){ list.hidden = true; list.innerHTML = ""; }
    if(input){ input.setAttribute("aria-expanded", "false"); input.removeAttribute("aria-activedescendant"); }
  }
  function show(q, words){
    if(!input || input.disabled || clean(input.value) !== q) return;
    const seen = new Set();
    items = [];
    for(const w of prepare(q, words) || []){
      if(typeof w !== "string" || !lc(w).startsWith(lc(q)) || w.length <= q.length) continue;
      const shown = format(q, w);
      if(seen.has(lc(shown))) continue;
      seen.add(lc(shown));
      items.push(shown);
      if(items.length >= MAX) break;
    }
    sel = -1;
    if(!items.length){ close(); return; }
    list.innerHTML = items.map((w, i) =>
      `<li role="option" id="${list.id}-${i}" data-i="${i}"><b>${esc(w.slice(0, q.length))}</b>${esc(w.slice(q.length))}</li>`).join("");
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
    mark();
  }
  async function load(q){
    const key = lc(q);
    if(cache.has(key)){ show(q, cache.get(key)); return; }
    const my = ++seq;
    if(ctl) ctl.abort();
    ctl = new AbortController();
    let words = [];
    try{
      const r = await fetch(`${API}?lang=${lang}&q=${encodeURIComponent(q)}`, { signal:ctl.signal });
      if(r.ok){
        const j = await r.json();
        if(Array.isArray(j && j.suggestions)) words = j.suggestions.filter(w => typeof w === "string");
        cache.set(key, words);
      }
    }catch(e){
      if(e && e.name === "AbortError") return;   // neuere Eingabe ist unterwegs
      /* offline o. Ä. – dann nur, was prepare selbst liefert */
    }
    if(my === seq) show(q, words);
  }
  function move(d){
    if(!items.length) return;
    sel += d;
    if(sel < -1) sel = items.length - 1;
    if(sel >= items.length) sel = -1;
    input.value = sel === -1 ? typed : items[sel];
    mark();
  }
  function pick(i){
    input.value = items[i];
    typed = input.value;
    close();
    input.focus({ preventScroll:true });
  }
  function onInput(){
    typed = input.value;
    const q = clean(typed);
    close();
    if(q.trim().length < MIN) return;
    timer = setTimeout(() => load(q), DELAY);
  }
  function onKey(e){
    if(!list || list.hidden) return;
    if(e.key === "ArrowDown"){ e.preventDefault(); move(1); }
    else if(e.key === "ArrowUp"){ e.preventDefault(); move(-1); }
    else if(e.key === "Escape"){ e.preventDefault(); input.value = typed; close(); }
    else if(e.key === "Tab" && !e.shiftKey){ e.preventDefault(); pick(sel >= 0 ? sel : 0); }   // markierten oder ersten übernehmen
  }
  function attach(inp, ul){
    close();
    if(input === inp) return;   // schon verbunden
    input = inp; list = ul; typed = inp.value;
    input.addEventListener("input", onInput);
    input.addEventListener("keydown", onKey);
    input.addEventListener("blur", () => setTimeout(() => { if(document.activeElement !== input) close(); }, 150));
    list.addEventListener("mousedown", e => e.preventDefault());   // Fokus im Feld lassen
    list.addEventListener("click", e => {
      const li = e.target.closest("li");
      if(li) pick(Number(li.dataset.i));
    });
  }
  return { attach, close };
}

if(typeof module !== "undefined" && module.exports) module.exports = createSuggest;
