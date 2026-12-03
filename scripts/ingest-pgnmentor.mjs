#!/usr/bin/env node
/**
 * ingest-pgnmentor.mjs — задача B: добавление карьер 10 новых якорей
 * (pgnmentor.com, free for personal use) в .data-source.
 *
 * Вход:  .data-new/pgnmentor/<Name>/<Name>.pgn — уже в целевом формате
 *        (стандартные теги, "\n\n", компактные номера ходов «1.e4», "\n\n" в конце).
 * Выход: копия тела в .data-source/<File>.pgn (байт-в-байт) + строки index.jsonl
 *        с id <prefix>-00000.. (off/len в байтах; файлы читаются latin1).
 *
 * Запуск: node scripts/ingest-pgnmentor.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, ".data-source");
const IN = path.join(ROOT, ".data-new", "pgnmentor");

// dir в .data-new/pgnmentor -> { file, prefix }
const NEW = {
  Gukesh: { file: "Gukesh.pgn", prefix: "gukesh" },
  Erigaisi: { file: "Erigaisi.pgn", prefix: "erigaisi" },
  Praggnanandhaa: { file: "Praggnanandhaa.pgn", prefix: "praggnanandhaa" },
  Abdusattorov: { file: "Abdusattorov.pgn", prefix: "abdusattorov" },
  Karpov: { file: "Karpov.pgn", prefix: "karpov" },
  Tal: { file: "Tal.pgn", prefix: "tal" },
  PolgarJ: { file: "PolgarJ.pgn", prefix: "polgarj" },
  Duda: { file: "Duda.pgn", prefix: "duda" },
  Wei: { file: "Wei.pgn", prefix: "wei" },
  Yu: { file: "Yu.pgn", prefix: "yu" },
};

// существующие префиксы -> продолжаем нумерацию
const indexLines = fs.readFileSync(path.join(SRC, "index.jsonl"), "utf8").trim().split("\n");
const nextNum = new Map();
for (const l of indexLines) {
  const r = JSON.parse(l);
  const p = r.id.slice(0, r.id.lastIndexOf("-"));
  const n = parseInt(r.id.slice(r.id.lastIndexOf("-") + 1), 10);
  nextNum.set(p, Math.max(nextNum.get(p) || 0, n + 1));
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

const report = [];
for (const [dir, { file, prefix }] of Object.entries(NEW)) {
  const srcPath = path.join(IN, dir, `${dir}.pgn`);
  const text = fs.readFileSync(srcPath, "latin1"); // байты -> символы 1:1
  const dstPath = path.join(SRC, file);
  if (fs.existsSync(dstPath) && fs.statSync(dstPath).size > 0) {
    console.log(`skip ${file}: уже есть в .data-source`);
    continue;
  }

  // позиции игр: "[Event " в начале строки
  const starts = [];
  const re = /^\[Event /gm;
  let m;
  while ((m = re.exec(text))) starts.push(m.index);

  const rows = [];
  let out = "";
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1] : text.length;
    // тело: от [Event до начала следующего, гарантированный хвост "\n\n"
    let body = text.slice(starts[i], end);
    body = body.replace(/[\s\n]+$/, "") + "\n\n";
    const sep = body.indexOf("\n\n");
    const tags = {};
    const tagRe = /^\[(\w+) "((?:[^"\\]|\\.)*)"\]/gm;
    let t;
    while ((t = tagRe.exec(body))) tags[t[1]] = t[2];
    const movetext = sep >= 0 ? body.slice(sep + 2) : "";

    const id = `${prefix}-${String(nextNum.get(prefix) || 0).padStart(5, "0")}`;
    rows.push({
      id,
      src: file,
      off: out.length,
      len: body.length, // latin1: символы == байты
      w: tags.White || "",
      b: tags.Black || "",
      we: tags.WhiteElo || "",
      be: tags.BlackElo || "",
      r: tags.Result || "*",
      d: tags.Date || "????.??.??",
      e: tags.Event || "",
      s: tags.Site || "",
      eco: tags.ECO || "",
      plies: countPlies(movetext),
    });
    out += body;
    nextNum.set(prefix, (nextNum.get(prefix) || 0) + 1);
  }

  // контроль: оффсеты покрывают выход целиком; пишем нормализованные тела
  if (out.length !== rows.reduce((s, r) => s + r.len, 0)) throw new Error(`${file}: len mismatch`);
  fs.writeFileSync(dstPath, Buffer.from(out, "latin1"));
  fs.appendFileSync(path.join(SRC, "index.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  console.log(`${file}: ${rows.length} партий, байт ${out.length}`);
  report.push({ file, games: rows.length });
}
console.log(JSON.stringify(report));
