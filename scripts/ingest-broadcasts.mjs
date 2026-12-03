#!/usr/bin/env node
/**
 * ingest-broadcasts.mjs — задача B: фильтр свежих OTB-партий из lichess
 * broadcast dumps (database.lichess.org/broadcast/, CC-BY-SA) по якорям и
 * добавление их в .data-source (append к <Anchor>.pgn + строки index.jsonl).
 *
 * Матчинг: фамилия (нормализ. без разделителей) + префикс имени, гейт точности —
 * Elo якоря >= 2500 (партии без Elo с якорной стороны отбрасываются).
 * Оба якоря в партии -> файл лексикографически меньшего префикса.
 * Тела: стрип {...} и $n, компактные номера ходов («1. » -> «1.», «1...» убран).
 *
 * Запуск: node scripts/ingest-broadcasts.mjs /tmp/opencode/lichess/2026-07.pgn.zst ...
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, ".data-source");
const STATE_FILE = path.join(ROOT, ".data-new", "broadcast-state.json");

// prefix -> {sur, given} (нормализованные), file — имя файла в .data-source
const ANCHORS = {
  adams: { file: "Adams.pgn", sur: "adams", given: "michael" },
  anand: { file: "Anand.pgn", sur: "anand", given: "viswanathan" },
  aronian: { file: "Aronian.pgn", sur: "aronian", given: "levon" },
  carlsen: { file: "Carlsen.pgn", sur: "carlsen", given: "magnus" },
  caruana: { file: "Caruana.pgn", sur: "caruana", given: "fabiano" },
  ding: { file: "Ding.pgn", sur: "ding", given: "liren" },
  firouzja: { file: "Firouzja.pgn", sur: "firouzja", given: "alireza" },
  gelfand: { file: "Gelfand.pgn", sur: "gelfand", given: "boris" },
  giri: { file: "Giri.pgn", sur: "giri", given: "anish" },
  grischuk: { file: "Grischuk.pgn", sur: "grischuk", given: "alexander" },
  ivanchuk: { file: "Ivanchuk.pgn", sur: "ivanchuk", given: "vassily" },
  kasparov: { file: "Kasparov.pgn", sur: "kasparov", given: "gary" },
  kramnik: { file: "Kramnik.pgn", sur: "kramnik", given: "vladimir" },
  leko: { file: "Leko.pgn", sur: "leko", given: "peter" },
  mamedyarov: { file: "Mamedyarov.pgn", sur: "mamedyarov", given: "shakhriyar" },
  morozevich: { file: "Morozevich.pgn", sur: "morozevich", given: "alexander" },
  nakamura: { file: "Nakamura.pgn", sur: "nakamura", given: "hikaru" },
  nepomniachtchi: { file: "Nepomniachtchi.pgn", sur: "nepomniachtchi", given: "ian" },
  radjabov: { file: "Radjabov.pgn", sur: "radjabov", given: "teimour" },
  shirov: { file: "Shirov.pgn", sur: "shirov", given: "alexei" },
  so: { file: "So.pgn", sur: "so", given: "wesley" },
  svidler: { file: "Svidler.pgn", sur: "svidler", given: "peter" },
  topalov: { file: "Topalov.pgn", sur: "topalov", given: "veselin" },
  vachierlagrave: { file: "VachierLagrave.pgn", sur: "vachierlagrave", given: "maxime" },
  gukesh: { file: "Gukesh.pgn", sur: "gukesh", given: "d" },
  erigaisi: { file: "Erigaisi.pgn", sur: "erigaisi", given: "arjun" },
  praggnanandhaa: { file: "Praggnanandhaa.pgn", sur: "praggnanandhaa", given: "r" },
  abdusattorov: { file: "Abdusattorov.pgn", sur: "abdusattorov", given: "nodirbek" },
  karpov: { file: "Karpov.pgn", sur: "karpov", given: "anatoly" },
  tal: { file: "Tal.pgn", sur: "tal", given: "mihail" },
  polgarj: { file: "PolgarJ.pgn", sur: "polgar", given: "judit" },
  duda: { file: "Duda.pgn", sur: "duda", given: "j" },
  wei: { file: "Wei.pgn", sur: "wei", given: "yi" },
  yu: { file: "Yu.pgn", sur: "yu", given: "yangyi" },
};

const ELO_GATE = 2500;

// ---------- состояние и индекс ----------
const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : {};
const indexLines = fs.readFileSync(path.join(SRC, "index.jsonl"), "utf8").trim().split("\n");
const nextNum = new Map(); // prefix -> следующий номер
for (const l of indexLines) {
  const r = JSON.parse(l);
  const [prefix, num] = [r.id.slice(0, r.id.lastIndexOf("-")), parseInt(r.id.slice(r.id.lastIndexOf("-") + 1), 10)];
  nextNum.set(prefix, Math.max(nextNum.get(prefix) || 0, num + 1));
}

const fileSize = new Map(); // file -> текущая длина в байтах
for (const a of Object.values(ANCHORS)) {
  const p = path.join(SRC, a.file);
  fileSize.set(a.file, fs.existsSync(p) ? fs.statSync(p).size : 0);
}
function appendBody(file, body) {
  // UTF-8-байты: чтение в build-index latin1 даёт то же число символов, что
  // байтов, поэтому оффсеты/len в index.jsonl (в байтах) сходятся
  const buf = Buffer.from(body, "utf8");
  fs.appendFileSync(path.join(SRC, file), buf);
  fileSize.set(file, fileSize.get(file) + buf.length);
  return buf.length;
}

// ---------- утилиты ----------
const normAl = (s) => s.toLowerCase().replace(/[^a-z]/g, "");
function splitName(n) {
  const i = n.indexOf(",");
  if (i >= 0) return [n.slice(0, i), n.slice(i + 1)];
  const sp = n.indexOf(" ");
  return sp >= 0 ? [n.slice(0, sp), n.slice(sp + 1)] : [n, ""];
}
function matchName(name) {
  const [surRaw, givenRaw] = splitName(name);
  const sur = normAl(surRaw);
  if (!sur) return null;
  const g = normAl(givenRaw);
  if (!g) return null;
  for (const [prefix, a] of Object.entries(ANCHORS)) {
    if (sur !== a.sur) continue;
    if (g.startsWith(a.given) || a.given.startsWith(g)) return prefix;
  }
  return null;
}
function matchAnchor(name, elo) {
  const p = matchName(name);
  if (!p) return null;
  if (elo === null || elo < ELO_GATE) return null;
  return p;
}
function normMovetext(mv) {
  return mv
    .replace(/\{[^}]*\}/g, " ")
    .replace(/\$\d+/g, " ")
    .replace(/\d+\.{1,3}/g, " ")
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

// ---------- парсер одного PGN ----------
function parseGame(text) {
  const tags = {};
  const tagRe = /^\[(\w+) "((?:[^"\\]|\\.)*)"\]/gm;
  let m;
  while ((m = tagRe.exec(text))) tags[m[1]] = m[2];
  const sep = text.indexOf("\n\n"); // первый \n\n = разделитель тегов и movetext
  const movetext = sep >= 0 ? text.slice(sep + 2) : "";
  return { tags, movetext };
}

// ---------- обработка файла ----------
async function processFile(zstPath) {
  console.log(`== ${path.basename(zstPath)}`);
  const proc = spawn("zstd", ["-dc", zstPath], { stdout: "pipe" });
  let buf = "";
  let gamesSeen = 0;
  const stats = { matched: new Map(), bothAnchors: 0, eloDropped: new Map(), written: 0, skipped: 0 };

  function handleChunk() {
    // обрезаем возможный мусор до первой игры
    if (!buf.startsWith("[Event ")) {
      const i = buf.indexOf("[Event ");
      if (i < 0) return;
      buf = buf.slice(i);
    }
    for (;;) {
      const next = buf.indexOf("\n[Event ", 1);
      if (next < 0) break;
      const game = buf.slice(0, next);
      buf = buf.slice(next + 1);
      gamesSeen++;
      handleGame(game);
    }
  }

  function handleGame(gameText) {
    const { tags, movetext } = parseGame(gameText);
    const key = tags.GameURL || `h:${crypto.createHash("sha1").update(gameText).digest("hex").slice(0, 16)}`;
    if (state[key]) { stats.skipped++; return; }

    const we = tags.WhiteElo ? parseInt(tags.WhiteElo, 10) : null;
    const be = tags.BlackElo ? parseInt(tags.BlackElo, 10) : null;
    const wN = matchName(tags.White || "");
    const bN = matchName(tags.Black || "");
    const wA = matchAnchor(tags.White || "", we);
    const bA = matchAnchor(tags.Black || "", be);
    if (!wN && !bN) return;
    if (!wA && !bA) {
      // якорь по имени есть, но сторона отброшена (нет Elo / Elo < 2500)
      if (wN) stats.eloDropped.set(`white:${wN}`, (stats.eloDropped.get(`white:${wN}`) || 0) + 1);
      if (bN) stats.eloDropped.set(`black:${bN}`, (stats.eloDropped.get(`black:${bN}`) || 0) + 1);
      return;
    }

    let prefix;
    if (wA && bA) { prefix = wA < bA ? wA : bA; stats.bothAnchors++; }
    else prefix = wA || bA;

    const mv = normMovetext(movetext);
    if (!mv) return;
    const result = tags.Result || "*";
    const fullMv = mv.endsWith(result) ? mv : `${mv} ${result}`;
    const file = ANCHORS[prefix].file;

    // тело: стандартные теги + пустая строка + movetext + "\n\n"
    const tagOrder = ["Event", "Site", "Date", "Round", "White", "Black", "Result", "WhiteElo", "BlackElo", "ECO"];
    const lines = [];
    for (const t of tagOrder) if (tags[t]) lines.push(`[${t} "${tags[t]}"]`);
    const body = lines.join("\n") + "\n\n" + fullMv + "\n\n";

    const id = `${prefix}-${String(nextNum.get(prefix) || 0).padStart(5, "0")}`;
    const off = fileSize.get(file);
    appendBody(file, body);
    const row = {
      id, src: file, off,
      len: Buffer.byteLength(body, "utf8"),
      w: tags.White, b: tags.Black,
      we: tags.WhiteElo || "", be: tags.BlackElo || "",
      r: result, d: tags.Date || "????.??.??", e: tags.Event || "", s: tags.Site || "",
      eco: tags.ECO || "", plies: countPlies(mv),
    };
    fs.appendFileSync(path.join(SRC, "index.jsonl"), JSON.stringify(row) + "\n");
    nextNum.set(prefix, (nextNum.get(prefix) || 0) + 1);
    state[key] = prefix;
    stats.written++;
    stats.matched.set(prefix, (stats.matched.get(prefix) || 0) + 1);
  }

  let lastPercentLogged = 0;
  await new Promise((resolve, reject) => {
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => { buf += chunk; handleChunk(); });
    proc.stderr.on("data", () => {}); // прогресс zstd
    proc.on("error", reject);
    proc.on("close", (code) => code === 0 ? resolve() : reject(new Error(`zstd exit ${code}`)));
  });
  handleChunk();
  if (buf.trim()) { gamesSeen++; handleGame(buf.trim()); }

  const report = {
    file: path.basename(zstPath),
    gamesSeen,
    written: stats.written,
    skipped: stats.skipped,
    bothAnchors: stats.bothAnchors,
    perAnchor: Object.fromEntries([...stats.matched].sort()),
    eloDropped: Object.fromEntries([...stats.eloDropped].sort()),
  };
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
  return report;
}

const reports = [];
for (const f of process.argv.slice(2)) {
  if (!f.endsWith(".zst")) { console.error(`skip ${f}: не .zst`); continue; }
  reports.push(await processFile(f));
}
console.log(JSON.stringify(reports, null, 1));
const total = reports.reduce((s, r) => s + r.written, 0);
const perAnchor = new Map();
for (const r of reports) for (const [a, n] of Object.entries(r.perAnchor)) perAnchor.set(a, (perAnchor.get(a) || 0) + n);
console.log(`TOTAL written: ${total}`);
console.log("per anchor:", JSON.stringify(Object.fromEntries([...perAnchor].sort())));
