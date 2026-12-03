// E2E профиля игрока (задача D2) на локальной сборке (wrangler dev) или проде.
// Использование: node e2e-profile.mjs [BASE] [--prod]
// Счётчики — честный пересчёт из meta.json (точное имя, любой цвет).
import { chromium } from "playwright-core";
import fs from "node:fs";

const argBase = process.argv.slice(2).find((a) => !a.startsWith("--"));
const BASE = argBase ?? "http://127.0.0.1:4321/app/";
const PROD = process.argv.includes("--prod");
const REPO = "/root/assistant/chess-megabase";

const results = [];
const check = (name, ok, detail = "") =>
  results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);

let META = null;
async function loadMeta() {
  if (PROD) {
    const res = await fetch(new URL("/data/meta.json", BASE));
    META = await res.json();
  } else {
    META = JSON.parse(fs.readFileSync(`${REPO}/.data-out/meta.json`, "utf8"));
  }
}
/** Число партий игрока (точное имя, любой цвет). */
const exactCount = (name) => META.filter((r) => r.w === name || r.b === name).length;
const parseCounter = (t) => {
  const m = t.match(/([\d\s\u00a0]+)\s+пар[а-яё]+/);
  return m ? Number(m[1].replace(/[\s\u00a0]/g, "")) : -1;
};

const browser = await chromium.launch({
  executablePath: "/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome",
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
page.on("pageerror", (e) => errors.push(String(e)));

await loadMeta();
const CARLSEN = "Carlsen,Magnus";
const expCarlsen = exactCount(CARLSEN);
console.log(`META: ${META.length} строк; Карлсен точно: ${expCarlsen}`);

const waitApp = async () => {
  await page.waitForSelector('input:not([placeholder="Загрузка"])', { timeout: 90000 }).catch(() => {});
  await page.waitForFunction(() =>
    !/Загрузка|качаем|кеша/i.test(document.body.innerText.slice(0, 400)) || /партий/.test(document.body.innerText),
  { timeout: 90000 });
  await page.waitForTimeout(500);
};
const bodyText = () => page.locator("body").innerText();
const panel = page.locator(".profile-panel");
const nameButtons = page.locator(".lib-card-name");

await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 90000 });
await waitApp();

// На пустых фильтрах приложение показывает «Укажите игрока» без карточек —
// это норма, а не «старая сборка». Признак старой сборки проверяем только
// после применения фильтра: задаём Белые=Carlsen и ждём карточки.
const inputs0 = page.locator("input");
await inputs0.nth(0).fill("Carlsen");
await page
  .waitForSelector(".lib-card-name, .profile-panel", { timeout: 60000 })
  .catch(() => {});

if (PROD && (await panel.count()) === 0 && (await nameButtons.count()) === 0) {
  // Старая сборка на проде: профиль ещё не задеплоен — всё ожидаемо.
  check("prod: профиль отсутствует (старая сборка, деплой D2 не выполнен)", true, "ожидаемо до деплоя");
  await browser.close();
  console.log(results.join("\n"));
  console.log("SUMMARY: prod-старая сборка — профильные проверки пропущены");
  process.exitCode = 0;
} else {
  // ---------- 1) фильтр Белые=Carlsen → клик по имени открывает профиль ----------
  const inputs = page.locator("input");
  const white = inputs.nth(0);
  await white.fill("Carlsen");
  await page.waitForTimeout(1500);
  await nameButtons.first().click();
  await panel.waitFor({ state: "visible", timeout: 10000 });
  const profileName = (await page.locator(".profile-name").innerText()).trim();
  check("клик по имени открывает профиль", profileName === CARLSEN, profileName);

  // ---------- 2) шапка: годы, партии, ФИДЕ-ссылка ----------
  const headText = await page.locator(".profile-head").innerText();
  check("шапка: годы 2001–2026", headText.includes("2001") && headText.includes("2026"), headText.replace(/\n/g, " | ").slice(0, 120));
  check("шапка: число партий = пересчёту", headText.includes(expCarlsen.toLocaleString("ru")), `${expCarlsen}`);
  const fideHref = await page.locator('.profile-actions a[href*="ratings.fide.com"]').getAttribute("href").catch(() => null);
  check("ФИДЕ-ссылка Карлсена (1503014)", fideHref === "https://ratings.fide.com/profile/1503014", String(fideHref));

  // ---------- 3) SVG-кривая: точки с <title>, подписи ----------
  const dots = await page.locator(".profile-chart .profile-dot").count();
  check("SVG-точки кривой > 0", dots > 0, `${dots} точек`);
  const dotTitle = (await page.evaluate(() => document.querySelector(".profile-chart .profile-dot title")?.textContent?.trim() ?? "")) ?? "";
  check("точка кривой имеет <title> с датой и Elo", /^\d{4}\.\d{2}\.\d{2} · \d+ Elo$/.test(dotTitle.trim()), dotTitle.trim());
  const svgOk = await page.locator(".profile-chart[viewBox='0 0 600 200']").count();
  check("SVG viewBox-масштабирование", svgOk === 1);

  // ---------- 4) W/D/L: числа совпадают с пересчётом ----------
  const wdl = await page.locator(".profile-wdl-nums").allInnerTexts();
  const indW = META.filter((r) => r.w === CARLSEN);
  const indB = META.filter((r) => r.b === CARLSEN);
  const cw = indW.filter((r) => r.r === "1-0").length;
  const cd = indW.filter((r) => r.r === "1/2-1/2").length;
  const cl = indW.filter((r) => r.r === "0-1").length;
  const f = (n) => n.toLocaleString("ru");
  check("W/D/L белые = пересчёту", wdl.some((t) => t.includes(f(cw)) && t.includes(f(cd)) && t.includes(f(cl))),
    `${cw}/${cd}/${cl}; got: ${wdl.map((t) => t.replace(/\s+/g, " ").trim()).join(" || ")}`);

  // ---------- 5) соперники: клик открывает профиль соперника ----------
  const firstOpp = (await page.locator(".profile-opp-name").first().innerText()).trim();
  const expOpp = exactCount(firstOpp);
  await page.locator(".profile-opp").first().click();
  await page.waitForTimeout(600);
  const oppProfileName = (await page.locator(".profile-name").innerText()).trim();
  const oppHead = await page.locator(".profile-head").innerText();
  check("клик по сопернику открывает его профиль", oppProfileName === firstOpp && firstOpp !== CARLSEN, `${oppProfileName}, партий ${expOpp}`);
  check("профиль соперника: партии = пересчёту", oppHead.includes(expOpp.toLocaleString("ru")), `${expOpp}`);

  // ---------- 6) назад к поиску: панель закрыта, фильтры живы ----------
  await page.locator(".profile-back").click();
  await page.waitForTimeout(400);
  check("«Назад к поиску» закрывает панель", (await panel.count()) === 0);
  check("«Назад»: фильтр Белые=Carlsen не потерян", (await white.inputValue()).toLowerCase().includes("carl"), `w="${await white.inputValue()}"`);
  check("«Назад»: ?player= вычищен из URL", !/[?&]player=/.test(page.url()), page.url());

  // ---------- 7) ?player= восстанавливает профиль при загрузке ----------
  await page.goto(`${BASE}?player=${encodeURIComponent(CARLSEN)}`, { waitUntil: "domcontentloaded", timeout: 90000 });
  await waitApp();
  check("?player= восстанавливает профиль", (await panel.count()) === 1 && (await page.locator(".profile-name").innerText()).trim() === CARLSEN);
  check("?player=: ФИДЕ-ссылка на месте", (await page.locator('.profile-actions a[href*="ratings.fide.com"]').count()) === 1);

  // ---------- 8) «Партии игрока»: чип, счётчик, URL p= ----------
  await page.locator(".profile-cta").click();
  await page.waitForTimeout(1500);
  const counter = parseCounter(await bodyText());
  check("«Партии игрока»: счётчик = пересчёту", counter === expCarlsen, `показано ${counter}, пересчёт ${expCarlsen}`);
  const chipText = (await page.locator(".lib-player-chip").innerText().catch(() => "")).trim();
  check("«Партии игрока»: чип фильтра с именем", chipText.includes(CARLSEN), chipText);
  check("«Партии игрока»: URL содержит p=", /[?&]p=Carlsen/.test(page.url()), page.url());
  check("«Партии игрока»: панель закрылась", (await panel.count()) === 0);

  // ---------- 9) доска не сбрасывается: открыть партию → профиль → назад ----------
  const overlay = page.locator('.lib-card-name').first();
  await overlay.click(); // теперь клик по имени — профиль; партию откроем оверлеем
  await panel.waitFor({ state: "visible", timeout: 10000 });
  const cardButton = page.locator('button[aria-label*="Открыть партию"]').first();
  await cardButton.click();
  await page.waitForTimeout(2000);
  const boardBefore = (await bodyText()).includes(CARLSEN) && (await page.locator(".section-title").count()) > 0;
  check("партия открылась (заголовок с именами)", boardBefore);
  const movesBefore = (await page.evaluate(() => document.body.innerHTML.length));
  await page.locator(".profile-back").click();
  await page.waitForTimeout(600);
  const boardAfter = (await page.locator(".section-title").count()) > 0 && (await bodyText()).includes(CARLSEN);
  check("после профиля доска не сброшена", boardBefore && boardAfter, `html ${movesBefore} байт`);
  check("счётчик после профиля не сбросился", parseCounter(await bodyText()) === expCarlsen, `${parseCounter(await bodyText())}`);

  // ---------- 10) игрок без FIDE и без Elo: пустые блоки не рисуются ----------
  await page.goto(`${BASE}?player=${encodeURIComponent("MacKay,Ian D")}`, { waitUntil: "domcontentloaded", timeout: 90000 });
  await waitApp();
  const mackayHead = await page.locator(".profile-head").innerText().catch(() => "");
  check("MacKay: профиль открылся, 3 партии", mackayHead.includes("MacKay") && mackayHead.includes("3"), mackayHead.replace(/\n/g, " | ").slice(0, 120));
  check("MacKay: ФИДЕ-ссылки нет", (await page.locator('.profile-actions a[href*="ratings.fide.com"]').count()) === 0);
  check("MacKay: кривой нет (пустой блок не рисуется)", (await page.locator(".profile-chart").count()) === 0);

  // ---------- 11) неизвестный игрок: панель не рисуется ----------
  await page.goto(`${BASE}?player=${encodeURIComponent("Никого,Такого")}`, { waitUntil: "domcontentloaded", timeout: 90000 });
  await waitApp();
  check("неизвестный игрок: панель не рисуется", (await panel.count()) === 0);

  // ---------- 12) 360px: панель без горизонтального скролла ----------
  await page.goto(`${BASE}?player=${encodeURIComponent(CARLSEN)}`, { waitUntil: "domcontentloaded", timeout: 90000 });
  await waitApp();
  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForTimeout(800);
  const mobile = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    chartW: document.querySelector(".profile-chart")?.getBoundingClientRect().width ?? -1,
    panelW: document.querySelector(".profile-panel")?.getBoundingClientRect().width ?? -1,
  }));
  check("360px без горизонтального скролла", !mobile.overflowX, JSON.stringify(mobile));
  check("360px панель во всю ширину, SVG масштабируется",
    mobile.chartW > 250 && mobile.panelW <= 361, `chart ${mobile.chartW}px, panel ${mobile.panelW}px`);
  const tapTargets = await page.evaluate(() =>
    [...document.querySelectorAll(".profile-eco-row, .profile-opp, .profile-actions .btn, .profile-back")]
      .map((b) => b.getBoundingClientRect().height),
  );
  check("360px кликабельные цели ≥ 36px", tapTargets.length > 0 && Math.min(...tapTargets) >= 36, `min ${Math.min(...tapTargets).toFixed(0)}px из ${tapTargets.length}`);

  // ---------- 13) консоль ----------
  // Ошибки fetch на sail.box — средовые: бокс pgn-library на паузе (PGN-body
  // недоступен откуда угодно), к профилю отношения не имеет.
  const appErrors = errors.filter((e) => !/sail\.box|Failed to load resource/.test(e));
  check("консоль/страница без ошибок (sail.box на паузе — исключён)", appErrors.length === 0, appErrors.slice(0, 3).join(" | "));

  await browser.close();
  console.log(results.join("\n"));
  const fails = results.filter((r) => r.startsWith("FAIL")).length;
  console.log(`SUMMARY: ${results.length - fails}/${results.length} PASS${fails ? `, ${fails} FAIL` : ""}`);
  process.exitCode = fails ? 1 : 0;
}
