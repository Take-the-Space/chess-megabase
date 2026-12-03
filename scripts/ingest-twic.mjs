#!/usr/bin/env node
/**
 * ingest-twic.mjs — D1a: пилотный инжест TWIC (theweekinchess.com).
 *
 * ЛИЦЕНЗИЯ (проверено 2026-12-03, theweekinchess.com/twic):
 *   «TWIC magazine is free for personal use only. All rights are reserved.»
 * → полный бэкфилл архива на сайт НЕ разрешён. Скачан только пилот:
 *   8 последних выпусков (twic1666..1673g.zip, .data-new/twic/).
 *
 * Вход:  .data-new/twic/twicNNNN.pgn (распакованные выпуски; чистый ASCII)
 * Выход: append тел к .data-source/<Anchor>.pgn + строки index.jsonl
 *        + нормализованный TimeControl («мин+инкремент») в scripts/tc-broadcast.json
 * State: .data-new/twic-state.json (ключ = sha1 тела партии) — ре-прогон идемпотентен.
 *
 * Матчинг якорей (scripts/players.json): фамилия (нормир. без разделителей) +
 * given: точное совпадение ИЛИ given ≤2 символов и префикс anchor-given.
 * «Carlsen,M» ✓, «Adams,Mi» ✓, «Anand,Tsogtbileg»/«Ding,Yiwen»/«Yu,Yang» ✗.
 * Оба якоря в партии → файл лексикографически меньшего префикса.
 * Elo-гейта нет: TWIC-имена в формате FIDE («Фамилия,Имя»), матчинг точный.
 *
 * TimeControl → «мин+инкремент» (классификатор build-index шаг 1):
 *   N>180 или онлайн-контекст (chess.com/lichess/titled/speedchess в Event/Site)
 *   → N в секундах («600+5»→«10+5», «180+1»→«3+1»); иначе N в минутах
 *   («90+30», «15+10», «3+2» как есть). Периодные/текстовые формы суммируются:
 *   «40/5400+30:1800+30»→«120+30», «120'/40m + 30'/end…»→«150+30».
 *   TC отсутствует → записи нет, партия уходит в паттерны события/default.
 *
 * Запуск: node scripts/ingest-twic.mjs [twicNNNN.pgn ...]  (по умолчанию все в .data-new/twic)
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, ".data-source");
const TWIC_DIR = path.join(ROOT, ".data-new", "twic");
const STATE_FILE = path.join(ROOT, ".data-new", "twic-state.json");
const TCB_FILE = path.join(ROOT, "scripts", "tc-broadcast.json");

// ---------- якоря из players.json ----------
const glossary = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts", "players.json"), "utf8"));
const ANCHORS = {}; // prefix -> {sur, given} (нормир.)
for (const [prefix, canon] of Object.entries(glossary.anchors)) {
  if (prefix.startsWith("$")) continue;
  const i = canon.indexOf(",");
  ANCHORS[prefix] = {
    sur: canon.slice(0, i).toLowerCase().replace(/[^a-z]/g, ""),
    given: canon.slice(i + 1).trim().toLowerCase().replace(/[.\s]/g, ""),
  };
}

// ---------- состояние, индекс, файлы якорей ----------
const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : {};
const tcBroadcast = fs.existsSync(TCB_FILE) ? JSON.parse(fs.readFileSync(TCB_FILE, "utf8")) : {};
const indexLines = fs.readFileSync(path.join(SRC, "index.jsonl"), "utf8").trim().split("\n");
const nextNum = new Map(); // prefix -> следующий номер id
const fileOf = new Map(); // prefix -> имя файла в .data-source
for (const l of indexLines) {
  const r = JSON.parse(l);
  const prefix = r.id.slice(0, r.id.lastIndexOf("-"));
  const num = parseInt(r.id.slice(r.id.lastIndexOf("-") + 1), 10);
  nextNum.set(prefix, Math.max(nextNum.get(prefix) || 0, num + 1));
  if (!fileOf.has(prefix)) fileOf.set(prefix, r.src);
}

const fileSize = new Map(); // file -> текущая длина в байтах
for (const prefix of Object.keys(ANCHORS)) {
  const file = fileOf.get(prefix);
  if (!file) { console.error(`нет строк в index.jsonl для якоря ${prefix}`); process.exit(1); }
  fileSize.set(file, fs.statSync(path.join(SRC, file)).size);
}
function appendBody(file, body) {
  // TWIC-файлы чистый ASCII → latin1-чтение и utf8/latin1-запись дают одинаковые
  // байты; оффсеты/len в index.jsonl (в байтах) сходятся
  const buf = Buffer.from(body, "latin1");
  fs.appendFileSync(path.join(SRC, file), buf);
  fileSize.set(file, fileSize.get(file) + buf.length);
  return buf.length;
}

// ---------- утилиты ----------
function matchAnchor(name) {
  if (!name) return null;
  const i = name.indexOf(",");
  if (i < 0) return null;
  const sur = name.slice(0, i).toLowerCase().replace(/[^a-z]/g, "");
  const given = name.slice(i + 1).trim().toLowerCase().replace(/[.\s]/g, "");
  if (!sur || !given) return null;
  for (const [prefix, a] of Object.entries(ANCHORS)) {
    if (sur !== a.sur) continue;
    if (given === a.given) return prefix;
    if (given.length <= 2 && a.given.startsWith(given)) return prefix;
  }
  return null;
}

const ONLINE_RE = /chess\.com|lichess|titled|speed\s*chess|3-0|3-1|3\+0/i;
const fmt = (min, inc) => `${min}+${inc}`;

function normTwicTc(tc, ctx) {
  if (!tc) return null;
  const t = tc.trim();
  if (!t || t === "-" || t === "?") return null;
  const online = ONLINE_RE.test(ctx || "");
  const ev = ctx || "";
  // секунды vs минуты для «N+I»: онлайн-контекст, blitz/bullet в имени (N>=60)
  // или N>180 → N в секундах («600+5»→«10+5», «180+2» (Blitz)→«3+2»,
  // «60+1» (chess.com)→«1+1»); иначе N уже в минутах («90+30», «15+10», «3+2»)
  const asSec = (base) => online || base > 180 || (base >= 60 && /blitz|bullet/i.test(ev));

  // A. «N+I» / «15+10'» / «90 + 30 per move» / голое «N»
  let m = /^(\d+)\s*(?:\+\s*(\d+))?\s*(?:['’"])?\s*(?:per move|;)?\s*$/i.exec(t);
  if (m) {
    const base = +m[1], inc = +(m[2] || 0);
    if (!m[2] && !m[3] && !/^\d+\s*(?:['’"])?\s*$/.test(t)) return null;
    return fmt(asSec(base) ? Math.round(base / 60) : base, inc);
  }
  // B. периодный формат: «40/5400+30:1800+30» (сек), «90/30+30:0» (мин)
  m = /^(\d+)\s*\/\s*(\d+)\s*(?:\+\s*(\d+))?\s*:\s*(\d+)\s*(?:\+\s*(\d+))?$/.exec(t);
  if (m) {
    const a = +m[2], extra = +(m[3] || 0), b = +m[4], inc = +(m[5] || 0);
    if (a < 200) return fmt(a + extra + b, inc); // «90/30+30:0» → 60+0 (минуты)
    return fmt(Math.round((a + b) / 60), inc);   // «40/5400+30:1800+30» → 120+30
  }
  // C. «G/90; +30», «G/15+10»
  m = /^g\s*\/\s*(\d+)\s*(?:[;,:]?\s*\+?\s*(\d+))?$/i.exec(t);
  if (m) return fmt(+m[1], +(m[2] || 0));
  // D. текстовые формы: кавычки → sec, «1h30» → «90min», инкремент изымаем,
  // счётчик ходов «/40m», «/40 moves» выкидываем, минуты суммируем
  let s = t.replace(/(\d+)''/g, "$1 sec").replace(/(\d+)"/g, "$1 sec")
    .replace(/(\d+)\s*h\s*(\d+)/gi, (_, h, mm) => `${+h * 60 + +mm}min`)
    .replace(/\s*\/\s*\d+\s*(?:m\b|moves?)/gi, " ");
  const incMatch = /(\d+)\s*(?:sec(?:ond)?s?|s\b)/i.exec(s);
  let inc = 0;
  if (incMatch) {
    inc = +incMatch[1];
    s = s.slice(0, incMatch.index) + s.slice(incMatch.index + incMatch[0].length);
  } else {
    const bare = /\+\s*(\d+)\s*$/.exec(s); // «90' + 30» — инкремент без единиц
    if (bare) { inc = +bare[1]; s = s.slice(0, bare.index); }
  }
  const minMatches = [...s.matchAll(/(\d+)\s*(?:hours?|hrs?|minutes?|mins?|m\b|['’])/gi)];
  if (minMatches.length) {
    let baseMin = 0;
    for (const mm of minMatches) baseMin += +mm[1];
    return fmt(baseMin, inc);
  }
  return null; // не распознали → без записи (классификатор дойдет до паттернов)
}

function parseGame(text) {
  const tags = {};
  const tagRe = /^\[(\w+) "((?:[^"\\]|\\.)*)"\]/gm;
  let m;
  while ((m = tagRe.exec(text))) tags[m[1]] = m[2];
  const sep = text.indexOf("\n\n");
  const movetext = sep >= 0 ? text.slice(sep + 2) : "";
  return { tags, movetext };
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

// ---------- обработка файла ----------
function processFile(pgnPath) {
  console.log(`== ${path.basename(pgnPath)}`);
  const txt = fs.readFileSync(pgnPath, "latin1").replace(/\r\n/g, "\n").replace(/^\s+/, "");
  const blocks = txt.split(/\n\n(?=\[Event )/);
  const stats = { seen: 0, written: 0, skipped: 0, irrelevant: 0, bothAnchors: 0, noTc: 0, noElo: 0 };
  const perAnchor = new Map();

  for (let block of blocks) {
    if (!/^\[Event /m.test(block)) continue;
    stats.seen++;
    const key = crypto.createHash("sha1").update(block).digest("hex");
    if (state[key]) { stats.skipped++; continue; }
    const { tags, movetext } = parseGame(block);
    const wA = matchAnchor(tags.White);
    const bA = matchAnchor(tags.Black);
    if (!wA && !bA) { stats.irrelevant++; continue; }
    let prefix;
    if (wA && bA) { stats.bothAnchors++; prefix = wA < bA ? wA : bA; }
    else prefix = wA || bA;
    if (!tags.WhiteElo || !tags.BlackElo) stats.noElo++;

    // тело: ВСЕ исходные теги TWIC как есть (чистый ASCII)
    if (!block.endsWith("\n\n")) block += "\n\n";
    const file = fileOf.get(prefix);
    const off = fileSize.get(file);
    const len = appendBody(file, block);

    const id = `${prefix}-${String(nextNum.get(prefix) || 0).padStart(5, "0")}`;
    const row = {
      id, src: file, off, len,
      w: tags.White || "", b: tags.Black || "",
      we: tags.WhiteElo || "", be: tags.BlackElo || "",
      r: tags.Result || "*", d: tags.Date || "????.??.??",
      e: tags.Event || "", s: "TWIC",
      eco: tags.ECO || "", plies: countPlies(movetext),
    };
    fs.appendFileSync(path.join(SRC, "index.jsonl"), JSON.stringify(row) + "\n");

    // нормализованный TC → tc-broadcast.json (классификатор шаг 1)
    const tcN = normTwicTc(tags.TimeControl, `${tags.Event || ""} ${tags.Site || ""}`);
    if (tcN) tcBroadcast[id] = tcN;
    else stats.noTc++;

    nextNum.set(prefix, (nextNum.get(prefix) || 0) + 1);
    state[key] = prefix;
    stats.written++;
    perAnchor.set(prefix, (perAnchor.get(prefix) || 0) + 1);
  }

  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
  fs.writeFileSync(TCB_FILE, JSON.stringify(tcBroadcast, null, 1));
  return {
    file: path.basename(pgnPath), ...stats,
    perAnchor: Object.fromEntries([...perAnchor].sort()),
  };
}

const args = process.argv.slice(2);
const files = args.length
  ? args.map((f) => (path.isAbsolute(f) ? f : path.join(TWIC_DIR, f)))
  : fs.readdirSync(TWIC_DIR).filter((f) => f.endsWith(".pgn")).sort()
      .map((f) => path.join(TWIC_DIR, f));

const reports = [];
for (const f of files) {
  if (!fs.existsSync(f)) { console.error(`skip: ${f} не найден`); continue; }
  reports.push(processFile(f));
}
console.log(JSON.stringify(reports, null, 1));
const tot = (k) => reports.reduce((s, r) => s + (r[k] || 0), 0);
console.log(`TOTAL: seen=${tot("seen")} written=${tot("written")} skipped=${tot("skipped")} irrelevant=${tot("irrelevant")} bothAnchors=${tot("bothAnchors")} noTc=${tot("noTc")} noElo=${tot("noElo")}`);
