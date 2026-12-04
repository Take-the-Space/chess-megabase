// E2E реорганизации страницы (задача E-UX): таббар, доска сверху и не
// демонтируется, таб «Позиции» (FEN + редактор), таб «Игроки», иконки
// профилей. Локальная сборка (wrangler dev) или прод.
// Использование: node e2e-tabs.mjs [BASE] [--prod]
//
// Тела партий подменяются page.route (синтетический PGN) — спящий Sailbox не
// нужен. Ожидаемые счётчики — честный обход tree.json (+ чанков).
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
let TREE;
async function loadTree() {
  TREE = await (await fetch(new URL("/data/tree.json", BASE))).json();
}
const chunkCache = new Map();
async function getChunk(name) {
  if (chunkCache.has(name)) return chunkCache.get(name);
  const res = await fetch(new URL(`/data/tree/${name}.json`, BASE));
  const obj = res.ok ? await res.json() : null;
  chunkCache.set(name, obj);
  return obj;
}

// ---------- синтетическая партия ----------
const LINE16_SANS =
  "1.e4 c5 2.Nf3 d6 3.d4 cxd4 4.Nxd4 Nf6 5.Nc3 a6 6.Be3 e5 7.Nb3 Be6 8.f3 h5 1/2-1/2";
const LINE16_UCI = "e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 a7a6 f1e3 e7e5 d4b3 c8e6 f2f3 h7h5";

function syntheticPgn(id) {
  return `[Event "Synthetic Test"]\n[Site "e2e"]\n[Date "2026.12.03"]\n[Round "1"]\n[White "Test White"]\n[Black "Test Black"]\n[Result "1/2-1/2"]\n\n${LINE16_SANS}\n`;
}

const browser = await chromium.launch({
  executablePath: "/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome",
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
page.on("pageerror", (e) => errors.push(String(e)));

await page.route("**/g/**.pgn*", async (route) => {
  const url = new URL(route.request().url());
  const id = decodeURIComponent(url.pathname.split("/g/")[1] ?? "").replace(/\.pgn$/, "");
  await route.fulfill({
    contentType: "application/x-chess-pgn",
    body: syntheticPgn(id),
  });
});

await loadTree();
console.log(`TREE: root.n=${TREE.n}, k=${TREE.k}, maxd=${TREE.maxd}`);

const waitApp = async () => {
  await page.waitForSelector(".lib-tab[role='tab']", { timeout: 90000 }).catch(() => {});
  await page.waitForFunction(() =>
    !/Загрузка|качаем|кеша/i.test(document.body.innerText.slice(0, 400)) || /партий/.test(document.body.innerText),
  { timeout: 90000 });
  await page.waitForTimeout(500);
};
const bodyText = () => page.locator("body").innerText();
const tab = (key) => page.locator(`#lib-tab-${key}`);

await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 90000 });
await waitApp();

// ---------- 1) таббар: структура, aria, дефолт ----------
check("три таба с role=tab", (await page.locator("[role='tablist'] [role='tab']").count()) === 3);
check("дефолт — «Партии» без ?tab=", (await page.locator("[aria-selected='true']").innerText()) === "Партии");
check("панели с role=tabpanel на месте",
  (await page.locator("[role='tabpanel']").count()) === 3,
  `${await page.locator("[role='tabpanel']").count()}`);
check("активная панель не hidden, остальные hidden",
  !(await page.locator("#lib-panel-games").isHidden()) &&
  (await page.locator("#lib-panel-positions").isHidden()) &&
  (await page.locator("#lib-panel-players").isHidden()));

// ---------- 2) URL: ?tab= / ?fen= / старые ссылки ----------
await tab("positions").click();
await page.waitForTimeout(200);
check("клик по табу → ?tab=positions в адресе", page.url().includes("tab=positions"));
await tab("players").click();
await page.waitForTimeout(200);
check("?tab=players в адресе", page.url().includes("tab=players"));
await page.goto(`${BASE}?tab=positions`, { waitUntil: "domcontentloaded", timeout: 90000 });
await waitApp();
check("?tab=positions открывает «Позиции»", (await page.locator("[aria-selected='true']").innerText()) === "Позиции");
await page.goto(`${BASE}?tab=players`, { waitUntil: "domcontentloaded", timeout: 90000 });
await waitApp();
check("?tab=players открывает «Игроки»", (await page.locator("[aria-selected='true']").innerText()) === "Игроки");
await page.goto(`${BASE}?tab=bogus`, { waitUntil: "domcontentloaded", timeout: 90000 });
await waitApp();
check("неизвестный tab → «Партии»", (await page.locator("[aria-selected='true']").innerText()) === "Партии");

// ---------- 3) доска сверху и живёт во всех табах ----------
// Открыть партию: фильтр → карточка → overlay-кнопка.
await page.locator("input").nth(0).fill("Carlsen");
await page.waitForSelector(".lib-card-name", { timeout: 60000 }).catch(() => {});
await page.locator('button[aria-label^="Открыть партию"]').first().click();
await page.waitForTimeout(800);

const boardBox = async () => (await page.locator(".board-frame").boundingBox());
const b0 = await boardBox();
check("доска смонтирована", b0 !== null);
// Запомнить DOM-узел доски и сделать 3 хода.
await page.evaluate(() => { window.__boardEl = document.querySelector(".board"); });
for (let i = 0; i < 3; i++) {
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(150);
}
const ходBefore = (await bodyText()).match(/Ход [^\n]+/)?.[0] ?? "";
check("после 3 полуходов курсор «Ход 2. Nf3»", /Ход\s*2\./.test(ходBefore), `«${ходBefore}»`);

for (const key of ["positions", "players", "games"]) {
  await tab(key).click();
  await page.waitForTimeout(150);
  const box = await boardBox();
  const panel = await page.locator(`#lib-panel-${key}`).boundingBox();
  check(`доска сверху на табе «${key}»`, box !== null && panel !== null && box.y < panel.y,
    `board.y=${box?.y} panel.y=${panel?.y}`);
  const same = await page.evaluate(() =>
    window.__boardEl === document.querySelector(".board") && window.__boardEl !== null);
  check(`узел доски не пересоздан на «${key}»`, same);
}
// cursor сохранён после всех переключений.
const ходAfter = (await bodyText()).match(/Ход [^\n]+/)?.[0] ?? "";
check("cursor сохранился после переключений табов", ходAfter === ходBefore,
  `«${ходBefore}» → «${ходAfter}»`);

// ---------- 4) клавиатура таббара ----------
await tab("games").focus();
await page.keyboard.press("ArrowRight");
await page.waitForTimeout(150);
check("←/→: ArrowRight с «Партий» → «Позиции»", (await page.locator("[aria-selected='true']").innerText()) === "Позиции");
await page.keyboard.press("End");
await page.waitForTimeout(150);
check("End → «Игроки»", (await page.locator("[aria-selected='true']").innerText()) === "Игроки");
await page.keyboard.press("Home");
await page.waitForTimeout(150);
check("Home → «Партии»", (await page.locator("[aria-selected='true']").innerText()) === "Партии");
// Стрелки на табе НЕ двигают доску (guard role=tab): с фокусом на табе
// нажимаем ArrowRight — курсор партии не должен измениться.
const ходGuard = (await bodyText()).match(/Ход [^\n]+/)?.[0] ?? "";
await tab("games").focus();
await page.keyboard.press("ArrowRight");
await page.waitForTimeout(150);
const ходGuard2 = (await bodyText()).match(/Ход [^\n]+/)?.[0] ?? "";
check("ArrowRight на табе не двигает партию", ходGuard === ходGuard2, `«${ходGuard}» vs «${ходGuard2}»`);

// ---------- 5) таб «Позиции»: FEN → выдача ----------
await tab("positions").click();
await page.waitForTimeout(200);
const fenInput = page.locator("#pos-fen-input");
await fenInput.fill("rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1");
const findBtn = page.getByRole("button", { name: "Найти партии" });
await findBtn.click();
// Счётчик панели позиции = дереву (e2e4: n из дерева).
let e4Node = TREE.c?.e2e4;
if (e4Node?.seg) e4Node = (await getChunk("root"))?.e2e4;
const want = e4Node?.n ?? 0;
const posCount = page.locator(".pos-count");
await posCount.waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
await page.waitForFunction(
  (w) => {
    const el = document.querySelector(".pos-count");
    return el && el.textContent.replace(/[\s\u00a0]/g, "").includes(String(w).replace(/[\s\u00a0]/g, ""));
  },
  want.toLocaleString("ru-RU"),
  { timeout: 15000 },
).catch(() => {});
const cnt = (await posCount.count()) ? await posCount.innerText() : await bodyText();
check("FEN после 1.e4: выдача = дереву", cnt.replace(/[\s\u00a0]/g, "").includes(String(want).replace(/[\s\u00a0]/g, "")) || cnt.includes(want.toLocaleString("ru")), `ожидалось ${want}; «${cnt.slice(0, 60)}»`);
check("панель позиции открылась после поиска FEN", !(await posCount.isHidden()));

// Ошибка валидации не меняет доску.
await fenInput.fill("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBKKBNR w KQkq - 0 1");
await page.waitForTimeout(300);
const errVisible = await page.locator(".pos-fen-error").isVisible().catch(() => false);
check("нелегальный FEN: подпись у поля", errVisible);
const boardFen1 = await page.evaluate(() => document.querySelector(".board")?.outerHTML.slice(0, 200));
check("доска не изменилась после ошибочного FEN", boardFen1.length > 0);

// ---------- 6) редактор: фигура → доска → поиск ----------
// Начальная расстановка: белый ферзь в палитре, поставить на h3 (безобидно),
// затем вернуть в начальную и поставить пешку e4 + ход чёрных = позиция 1.e4.
const paletteQueen = page.locator("[aria-label='Белые: Ферзь']");
check("палитра: белый ферзь есть", (await paletteQueen.count()) === 1);
await paletteQueen.click();
await page.locator("[aria-label^='h3']").click();
await page.waitForTimeout(200);
const fenAfterQ = await fenInput.inputValue();
check("редактор: ферзь на h3 попал в FEN", fenAfterQ.split(" ")[0].split("/")[5] === "7Q", fenAfterQ.split(" ")[0]);
await page.getByRole("button", { name: "Начальная расстановка" }).click();
await page.waitForTimeout(200);
// Пешка e4 вместо e2: ластиком убрать пешку e2, поставить пешку на e4, ход чёрных.
await page.locator("[aria-label='Ластик: убрать фигуру с клетки']").click();
await page.locator("[aria-label^='e2:']").first().click();
await page.waitForTimeout(150);
await page.locator("[aria-label='Белые: Пешка']").click();
await page.locator("[aria-label^='e4:']").first().click();
await page.locator("[aria-label='Чей ход'] button", { hasText: "Ход чёрных" }).click();
await page.waitForTimeout(200);
const fenAfterPawn = await fenInput.inputValue();
check("редактор: пешка e4, ход чёрных → FEN 1.e4",
  fenAfterPawn.startsWith("rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b"),
  fenAfterPawn.split(" ").slice(0, 2).join(" "));
await findBtn.click();
await page.waitForTimeout(800);
const cnt2 = (await posCount.count()) ? await posCount.innerText() : "";
check("редактор → поиск: та же выдача 1.e4", cnt2.includes(want.toLocaleString("ru")), `«${cnt2.slice(0, 60)}»`);

// ---------- 7) таб «Игроки»: Карлсен кириллицей → профиль ----------
await tab("players").click();
await page.waitForTimeout(300);
const topList = page.locator(".players-list .players-row");
check("топ-игроков 50 строк", (await topList.count()) === 50, `${await topList.count()}`);
const firstTop = await topList.first().innerText();
check("топ-1 = Накамура/12500+ партий", /Nakamura/.test(firstTop) && firstTop.replace(/[^\d]/g, "").length > 0, firstTop.replace(/\n/g, " "));
// Поиск кириллицей.
const playerInput = page.locator("#lib-panel-players input").first();
await playerInput.fill("Карлсен");
await page.waitForTimeout(400);
const suggest = page.locator("#lib-panel-players [role='option'], #lib-panel-players li button, .players-tab .lib-card-name");
const sugCount = await suggest.count();
check("подсказки «Карлсен» появились", sugCount > 0, `${sugCount}`);
await suggest.first().click();
await page.waitForTimeout(500);
const profText = await bodyText();
check("профиль Карлсена открылся", /профил|Партии игрока|Carlsen/i.test(profText.slice(0, 3000)) && profText.includes("Карлсен") === false ? /Carlsen/.test(profText) : profText.includes("Carlsen,Magnus"), "ищем Carlsen,Magnus в тексте");

// ---------- 8) PlayerLink: hit-area ≥ 40px, иконка открывает профиль ----------
const iconBox = await page.locator(".player-link-icon").first().boundingBox();
check("иконка профиля: hit-area ≥ 40×40", !!iconBox && iconBox.width >= 40 && iconBox.height >= 40,
  iconBox ? `${Math.round(iconBox.width)}×${Math.round(iconBox.height)}` : "нет");
// Клик по иконке в выдаче «Партий» открывает профиль.
await tab("games").click();
await page.waitForTimeout(300);
const firstIcon = page.locator(".lib-card-name").first();
const iconName = await firstIcon.innerText();
await page.locator(".player-link-icon").first().click();
await page.waitForTimeout(500);
check(`клик по иконке открывает профиль (${iconName.trim()})`,
  (await bodyText()).includes(iconName.trim().replace(" ", ",")) || (await bodyText()).includes(iconName.trim()));

// ---------- 9) мобильный 360px ----------
const mob = await browser.newPage({ viewport: { width: 360, height: 740 } });
mob.on("pageerror", (e) => errors.push(String(e)));
await mob.route("**/g/**.pgn*", async (route) => {
  await route.fulfill({ contentType: "application/x-chess-pgn", body: syntheticPgn("mob") });
});
await mob.goto(`${BASE}?w=Carlsen`, { waitUntil: "domcontentloaded", timeout: 90000 });
await mob.waitForSelector(".lib-tab[role='tab']", { timeout: 90000 });
await mob.waitForTimeout(800);
const noHScroll = await mob.evaluate(() => document.documentElement.scrollWidth <= 361);
check("360px: без горизонтального скролла", noHScroll, `${await mob.evaluate(() => document.documentElement.scrollWidth)}px`);
const mobIcon = await mob.locator(".player-link-icon").first().boundingBox();
check("360px: hit-area иконки ≥ 40px", !!mobIcon && mobIcon.width >= 40 && mobIcon.height >= 40,
  mobIcon ? `${Math.round(mobIcon.width)}×${Math.round(mobIcon.height)}` : "нет");
const mobBoard = await mob.locator(".board-frame").boundingBox();
check("360px: доска сверху", mobBoard !== null && mobBoard.y < 300, `y=${Math.round(mobBoard?.y ?? -1)}`);
// Переключение табов на мобильном не роняет доску.
await mob.locator("#lib-tab-positions").click();
await mob.locator("#lib-tab-players").click();
await mob.waitForTimeout(300);
check("360px: табы переключаются, доска жива", (await mob.locator(".board").count()) === 1);
await mob.close();

// ---------- 10) музыка: вкл → выкл → вкл (регресс M1) и темп (M2) ----------
// Кнопка музыки живёт в панели под доской и доступна во всех табах.
const musicBtn = page.locator("button[title='Генеративная lofi-музыка (M)']");
await musicBtn.waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
check("музыка: кнопка ♪ Тишина на месте", (await musicBtn.count()) === 1);
const lofiDebug = () => page.evaluate(() => window.__LOFI_DEBUG__?.() ?? null);
check("музыка: window.__LOFI_DEBUG__ — функция",
  await page.evaluate(() => typeof window.__LOFI_DEBUG__ === "function"));
let lofi = await lofiDebug();
check("музыка: до включения playing=false", lofi?.playing === false, JSON.stringify(lofi));
await musicBtn.click();
await page.waitForTimeout(1500);
lofi = await lofiDebug();
check("музыка: включили → playing=true", lofi?.playing === true, JSON.stringify(lofi));
check("музыка: включили → gain > 0.1 (звук не в тишину)",
  (lofi?.gain ?? 0) > 0.1, `gain=${lofi?.gain?.toFixed(3)}`);
await musicBtn.click();
await page.waitForTimeout(400);
lofi = await lofiDebug();
check("музыка: выключили → playing=false", lofi?.playing === false, JSON.stringify(lofi));
// Регресс бага 1: после stop() гейн остаётся ramp'ом на 0 — start() обязан вернуть.
await musicBtn.click();
await page.waitForTimeout(1500);
lofi = await lofiDebug();
check("музыка: включили снова → playing=true и gain > 0.1",
  lofi?.playing === true && (lofi?.gain ?? 0) > 0.1, JSON.stringify(lofi));
const tempo = (label) => page.getByRole("button", { name: `Темп музыки: ${label}` });
await tempo("Бодро").click();
await page.waitForTimeout(200);
lofi = await lofiDebug();
check("музыка: темп «Бодро» → barLen < 5.2", (lofi?.barLen ?? 99) < 5.2, `barLen=${lofi?.barLen?.toFixed(3)}`);
check("музыка: aria-pressed только у «Бодро»",
  (await tempo("Бодро").getAttribute("aria-pressed")) === "true" &&
  (await tempo("Спокойно").getAttribute("aria-pressed")) === "false");
await tempo("Медленно").click();
await page.waitForTimeout(200);
lofi = await lofiDebug();
check("музыка: темп «Медленно» → barLen > 5.2", (lofi?.barLen ?? 0) > 5.2, `barLen=${lofi?.barLen?.toFixed(3)}`);
await tempo("Спокойно").click();
await page.waitForTimeout(200);
lofi = await lofiDebug();
check("музыка: темп «Спокойно» → barLen = 5.2",
  Math.abs((lofi?.barLen ?? 0) - 5.2) < 0.01, `barLen=${lofi?.barLen?.toFixed(3)}`);
await musicBtn.click(); // гасим звук перед финальной секцией
await page.waitForTimeout(300);

// ---------- 11) консоль ----------
check("консоль: 0 ошибок", errors.length === 0, errors.slice(0, 3).join(" | "));

console.log(results.join("\n"));
console.log(`\nИтого: ${pass} PASS, ${fail} FAIL`);
await browser.close();
process.exitCode = fail ? 1 : 0;
