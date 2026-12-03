#!/usr/bin/env node
/**
 * tree-smoke.mjs — независимая проверка дерева позиций (SPEC D3-1, кейсы а-е).
 *
 * Читает .data-out/tree.json + .data-out/tree/*.json + .data-out/meta.json +
 * .data-out/index.jsonl + .data-out/canonical/*.pgn (артефакты одного прогона
 * build-index.mjs; .data-source локально, PGN с бокса не читаются).
 *
 * (а) после 1.e4 c5 — десятки тысяч; (б) после 1.e4 e5 Nf3 Nc6 Bb5 — тысячи;
 * (в) глубина 12 соблюдена, seg ↔ чанк, нет детей на глубине 12, tree ≤ 4 МиБ;
 * (г) W/D/L и n выборочных позиций = независимому пересчёту chessops по meta;
 * (д) top-id в границах meta, порядок Elo-сумма → дата, кап 20, игры проходят узел;
 * (е) корневые счётчики = числу kept-партий со стандартного старта.
 *
 * Запуск: node scripts/tree-smoke.mjs
 * Выход: PASS/FAIL, код возврата 1 при любом FAIL.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Chess, makeUci } from "chessops";
import { parseSan } from "chessops/san";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, ".data-out");
const TREE_DIR = path.join(OUT, "tree");
const TREE_LIMIT = 4 * 1024 * 1024;
const MAXD = 12;

const meta = JSON.parse(fs.readFileSync(path.join(OUT, "meta.json"), "utf8"));
const tree = JSON.parse(fs.readFileSync(path.join(OUT, "tree.json"), "utf8"));
const index = fs.readFileSync(path.join(OUT, "index.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

let pass = 0, fail = 0;
function check(name, ok, detail = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

/* ---------- доступ к дереву (main + чанки) ---------- */
const chunkCache = new Map();
const chunkFile = (name) => path.join(TREE_DIR, name + ".json");
function loadChunk(pathUci) {
  const name = pathUci.length ? pathUci.join("-") : "root";
  if (!chunkCache.has(name)) {
    const f = chunkFile(name);
    chunkCache.set(name, fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null);
  }
  return chunkCache.get(name);
}
function getNode(pathUci) {
  let node = tree;
  const cur = [];
  for (const u of pathUci) {
    if (node.seg) node = loadChunk(cur)?.[u] ?? null;
    else node = node.c?.[u] ?? null;
    if (!node) return null;
    cur.push(u);
  }
  return node;
}

/* ---------- (а) / (б): популярность ---------- */
const sc = getNode(["e2e4", "c7c5"]);
check("(а) 1.e4 c5 существует и n > 10000", !!sc && sc.n > 10000, sc ? `n=${sc.n}` : "узел не найден");
const ruy = getNode(["e2e4", "e7e5", "g1f3", "b8c6", "f1b5"]);
check("(б) 1.e4 e5 Nf3 Nc6 Bb5 существует и n > 1000", !!ruy && ruy.n > 1000, ruy ? `n=${ruy.n}` : "узел не найден");

/* ---------- (в): структура, глубина, сегментация ---------- */
const treeSize = fs.statSync(path.join(OUT, "tree.json")).size;
check("(в) tree.json ≤ 4 МиБ", treeSize <= TREE_LIMIT, `${treeSize} bytes (${(treeSize / 1048576).toFixed(2)} MB)`);
check("(в) корень: k в 0..12, maxd = 12", Number.isInteger(tree.k) && tree.k >= 0 && tree.k <= MAXD && tree.maxd === MAXD, `k=${tree.k} maxd=${tree.maxd}`);
const K = tree.k;
const problems = [];
const segNames = new Set();
let maxDepth = 0;
function walkChunk(node, depth, trail) {
  if (depth > maxDepth) maxDepth = depth;
  if (depth > MAXD) { problems.push(`чанк глубже 12: ${trail.join(" ")}`); return; }
  const hasC = !!node.c && Object.keys(node.c).length > 0;
  if (depth === MAXD) { if (hasC) problems.push(`дети на глубине 12: ${trail.join(" ")}`); return; }
  for (const u in node.c || {}) walkChunk(node.c[u], depth + 1, [...trail, u]);
}
function walkMain(node, depth, trail) {
  if (depth > maxDepth) maxDepth = depth;
  const hasC = !!node.c && Object.keys(node.c).length > 0;
  if (depth > K) { problems.push(`main глубже k: ${trail.join(" ")}`); return; }
  if (depth < K) {
    if (node.seg) problems.push(`seg на глубине ${depth} (< k): ${trail.join(" ")}`);
    for (const u in node.c || {}) walkMain(node.c[u], depth + 1, [...trail, u]);
    return;
  }
  if (hasC) problems.push(`дети в main на глубине k: ${trail.join(" ")}`);
  if (node.seg !== 1) return;
  const name = trail.length ? trail.join("-") : "root";
  segNames.add(name);
  const ch = loadChunk(trail);
  if (!ch) { problems.push(`нет чанка ${name}`); return; }
  if (!Object.keys(ch).length) problems.push(`пустой чанк ${name}`);
  for (const u in ch) walkChunk(ch[u], depth + 1, [...trail, u]);
}
walkMain(tree, 0, []);
check("(в) структура main/чанков без нарушений", problems.length === 0, problems.slice(0, 5).join("; "));
check("(в) максимальная глубина = 12 полуходов (и не больше)", maxDepth <= MAXD && (K === MAXD ? maxDepth === MAXD : true), `maxDepth=${maxDepth}`);
if (K < MAXD) {
  const files = fs.readdirSync(TREE_DIR).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
  const fileSet = new Set(files);
  const missing = [...segNames].filter((n) => !fileSet.has(n));
  const orphan = files.filter((n) => !segNames.has(n));
  check("(в) все seg-узлы имеют чанк", missing.length === 0, missing.slice(0, 3).join(", "));
  check("(в) нет осиротевших чанков", orphan.length === 0, orphan.slice(0, 3).join(", "));
  check("(в) чанки не превышают лимит по одному файлу", files.every((f) => fs.statSync(chunkFile(f)).size <= TREE_LIMIT), `${files.length} чанков`);
}

/* ---------- независимый пересчёт игр (chessops) ---------- */
// Семантика normMovetext/sanToUci обязана совпадать с build-index.mjs.
const srcCache = new Map();
const readSrc = (name) => {
  if (!srcCache.has(name)) srcCache.set(name, fs.readFileSync(path.join(OUT, "canonical", name), "latin1"));
  return srcCache.get(name);
};
function normMovetext(body) {
  const flat = body.replace(/\r/g, "");
  const i = flat.indexOf("\n\n");
  let mv = i >= 0 ? flat.slice(i + 2) : flat;
  mv = mv.replace(/\{[^}]*\}/g, " ");
  while (/\([^()]*\)/.test(mv)) mv = mv.replace(/\([^()]*\)/g, " ");
  mv = mv.replace(/;[^\n]*/g, " ");
  mv = mv.replace(/\$\d+/g, " ");
  mv = mv.replace(/\d+\.{1,3}/g, " ");
  mv = mv.replace(/[!?]+/g, "");
  mv = mv.replace(/(1-0|0-1|1\/2-1\/2|\*)\s*$/, "");
  return mv.replace(/\s+/g, " ").trim();
}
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
const locById = new Map();
for (const row of index) if (!locById.has(row.id)) locById.set(row.id, row);
const headOf = (body) => { const i = body.indexOf("\n\n"); return i >= 0 ? body.slice(0, i) : body; };

const games = []; // {mi, ucis, elo, date, res}
let stdCount = 0, zeroPly = 0, nonStd = 0;
for (let mi = 0; mi < meta.length; mi++) {
  const m = meta[mi];
  const loc = locById.get(m.i);
  if (!loc) { nonStd++; continue; }
  const body = readSrc(loc.src).slice(loc.off, loc.off + loc.len);
  const head = headOf(body);
  if (/\[SetUp "1"\]/.test(head) || /\[FEN "/.test(head)) { nonStd++; continue; }
  stdCount++;
  const ucis = sanToUci(normMovetext(body), MAXD);
  if (!ucis.length) zeroPly++;
  const elo = (m.we || 0) + (m.be || 0);
  games.push({ mi, ucis, elo, date: m.d || "", res: m.r });
}
check("(г) независимый пересчёт охватил все kept-партии", games.length === stdCount, `${games.length} игр, non-standard ${nonStd}`);

function recompute(pathUci) {
  let n = 0, w = 0, d = 0, l = 0;
  for (const g of games) {
    if (g.ucis.length < pathUci.length) continue;
    let ok = true;
    for (let i = 0; i < pathUci.length; i++) if (g.ucis[i] !== pathUci[i]) { ok = false; break; }
    if (!ok) continue;
    n++;
    if (g.res === "1-0") w++; else if (g.res === "0-1") l++; else if (g.res === "1/2-1/2") d++;
  }
  return { n, w, d, l };
}
const samplePaths = [["e2e4", "c7c5"], ["e2e4", "e7e5", "g1f3", "b8c6", "f1b5"], ["d2d4", "d7d5", "c2c4"]];
for (const p of samplePaths) {
  const node = getNode(p);
  const exp = recompute(p);
  const ok = !!node && node.n === exp.n && node.w === exp.w && node.d === exp.d && node.l === exp.l;
  check(`(г) ${p.join(" ")}: n/w/d/l = пересчёт`, ok, node ? `дерево ${node.n}/${node.w}/${node.d}/${node.l} vs пересчёт ${exp.n}/${exp.w}/${exp.d}/${exp.l}` : "узел не найден");
}

/* ---------- (д): top-20 ids ---------- */
const better = (a, b) => {
  const ea = games[a].elo, eb = games[b].elo;
  if (ea !== eb) return ea > eb;
  if (games[a].date !== games[b].date) return games[a].date > games[b].date;
  return a < b;
};
function expectedTop(pathUci) {
  const idx = [];
  for (let i = 0; i < games.length; i++) {
    const u = games[i].ucis;
    if (u.length < pathUci.length) continue;
    let ok = true;
    for (let j = 0; j < pathUci.length; j++) if (u[j] !== pathUci[j]) { ok = false; break; }
    if (ok) idx.push(i);
  }
  idx.sort((a, b) => (better(a, b) ? -1 : better(b, a) ? 1 : 0));
  return idx.slice(0, 20);
}
for (const p of [[], ...samplePaths]) {
  const node = getNode(p);
  if (!node) { check(`(д) ${p.join(" ") || "root"}: узел найден`, false); continue; }
  const label = p.join(" ") || "root";
  const idsOk = Array.isArray(node.ids) && node.ids.length === Math.min(20, node.n) && node.ids.every((x) => Number.isInteger(x) && x >= 0 && x < meta.length);
  check(`(д) ${label}: ids.length = min(20, n), индексы в границах meta`, idsOk, `ids=${node.ids.length} n=${node.n}`);
  const exp = expectedTop(p);
  const expMeta = exp.map((gi) => games[gi].mi);
  const same = node.ids.length === expMeta.length && node.ids.every((x, i) => x === expMeta[i]);
  check(`(д) ${label}: top-20 = независимый (Elo-сумма → дата)`, same, same ? "" : `дерево [${node.ids.slice(0, 5)}] vs [${expMeta.slice(0, 5)}]`);
}

/* ---------- (е): корневые счётчики ---------- */
check("(е) root.n = kept-партий со стандартного старта", tree.n === stdCount, `root.n=${tree.n} vs ${stdCount}`);
const rootChildren = tree.seg ? loadChunk([]) : tree.c || {};
let childSum = 0;
for (const u in rootChildren) childSum += rootChildren[u].n;
check("(е) Σ n детей корня = root.n − партий с пустым путём", childSum === tree.n - zeroPly, `Σ=${childSum}, root.n=${tree.n}, zero-ply=${zeroPly}`);
check("(е) root.w + root.d + root.l ≤ root.n", tree.w + tree.d + tree.l <= tree.n, `${tree.w}/${tree.d}/${tree.l} из ${tree.n}`);

console.log(`\n${pass} PASS, ${fail} FAIL | meta ${meta.length}, kept-standard ${stdCount}, zero-ply ${zeroPly}, excluded ${nonStd}, tree k=${K}, чанков ${segNames.size}`);
process.exit(fail ? 1 : 0);
