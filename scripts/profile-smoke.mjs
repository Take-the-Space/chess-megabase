/**
 * QA-смоук профиля игрока (apps/web/src/data/profile.ts + player-режим
 * filterGames) против apps/web/public/data/meta.json. Node >= 22.18
 * (нативный type stripping — .ts импортируется как есть).
 *
 * Честность: ожидаемые значения считаются в этом файле независимой логикой
 * (свои циклы, свои группировки) — не через тестируемый модуль.
 *
 * Запуск: node scripts/profile-smoke.mjs
 * Выход: PASS/FAIL, код возврата 1 при любом FAIL.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildProfile } from "../apps/web/src/data/profile.ts";
import { filterGames } from "../apps/web/src/data/library.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const rows = JSON.parse(
  await readFile(path.join(root, "apps/web/public/data/meta.json"), "utf8"),
);

let pass = 0;
let fail = 0;
/** @param {string} name @param {boolean} ok @param {string} [detail] */
function check(name, ok, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

/* ---------- Независимый пересчёт (не через buildProfile) ---------- */

function refRows(name) {
  return rows.filter((r) => r.w === name || r.b === name);
}

function refYears(rs) {
  const ys = rs
    .map((r) => Number(String(r.d).slice(0, 4)))
    .filter((y) => Number.isInteger(y) && y > 1000);
  return ys.length ? { from: Math.min(...ys), to: Math.max(...ys) } : null;
}

function refTally(rs, name, color) {
  let wins = 0, draws = 0, losses = 0;
  for (const r of rs) {
    if (color === "w" ? r.w !== name : r.b !== name) continue;
    if (r.r === "1-0") color === "w" ? wins++ : losses++;
    else if (r.r === "0-1") color === "w" ? losses++ : wins++;
    else if (r.r === "1/2-1/2") draws++;
  }
  return { wins, draws, losses, games: wins + draws + losses };
}

/** Кривая по месяцам: последний известный Elo месяца (по дате партии).
 *  Ничья по дате — побеждает более поздняя строка индекса (детерминированно). */
function refRating(rs, name) {
  const byMonth = new Map();
  for (const r of rs) {
    const elo = r.w === name ? r.we : r.be;
    if (!(elo > 0) || !/^\d{4}\.\d{2}\.\d{2}$/.test(r.d)) continue;
    const month = r.d.slice(0, 7);
    const prev = byMonth.get(month);
    if (!prev || r.d >= prev.date) byMonth.set(month, { date: r.d, elo });
  }
  return [...byMonth.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([month, v]) => ({ month, date: v.date, elo: v.elo }));
}

function refOpponents(rs, name, topN) {
  const m = new Map();
  for (const r of rs) {
    const opp = r.w === name ? r.b : r.w;
    if (!m.has(opp)) m.set(opp, { games: 0, wins: 0, draws: 0, losses: 0 });
    const s = m.get(opp);
    s.games++;
    const myColor = r.w === name ? "w" : "b";
    if (r.r === "1/2-1/2") s.draws++;
    else if ((r.r === "1-0") === (myColor === "w")) s.wins++;
    else s.losses++;
  }
  return [...m.entries()]
    .sort((a, b) => b[1].games - a[1].games)
    .slice(0, topN)
    .map(([opp, v]) => ({ name: opp, ...v }));
}

function refEco(rs, topN) {
  const groups = new Map();
  for (const r of rs) {
    const g = String(r.eco ?? "").charAt(0);
    if (g === "" || !"ABCDE".includes(g)) continue;
    if (!groups.has(g)) groups.set(g, new Map());
    const m = groups.get(g);
    m.set(r.eco, (m.get(r.eco) ?? 0) + 1);
  }
  return [...groups.entries()]
    .map(([group, m]) => ({
      group,
      games: [...m.values()].reduce((a, b) => a + b, 0),
      variations: [...m.entries()]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .slice(0, topN)
        .map(([eco, games]) => ({ eco, games })),
    }))
    .sort((a, b) => b.games - a.games);
}

const sameTally = (a, b) =>
  a.wins === b.wins && a.draws === b.draws && a.losses === b.losses && a.games === b.games;

const eqJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ---------- Карлсен: полный сверка с независимым пересчётом ---------- */

const CARLSEN = "Carlsen,Magnus";
const carlsenRows = refRows(CARLSEN);
console.log(`meta.json: ${rows.length} партий; Карлсен: ${carlsenRows.length}`);

const t0 = performance.now();
const p = buildProfile(rows, CARLSEN);
const t1 = performance.now();
const ms = t1 - t0;

check("Карлсен: profile.games = числу строк", p.games === carlsenRows.length, `${p.games}`);
check("Карлсен: годы = пересчёту", eqJson(p.years, refYears(carlsenRows)), JSON.stringify(p.years));
check("Карлсен: белые W/D/L = пересчёту", sameTally(p.white, refTally(carlsenRows, CARLSEN, "w")), JSON.stringify(p.white));
check("Карлсен: чёрные W/D/L = пересчёту", sameTally(p.black, refTally(carlsenRows, CARLSEN, "b")), JSON.stringify(p.black));
check("Карлсен: сумма white+black = total", p.total.games === p.white.games + p.black.games);
check("Карлсен: кривая = пересчёту (месяц/дата/elo)", eqJson(p.rating, refRating(carlsenRows, CARLSEN)), `${p.rating.length} точек`);
check("Карлсен: топ-соперники = пересчёту (топ-10)", eqJson(p.opponents, refOpponents(carlsenRows, CARLSEN, 10)),
  p.opponents.slice(0, 3).map((o) => `${o.name}:${o.games}`).join(", "));
check("Карлсен: ECO-группы = пересчёту", eqJson(p.ecoGroups, refEco(carlsenRows, 8)),
  p.ecoGroups.map((g) => g.group + g.games).join(","));
check("Карлсен: кривая без нулей-заглушек", p.rating.every((pt) => pt.elo > 0));
check("Карлсен: кривая по возрастанию месяцев", p.rating.every((pt, i, a) => i === 0 || a[i - 1].month < pt.month));

/* ---------- filterGames player= (режим «любой цвет») ---------- */

const fg = filterGames(rows, { player: CARLSEN });
check("filterGames player=Карлсен: total = числу строк", fg.total === carlsenRows.length, String(fg.total));
check("filterGames player=Карлсен: slice только его партии", fg.slice.every((r) => r.w === CARLSEN || r.b === CARLSEN));
const fgW = filterGames(rows, { white: CARLSEN });
check("filterGames white=Карлсен не сломан (любой цвет > только белые)", fgW.total === p.white.games && fgW.total < fg.total, `${fgW.total} < ${fg.total}`);
const fgSub = filterGames(rows, { player: "Carlsen" });
check("filterGames player= подстрока тоже работает", fgSub.total >= fg.total);

/* ---------- Гукеш: меньший профиль ---------- */

const GUKESH = "Gukesh,D";
const gRows = refRows(GUKESH);
const g = buildProfile(rows, GUKESH);
check("Гукеш: games = пересчёту", g.games === gRows.length, `${g.games}`);
check("Гукеш: белые = пересчёту", sameTally(g.white, refTally(gRows, GUKESH, "w")));
check("Гукеш: кривая = пересчёту", eqJson(g.rating, refRating(gRows, GUKESH)), `${g.rating.length} точек`);
check("Гукеш: соперники = пересчёту", eqJson(g.opponents, refOpponents(gRows, GUKESH, 10)));

/* ---------- Игрок без Elo ---------- */

const MACKAY = "MacKay,Ian D";
const mRows = refRows(MACKAY);
const m = buildProfile(rows, MACKAY);
check("MacKay: партии считаются без Elo", m.games === mRows.length && mRows.length > 0, `${m.games}`);
check("MacKay: кривая пуста (Elo соперника не попадает)", m.rating.length === 0);
const refMackayElo = refRating(mRows, MACKAY);
check("MacKay: независимый пересчёт тоже пуст", refMackayElo.length === 0);
const refTotal = (rs, name) => {
  const w = refTally(rs, name, "w"), b = refTally(rs, name, "b");
  return { wins: w.wins + b.wins, draws: w.draws + b.draws, losses: w.losses + b.losses, games: w.games + b.games };
};
check("MacKay: W/D/L total = пересчёту", sameTally(m.total, refTotal(mRows, MACKAY)));

/* ---------- Неизвестный игрок ---------- */

const none = buildProfile(rows, "Никого,Такого");
check("Неизвестное имя: пустой профиль без ошибок", none.games === 0 && none.rating.length === 0 && none.opponents.length === 0);

/* ---------- Кеш: второй вызов не медленнее первого ---------- */

const t2 = performance.now();
buildProfile(rows, CARLSEN);
const t3 = performance.now();
check("Кеш: повторный вызов < 5 мс", t3 - t2 < 5, `${(t3 - t2).toFixed(2)} мс`);

/* ---------- Бюджет ---------- */

check("buildProfile Карлсен (холодный) < 50 мс", ms < 50, `${ms.toFixed(1)} мс`);

console.log(`\nИтого: ${pass} PASS, ${fail} FAIL`);
process.exit(fail > 0 ? 1 : 0);
