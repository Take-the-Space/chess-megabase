// E2E поиска по позиции (задача D3) на локальной сборке (wrangler dev) или проде.
// Использование: node e2e-position.mjs [BASE] [--prod]
//
// Тела партий подменяются page.route (синтетические PGN с управляемыми
// линиями) — спящий Sailbox не нужен, все кейсы детерминированы. Ожидаемые
// счётчики — честный обход tree.json (+ чанков) тем же алгоритмом, что в
// apps/web/src/data/tree.ts.
import { chromium } from "playwright-core";
import fs from "node:fs";

const argBase = process.argv.slice(2).find((a) => !a.startsWith("--"));
const BASE = argBase ?? "http://127.0.0.1:4321/app/";
const PROD = process.argv.includes("--prod");
const REPO = "/root/assistant/chess-megabase";

const results = [];
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

// ---------- дерево (те же правила обхода, что в data/tree.ts) ----------
let TREE, TREE_FS;
async function loadTree() {
  if (PROD) {
    TREE = await (await fetch(new URL("/data/tree.json", BASE))).json();
  } else {
    TREE = JSON.parse(fs.readFileSync(`${REPO}/apps/web/public/data/tree.json`, "utf8"));
  }
  TREE_FS = PROD ? null : `${REPO}/apps/web/public/data/tree`;
}
const chunkCache = new Map();
async function getChunk(name) {
  if (chunkCache.has(name)) return chunkCache.get(name);
  let obj;
  if (PROD) {
    const res = await fetch(new URL(`/data/tree/${name}.json`, BASE));
    obj = res.ok ? await res.json() : null;
  } else {
    const f = `${TREE_FS}/${name}.json`;
    obj = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
  }
  chunkCache.set(name, obj);
  return obj;
}
/** Узел по uci-пути (undefined — позиции в дереве нет). */
async function findNode(path) {
  let node = TREE;
  const cur = [];
  for (const u of path) {
    if (node.seg) {
      const chunk = await getChunk(cur.join("-") || "root");
      node = chunk?.[u];
    } else node = node.c?.[u];
    if (!node) return undefined;
    cur.push(u);
  }
  return node;
}

// ---------- синтетические партии ----------
const LINE16 = "e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 a7a6 f1e3 e7e5 d4b3 c8e6 f2f3 h7h5"; // 16 полуходов
// Легальная линия, отсутствующая в дереве: 1.Nc3 d5 2.h4 (конь c3 НЕ мешает
// h-пешке; c2c4 после 1.Nc3 нелегален — конь блокирует c3, parseSan честно
// режет партию). Первое отсутствие узла — полуход 3 (h2h4).
const RARE = "b1c3 d7d5 h2h4 e7e6 g1f3 g8f6 f1c4 f8e7 e1g1 e8g8 d2d3 b8c6";
const RARE_SANS = "1.Nc3 d5 2.h4 e6 3.Nf3 Nf6 4.Bc4 Be7 5.O-O O-O 6.d3 Nc6 1/2-1/2";
const LINE16_SANS =
  "1.e4 c5 2.Nf3 d6 3.d4 cxd4 4.Nxd4 Nf6 5.Nc3 a6 6.Be3 e5 7.Nb3 Be6 8.f3 h5 1/2-1/2";
const uci = (line) => line.split(" ");

function syntheticPgn(id, movetext, fen = null) {
  const extra = fen ? `[SetUp "1"]\n[FEN "${fen}"]\n` : "";
  return `[Event "Synthetic Test"]\n[Site "e2e"]\n[Date "2026.12.03"]\n[Round "1"]\n[White "Test White"]\n[Black "Test Black"]\n[Result "1/2-1/2"]\n${extra}\n${movetext}\n`;
}

const browser = await chromium.launch({
  executablePath: "/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome",
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
page.on("pageerror", (e) => errors.push(String(e)));

// Тела партий: id из specialMap — особая линия, остальные — LINE16.
// Привязка спец-линий — ВНУТРИ route-хендлера (синхронно с выдачей тела):
// pendingSpecial получает первый новый id — безопасно от гонок с request-событием.
const specialMap = new Map(); // id -> { movetext, fen? }
let pendingSpecial = null;
let openedCount = 0;
await page.route("**/g/**.pgn*", async (route) => {
  const url = new URL(route.request().url());
  const id = decodeURIComponent(url.pathname.split("/g/")[1] ?? "").replace(/\.pgn$/, "");
  if (!specialMap.has(id)) {
    openedCount++;
    if (pendingSpecial) {
      specialMap.set(id, pendingSpecial);
      pendingSpecial = null;
    }
  }
  const spec = specialMap.get(id);
  await route.fulfill({
    contentType: "application/x-chess-pgn",
    body: spec ? syntheticPgn(id, spec.movetext, spec.fen) : syntheticPgn(id, LINE16_SANS),
  });
});

await loadTree();
console.log(`TREE: root.n=${TREE.n}, k=${TREE.k}, maxd=${TREE.maxd}`);

const waitApp = async () => {
  await page.waitForSelector('input:not([placeholder="Загрузка"])', { timeout: 90000 }).catch(() => {});
  await page.waitForFunction(() =>
    !/Загрузка|качаем|кеша/i.test(document.body.innerText.slice(0, 400)) || /партий/.test(document.body.innerText),
  { timeout: 90000 });
  await page.waitForTimeout(500);
};
const bodyText = () => page.locator("body").innerText();
const posPanelEl = page.locator(".pos-panel");
const posBtn = page.getByRole("button", { name: "Поиск по позиции" });

await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 90000 });
await waitApp();

// Как в e2e-profile: на пустых фильтрах «Укажите игрока» — норма; сначала фильтр.
await page.locator("input").nth(0).fill("Carlsen");
await page.waitForSelector(".lib-card-name", { timeout: 60000 }).catch(() => {});
const cards = page.locator(".lib-card-name");
check("выдача после фильтра не пуста", (await cards.count()) > 0, `${await cards.count()} имён`);

// ---------- 1) открытие партии и кнопки; тайминг первого открытия панели ----------
// Клик по overlay-кнопке карточки (клик по имени открыл бы профиль).
const cardOpen = page.locator('button[aria-label^="Открыть партию"]');
await cardOpen.first().click();
await page.waitForSelector(".pos-panel, .board, svg", { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(800); // тело подменено — грузится мгновенно

const t0 = Date.now();
await posBtn.click();
await posPanelEl.waitFor({ state: "visible", timeout: 15000 });
const posCount = page.locator(".pos-count");
await posCount.waitFor({ state: "visible", timeout: 15000 });
const openMs = Date.now() - t0;
check("панель открылась, счётчик виден", true, `${openMs} мс (цель < 300 на быстрой сети)`);

const rootText = await posCount.innerText();
check("стартовая позиция: N = root.n дерева", rootText.replace(/[\s\u00a0]/g, "").includes(String(TREE.n).replace(/[\s\u00a0]/g, "")) || rootText.includes(TREE.n.toLocaleString("ru")), rootText);

// ---------- 2) выдача следует за позицией (стрелки, дебаунс 250 мс) ----------
const expectCount = async (path) => {
  const node = await findNode(path);
  return node ? node.n : 0;
};
const waitCountFor = async (path) => {
  const want = await expectCount(path);
  await page.waitForFunction(
    (w) => {
      const el = document.querySelector(".pos-count");
      return el && el.textContent.replace(/[\s\u00a0]/g, "").includes(String(w).replace(/[\s\u00a0]/g, ""));
    },
    want.toLocaleString("ru-RU"),
    { timeout: 8000 },
  ).catch(() => {});
  const txt = (await posCount.count()) ? await posCount.innerText() : await bodyText();
  return { want, txt };
};

await page.keyboard.press("ArrowRight");
await page.waitForTimeout(400); // дебаунс 250 мс + рендер
{
  const { want, txt } = await waitCountFor(uci(LINE16).slice(0, 1));
  check("после 1.e4 счётчик = дереву", txt.replace(/[\s\u00a0]/g, "").includes(String(want).replace(/[\s\u00a0]/g, "")) || txt.includes(want.toLocaleString("ru")), `ожидалось ${want}; «${txt.slice(0, 60)}»`);
}
await page.keyboard.press("ArrowRight");
await page.keyboard.press("ArrowRight");
await page.waitForTimeout(400);
{
  // ply=3: 1.e4 c5 2.Nf3
  const { want, txt } = await waitCountFor(uci(LINE16).slice(0, 3));
  check("после 1.e4 c5 2.Nf3 счётчик = дереву", txt.replace(/[\s\u00a0]/g, "").includes(String(want).replace(/[\s\u00a0]/g, "")) || txt.includes(want.toLocaleString("ru")), `ожидалось ${want}; «${txt.slice(0, 60)}»`);
}

// ---------- 3) клик по найденной партии → прыжок на позицию совпадения ----------
// Клик по overlay-кнопке строки (клик по имени открыл бы профиль — это
// отдельный сценарий D2, он покрыт в e2e-profile).
const posRowOpen = page.locator('.pos-panel button[aria-label^="Открыть партию"]');
const rowCount = await posRowOpen.count();
check("в панели есть строки выдачи", rowCount >= 2, `${rowCount} строк`);
const clickedLabel = await posRowOpen.first().getAttribute("aria-label");
await posRowOpen.first().click();
await page.waitForTimeout(700);
// Заголовок партии содержит имена из aria-label строки.
const labelNames = clickedLabel.replace("Открыть партию ", "").split(" — ");
const headerNames = await page.locator("button.lib-card-name").allInnerTexts();
check("клик по строке открывает партию", labelNames.every((n) => headerNames.includes(n)), `ожидали «${labelNames.join("», «")}» в заголовке`);
// cursor = ply(3): «Ход 2. Nf3» — moveLabel(3-1)=«2.», san третьего полухода
const ход = (await bodyText()).match(/Ход ([^\n]+)/)?.[1] ?? "";
check("курсор на позиции совпадения (полуход 3)", /Ход\s*2\./.test("Ход " + ход), `«Ход ${ход.slice(0, 30)}»`);

// ---------- 4) глубже дерева — честная подсказка ----------
await page.keyboard.press("End"); // наш LINE16 — 16 полуходов > 12
await page.waitForTimeout(600);
{
  const txt = await bodyText();
  check("глубже 12 полуходов → подсказка «фаза 2»", /глубже дебютного дерева/.test(txt), txt.match(/[^\n]*глубже дебютного дерева[^\n]*/)?.[0]?.slice(0, 80));
}
// возврат назад — панель снова наполняется
await page.keyboard.press("Home");
await page.waitForTimeout(500);
{
  const txt = await bodyText();
  check("возврат на старт — панель снова с числом", /Позиция встречается в/.test(txt));
}

// ---------- 5) редкая позиция (N=0) и нестандартный старт ----------
// Открыть вторую карточку (route отдаст ей RARE-линию).
pendingSpecial = { movetext: RARE_SANS };
await cardOpen.nth(1).click();
await page.waitForTimeout(800);
// Пройти редкую линию до первого отсутствующего узла.
let rarePly = 0;
for (let i = 1; i <= uci(RARE).length; i++) {
  if (!(await findNode(uci(RARE).slice(0, i)))) { rarePly = i; break; }
}
check("редкая линия: узел отсутствует в дереве (≤ 12)", rarePly >= 1 && rarePly <= 12, `первое отсутствие на полуходе ${rarePly}`);
for (let i = 0; i < rarePly; i++) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(80); }
await page.waitForTimeout(500);
{
  const txt = await bodyText();
  check("N=0 → «редкая позиция»", /редкая позиция/i.test(txt), txt.match(/[^\n]*[Рр]едкая позиция[^\n]*/)?.[0]?.slice(0, 80));
}
// Третья карточка — нестандартный старт ([SetUp]/[FEN]). FEN должен
// отличаться от стандартного (иначе приложение считает партию стандартной):
// убран белый конь g1, movetext остаётся легальным.
pendingSpecial = {
  movetext: "1.e4 c5 1/2-1/2",
  fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKB1R w KQkq - 0 1",
};
await cardOpen.nth(2).click();
await page.waitForTimeout(800);
{
  const txt = await bodyText();
  check("нестандартный старт → своя подсказка", /нестандартной позиции/.test(txt), txt.match(/[^\n]*нестандартной позиции[^\n]*/)?.[0]?.slice(0, 90));
}

// ---------- 6) сворачивание/разворачивание + sessionStorage ----------
const closeBtn = page.locator(".pos-close");
await closeBtn.click();
await page.waitForTimeout(300);
check("панель сворачивается", (await posPanelEl.count()) === 0);
const sess = await page.evaluate(() => window.sessionStorage.getItem("megabase.posPanel"));
check("sessionStorage: закрыта = 0", sess === "0", String(sess));
await posBtn.click();
await posPanelEl.waitFor({ state: "visible", timeout: 5000 });
const sess2 = await page.evaluate(() => window.sessionStorage.getItem("megabase.posPanel"));
check("панель разворачивается, sessionStorage = 1", sess2 === "1", String(sess2));
// Восстановление при перезагрузке: партия после reload теряется — открываем
// заново, панель должна восстановиться из sessionStorage (флаг = 1).
await page.reload({ waitUntil: "domcontentloaded" });
await waitApp();
await cardOpen.first().click();
await page.waitForSelector(".board", { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(600);
check("панель восстанавливается из sessionStorage после reload", (await posPanelEl.count()) === 1);
await page.evaluate(() => window.sessionStorage.removeItem("megabase.posPanel"));

// ---------- 7) мобильный 360px ----------
await page.setViewportSize({ width: 360, height: 780 });
await page.waitForTimeout(500);
{
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check("360px: без горизонтального скролла", overflow <= 0, `overflow=${overflow}px`);
  const posVisible = (await posPanelEl.count()) === 1;
  if (!posVisible) { await posBtn.click(); await posPanelEl.waitFor({ state: "visible", timeout: 5000 }); await page.waitForTimeout(400); }
  const geo = await page.evaluate(() => {
    const p = document.querySelector(".pos-panel")?.getBoundingClientRect();
    const b = document.querySelector(".board, [class*=board], .chessground")?.getBoundingClientRect();
    if (!p) return null;
    return { panelTop: p.top, panelPos: getComputedStyle(document.querySelector(".pos-panel")).position,
      boardBottom: b ? b.bottom : null };
  });
  check("360px: панель в потоке (не модалка)", geo && geo.panelPos !== "fixed", `position=${geo?.panelPos}`);
  check("360px: панель под доской", geo && (geo.boardBottom === null || geo.panelTop >= geo.boardBottom - 4), `panel.top=${geo?.panelTop?.toFixed(0)} board.bottom=${geo?.boardBottom?.toFixed(0)}`);
}
await page.setViewportSize({ width: 1280, height: 900 });

// ---------- 8) тап-цель кнопки ≥ 40px ----------
{
  const box = await posBtn.boundingBox();
  check("тап-цель кнопки ≥ 40px", box && box.height >= 40, `${box?.height?.toFixed(0)}px`);
}

// ---------- 9) консоль ----------
const realErrors = errors.filter((e) => !/net::|Failed to load resource|409|CORS/i.test(e));
check("консоль без ошибок", realErrors.length === 0, realErrors.slice(0, 2).join(" | ").slice(0, 200));

await browser.close();
console.log(results.join("\n"));
console.log(`SUMMARY: ${pass} PASS, ${fail} FAIL${openMs ? `, открытие панели ${openMs} мс` : ""}`);
process.exitCode = fail ? 1 : 0;
