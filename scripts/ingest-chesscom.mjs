#!/usr/bin/env node
/**
 * ingest-chesscom.mjs — задача B: онлайн-партии якорей из Chess.com API
 * (публичные архивы /pub/player/{u}/games/{YYYY}/{MM}).
 *
 * Только верифицированные аккаунты (GM-титул + имя сверены, см. SPEC «Задача B»).
 * Username'ы 12 якорей переписываются в канонические имена обеих сторон;
 * соперники остаются хэндлами. rules==="chess" only. Кап 2000 партий на якорь
 * (новейшие приоритетны). Date <- UTCDate. State по url игры (ре-прогон идемпотентен).
 *
 * Запуск: node scripts/ingest-chesscom.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, ".data-source");
const STATE_FILE = path.join(ROOT, ".data-new", "chesscom-state.json");

const MONTHS = ["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"]; // новейшие первыми
const CAP = 2000; // на якорь
const SLEEP_MS = 400;

// username (lowercase) -> { prefix, file, canonical }
const HANDLES = {
  magnuscarlsen: { prefix: "carlsen", file: "Carlsen.pgn", canonical: "Carlsen, Magnus" },
  hikaru: { prefix: "nakamura", file: "Nakamura.pgn", canonical: "Nakamura, Hikaru" },
  firouzja2003: { prefix: "firouzja", file: "Firouzja.pgn", canonical: "Firouzja, Alireza" },
  fabianocaruana: { prefix: "caruana", file: "Caruana.pgn", canonical: "Caruana, Fabiano" },
  lyonbeast: { prefix: "vachierlagrave", file: "VachierLagrave.pgn", canonical: "Vachier Lagrave, Maxime" },
  levonaronian: { prefix: "aronian", file: "Aronian.pgn", canonical: "Aronian, Levon" },
  lachesisq: { prefix: "nepomniachtchi", file: "Nepomniachtchi.pgn", canonical: "Nepomniachtchi, Ian" },
  gukeshdommaraju: { prefix: "gukesh", file: "Gukesh.pgn", canonical: "Gukesh, D" },
  rpragchess: { prefix: "praggnanandhaa", file: "Praggnanandhaa.pgn", canonical: "Praggnanandhaa, R" },
  juditpolgar: { prefix: "polgarj", file: "PolgarJ.pgn", canonical: "Polgar, Judit" },
  peterleko: { prefix: "leko", file: "Leko.pgn", canonical: "Leko, Peter" },
  gmwso: { prefix: "so", file: "So.pgn", canonical: "So, Wesley" },
};

const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : {};
const indexLines = fs.readFileSync(path.join(SRC, "index.jsonl"), "utf8").trim().split("\n");
const nextNum = new Map();
for (const l of indexLines) {
  const r = JSON.parse(l);
  const p = r.id.slice(0, r.id.lastIndexOf("-"));
  const n = parseInt(r.id.slice(r.id.lastIndexOf("-") + 1), 10);
  nextNum.set(p, Math.max(nextNum.get(p) || 0, n + 1));
}
const fileSize = new Map();
for (const h of Object.values(HANDLES)) {
  const p = path.join(SRC, h.file);
  fileSize.set(h.file, fs.existsSync(p) ? fs.statSync(p).size : 0);
}
function appendBody(file, body) {
  const buf = Buffer.from(body, "utf8");
  fs.appendFileSync(path.join(SRC, file), buf);
  fileSize.set(file, fileSize.get(file) + buf.length);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getJson(url) {
  const res = await fetch(url, { headers: { "User-Agent": "chess-megabase/1.0 (personal pgn library)" } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}

function parseGame(pgn) {
  const tags = {};
  const tagRe = /^\[(\w+) "((?:[^"\\]|\\.)*)"\]/gm;
  let m;
  while ((m = tagRe.exec(pgn))) tags[m[1]] = m[2];
  const sep = pgn.indexOf("\n\n");
  const movetext = sep >= 0 ? pgn.slice(sep + 2) : "";
  return { tags, movetext };
}
function normMovetext(mv) {
  return mv
    .replace(/\{[^}]*\}/g, " ")
    .replace(/\$\d+/g, " ")
    .replace(/\d+\.{1,3}/g, " ")
    .replace(/[!?]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
function countPlies(mv) {
  let n = 0;
  for (const t of mv.split(/\s+/)) {
    if (!t || /^(1-0|0-1|1\/2-1\/2|\*)$/.test(t)) continue;
    const s = t.replace(/^\d+\.{1,3}/, "").replace(/^\.\.\./, "");
    if (s) n++;
  }
  return n;
}

const stats = { written: 0, skipped: 0, skippedRules: 0, capReached: new Set(), perAnchor: new Map() };
const perAnchor = new Map(); // prefix -> count

function handleGame(game, handle) {
  const key = game.url;
  if (state[key]) { stats.skipped++; return; }
  if (game.rules !== "chess") { stats.skippedRules++; return; }

  const { tags, movetext } = parseGame(game.pgn || "");
  const wHandle = (tags.White || "").toLowerCase();
  const bHandle = (tags.Black || "").toLowerCase();
  const wH = HANDLES[wHandle] || null;
  const bH = HANDLES[bHandle] || null;
  if (!wH && !bH) return;

  let prefix;
  if (wH && bH) prefix = wH.prefix < bH.prefix ? wH.prefix : bH.prefix;
  else prefix = (wH || bH).prefix;
  if ((perAnchor.get(prefix) || 0) >= CAP) { if (!stats.capReached.has(prefix)) stats.capReached.add(prefix); return; }

  // rewrite username -> canonical (обе стороны), соперники остаются хэндлами
  const wName = wH ? wH.canonical : tags.White;
  const bName = bH ? bH.canonical : tags.Black;

  const mv = normMovetext(movetext);
  if (!mv) return;
  const result = tags.Result || "*";
  const fullMv = mv.endsWith(result) ? mv : `${mv} ${result}`;

  const tagOrder = ["Event", "Site", "Date", "Round", "Result", "WhiteElo", "BlackElo", "ECO"];
  const lines = [
    `[Event "Chess.com online (${game.time_class || tags.Event || "unknown"})"]`,
    `[Site "Chess.com"]`,
    `[Date "${tags.UTCDate || tags.Date || "????.??.??"}"]`,
    `[Round "-"]`,
    `[White "${wName}"]`,
    `[Black "${bName}"]`,
    `[Result "${result}"]`,
  ];
  if (tags.WhiteElo) lines.push(`[WhiteElo "${tags.WhiteElo}"]`);
  if (tags.BlackElo) lines.push(`[BlackElo "${tags.BlackElo}"]`);
  if (tags.ECO) lines.push(`[ECO "${tags.ECO}"]`);
  const body = lines.join("\n") + "\n\n" + fullMv + "\n\n";

  const h = Object.values(HANDLES).find((x) => x.prefix === prefix);
  const file = h.file;
  const id = `${prefix}-${String(nextNum.get(prefix) || 0).padStart(5, "0")}`;
  const off = fileSize.get(file);
  appendBody(file, body);
  const row = {
    id, src: file, off,
    len: Buffer.byteLength(body, "utf8"),
    w: wName, b: bName,
    we: tags.WhiteElo || "", be: tags.BlackElo || "",
    r: result, d: tags.UTCDate || tags.Date || "????.??.??",
    e: `Chess.com online (${game.time_class || "unknown"})`, s: "Chess.com",
    eco: tags.ECO || "", plies: countPlies(mv),
  };
  fs.appendFileSync(path.join(SRC, "index.jsonl"), JSON.stringify(row) + "\n");
  nextNum.set(prefix, (nextNum.get(prefix) || 0) + 1);
  state[key] = prefix;
  perAnchor.set(prefix, (perAnchor.get(prefix) || 0) + 1);
  stats.written++;
}

for (const handle of Object.keys(HANDLES)) {
  for (const month of MONTHS) {
    if ((perAnchor.get(HANDLES[handle].prefix) || 0) >= CAP) break;
    const [y, m] = month.split("-");
    const url = `https://api.chess.com/pub/player/${handle}/games/${y}/${m}`;
    let data = null;
    try { data = await getJson(url); } catch (e) { console.error(`ERR ${url}: ${e.message}`); continue; }
    if (!data || !Array.isArray(data.games) || data.games.length === 0) { await sleep(SLEEP_MS); continue; }
    // новейшие первыми
    const games = [...data.games].sort((a, b) => (b.end_time || 0) - (a.end_time || 0));
    for (const g of games) handleGame(g, handle);
    await sleep(SLEEP_MS);
  }
  console.log(`${handle}: всего ${perAnchor.get(HANDLES[handle].prefix) || 0}`);
}

fs.writeFileSync(STATE_FILE, JSON.stringify(state));
console.log(JSON.stringify({
  written: stats.written,
  skipped: stats.skipped,
  skippedRules: stats.skippedRules,
  capReached: [...stats.capReached],
  perAnchor: Object.fromEntries([...perAnchor].sort()),
}, null, 1));
