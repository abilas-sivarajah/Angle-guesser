/* SELTENFUND – Redis-Zugang ohne zusätzliche Pakete.

   Zwei Wege, je nachdem, welche Datenbank in Vercel verbunden ist:
   - Upstash (REST über HTTPS):  KV_REST_API_URL + KV_REST_API_TOKEN
                                 oder UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
   - Redis (z. B. „Redis“ aus dem Vercel Marketplace, Redis Cloud): REDIS_URL
                                 (redis://… oder rediss://… für TLS)
   Ist beides gesetzt, wird REST genommen.

   pipeline(cfg, [["HGET", key, field], …]) schickt alle Befehle auf einmal und liefert die Ergebnisse
   in derselben Reihenfolge (Fehler eines Befehls werfen eine Exception).
   Der Unterstrich im Dateinamen sorgt dafür, dass Vercel daraus keinen eigenen Endpunkt macht. */
"use strict";

const net = require("net");
const tls = require("tls");

const TIMEOUT_MS = 5000;

function redisConfig(env = process.env){
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  if(url && token) return { kind:"rest", url:url.replace(/\/+$/, ""), token };
  if(env.REDIS_URL) return { kind:"resp", url:env.REDIS_URL };
  return null;
}

/* ---------- Upstash REST ---------- */
async function restPipeline(cfg, commands){
  const r = await fetch(cfg.url + "/pipeline", {
    method:"POST",
    headers:{ Authorization:`Bearer ${cfg.token}`, "Content-Type":"application/json" },
    body:JSON.stringify(commands),
    signal:AbortSignal.timeout(TIMEOUT_MS),
  });
  if(!r.ok) throw new Error(`Redis HTTP ${r.status}`);
  const out = await r.json();
  return out.map(x => {
    if(x && x.error) throw new Error(`Redis: ${x.error}`);
    return x ? x.result : null;
  });
}

/* ---------- Redis-Protokoll (RESP2) über TCP/TLS ---------- */
function encode(cmd){
  const parts = [Buffer.from(`*${cmd.length}\r\n`)];
  for(const arg of cmd){
    const b = Buffer.from(String(arg), "utf8");
    parts.push(Buffer.from(`$${b.length}\r\n`), b, Buffer.from("\r\n"));
  }
  return Buffer.concat(parts);
}

// liest eine Antwort ab pos; null, wenn noch nicht vollständig empfangen
function parse(buf, pos){
  if(pos >= buf.length) return null;
  const end = buf.indexOf("\r\n", pos);
  if(end === -1) return null;
  const type = String.fromCharCode(buf[pos]);
  const line = buf.toString("utf8", pos + 1, end);
  const next = end + 2;
  switch(type){
    case "+": return { value:line, pos:next };
    case "-": return { value:new RedisError(line), pos:next };
    case ":": return { value:Number(line), pos:next };
    case "$": {
      const len = Number(line);
      if(len === -1) return { value:null, pos:next };
      if(buf.length < next + len + 2) return null;
      return { value:buf.toString("utf8", next, next + len), pos:next + len + 2 };
    }
    case "*": {
      const n = Number(line);
      if(n === -1) return { value:null, pos:next };
      const arr = [];
      let p = next;
      for(let i = 0; i < n; i++){
        const item = parse(buf, p);
        if(!item) return null;
        arr.push(item.value);
        p = item.pos;
      }
      return { value:arr, pos:p };
    }
    default: throw new Error(`Redis: unbekannte Antwort „${type}“`);
  }
}
class RedisError extends Error {}

function respPipeline(cfg, commands){
  const u = new URL(cfg.url);
  const secure = u.protocol === "rediss:";
  const port = Number(u.port) || 6379;
  const prelude = [];
  const pass = decodeURIComponent(u.password || "");
  const user = decodeURIComponent(u.username || "");
  if(pass) prelude.push(user && user !== "default" ? ["AUTH", user, pass] : ["AUTH", pass]);
  const db = Number((u.pathname || "").replace("/", "")) || 0;
  if(db) prelude.push(["SELECT", db]);
  const all = prelude.concat(commands);

  return new Promise((resolve, reject) => {
    const opts = { host:u.hostname, port, servername:u.hostname };
    const sock = secure ? tls.connect(opts) : net.connect(opts);
    let buf = Buffer.alloc(0), pos = 0, done = false;
    const results = [];
    const finish = (err, val) => {
      if(done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => finish(new Error("Redis: Zeitüberschreitung")), TIMEOUT_MS);
    sock.on(secure ? "secureConnect" : "connect", () => sock.write(Buffer.concat(all.map(encode))));
    sock.on("data", chunk => {
      buf = Buffer.concat([buf, chunk]);
      try{
        let r;
        while(results.length < all.length && (r = parse(buf, pos))){ results.push(r.value); pos = r.pos; }
      }catch(e){ return finish(e); }
      if(results.length === all.length){
        const firstErr = results.find(v => v instanceof RedisError);
        if(firstErr) return finish(new Error(`Redis: ${firstErr.message}`));
        finish(null, results.slice(prelude.length));
      }
    });
    sock.on("error", err => finish(err));
    sock.on("close", () => finish(new Error("Redis: Verbindung geschlossen")));
  });
}

function pipeline(cfg, commands){
  return cfg.kind === "rest" ? restPipeline(cfg, commands) : respPipeline(cfg, commands);
}

module.exports = { redisConfig, pipeline };
