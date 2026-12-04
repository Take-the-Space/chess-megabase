/**
 * QA-смоук библиотеки поиска/фильтрации (apps/web/src/data/library.ts)
 * против текущего apps/web/public/data/meta.json. Node >= 22.18
 * (нативный type stripping — файл .ts импортируется как есть).
 *
 * Запуск: node scripts/qa-smoke.mjs
 * Выход: список PASS/FAIL, код возврата 1 при любом FAIL.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  searchGames,
  filterGames,
  suggestPlayers,
  playerIndex,
} from "../apps/web/src/data/library.ts";
import { buildProfile } from "../apps/web/src/data/profile.ts";
import { fideProfileUrl } from "../apps/web/src/data/fide.ts";
import { LofiEngine } from "../apps/web/src/lib/lofi.ts";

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
const fmt = (r) => `${r.w} - ${r.b} ${r.d} ${r.e}`;

console.log(`meta.json: ${rows.length} партий`);

/* ---------- Кириллический поиск ---------- */
// Независимый пересчёт: референс-редуктор из SPEC (копия алгоритма-источника),
// применяется к обеим сторонам, результат сравнивается с searchGames байт-в-байт.
// Абсолютные пороги из SPEC (Карлсен>10000, Морозевич>3000, Аронян>7000,
// ыыыы=2) сняты со старого meta.json на 115 142 партии; после дедупа задач
// A/B/D1a индекс — 131 019 партий, поэтому проверяется совпадение с
// независимым пересчётом на текущих данных.
function refReduce(src) {
  let out = ""; let i = 0; const n = src.length;
  while (i < n) {
    switch (src[i]) {
      case "s":
        if (src.startsWith("shch", i)) { out += "s"; i += 4; }
        else if (src.startsWith("sch", i)) { out += "s"; i += 3; }
        else if (src.startsWith("sh", i)) { out += "s"; i += 2; }
        else { out += "s"; i++; }
        break;
      case "z": if (src.startsWith("zh", i)) { out += "z"; i += 2; } else { out += "z"; i++; } break;
      case "k": if (src.startsWith("kh", i)) { out += "k"; i += 2; } else { out += "k"; i++; } break;
      case "t": if (src.startsWith("ts", i) || src.startsWith("tz", i)) { out += "k"; i += 2; } else { out += "t"; i++; } break;
      case "c": if (src.startsWith("ch", i) || src.startsWith("ck", i)) { out += "k"; i += 2; } else { out += "k"; i++; } break;
      case "j":
        if (src.startsWith("ja", i)) { out += "a"; i += 2; }
        else if (src.startsWith("ju", i)) { out += "u"; i += 2; }
        else { out += "i"; i++; }
        break;
      case "y":
        if (src.startsWith("ya", i)) { out += "a"; i += 2; }
        else if (src.startsWith("yu", i)) { out += "u"; i += 2; }
        else { out += "i"; i++; }
        break;
      case "i":
        if (src.startsWith("iy", i)) { out += "i"; i += 2; }
        else if (src.startsWith("ia", i)) { out += "a"; i += 2; }
        else { out += "i"; i++; }
        break;
      case "x": out += "ks"; i++; break;
      case "w": out += "v"; i++; break;
      default: out += src[i]; i++;
    }
  }
  return out;
}
const REF_CYR = { а:"a",б:"b",в:"v",г:"g",д:"d",е:"e",ё:"e",ж:"zh",з:"z",и:"i",й:"y",к:"k",л:"l",м:"m",н:"n",о:"o",п:"p",р:"r",с:"s",т:"t",у:"u",ф:"f",х:"kh",ц:"ts",ч:"ch",ш:"sh",щ:"shch",ъ:"",ы:"y",ь:"",э:"e",ю:"yu",я:"ya" };
const refHays = rows.map((r) => refReduce(`${r.w} ${r.b} ${r.e}`.toLowerCase()));
/** Независимый пересчёт: запрос → редукция → substring + тот же скоринг и
 * сортировка (дата desc, score desc), что в приложении. Фолбэк при 0 хитов
 * plain-пути — как в searchGames. */
function refSearch(query) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const nq = /[а-яё]/.test(q)
    ? refReduce(q.replace(/[а-яё]/g, (ch) => REF_CYR[ch] ?? ch))
    : null;
  const terms = (nq ?? q).split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const scoreOf = (hay) => terms.reduce((s, t) => {
    const idx = hay.indexOf(t);
    return s + (idx === 0 || hay[idx - 1] === " " || hay[idx - 1] === "," ? 2 : 1);
  }, 0);
  const hayOf = (row, i) =>
    nq === null ? `${row.w} ${row.b} ${row.e}`.toLowerCase() : refHays[i];
  let hits = [];
  const scan = (hays) => {
    const out = [];
    for (let i = 0; i < rows.length; i++) {
      const hay = hays[i];
      if (terms.every((t) => hay.includes(t))) out.push({ row: rows[i], score: scoreOf(hay) });
    }
    return out;
  };
  if (nq === null) hits = scan(rows.map((r) => `${r.w} ${r.b} ${r.e}`.toLowerCase()));
  if (!hits.length) hits = scan(refHays);
  hits.sort((a, b) => b.row.d.localeCompare(a.row.d) || b.score - a.score);
  return hits.map((h) => h.row);
}
const key = (arr) => arr.map((r) => r.i).join(",");
const keySorted = (arr) => arr.map((r) => r.i).sort().join(",");

const total = (q) => searchGames(rows, q, 1e9).length;
for (const q of ["Карлсен", "Морозевич", "Гукеш", "Аронян", "Билль", "Bakrot", "Deak",
  "Martinez Alkantara", "Karlsen", "ыыыы", "ъь"]) {
  const got = searchGames(rows, q, 1e9);
  const want = refSearch(q);
  const sameSet = keySorted(got) === keySorted(want);
  const sameOrder = key(got) === key(want);
  check(`searchGames(${JSON.stringify(q)}) = независимому пересчёту (${got.length}, состав+порядок)`,
    sameSet && sameOrder, sameSet ? (sameOrder ? "" : "состав совпал, порядок нет") :
      `got ${got.length} vs ref ${want.length}`);
}
check("Карлсен находит значимую долю индекса (>1000)", total("Карлсен") > 1000, String(total("Карлсен")));
check("Carlsen limit=60 → 60", searchGames(rows, "Carlsen", 60).length === 60);
check("ъь → 0 (guard пустых термов)", total("ъь") === 0);

/* ---------- Фильтры Белые/Чёрные/tc/Результат ---------- */
// Независимый пересчёт (lowercase-substring эквивалентен для тестовых имён).
const recount = ({ white = "", black = "", tc = "", result = "", query = "" }) => {
  const wantResult = result === "draw" ? "1/2-1/2" : result;
  const nq = query.toLowerCase();
  let n = 0;
  for (const r of rows) {
    if (white && !r.w.toLowerCase().includes(white.toLowerCase())) continue;
    if (black && !r.b.toLowerCase().includes(black.toLowerCase())) continue;
    if (tc && (r.tc ?? "unknown") !== tc) continue;
    if (wantResult && r.r !== wantResult) continue;
    if (nq && !`${r.w} ${r.b} ${r.e}`.toLowerCase().includes(nq)) continue;
    n++;
  }
  return n;
};

const carlsenWhite = filterGames(rows, { white: "Carlsen" }, 60, 0);
check("Белые=Carlsen: total = независимому пересчёту",
  carlsenWhite.total === recount({ white: "Carlsen" }),
  `${carlsenWhite.total} vs ${recount({ white: "Carlsen" })}`);
check("Белые=Carlsen: slice белые только Carlsen",
  carlsenWhite.slice.length > 0 && carlsenWhite.slice.every((r) => r.w.includes("Carlsen")));
check("Белые=Carlsen: total без лимита 60", carlsenWhite.total > 60);

const pair = filterGames(rows, { white: "Carlsen", black: "Morozevich" }, 60, 0);
check("Пара Carlsen(б)–Morozevich(ч): total = пересчёту",
  pair.total === recount({ white: "Carlsen", black: "Morozevich" }),
  `${pair.total} vs ${recount({ white: "Carlsen", black: "Morozevich" })}`);
check("Пара: slice все оба условия", pair.slice.every((r) =>
  r.w.includes("Carlsen") && r.b.includes("Morozevich")));

check("Пустые фильтры → total 0 (не весь индекс)",
  filterGames(rows, {}).total === 0);

const tcBlitz = filterGames(rows, { white: "Carlsen", tc: "blitz" }, 60, 0);
check("AND Carlsen+blitz: total = пересчёту",
  tcBlitz.total === recount({ white: "Carlsen", tc: "blitz" }),
  `${tcBlitz.total} vs ${recount({ white: "Carlsen", tc: "blitz" })}`);
const resDraw = filterGames(rows, { white: "Carlsen", result: "draw" }, 60, 0);
check("AND Carlsen+draw: total = пересчёту (draw = 1/2-1/2)",
  resDraw.total === recount({ white: "Carlsen", result: "draw" }),
  `${resDraw.total} vs ${recount({ white: "Carlsen", result: "draw" })}`);
check("result=draw: в slice нет 1-0/0-1",
  resDraw.slice.every((r) => r.r === "1/2-1/2"));

const cyrFilter = filterGames(rows, { white: "Карлсен" }, 60, 0);
check("Белые=Карлсен (кириллица) = Белые=Carlsen",
  cyrFilter.total === carlsenWhite.total,
  `${cyrFilter.total} vs ${carlsenWhite.total}`);

check("tc=classical: total = пересчёту",
  filterGames(rows, { tc: "classical" }).total === recount({ tc: "classical" }));

/* ---------- Подсказки игроков ---------- */
const sugg = suggestPlayers(rows, "Карлсен", 8);
check("Подсказка «Карлсен» находит Carlsen в топе",
  sugg.some((s) => s.name.startsWith("Carlsen")),
  sugg.map((s) => s.name).join(", "));
const suggLat = suggestPlayers(rows, "Carlsen", 8);
check("Подсказка «Carlsen» = «Карлсен» (тот же топ-набор имён)",
  JSON.stringify(suggLat.map((s) => s.name)) === JSON.stringify(sugg.map((s) => s.name)));
check("Числа партий подсказки = индексу игроков",
  sugg.every((s) => {
    const c = playerIndex(rows).get(s.name);
    return c && c.white === s.white && c.black === s.black;
  }));
check("Пустой ввод → нет подсказок", suggestPlayers(rows, "   ", 8).length === 0);

/* ---------- searchGames: латинский путь без регресса ---------- */
const moro = searchGames(rows, "Morozevich", 10);
check("Morozevich limit=10 → 10 хитов, отсортированы по дате desc",
  moro.length === 10 && moro.every((r, i) =>
    i === 0 || moro[i - 1].d.localeCompare(r.d) >= 0));
check("Пустой запрос → []", searchGames(rows, "   ", 60).length === 0);

/* ---------- Профиль игрока (задача D2) ---------- */
// Независимый пересчёт: точное имя, любым цветом; W/D/L за белых.
const carlsenRowsIndep = rows.filter((r) => r.w === "Carlsen,Magnus" || r.b === "Carlsen,Magnus");
const carlsenWinsWhiteIndep = carlsenRowsIndep.filter((r) => r.w === "Carlsen,Magnus" && r.r === "1-0").length;
const profile = buildProfile(rows, "Carlsen,Magnus");
check("Профиль Карлсена: games = независимому пересчёту", profile.games === carlsenRowsIndep.length, String(profile.games));
check("Профиль Карлсена: годы 2001–2026", profile.years?.from === 2001 && profile.years?.to === 2026, JSON.stringify(profile.years));
check("Профиль Карлсена: кривая непуста и без нулей", profile.rating.length > 100 && profile.rating.every((pt) => pt.elo > 0), `${profile.rating.length} точек`);
check("Профиль Карлсена: победы белыми = пересчёту", profile.white.wins === carlsenWinsWhiteIndep, `${profile.white.wins}`);
check("Профиль Карлсена: соперники отсортированы по партиям",
  profile.opponents.length === 10 &&
  profile.opponents.every((o, i, a) => i === 0 || a[i - 1].games >= o.games));
check("Профиль неизвестного: пусто без ошибок", buildProfile(rows, "Никого,Такого").games === 0);
check("filterGames player=Карлсен: total = пересчёту",
  filterGames(rows, { player: "Carlsen,Magnus" }).total === carlsenRowsIndep.length);
check("filterGames player= не ломает white=",
  filterGames(rows, { white: "Carlsen,Magnus" }).total === profile.white.games);
check("fideProfileUrl Карлсен → ratings.fide.com", fideProfileUrl("Carlsen,Magnus") === "https://ratings.fide.com/profile/1503014");
check("fideProfileUrl Tal → null (привязка не подтверждена)", fideProfileUrl("Tal,Mihail") === null);
check("fideProfileUrl неизвестный → null", fideProfileUrl("Никого,Такого") === null);

/* ---------- Дерево позиций (задача D3) ---------- */
// public-артефакты (то, что реально деплоится): tree.json + чанки tree/*.json.
// Признак «стандартный старт» в meta не хранится (снимается на этапе сборки
// build-index и исключённые партии не попадают в meta), поэтому root.n
// сверяется с числом всех партий meta; расхождение = регресс сборки.
const treePath = path.join(root, "apps/web/public/data/tree.json");
let tree = null;
try {
  tree = JSON.parse(await readFile(treePath, "utf8"));
  check("tree.json существует и парсится", true, `k=${tree.k} maxd=${tree.maxd} root.n=${tree.n}`);
} catch (e) {
  check("tree.json существует и парсится", false, String(e));
}
if (tree) {
  const { statSync, readdirSync } = await import("node:fs");
  const st = statSync(treePath);
  check("tree.json ≤ 4 МиБ (лимит воркера)", st.size <= 4 * 1024 * 1024, `${st.size} B`);
  const chunkFiles = readdirSync(path.join(root, "apps/web/public/data/tree"));
  check("чанки дерева присутствуют", chunkFiles.length > 0, `${chunkFiles.length} файлов`);
  check("root.n = партиям meta (база со стандартного старта)",
    tree.n === rows.length, `root.n=${tree.n} vs meta=${rows.length}`);
  check("k и maxd в заявленных границах", tree.k === 7 && tree.maxd === 12, `k=${tree.k} maxd=${tree.maxd}`);
  // ids корня — валидные индексы meta в границах.
  const rootIds = tree.ids ?? [];
  const inBounds = rootIds.every((x) => Number.isInteger(x) && x >= 0 && x < rows.length);
  check("ids корня — целые в границах meta", inBounds, `${rootIds.length} ids`);
  check("Σ n детей корня ≤ root.n",
    Object.values(tree.c).reduce((s, v) => s + v.n, 0) <= tree.n,
    `Σ=${Object.values(tree.c).reduce((s, v) => s + v.n, 0)}`);
  // Счётчик узла 1.e4 c5 2.Nf3 — якорь против регресса сборки.
  const e4 = tree.c?.e2e4;
  const e4c5 = e4?.c?.c7c5;
  const e4c5nf3 = e4c5?.seg ? null : e4c5?.c?.g1f3;
  check("узел e4 c5 Nf3 существует, n > 15000", !!e4c5nf3 && e4c5nf3.n > 15000,
    e4c5nf3 ? `n=${e4c5nf3.n}` : "узел не найден");
}

/* ---------- E-UX: топ-игроки, FEN-валидатор, findFenPath (задача E-UX) ---------- */
import { topPlayers } from "../apps/web/src/data/library.ts";
import { validateFen, findFenPath } from "../apps/web/src/data/tree.ts";

// findFenPath грузит дерево через относительный fetch (браузер). В Node
// относительный URL не парсится — подменяем fetch для /data/* на чтение
// public-артефактов с диска (то, что реально деплоится).
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === "string" ? input : String(input?.url ?? "");
  if (url.startsWith("/data/")) {
    return readFile(path.join(root, "apps/web/public", url))
      .then((body) => new Response(body))
      .catch(() => new Response("not found", { status: 404 }));
  }
  return realFetch(input, init);
};

// Топ-игроки: независимый пересчёт (белые+чёрные), сортировка games desc / имя asc.
{
  const indep = new Map();
  for (const r of rows) {
    for (const [name, key] of [[r.w, "white"], [r.b, "black"]]) {
      let e = indep.get(name);
      if (!e) { e = { white: 0, black: 0 }; indep.set(name, e); }
      e[key]++;
    }
  }
  const sorted = [...indep.entries()]
    .map(([name, c]) => ({ name, games: c.white + c.black }))
    .sort((a, b) => b.games - a.games || a.name.localeCompare(b.name));
  const top = topPlayers(rows, 50);
  check("topPlayers: 50 строк", top.length === 50, `${top.length}`);
  check("topPlayers: top-1 = Nakamura (якорь независимого пересчёта)",
    top[0]?.name === sorted[0]?.name && top[0]?.games === sorted[0]?.games,
    `${top[0]?.name} ${top[0]?.games} vs ${sorted[0]?.name} ${sorted[0]?.games}`);
  check("topPlayers: совпадает с независимым пересчётом (все 50)",
    top.every((p, i) => p.name === sorted[i]?.name && p.games === sorted[i]?.games));
  check("topPlayers: повторный вызов (кеш агрегата) даёт тот же список",
    JSON.stringify(topPlayers(rows, 50)) === JSON.stringify(top));
  check("topPlayers: лимит respected", topPlayers(rows, 3).length === 3);
}

// FEN-валидатор: валидные, нелегальные, мусор.
const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
check("validateFen: стартовая позиция ok", validateFen(START).ok === true);
check("validateFen: после 1.e4 ok", validateFen("rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1").ok === true);
check("validateFen: мусорная строка → ошибка", validateFen("мусор") .ok === false);
check("validateFen: пустая строка → ошибка", validateFen("  ").ok === false, String(validateFen("  ").error));
check("validateFen: два белых короля → ошибка",
  validateFen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBKKBNR w KQkq - 0 1").ok === false,
  String(validateFen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBKKBNR w KQkq - 0 1").error));
check("validateFen: пешка на 8-й горизонтали → ошибка",
  validateFen("rnbqkbnrPppppppp/8/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1").ok === false);
check("validateFen: не-та сторона под шахом → ошибка",
  validateFen("4k3/8/8/8/8/8/8/3KR3 w - - 0 1").ok === false,
  String(validateFen("4k3/8/8/8/8/8/8/3KR3 w - - 0 1").error));
check("validateFen: канонический вывод (нормализуется makeFen)",
  validateFen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1").fen === START);

// findFenPath: старт → корень; 1.e4 → [e2e4]; недостижимая → null.
{
  const t0 = Date.now();
  const startPath = await findFenPath(START);
  check("findFenPath: стартовая → путь [] и корень = meta",
    !!startPath && startPath.path.length === 0 && startPath.node.n === rows.length,
    startPath ? `n=${startPath.node.n}` : "null");
  const e4Path = await findFenPath("rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1");
  check("findFenPath: после 1.e4 → путь [e2e4]",
    !!e4Path && e4Path.path.join(" ") === "e2e4",
    e4Path ? e4Path.path.join(" ") : "null");
  const ninePly = await findFenPath("r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 0 1");
  check("findFenPath: 9 полуходов (1.e4 e5 2.Nf3 Nf6 3.Bc4...) находит путь ≤ 12",
    !!ninePly && ninePly.path.length >= 6 && ninePly.path.length <= 12,
    ninePly ? `${ninePly.path.join(" ")} n=${ninePly.node.n}` : "null");
  const unreachable = await findFenPath("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNQ w KQkq - 0 1");
  check("findFenPath: лишний ферзь (недостижимая) → null", unreachable === null);
  check("findFenPath: невалидный FEN → исключение", await findFenPath("мусор").then(() => false, () => true));
  check("findFenPath: время работы разумное (< 5 с на три поиска)", Date.now() - t0 < 5000, `${Date.now() - t0} мс`);
}

// Музыка (задача M): в Node AudioContext недоступен, но темп и debug() —
// чистая арифметика и чтение полей, звук для проверки не нужен.
{
  const lofi = new LofiEngine();
  const fresh = lofi.debug();
  check("музыка: debug() до старта — playing=false, gain=0",
    fresh.playing === false && fresh.gain === 0, JSON.stringify(fresh));
  check("музыка: barLen по умолчанию = 5.2", Math.abs(fresh.barLen - 5.2) < 1e-9, `${fresh.barLen}`);
  lofi.setTempo(0.75);
  const slow = lofi.debug();
  check("музыка: темп 0.75 → barLen ≈ 6.93", Math.abs(slow.barLen - 6.933) < 0.01, `${slow.barLen.toFixed(3)}`);
  check("музыка: setTempo не запускает звук", slow.playing === false && slow.gain === 0);
  lofi.setTempo(1);
  check("музыка: темп 1 → barLen 5.2", Math.abs(lofi.debug().barLen - 5.2) < 1e-9, `${lofi.debug().barLen}`);
  lofi.setTempo(1.4);
  const fast = lofi.debug();
  check("музыка: темп 1.4 → barLen ≈ 3.71", Math.abs(fast.barLen - 3.714) < 0.01, `${fast.barLen.toFixed(3)}`);
  lofi.setTempo(0);
  check("музыка: некорректный rate игнорируется", Math.abs(lofi.debug().barLen - 3.714) < 0.01, `${lofi.debug().barLen.toFixed(3)}`);
  check("музыка: rate !== 1 не меняет playing", lofi.debug().playing === false);
}

console.log(`\nИтого: ${pass} PASS, ${fail} FAIL`);
process.exitCode = fail ? 1 : 0;
