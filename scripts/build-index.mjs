#!/usr/bin/env node
/**
 * build-index.mjs — пайплайн чистки данных chess-megabase (задача A).
 *
 * Вход:  .data-source/*.pgn (24 коллекции) + .data-source/index.jsonl (115 142 строки)
 * Выход: .data-out/canonical/*.pgn, .data-out/index.jsonl, .data-out/meta.json, .data-out/report.json
 *
 * Шаги: канонизация имён (scripts/players.json: manual → no-comma → федерации →
 * авто-префикс-слияние) → дедупликация (canonical w|b|d + sha256 нормализованного
 * movetext) → перезапись [White]/[Black] в телах → пересборка файлов/индекса/meta.
 *
 * Запуск: node scripts/build-index.mjs
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { Chess, makeUci } from "chessops";
import { parseSan } from "chessops/san";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, ".data-source");
const OUT = path.join(ROOT, ".data-out");
const glossary = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts", "players.json"), "utf8"));
const tcMap = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts", "tc-map.json"), "utf8"));
const tcBroadcast = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts", "tc-broadcast.json"), "utf8"));

// ---------- Задача C: классификация контроля времени (C1) ----------
// Порядок строго по SPEC: 1) raw TC из tc-broadcast.json (seconds = base*60 + 40*inc)
// 2) e = «Chess.com online (bullet|blitz|rapid)» — категория напрямую
// 3) tc-map.exact по e 3.5) simul/correspondence → unknown (QA-фикс: раньше s-паттернов)
// 4) tc-map.patterns по s и e в порядке файла 5) patternsAfter (correspondence-остатки) 6) default.
const tcThresholds = tcMap.thresholds;
const tcPatterns = tcMap.patterns.map(([p, cat]) => [new RegExp(p, "i"), cat]);
const tcPatternsAfter = tcMap.patternsAfter.map(([p, cat]) => [new RegExp(p, "i"), cat]);
const tcExact = tcMap.exact || {};

function categoryBySeconds(sec) {
  if (sec < tcThresholds.bulletMax) return "bullet";
  if (sec < tcThresholds.blitzMax) return "blitz";
  if (sec < tcThresholds.rapidMax) return "rapid";
  return "classical";
}

function classifyTc(row) {
  // 1. реальный TimeControl из lichess dumps (backfill-tc.mjs)
  const raw = tcBroadcast[row.id];
  if (raw) {
    const m = /^(\d+)\+(\d+)$/.exec(raw);
    if (m) return categoryBySeconds(Number(m[1]) * 60 + 40 * Number(m[2]));
  }
  const e = row.e || "";
  const s = row.s || "";
  // 2. chess.com-категория — 1 в 1
  const cs = /^Chess\.com online \((bullet|blitz|rapid)\)$/.exec(e);
  if (cs) return cs[1];
  // 3. exact-оверрайды по событию
  if (Object.prototype.hasOwnProperty.call(tcExact, e)) return tcExact[e];
  // 3.5 simul / correspondence → unknown: явный маркер в имени события сильнее
  // паттернов площадки (QA C5: «Simul» + s=«Internet USCF» не должен быть rapid)
  for (const [re, cat] of tcPatternsAfter) {
    if (e && re.test(e)) return cat;
  }
  // 4. patterns: по s (площадка/URL: «Internet», lichess/chess.com-ссылки) и по e
  for (const [re, cat] of tcPatterns) {
    if (s && re.test(s)) return cat;
    if (e && re.test(e)) return cat;
  }
  // 6. остальные — отобранные OTB-события pgnmentor
  return tcMap.default;
}

// ---------- 1. Вход ----------
const rows = fs.readFileSync(path.join(SRC, "index.jsonl"), "utf8")
  .trim().split("\n").map((l) => JSON.parse(l));
const srcCache = new Map();
function readSrc(name) {
  if (!srcCache.has(name)) srcCache.set(name, fs.readFileSync(path.join(SRC, name), "latin1"));
  return srcCache.get(name);
}
function bodyOf(r) {
  return readSrc(r.src).slice(r.off, r.off + r.len);
}

// ---------- 2. Канонизация имён ----------
const FEDS = new Set(("ALG AND ANG ARG ARM AUS AUT AZE BAH BAN BAR BLR BEL BER BOL BIH BOT BRA BRN BUL CAM CAN CHI CHN COL CRC CRO CUB CYP CZE DEN DOM ECU EGY ENG ESA ESP EST FIJ FIN FRA GEO GER GHA GRE GUA GUY HKG HON HUN INA IND IRI IRL IRQ ISL ISR ITA JAM JOR JPN KAZ KGZ KUW LAO LAT LBA LBN LIB LTU LUX MAC MAR MAS MDA MEX MGL MNC MNE MYA NAM NED NCI NZL NIG NOR PAK PAN PAR PER PHI POL POR PUR QAT ROU RUS SCA SCO SEY SGP SIN SKN SLO SRB SRI SUD SUI SVK SVN SWE SYR TAN THA TPE TTO TUN TUR TKM UAE UKR USA UZB VIE WAL YEM RSA ZAM ZIM WLS IOM JCI FCC").match(/[A-Z]{3}/g));

const normGiven = (s) => s.toLowerCase().replace(/[.\s]/g, "").replace(new RegExp(`(${[...FEDS].join("|")})$`), "");
const surnameOf = (n) => (n.includes(",") ? n.slice(0, n.indexOf(",")) : n).trim().toLowerCase();
const givenOf = (n) => (n.includes(",") ? n.slice(n.indexOf(",") + 1) : n).trim();

const counts = new Map();
for (const r of rows) for (const n of [r.w, r.b]) counts.set(n, (counts.get(n) || 0) + 1);
const allNames = [...counts.keys()];
const manual = glossary.manual || {};
const keepSet = new Set(Object.values(glossary.noCommaKeep).flat());

function canonicalizeNoComma(n) {
  if (n.includes(",") || manual[n] || keepSet.has(n)) return n;
  if (!n.includes(" ")) return n; // однотокенные не трогаем
  const first = n.split(/\s+/)[0];
  if (/\d/.test(first)) return n;
  if (/^[A-Z0-9]+$/.test(first) && first.length >= 2) return n; // капс: движок/акроним
  if (/^Comp\b/.test(n)) return n;
  if (/[\/_.]/.test(n)) return n;
  return `${first}, ${n.slice(first.length).trim()}`;
}

// --- шаг A: manual + no-comma + федерации ---
const stepA = new Map();
for (const n of allNames) {
  let x = n in manual ? manual[n] : canonicalizeNoComma(n);
  x = x.replace(/\s+([A-Z]{3})$/, (m, f) => (FEDS.has(f) ? "" : m)).trimEnd();
  // Канонический формат «Фамилия,Имя» (без пробела после запятой) — как в
  // исходных данных: tidyName/normalizeName приложения сравнивают имена без
  // пробела после запятой, иначе фильтр «Carlsen, Magnus» не матчится.
  x = x.replace(/,\s+/g, ",");
  stepA.set(n, x);
}

// --- шаг B: авто-слияние по префиксам внутри фамилии ---
const bySurname = new Map();
for (const n of allNames) {
  const c = stepA.get(n);
  if (/[:/]/.test(c)) continue; // составные имена не сливаются
  const s = surnameOf(c);
  if (!bySurname.has(s)) bySurname.set(s, []);
  bySurname.get(s).push(n);
}
const canon = new Map(); // raw -> final
const mergeGroups = []; // {surname, canonical, members:[{name,count}]}
for (const [sur, members] of bySurname) {
  const par = new Map(members.map((m) => [m, m]));
  const find = (x) => { while (par.get(x) !== x) { par.set(x, par.get(par.get(x))); x = par.get(x); } return x; };
  const uni = (a, b) => { a = find(a); b = find(b); if (a !== b) par.set(a, b); };
  for (let i = 0; i < members.length; i++) for (let j = 0; j < members.length; j++) {
    if (i === j) continue;
    const a = normGiven(givenOf(stepA.get(members[i])));
    const b = normGiven(givenOf(stepA.get(members[j])));
    if (a && a.length <= 2 && a !== b && b.startsWith(a)) uni(members[i], members[j]);
  }
  const clusters = new Map();
  for (const m of members) {
    const r = find(m);
    if (!clusters.has(r)) clusters.set(r, []);
    clusters.get(r).push(m);
  }
  for (const cl of clusters.values()) {
    if (cl.length < 2) { canon.set(cl[0], stepA.get(cl[0])); continue; }
    const gv = (n) => normGiven(givenOf(stepA.get(n)));
    const maximals = [...new Set(cl.filter((n) => !cl.some((m) => m !== n && gv(n) !== gv(m) && gv(m).startsWith(gv(n)) && gv(n).length <= gv(m).length)).map(gv))];
    if (maximals.length !== 1) { // неоднозначно — оставляем как есть
      for (const n of cl) canon.set(n, stepA.get(n));
      continue;
    }
    const sorted = [...cl].sort((a, b) => (counts.get(b) - counts.get(a))
      || (givenOf(stepA.get(a)).startsWith(" ") ? -1 : givenOf(stepA.get(b)).startsWith(" ") ? 1 : 0)
      || stepA.get(a).localeCompare(stepA.get(b)));
    const winner = stepA.get(sorted[0]);
    for (const n of cl) canon.set(n, winner);
    mergeGroups.push({ surname: sur, canonical: winner, members: cl.map((n) => ({ name: n, count: counts.get(n) })) });
  }
}
// Имена, исключённые из группировки (с ":" или "/"), остаются как есть
for (const n of allNames) if (!canon.has(n)) canon.set(n, stepA.get(n));

// Пиновка якорей обеспечивается manual-мэпом (все варианты якорей перечислены явно);

// ---------- 3. Дедупликация ----------
// Нормализация movetext до токен-стрима ходов: без комментариев {...},
// rest-of-line комментариев «;», NAG $n, вариаций (...), номеров ходов
// («1.», «1...», компактное «1.e4»), знаков «!/?». Это позволяет схлопывать
// копии одной партии из разных источников (pgnmentor / lichess broadcast /
// chess.com), где разное оформление movetext.
function normMovetext(body) {
  // CRLF (pgnmentor) → LF до поиска границы заголовка, иначе "\n\n" не
  // находится, теги попадают в токен-стрим и hash не совпадает с LF-копией.
  const flat = body.replace(/\r/g, "");
  const i = flat.indexOf("\n\n");
  let mv = i >= 0 ? flat.slice(i + 2) : flat;
  mv = mv.replace(/\{[^}]*\}/g, " "); // комментарии (включая [%clk]/[%eval])
  while (/\([^()]*\)/.test(mv)) mv = mv.replace(/\([^()]*\)/g, " "); // вариации
  mv = mv.replace(/;[^\n]*/g, " ");
  mv = mv.replace(/\$\d+/g, " ");
  mv = mv.replace(/\d+\.{1,3}/g, " "); // номера ходов: «1. », «1... », компактное «1.e4»
  mv = mv.replace(/[!?]+/g, "");
  mv = mv.replace(/(1-0|0-1|1\/2-1\/2|\*)\s*$/, "");
  return mv.replace(/\s+/g, " ").trim();
}
// Число полуходов по нормализованному токен-стриму. Пересчитываем на билде
// для всех строк: у CRLF-pgnmentor-строк (например, весь Gukesh.pgn) plies
// при инжесте получился 0.
// ----------
// D1a: Elo и раунд из заголовков тел (we/be целые, 0 при отсутствии;
// round — строка, «-»/«?»/пустое → null). Рейтинги берём из тела PGN
// (единственный источник истины; index.jsonl.we/be — то же самое для
// chess.com/pgnmentor, но тела надёжнее и покрывают broadcast).
function parseHeaderTags(body) {
  const end = body.indexOf("\n\n");
  const head = end >= 0 ? body.slice(0, end) : body;
  const t = {};
  for (const tag of ["WhiteElo", "BlackElo", "Round"]) {
    const m = new RegExp(`\\[${tag} "([^"]*)"\\]`).exec(head);
    if (m) t[tag] = m[1];
  }
  return t;
}
function parseElo(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
function parseRound(v) {
  if (!v) return null;
  const s = String(v).trim();
  return s === "-" || s === "?" || s === "" ? null : s;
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
// ---------- D3: дерево позиций (uci-trie, 12 полуходов) ----------
// SAN→UCI через chessops. Останавливаемся на первом непарсимом токене —
// семантика обязана совпадать в scripts/tree-smoke.mjs, иначе независимый
// пересчёт W/D/L не сойдётся.
const TREE_MAXD = 12;
function sanToUci(nmv, maxPlies) {
  const pos = Chess.default();
  const ucis = [];
  for (const tok of nmv.split(" ")) {
    if (!tok) continue;
    if (ucis.length >= maxPlies) break;
    let mv;
    try { mv = parseSan(pos, tok); } catch { mv = undefined; }
    if (!mv) break;
    ucis.push(makeUci(mv));
    pos.play(mv);
  }
  return ucis;
}
function headOfBody(body) {
  const i = body.indexOf("\n\n");
  return i >= 0 ? body.slice(0, i) : body;
}

const seen = new Map(); // key -> kept id
const groupOf = new Map(); // kept id -> [ids]
const rowById = new Map(rows.map((r) => [r.id, r]));
for (const r of rows) {
  r.tc = classifyTc(r); // задача C: поле tc (дедуп-ключ ниже tc не включает)
  const body = bodyOf(r);
  const nmv = normMovetext(body);
  r.plies = countPlies(nmv);
  // D1a: Elo/раунд из заголовка тела
  const tags = parseHeaderTags(body);
  r.weI = parseElo(tags.WhiteElo || r.we);
  r.beI = parseElo(tags.BlackElo || r.be);
  r.round = parseRound(tags.Round);
  // D3: нестандартный старт — вне дебютного дерева; uci-путь до 12 полуходов
  const head = headOfBody(body);
  r.nonStd = /\[SetUp "1"\]/.test(head) || /\[FEN "/.test(head);
  r.uci12 = r.nonStd ? null : sanToUci(nmv, TREE_MAXD);
  const key = `${canon.get(r.w)}|${canon.get(r.b)}|${r.d}|${crypto.createHash("sha256").update(nmv).digest("hex")}`;
  if (seen.has(key)) {
    const kept = seen.get(key);
    if (!groupOf.has(kept)) groupOf.set(kept, [kept]);
    groupOf.get(kept).push(r.id);
  } else seen.set(key, r.id);
}
const keptIds = new Set(seen.values());
const aliasTo = new Map(); // removed id -> kept id
for (const [kept, group] of groupOf) {
  const sorted = [...group].sort();
  const winner = sorted[0];
  if (winner !== kept) { // переназначаем хранителя на лексикографически минимальный id
    keptIds.delete(kept); keptIds.add(winner);
    seen.forEach((v, k) => { if (v === kept) seen.set(k, winner); });
    groupOf.delete(kept); groupOf.set(winner, group);
  }
  for (const id of groupOf.get(winner)) if (id !== winner) aliasTo.set(id, winner);
}

// ---------- 4. Перезапись PGN и пересборка ----------
// Тела PGN читаются как latin1, но некоторые имена в index.jsonl содержат
// Unicode-пунктуацию (U+201A и т.п.), чей cp1252-байт < 0x100. Чтобы байты
// в файле остались прежними, при вставке имён кодируем их обратно в cp1252.
const CP1252 = { "\u20AC": "\x80", "\u201A": "\x82", "\u0192": "\x83", "\u201E": "\x84", "\u2026": "\x85", "\u2020": "\x86", "\u2021": "\x87", "\u02C6": "\x88", "\u2030": "\x89", "\u0160": "\x8A", "\u2039": "\x8B", "\u0152": "\x8C", "\u017D": "\x8E", "\u2018": "\x91", "\u2019": "\x92", "\u201C": "\x93", "\u201D": "\x94", "\u2022": "\x95", "\u2013": "\x96", "\u2014": "\x97", "\u02DC": "\x98", "\u2122": "\x99", "\u0161": "\x9A", "\u203A": "\x9B", "\u0153": "\x9C", "\u017E": "\x9E", "\u0178": "\x9F" };
const toCp1252 = (s) => s.replace(/[\u20AC\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u017D\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u017E\u0178]/g, (c) => CP1252[c]);
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, "canonical"), { recursive: true });

const anchorOrder = Object.keys(glossary.anchors).filter((k) => !k.startsWith("$")).sort();
const keptBySrc = new Map();
for (const r of rows) if (keptIds.has(r.id)) {
  if (!keptBySrc.has(r.src)) keptBySrc.set(r.src, []);
  keptBySrc.get(r.src).push(r);
}
const newLoc = new Map(); // id -> {src,off,len}
const anchorFileRows = new Map(); // anchor prefix -> count (до/после)
const anchorBefore = new Map();
for (const r of rows) {
  const a = r.id.split("-")[0];
  anchorBefore.set(a, (anchorBefore.get(a) || 0) + 1);
}
for (const src of [...srcCache.keys()].sort()) {
  const list = (keptBySrc.get(src) || []).sort((a, b) => a.id.localeCompare(b.id));
  let buf = "";
  for (const r of list) {
    let body = bodyOf(r);
    body = body.replace(/\[White "[^"]*"\]/, `[White "${toCp1252(canon.get(r.w))}"]`);
    body = body.replace(/\[Black "[^"]*"\]/, `[Black "${toCp1252(canon.get(r.b))}"]`);
    newLoc.set(r.id, { src, off: buf.length, len: body.length });
    buf += body;
  }
  fs.writeFileSync(path.join(OUT, "canonical", src), Buffer.from(buf, "latin1"));
}

// index.jsonl: сохранённые + алиасы
const indexOut = [];
for (const r of rows) if (keptIds.has(r.id)) {
  const loc = newLoc.get(r.id);
  indexOut.push({ id: r.id, src: loc.src, off: loc.off, len: loc.len, w: canon.get(r.w), b: canon.get(r.b), we: r.we, be: r.be, ro: r.round, r: r.r, d: r.d, e: r.e, s: r.s, eco: r.eco, plies: r.plies });
}
for (const [alias, kept] of [...aliasTo].sort((a, b) => a[0].localeCompare(b[0]))) {
  const kr = rowById.get(kept);
  const loc = newLoc.get(kept);
  indexOut.push({ id: alias, src: loc.src, off: loc.off, len: loc.len, w: canon.get(kr.w), b: canon.get(kr.b), we: kr.we, be: kr.be, ro: kr.round, r: kr.r, d: kr.d, e: kr.e, s: kr.s, eco: kr.eco, plies: kr.plies });
}
fs.writeFileSync(path.join(OUT, "index.jsonl"), indexOut.map((r) => JSON.stringify(r)).join("\n") + "\n");

// meta.json: только уникальные, порядок как в текущем (якорь → id).
// D1a: we/be (целые, 0 если нет) и ro (раунд; «-»/«?» → не пишем — экономия
// размера, а смысловой нагрузки нет). Размер контролируем ниже (<22 МБ).
const metaOut = [];
for (const a of anchorOrder) {
  for (const r of rows) {
    if (!keptIds.has(r.id) || r.id.split("-")[0] !== a) continue;
    const m = { i: r.id, w: canon.get(r.w), b: canon.get(r.b), r: r.r, d: r.d, e: r.e, eco: r.eco, p: r.plies, tc: r.tc };
    // D1a: we/be всегда; ro (раунд) в meta НЕ попадает — с ним 22.5 МБ > бюджета
    // 22 МБ (см. SPEC D1a). Раунд сохраняется в index.jsonl (артефакт на боксе).
    if (r.weI > 0 || r.beI > 0) { m.we = r.weI; m.be = r.beI; }
    metaOut.push(m);
  }
}

// Сontrol-проверки
const idSet = new Set(indexOut.map((r) => r.id));
if (idSet.size !== indexOut.length) throw new Error("index.jsonl: дубликаты id");
if (metaOut.some((m) => !idSet.has(m.i))) throw new Error("meta.json: id нет в index.jsonl");
if (metaOut.length !== keptIds.size) throw new Error("meta/index count mismatch");

fs.writeFileSync(path.join(OUT, "meta.json"), JSON.stringify(metaOut));

// ---------- D3: trie uci-путей (глубина 12 полуходов) ----------
// Строим по kept-партиям в порядке metaOut → индексы ids стабильны в паре
// с meta.json одной сборки. Партии с нестандартным стартом не индексируются
// (счётчик — в отчёте и stdout).
const gameElo = new Float64Array(metaOut.length);
const gameDate = new Array(metaOut.length).fill("");
const treeRoot = { n: 0, w: 0, d: 0, l: 0, emax: 0, esum: 0, ecnt: 0, ids: [], c: {} };
const better = (a, b) => { // id-индекс meta: Elo-сумма убыв. → дата убыв. → индекс
  const ea = gameElo[a], eb = gameElo[b];
  if (ea !== eb) return ea > eb;
  if (gameDate[a] !== gameDate[b]) return gameDate[a] > gameDate[b];
  return a < b;
};
function treeBump(nd, mi, res) {
  nd.n++;
  if (res === "1-0") nd.w++; else if (res === "0-1") nd.l++; else if (res === "1/2-1/2") nd.d++;
  const elo = gameElo[mi];
  if (elo > 0) { if (elo > nd.emax) nd.emax = elo; nd.esum += elo; nd.ecnt++; }
  const ids = nd.ids;
  if (ids.length < 20) {
    let lo = 0, hi = ids.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (better(mi, ids[mid])) hi = mid; else lo = mid + 1; }
    ids.splice(lo, 0, mi);
  } else if (better(mi, ids[19])) {
    let lo = 0, hi = 19;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (better(mi, ids[mid])) hi = mid; else lo = mid + 1; }
    ids.splice(lo, 0, mi); ids.pop();
  }
}
let treeIndexed = 0, treeExcluded = 0, treeZeroPly = 0;
for (let mi = 0; mi < metaOut.length; mi++) {
  const r = rowById.get(metaOut[mi].i);
  if (r.nonStd) { treeExcluded++; continue; }
  const weI = r.weI || 0, beI = r.beI || 0;
  gameElo[mi] = (weI > 0 || beI > 0) ? weI + beI : 0;
  gameDate[mi] = r.d || "";
  treeIndexed++;
  if (!r.uci12 || !r.uci12.length) treeZeroPly++;
  treeBump(treeRoot, mi, r.r);
  let nd = treeRoot;
  for (const u of r.uci12 || []) {
    nd.c[u] ??= { n: 0, w: 0, d: 0, l: 0, emax: 0, esum: 0, ecnt: 0, ids: [], c: {} };
    nd = nd.c[u];
    treeBump(nd, mi, r.r);
  }
}

// Сериализация: узлы глубин 0..K в tree.json (K — максимум, при котором файл
// ≤ 4 МиБ); глубже — чанки /data/tree/<uci-путь через ->.json (дети узла K,
// полные поддеревья до 12 полуходов). Узел K с продолжениями получает seg:1.
function treeSer(node, depth, K) {
  const o = { n: node.n, w: node.w, d: node.d, l: node.l, emax: node.emax, eavg: node.ecnt ? Math.round(node.esum / node.ecnt) : 0, ids: node.ids };
  if (depth < K) {
    const c = {};
    for (const u in node.c) c[u] = treeSer(node.c[u], depth + 1, K);
    if (Object.keys(c).length) o.c = c;
  } else if (Object.keys(node.c).length) o.seg = 1;
  return o;
}
function treeCount(node) { let x = 1; for (const u in node.c) x += treeCount(node.c[u]); return x; }
const TREE_LIMIT = 4 * 1024 * 1024;
let treeK = 0, treeStr = "";
for (let k = 1; k <= TREE_MAXD; k++) {
  const doc = treeSer(treeRoot, 0, k);
  doc.k = k; doc.maxd = TREE_MAXD;
  const s = JSON.stringify(doc);
  if (Buffer.byteLength(s) > TREE_LIMIT) break;
  treeK = k; treeStr = s;
}
if (!treeK) { // крайний случай: даже 1 полуход > 4 МиБ — сегментируем от корня
  const doc = treeSer(treeRoot, 0, 0);
  doc.k = 0; doc.maxd = TREE_MAXD;
  treeStr = JSON.stringify(doc);
}
const treeSize = Buffer.byteLength(treeStr);
const treeNodes = treeCount(treeRoot);
fs.writeFileSync(path.join(OUT, "tree.json"), treeStr);
const PUB_DATA = path.join(ROOT, "apps/web/public/data");
const TREE_DIR = path.join(OUT, "tree");
const PUB_TREE = path.join(PUB_DATA, "tree");
fs.rmSync(TREE_DIR, { recursive: true, force: true });
fs.rmSync(PUB_TREE, { recursive: true, force: true });
let treeChunks = 0, treeChunkBytes = 0;
if (treeK < TREE_MAXD) {
  fs.mkdirSync(TREE_DIR, { recursive: true });
  fs.mkdirSync(PUB_TREE, { recursive: true });
  const walk = (node, pathUci, depth) => {
    if (depth === treeK) {
      if (!Object.keys(node.c).length) return;
      const name = pathUci.length ? pathUci.join("-") : "root";
      const obj = {};
      for (const u in node.c) obj[u] = treeSer(node.c[u], depth + 1, TREE_MAXD);
      const s = JSON.stringify(obj);
      fs.writeFileSync(path.join(TREE_DIR, name + ".json"), s);
      fs.writeFileSync(path.join(PUB_TREE, name + ".json"), s);
      treeChunks++; treeChunkBytes += Buffer.byteLength(s);
      return;
    }
    for (const u in node.c) walk(node.c[u], [...pathUci, u], depth + 1);
  };
  walk(treeRoot, [], 0);
}
fs.mkdirSync(PUB_DATA, { recursive: true });
fs.copyFileSync(path.join(OUT, "tree.json"), path.join(PUB_DATA, "tree.json"));

// ---------- 5. Отчёт ----------
const anchorAfter = new Map();
for (const m of metaOut) {
  const a = m.i.split("-")[0];
  anchorAfter.set(a, (anchorAfter.get(a) || 0) + 1);
}
const report = {
  generatedAt: new Date().toISOString(),
  totals: {
    inputRows: rows.length,
    uniqueGames: keptIds.size,
    aliases: aliasTo.size,
    metaRows: metaOut.length,
    nameVariantsBefore: allNames.length,
    nameVariantsAfter: new Set([...canon.values()]).size,
    autoMergeGroups: mergeGroups.length,
  },
  perAnchor: anchorOrder.map((a) => ({
    anchor: a,
    canonical: glossary.anchors[a],
    rowsBefore: anchorBefore.get(a) || 0,
    rowsAfter: anchorAfter.get(a) || 0,
    duplicatesRemoved: (anchorBefore.get(a) || 0) - (anchorAfter.get(a) || 0),
  })),
  merges: mergeGroups.sort((x, y) => x.surname.localeCompare(y.surname)),
};
// D1a: покрытие Elo и раундов по источникам (chess.com / lichess broadcast / pgnmentor)
const srcKind = (r) =>
  /^Chess\.com online/.test(r.e || "") ? "chesscom"
  : /lichess/i.test(r.s || "") ? "broadcast"
  : "pgnmentor";
const eloCov = new Map(); // kind -> [total, bothElo]
const roundCov = new Map(); // kind -> [total, hasRound]
for (const r of rows) if (keptIds.has(r.id)) {
  const k = srcKind(r);
  const e = eloCov.get(k) || [0, 0];
  e[0]++; if (r.weI > 0 && r.beI > 0) e[1]++;
  eloCov.set(k, e);
  const c = roundCov.get(k) || [0, 0];
  c[0]++; if (r.round) c[1]++;
  roundCov.set(k, c);
}
const covOut = (m) => Object.fromEntries([...m].sort().map(([k, [t, y]]) => [k, { total: t, withElo: y, pct: +(100 * y / t).toFixed(1) }]));
report.eloCoverage = covOut(eloCov);
report.roundCoverage = covOut(roundCov);
report.eloTotal = covOut(new Map([["all", [metaOut.length, metaOut.filter((m) => m.we > 0 && m.be > 0).length]]])).all;
report.tree = { k: treeK, maxd: TREE_MAXD, nodes: treeNodes, chunks: treeChunks, indexedGames: treeIndexed, excludedNonStandard: treeExcluded, zeroPly: treeZeroPly, sizeBytes: treeSize, chunkBytes: treeChunkBytes };
fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 1));

console.log("input rows:", rows.length);
console.log("unique games:", keptIds.size, "| aliases:", aliasTo.size);
console.log("name variants:", allNames.length, "->", new Set([...canon.values()]).size);
console.log("auto-merge groups:", mergeGroups.length);
const fs1 = fs.statSync(path.join(OUT, "meta.json"));
console.log("meta.json size:", fs1.size, "bytes", `(${(fs1.size / 1024 / 1024).toFixed(2)} MB)`);
console.log("elo coverage (kept, by source):");
for (const [k, v] of Object.entries(report.eloCoverage)) console.log(`  ${k}: ${v.withElo}/${v.total} (${v.pct}%)`);
console.log("elo total (both sides):", report.eloTotal.withElo, "/", report.eloTotal.total, `(${report.eloTotal.pct}%)`);
console.log("round coverage:", JSON.stringify(report.roundCoverage));
console.log("per-anchor before -> after:");
for (const a of anchorOrder) console.log(`  ${a}: ${anchorBefore.get(a) || 0} -> ${anchorAfter.get(a) || 0}`);
console.log(`tree: K=${treeK} (maxd ${TREE_MAXD}) | nodes ${treeNodes} | indexed ${treeIndexed} | zero-ply ${treeZeroPly} | excluded non-standard ${treeExcluded}`);
console.log(`tree.json: ${treeSize} bytes (${(treeSize / 1048576).toFixed(2)} MB) | chunks ${treeChunks} (${(treeChunkBytes / 1048576).toFixed(2)} MB)`);
