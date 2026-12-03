#!/usr/bin/env node
/**
 * backfill-tc.mjs — задача C: восстановление реального TimeControl для
 * broadcast-партий (lichess dumps), инжест которых (ingest-broadcasts.mjs)
 * сохранил тела без тега [TimeControl].
 *
 * Механика:
 *  1. Читаем .data-new/broadcast-state.json (GameURL -> anchor prefix) —
 *     только игры с GameURL из state были записаны в .data-source.
 *  2. Стримим lichess dumps (*.pgn.zst), для игр с известным GameURL берём
 *     тег TimeControl и нормализуем movetext ТОЧНО как ingest-broadcasts
 *     (normMovetext + результат в конце) — та же строка, что лежит в теле.
 *  3. Сопоставляем со строками .data-source/index.jsonl, у которых s —
 *     lichess-URL: читаем тело по off/len (latin1), выделяем movetext,
 *     сравниваем ПОЛНОЕ совпадение строки + имя белого/чёрного.
 *  4. Пишем scripts/tc-broadcast.json: { "<row id>": "<TimeControl raw>" }.
 *
 * Коммит-артефакт: tc-broadcast.json (маленький, только broadcast-строки).
 * Пороги категорий — в build-index.mjs / SPEC.
 *
 * Запуск: node scripts/backfill-tc.mjs /tmp/opencode/lichess/*.pgn.zst
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, ".data-source");
const OUT_FILE = path.join(ROOT, "scripts", "tc-broadcast.json");

const state = JSON.parse(fs.readFileSync(path.join(ROOT, ".data-new", "broadcast-state.json"), "utf8"));

// ---------- индекс-строки с lichess-источником ----------
const rows = fs.readFileSync(path.join(SRC, "index.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const srcCache = new Map();
function bodyOf(r) {
  if (!srcCache.has(r.src)) srcCache.set(r.src, fs.readFileSync(path.join(SRC, r.src), "latin1"));
  return srcCache.get(r.src).slice(r.off, r.off + r.len);
}
// broadcast-строки: s — lichess-URL (Site тег из дампа)
const bcRows = rows.filter((r) => /^https:\/\/lichess\.org/.test(r.s));
console.log(`broadcast rows in index: ${bcRows.length}`);

// key (movetext+names+result) -> row id
function rowKeyFromBody(r) {
  const body = bodyOf(r);
  const i = body.indexOf("\n\n");
  const tags = body.slice(0, i);
  const mv = body.slice(i + 2).replace(/\s+$/, "");
  const w = (tags.match(/^\[White "((?:[^"\\]|\\.)*)"\]/m) || [])[1] || "";
  const b = (tags.match(/^\[Black "((?:[^"\\]|\\.)*)"\]/m) || [])[1] || "";
  const res = (tags.match(/^\[Result "((?:[^"\\]|\\.)*)"\]/m) || [])[1] || "";
  return `${mv}\u0001${w}\u0001${b}\u0001${res}`;
}
const byKey = new Map(); // bodyKey -> [row ids]
for (const r of bcRows) {
  const k = rowKeyFromBody(r);
  if (!byKey.has(k)) byKey.set(k, []);
  byKey.get(k).push(r.id);
}
console.log(`unique body keys: ${byKey.size}`);

// ---------- парсер/нормализация как в ingest-broadcasts ----------
function parseGame(text) {
  const tags = {};
  const tagRe = /^\[(\w+) "((?:[^"\\]|\\.)*)"\]/gm;
  let m;
  while ((m = tagRe.exec(text))) tags[m[1]] = m[2];
  const sep = text.indexOf("\n\n");
  const movetext = sep >= 0 ? text.slice(sep + 2) : "";
  return { tags, movetext };
}
function normMovetext(mv) {
  return mv
    .replace(/\{[^}]*\}/g, " ")
    .replace(/\$\d+/g, " ")
    .replace(/\d+\.{1,3}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const result = new Map(); // row id -> raw TimeControl
const unmatched = new Map(); // GameURL -> 1 (не найдено тело)
let dupTc = 0;

function handleGame(gameText) {
  const { tags, movetext } = parseGame(gameText);
  const url = tags.GameURL;
  if (!url || !state[url]) return; // не инжестились
  if (!tags.TimeControl) return;
  const mv = normMovetext(movetext);
  if (!mv) return;
  const res = tags.Result || "*";
  const fullMv = mv.endsWith(res) ? mv : `${mv} ${res}`;
  const key = `${fullMv}\u0001${tags.White || ""}\u0001${tags.Black || ""}\u0001${res}`;
  const ids = byKey.get(key);
  if (!ids) { unmatched.set(url, 1); return; }
  for (const id of ids) {
    if (result.has(id) && result.get(id) !== tags.TimeControl) dupTc++;
    result.set(id, tags.TimeControl);
  }
}

async function processFile(zstPath) {
  const proc = spawn("zstd", ["-dc", zstPath], { stdout: "pipe" });
  let buf = "";
  function handleChunk() {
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
      handleGame(game);
    }
  }
  await new Promise((resolve, reject) => {
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (c) => { buf += c; handleChunk(); });
    proc.stderr.on("data", () => {});
    proc.on("error", reject);
    proc.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`zstd exit ${code}`))));
  });
  handleChunk();
  if (buf.trim()) handleGame(buf.trim());
  console.log(`${path.basename(zstPath)}: matched ${result.size} / ${bcRows.length}`);
}

for (const f of process.argv.slice(2)) {
  if (!f.endsWith(".zst")) continue;
  await processFile(f);
}

const out = Object.fromEntries([...result].sort((a, b) => a[0].localeCompare(b[0])));
fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 1) + "\n");
const covered = result.size / bcRows.length;
console.log(`written ${OUT_FILE}: ${result.size} ids, coverage ${(100 * covered).toFixed(1)}%, tc-conflicts ${dupTc}, unmatched dumps ${unmatched.size}`);
const tcDist = new Map();
for (const v of result.values()) tcDist.set(v, (tcDist.get(v) || 0) + 1);
console.log("raw tc distribution:", [...tcDist].sort((a, b) => b[1] - a[1]).slice(0, 15));
