// Boomerang — Lost & Found board: REST API + optional Claude AI features.
// Run:  npm install  &&  ANTHROPIC_API_KEY=sk-ant-...  node server.js
// Without a key, everything works except the AI endpoints (they report "disabled").
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const DATA = path.join(ROOT, "data.json");
const MODEL = "claude-opus-5-5";
const CATS = ["Water bottle","ID card","Calculator","Keys","Electronics","Stationery","Books & notes","Clothing","Bag","Sports","Jewellery & watch","Other"];

/* ---------------- Claude client (optional) ---------------- */
let claude = null;
try {
  const Anthropic = require("@anthropic-ai/sdk");
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) claude = new Anthropic();
} catch (e) { /* SDK not installed: AI stays off */ }

/* ---------------- Storage ---------------- */
const uid = () => crypto.randomBytes(5).toString("hex");
// Sample photos are embedded in index.html (const PHOTOS = {...}); read them from there.
function loadPhotos() {
  try { return JSON.parse(/const PHOTOS = (\{.*?\});/.exec(fs.readFileSync(path.join(ROOT, "index.html"), "utf8"))[1]); }
  catch { return {}; }
}
function seed() {
  const PHOTOS = loadPhotos();
  const d = (days, h) => { const t = new Date(); t.setDate(t.getDate() - days); t.setHours(h, 0, 0, 0); return t.toISOString().slice(0, 16); };
  const items = [
    ["lost","Blue Milton water bottle","Water bottle","Football ground",d(1,16),"Dark blue steel bottle with a dent near the cap and a Pokémon sticker.","Aarav","bottle_lost"],
    ["found","Blue steel bottle","Water bottle","Near football ground benches",d(1,17),"Found a blue steel bottle with a sticker on it. Kept with me.","Meera","bottle_found"],
    ["lost","School ID card","ID card","Bus stop / Gate 2",d(2,8),"Grade 9-B ID card with a red lanyard.","Kabir","idcard"],
    ["found","Casio scientific calculator","Calculator","Maths lab",d(0,11),"fx-991ES, has initials 'R.S.' scratched on the back.","Meera","calculator"],
    ["lost","House keys with Spider-Man keychain","Keys","Canteen",d(3,13),"Two silver keys on a ring with a Spider-Man keychain.","Diya","keys"],
    ["found","Black hoodie","Clothing","Auditorium, row F",d(4,15),"Black hoodie size M, no name tag.","Aarav","hoodie"],
    ["lost","Wireless earbuds (white case)","Electronics","Library",d(1,12),"White earbuds case, slightly scratched. Left on the reading table.","Meera","earbuds"],
    ["found","ID card on a red lanyard","ID card","Bus stop near Gate 2",d(1,15),"Grade 9 school ID card on a red lanyard. Handed in at the front office.","Priya","","active"],
    ["lost","Camlin geometry box","Stationery","Room 9-B",d(0,10),"Blue Camlin geometry box. Name 'Ishaan' written inside the lid.","Ishaan","","active"],
    ["found","Black Casio digital watch","Jewellery & watch","Swimming pool changing room",d(2,14),"Black Casio digital watch with a cracked strap.","Rohan","","active"],
    ["lost","Physics notebook (Class 10)","Books & notes","Science lab 2",d(1,11),"Green cover, physics notes for chapters 1 to 6. My name is on the first page.","Ananya","","active"],
    ["lost","Navy blue school sweater","Clothing","Basketball court",d(3,16),"Size 32 school sweater. Name tag inside the collar says V. Iyer.","Vikram","","active"],
    ["found","SG cricket bat","Sports","Cricket nets",d(0,17),"Full-size SG English willow bat with a green grip.","Rohan","","active"],
    ["lost","Steel tiffin box","Other","Canteen",d(5,13),"Three-tier steel tiffin box with a blue cloth bag.","Diya","","returned"],
    ["found","Black-frame prescription glasses","Other","Library, 1st floor",d(6,12),"Black rectangular glasses in a grey case.","Meera","","returned"],
  ].map(([type,name,category,where,when,desc,owner,img,status="active"], i) => ({ id: uid(), type, name, category, where, when, desc, owner,
    photo: (img && PHOTOS[img]) || "", status, ...(status === "returned" ? { returnedAt: Date.now() - 864e5 } : {}), created: Date.now() - (i + 1) * 3.6e6 }));
  return { items, threads: [] };
}
let db;
try { db = JSON.parse(fs.readFileSync(DATA, "utf8")); } catch { db = seed(); }
let saveTimer;
const save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => fs.writeFile(DATA, JSON.stringify(db), () => {}), 100); };
save();

/* ---------------- Rate limiting (simple in-memory, 30 POSTs/min per IP) ---------------- */
const rateCounts = new Map();
setInterval(() => rateCounts.clear(), 60000);
function checkRate(ip) {
  const n = (rateCounts.get(ip) || 0) + 1;
  rateCounts.set(ip, n);
  if (n > 30) throw new HttpError(429, "Too many requests — slow down!");
}

/* ---------------- Helpers ---------------- */
const ALLOWED_ITEM_FIELDS = new Set(["type","name","category","where","when","desc","photo","user","verifyQuestion"]);
const ALLOWED_THREAD_FIELDS = new Set(["user","itemId","text","verifyAnswer"]);
const ALLOWED_MSG_FIELDS = new Set(["user","text"]);

const hideContacts = s => String(s ?? "").trim()
  .replace(/\b[\w.+-]+@[\w-]+\.[\w.]+\b/g, "[hidden]")
  .replace(/(\+?\d[\d\s-]{8,}\d)/g, "[hidden]");
const clip = (s, n) => hideContacts(s).slice(0, n);
class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const need = (cond, code, msg) => { if (!cond) throw new HttpError(code, msg); };
const user = v => { const u = String(v || "").trim().slice(0, 24); need(u, 400, "user is required"); return u; };

function rejectUnknown(b, allowed) {
  const bad = Object.keys(b).filter(k => !allowed.has(k));
  if (bad.length) throw new HttpError(400, `Unknown field(s): ${bad.join(", ")}`);
}

function body(req) {
  return new Promise((res, rej) => {
    let size = 0, chunks = [];
    req.on("data", c => {
      size += c.length;
      if (size > 4e6) { rej(new HttpError(413, "Body too large (max 4 MB)")); req.destroy(); }
      else chunks.push(c);
    });
    req.on("end", () => { try { res(chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}); } catch { rej(new HttpError(400, "Invalid JSON")); } });
  });
}
function send(res, code, data) {
  res.writeHead(code, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS" });
  res.end(JSON.stringify(data));
}
const MIME = { ".html": "text/html; charset=utf-8", ".jpg": "image/jpeg", ".png": "image/png", ".js": "text/javascript", ".css": "text/css", ".md": "text/markdown" };
function serveStatic(req, res) {
  const rel = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const file = path.normalize(path.join(ROOT, rel === "/" ? "index.html" : rel));
  const allowed = file === path.join(ROOT, "index.html") || file.startsWith(path.join(ROOT, "images") + path.sep);
  if (!allowed) return send(res, 404, { error: "Not found" });
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, { error: "Not found" });
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" }); res.end(buf);
  });
}

/* ---------------- Claude features ---------------- */
async function askClaude(content, maxTokens = 2000) {
  need(claude, 503, "AI is off: start the server with ANTHROPIC_API_KEY set");
  const msg = await claude.beta.messages.create({
    model: MODEL,
    max_tokens: maxTokens,
    output_config: { effort: "low" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    messages: [{ role: "user", content }],
  });
  need(msg.stop_reason !== "refusal", 422, "The AI declined this request");
  const text = msg.content.filter(b => b.type === "text").map(b => b.text).join("");
  const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  try { return JSON.parse(json); } catch { throw new HttpError(502, "AI returned an unreadable answer"); }
}

// Photo -> suggested name/category/description for the post form
async function describePhoto(dataUrl) {
  const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/.exec(String(dataUrl || ""));
  need(m, 400, "image must be a base64 data URL (jpeg/png/webp/gif)");
  return askClaude([
    { type: "image", source: { type: "base64", media_type: m[1], data: m[2] } },
    { type: "text", text:
`This photo is for a school lost-and-found board. Identify the main item.
Reply with ONLY a JSON object:
{"name": short item name with colour/brand if visible (max 6 words),
 "category": one of ${JSON.stringify(CATS)},
 "description": one or two sentences of identifying details (colour, brand, stickers, damage). Never include names, phone numbers or other personal data visible in the photo.}` },
  ], 1000);
}

// Smarter matching: compare one item with every active item of the opposite type
async function aiMatches(item) {
  const others = db.items.filter(x => x.status === "active" && x.type !== item.type);
  if (!others.length) return [];
  const brief = x => ({ id: x.id, name: x.name, category: x.category, where: x.where, when: x.when, description: x.desc });
  const out = await askClaude([{ type: "text", text:
`You match LOST and FOUND reports on a school lost-and-found board.
Target (${item.type.toUpperCase()}): ${JSON.stringify(brief(item))}
Candidates (${item.type === "lost" ? "FOUND" : "LOST"}): ${JSON.stringify(others.map(brief))}
Decide which candidates could be the same physical object. Consider synonyms (e.g. "flask" = "bottle"), colour, brand, distinguishing marks, place and time (a found item should be found after it was lost).
Reply with ONLY JSON: {"matches":[{"id": candidate id, "score": 0-100, "reason": one short sentence}]}, best first, at most 3, leave out anything below 40.` }]);
  const ids = new Set(others.map(x => x.id));
  return (out.matches || []).filter(m => ids.has(m.id)).slice(0, 3)
    .map(m => ({ id: m.id, score: Math.max(0, Math.min(100, +m.score || 0)), reason: String(m.reason || "").slice(0, 200) }));
}

// Natural-language smart search
async function aiSearch(query, items) {
  if (!items.length) return [];
  const brief = x => ({ id: x.id, name: x.name, category: x.category, where: x.where, when: x.when, description: x.desc, type: x.type });
  const out = await askClaude([{ type: "text", text:
`You are a search assistant for a school lost-and-found board.
User query: ${JSON.stringify(query.slice(0, 200))}
Items: ${JSON.stringify(items.map(brief))}
Find items relevant to the query. Consider synonyms, colours, locations, and times.
Reply with ONLY JSON: {"results":[{"id": item id, "reason": one short sentence why it matches}]}, best first, at most 5. Leave out irrelevant items.` }]);
  const ids = new Set(items.map(x => x.id));
  return (out.results || []).filter(r => ids.has(r.id)).slice(0, 5)
    .map(r => ({ id: r.id, reason: String(r.reason || "").slice(0, 200) }));
}

/* ---------------- Routes ---------------- */
const threadsFor = u => db.threads.filter(t => t.poster === u || t.claimer === u);

// Return thread for a user, omitting the verifyAnswer from the view of the POSTER
// (only the claimer can see their own answer; poster sees it after they accept/reject)
function safeThread(t, u) {
  const copy = { ...t, msgs: t.msgs.map(m => ({ ...m })) };
  // expose verifyQuestion to both parties, but verifyAnswer only to the item poster (they need to verify)
  if (t.verifyAnswer !== undefined) {
    const item = db.items.find(x => x.id === t.itemId);
    const isPoster = item && item.owner === u;
    if (!isPoster) {
      // claimer or others: hide the actual answer text from API, they already submitted it
      copy.verifyAnswer = "[submitted]";
    }
  }
  return copy;
}

async function api(req, res, url) {
  const p = url.pathname.split("/").filter(Boolean); // ["api", ...]
  const M = req.method;
  const ip = req.socket.remoteAddress || "unknown";
  const findItem = id => { const i = db.items.find(x => x.id === id); need(i, 404, "Item not found"); return i; };
  const findThread = (id, u) => { const t = db.threads.find(x => x.id === id); need(t, 404, "Thread not found"); need(t.poster === u || t.claimer === u, 403, "Not your conversation"); return t; };

  if (p[1] === "health") return { ok: true, ai: !!claude };

  if (p[1] === "items") {
    if (M === "GET" && !p[2]) {
      let list = db.items;
      const { type, category, q, status = "active", sort } = Object.fromEntries(url.searchParams);
      if (status !== "all") list = list.filter(i => i.status === status);
      if (type) list = list.filter(i => i.type === type);
      if (category) list = list.filter(i => i.category === category);
      if (q) { const t = q.toLowerCase().split(/\s+/); list = list.filter(i => t.every(w => [i.name, i.desc, i.where, i.category].join(" ").toLowerCase().includes(w))); }
      if (sort === "oldest") list = [...list].sort((a, b) => a.created - b.created);
      else list = [...list].sort((a, b) => b.created - a.created);
      return list;
    }
    if (M === "GET" && p[2]) return findItem(p[2]);
    if (M === "POST" && !p[2]) {
      checkRate(ip);
      const b = await body(req);
      rejectUnknown(b, ALLOWED_ITEM_FIELDS);
      need(["lost", "found"].includes(b.type), 400, "type must be lost or found");
      need(CATS.includes(b.category), 400, "unknown category");
      for (const f of ["name", "where", "when", "desc"]) need(String(b[f] || "").trim(), 400, `${f} is required`);
      need(!b.photo || /^data:image\/(jpeg|png|webp|gif);base64,/.test(b.photo), 400, "photo must be an image data URL");
      // 2 MB cap on base64-encoded photo (~2.7MB base64 for 2MB binary)
      need(!b.photo || b.photo.length < 2.8e6, 400, "Photo too large (max 2 MB)");
      const item = { id: uid(), type: b.type, name: clip(b.name, 60), category: b.category, where: clip(b.where, 60),
        when: String(b.when).slice(0, 16), desc: clip(b.desc, 300), photo: b.photo || "", owner: user(b.user),
        status: "active", created: Date.now(),
        ...(b.verifyQuestion ? { verifyQuestion: String(b.verifyQuestion).slice(0, 200) } : {}) };
      db.items.push(item); save(); return item;
    }
    if (M === "PATCH" && p[2] && !p[3]) {
      const b = await body(req), i = findItem(p[2]);
      need(i.owner === user(b.user), 403, "Only the person who posted it can change it");
      need(b.status === "returned", 400, "only {status:'returned'} is supported");
      i.status = "returned"; i.returnedAt = Date.now();
      db.threads.filter(t => t.itemId === i.id).forEach(t => t.msgs.push({ from: "system", text: "Marked as returned. Thanks for helping!", t: Date.now() }));
      save(); return i;
    }
    if (M === "DELETE" && p[2]) {
      const i = findItem(p[2]);
      need(i.owner === user(url.searchParams.get("user")), 403, "Only the person who posted it can delete it");
      db.items = db.items.filter(x => x.id !== i.id); db.threads = db.threads.filter(t => t.itemId !== i.id);
      save(); return { ok: true };
    }
  }

  if (p[1] === "threads") {
    if (M === "GET" && !p[2]) {
      const u = user(url.searchParams.get("user"));
      return threadsFor(u).map(t => safeThread(t, u));
    }
    if (M === "POST" && !p[2]) {
      checkRate(ip);
      const b = await body(req);
      rejectUnknown(b, ALLOWED_THREAD_FIELDS);
      const u = user(b.user), i = findItem(b.itemId);
      need(i.owner !== u, 400, "You can't claim your own post");
      let t = db.threads.find(x => x.itemId === i.id && x.claimer === u);
      if (!t) {
        t = { id: uid(), itemId: i.id, poster: i.owner, claimer: u, msgs: [], read: {} };
        // If the item has a verifyQuestion, save the answer (claimer must supply one)
        if (i.verifyQuestion) {
          need(String(b.verifyAnswer || "").trim(), 400, "This item requires a verification answer");
          t.verifyQuestion = i.verifyQuestion;
          t.verifyAnswer = String(b.verifyAnswer).trim().slice(0, 300);
          t.verifyStatus = "pending"; // pending | accepted | rejected
        }
        db.threads.push(t);
      }
      if (b.text) t.msgs.push({ from: u, text: clip(b.text, 500), t: Date.now() });
      t.read[u] = Date.now(); save(); return safeThread(t, u);
    }
    if (M === "POST" && p[3] === "messages") {
      checkRate(ip);
      const b = await body(req);
      rejectUnknown(b, ALLOWED_MSG_FIELDS);
      const u = user(b.user), t = findThread(p[2], u);
      need(String(b.text || "").trim(), 400, "text is required");
      t.msgs.push({ from: u, text: String(b.text).trim().slice(0, 500), t: Date.now() }); t.read[u] = Date.now();
      save(); return safeThread(t, u);
    }
    if (M === "POST" && p[3] === "read") {
      const b = await body(req), u = user(b.user), t = findThread(p[2], u);
      t.read[u] = Date.now(); save(); return { ok: true };
    }
    if (M === "POST" && p[3] === "verify") {
      // Poster accepts or rejects the verification answer
      const b = await body(req), u = user(b.user), t = findThread(p[2], u);
      const item = findItem(t.itemId);
      need(item.owner === u, 403, "Only the poster can accept or reject verification");
      need(["accepted","rejected"].includes(b.verdict), 400, "verdict must be accepted or rejected");
      t.verifyStatus = b.verdict;
      const sysMsg = b.verdict === "accepted"
        ? "✅ The poster verified your answer. You can now arrange to collect the item!"
        : "❌ The poster couldn't verify your answer. Please message them with more details.";
      t.msgs.push({ from: "system", text: sysMsg, t: Date.now() });
      save(); return safeThread(t, u);
    }
  }

  if (p[1] === "ai") {
    if (M === "POST" && p[2] === "describe") return describePhoto((await body(req)).image);
    if (M === "POST" && p[2] === "match") return aiMatches(findItem((await body(req)).itemId));
    if (M === "POST" && p[2] === "search") {
      const b = await body(req);
      need(String(b.query || "").trim(), 400, "query is required");
      const activeItems = db.items.filter(x => x.status === "active");
      try {
        return await aiSearch(b.query, activeItems);
      } catch (e) {
        // Fall back gracefully — return empty so client can do keyword search
        console.error("AI search error:", e.message);
        return [];
      }
    }
  }
  throw new HttpError(404, "Unknown endpoint");
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (req.method === "OPTIONS") return send(res, 204, {});
  if (!url.pathname.startsWith("/api/")) return serveStatic(req, res);
  try { send(res, 200, await api(req, res, url)); }
  catch (e) {
    if (e instanceof HttpError) return send(res, e.code, { error: e.message });
    const status = e?.status && e.status >= 400 ? 502 : 500;
    console.error(e);
    send(res, status, { error: status === 502 ? "AI service error — try again" : "Server error" });
  }
}).listen(PORT, () => console.log(`Boomerang running at http://localhost:${PORT}  (AI ${claude ? "ON" : "OFF — set ANTHROPIC_API_KEY to enable"})`));
