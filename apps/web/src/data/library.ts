/**
 * Данные мегабазы: индекс метаданных (статика воркера) + тела партий
 * с Sailbox-библиотеки, которая спит и просыпается по запросу.
 *
 * Индекс — один компактный JSON (~15 МБ, ~1.9 МБ в gzip от Cloudflare).
 * Кешируем в IndexedDB по ETag: повторные визиты отрабатывают офлайн-быстро.
 */

/** Внешний адрес Sailbox-библиотеки (HTTP-ингресс, wake-on-demand). */
export const BOX_URL = "https://sb-15ca5b18-9463-491a-81ae-07f260ec300e-80.sail.box";

/** Лёгкий заслон от сканеров: проверяется сервером библиотеки. */
export const DB_API_KEY = "6b194801a048de958bad42b9d041fb4c";

/** Контроль времени партии. `unknown` — не классифицировали (смешанные события). */
export type TcCategory = "classical" | "rapid" | "blitz" | "bullet" | "unknown";

/** Выбранный сегмент фильтра tc: пустая строка — «Все». */
export type TcFilter = "" | Exclude<TcCategory, "unknown">;

/** Выбранный сегмент фильтра результата: пустая строка — «Все». */
export type ResultFilter = "" | "1-0" | "0-1" | "draw";

/** Одна запись индекса (компактные ключи — ради ~15 МБ на 115k партий). */
export interface MetaRow {
  /** id партии, например carlsen-00915 */
  i: string;
  /** белые */
  w: string;
  /** чёрные */
  b: string;
  /** результат: 1-0 | 0-1 | 1/2-1/2 | * */
  r: string;
  /** дата AAAA.ММ.ДД (возможны ?) */
  d: string;
  /** турнир */
  e: string;
  /** код дебюта ECO */
  eco: string;
  /** число полуходов (оценка по movetext) */
  p: number;
  /**
   * контроль времени. Может отсутствовать: в кеше браузера и в meta.json
   * прошлых сборок поля нет — такая строка считается `unknown` и попадает
   * только в сегмент «Все».
   */
  tc?: TcCategory;
  /** Elo белых в этой партии (0 или нет поля — данных нет). */
  we?: number;
  /** Elo чёрных в этой партии (0 или нет поля — данных нет). */
  be?: number;
}

const DB_NAME = "chess-megabase";
const STORE = "meta";
const ETAG_KEY = "etag";
const DATA_KEY = "data";

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key: string): Promise<unknown | undefined> {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(key: string, value: unknown): Promise<void> {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** Загружает индекс: сначала IndexedDB (если ETag совпал), потом сеть. */
export async function loadMeta(onProgress?: (note: string) => void): Promise<MetaRow[]> {
  onProgress?.("Открываем локальный кеш…");
  try {
    const head = await fetch("/data/meta.json", { method: "HEAD" });
    const etag = head.headers.get("etag") ?? "";
    const cached = (await idbGet(ETAG_KEY)) as string | undefined;
    if (etag && cached === etag) {
      const data = (await idbGet(DATA_KEY)) as MetaRow[] | undefined;
      if (data) {
        onProgress?.(`Индекс из кеша: ${data.length.toLocaleString("ru")} партий`);
        return data;
      }
    }
  } catch {
    /* кеш не критичен */
  }

  onProgress?.("Качаем индекс (один раз, ~2 МБ)…");
  const res = await fetch("/data/meta.json");
  if (!res.ok) throw new Error(`meta.json: HTTP ${res.status}`);
  const rows = (await res.json()) as MetaRow[];
  try {
    const etag = res.headers.get("etag") ?? "";
    if (etag) {
      await idbPut(ETAG_KEY, etag);
      await idbPut(DATA_KEY, rows);
    }
  } catch {
    /* нет IndexedDB — просто работаем без кеша */
  }
  onProgress?.(`${rows.length.toLocaleString("ru")} партий в индексе`);
  return rows;
}

/** Тело партии с Sailbox. Бокс может спать — ретраим до пробуждения. */
export async function fetchGameBody(
  id: string,
  onStatus?: (note: string) => void,
): Promise<string> {
  const url = `${BOX_URL}/g/${encodeURIComponent(id)}.pgn`;
  const attempts = 20;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, { headers: { "x-db-key": DB_API_KEY } });
      if (res.ok) return await res.text();
      onStatus?.(attempt === 1 ? "Библиотека спит — будим…" : `Пробуждаем… попытка ${attempt}`);
    } catch {
      onStatus?.(attempt === 1 ? "Библиотека спит — будим…" : `Пробуждаем… попытка ${attempt}`);
    }
    await new Promise((r) => setTimeout(r, Math.min(1000 + attempt * 500, 3000)));
  }
  throw new Error("Библиотека не отвечает — попробуйте ещё раз позже");
}

/**
 * Транслитерация кириллицы в латиницу (только строчные + ё: до транслита
 * строка всегда приводится к нижнему регистру).
 */
const CYR: Record<string, string> = {
  а: "a",
  б: "b",
  в: "v",
  г: "g",
  д: "d",
  е: "e",
  ё: "e",
  ж: "zh",
  з: "z",
  и: "i",
  й: "y",
  к: "k",
  л: "l",
  м: "m",
  н: "n",
  о: "o",
  п: "p",
  р: "r",
  с: "s",
  т: "t",
  у: "u",
  ф: "f",
  х: "kh",
  ц: "ts",
  ч: "ch",
  ш: "sh",
  щ: "shch",
  ъ: "",
  ы: "y",
  ь: "",
  э: "e",
  ю: "yu",
  я: "ya",
};

/**
 * Фонетическая редукция латиницы: однопроходная свёртка диграфов и одиночных
 * букв так, чтобы транслит кириллицы и оригинальная латиница давали одну форму.
 * «Карлсен» → karlsen = reduce("Carlsen").
 */
function reduceLatin(src: string): string {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    switch (src[i]) {
      case "s":
        if (src.startsWith("shch", i)) { out += "s"; i += 4; }
        else if (src.startsWith("sch", i)) { out += "s"; i += 3; }
        else if (src.startsWith("sh", i)) { out += "s"; i += 2; }
        else { out += "s"; i++; }
        break;
      case "z":
        if (src.startsWith("zh", i)) { out += "z"; i += 2; } else { out += "z"; i++; }
        break;
      case "k":
        if (src.startsWith("kh", i)) { out += "k"; i += 2; } else { out += "k"; i++; }
        break;
      case "t":
        if (src.startsWith("ts", i) || src.startsWith("tz", i)) { out += "k"; i += 2; } else { out += "t"; i++; }
        break;
      case "c":
        if (src.startsWith("ch", i) || src.startsWith("ck", i)) { out += "k"; i += 2; } else { out += "k"; i++; }
        break;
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

/** Кеш редуцированных hay-строк: привязан к identity массива rows. */
let reducedCache: { rows: MetaRow[]; hays: string[] } | null = null;

/** Редуцированные hay-строки индекса: строятся лениво, один раз на массив rows. */
function reducedHays(rows: MetaRow[]): string[] {
  if (reducedCache && reducedCache.rows === rows) return reducedCache.hays;
  const hays = rows.map((r) => reduceLatin(`${r.w} ${r.b} ${r.e}`.toLowerCase()));
  reducedCache = { rows, hays };
  return hays;
}

/**
 * Редуцированный скан: термы из уже редуцированного запроса, поиск по
 * редуцированным hay-строкам, скоринг/сортировка/limit как в латинском пути.
 * Используется кириллической ветвью и фолбэком при 0 результатов.
 */
function scanReduced(rows: MetaRow[], hays: string[], nq: string, limit: number): MetaRow[] {
  // Ъ/Ь транслитерируются в пустые строки — пустых термов быть не должно,
  // иначе запрос из одних «ъ» матчил бы весь индекс.
  const nterms = nq.split(/\s+/).filter(Boolean);
  if (!nterms.length) return [];
  const found: { row: MetaRow; score: number }[] = [];
  for (let n = 0; n < rows.length; n++) {
    const row = rows[n]!;
    const hay = hays[n]!;
    let score = 0;
    let ok = true;
    for (const t of nterms) {
      const idx = hay.indexOf(t);
      if (idx < 0) { ok = false; break; }
      // Скоринг тот же, что в латинском пути: начало имени весомее.
      score += idx === 0 || hay[idx - 1] === " " || hay[idx - 1] === "," ? 2 : 1;
    }
    if (ok) found.push({ row, score });
  }
  found.sort((a, b) => b.row.d.localeCompare(a.row.d) || b.score - a.score);
  return found.slice(0, limit).map((h) => h.row);
}

/** Подстрочный поиск без учёта регистра по игрокам и турниру. */
export function searchGames(rows: MetaRow[], query: string, limit = 100): MetaRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];

  // Кириллический запрос: транслит запроса + редукция обеих сторон,
  // иначе в латинском индексе («Carlsen») ничего не находится.
  if (/[а-яё]/.test(q)) {
    const nq = reduceLatin(q.replace(/[а-яё]/g, (ch) => CYR[ch] ?? ch));
    return scanReduced(rows, reducedHays(rows), nq, limit);
  }

  const terms = q.split(/\s+/);
  const hits: { row: MetaRow; score: number }[] = [];
  for (const row of rows) {
    const hay = `${row.w} ${row.b} ${row.e}`.toLowerCase();
    let score = 0;
    let ok = true;
    for (const t of terms) {
      const idx = hay.indexOf(t);
      if (idx < 0) { ok = false; break; }
      // Имя начинается с запроса — весомее.
      score += idx === 0 || hay[idx - 1] === " " || hay[idx - 1] === "," ? 2 : 1;
    }
    if (ok) hits.push({ row, score });
  }
  hits.sort((a, b) => b.row.d.localeCompare(a.row.d) || b.score - a.score);
  // Фолбэк: обычный поиск ничего не дал — пробуем редуцированный проход
  // (транслит не нужен, кириллица ушла в свою ветку выше). Запросы с >0 хитов
  // поведение не меняют: фолбэк запускается только при пустом результате.
  if (hits.length === 0) return scanReduced(rows, reducedHays(rows), reduceLatin(q), limit);
  return hits.slice(0, limit).map((h) => h.row);
}

export function formatMeta(row: MetaRow): string {
  const date = row.d === "????.??.??" ? "" : row.d.slice(0, 4);
  return [row.e, date, row.eco].filter(Boolean).join(" · ");
}

/* -------- Фильтрация по игрокам: индекс, подсказки, выборка -------- */

/** Подсказка игрока: оригинальное написание + число партий за каждый цвет. */
export interface PlayerSuggestion {
  name: string;
  white: number;
  black: number;
}

/** Фильтры выборки партий: белые / чёрные / игрок (любой цвет) / текст / tc / результат. */
export interface GameFilters {
  white?: string;
  black?: string;
  /** имя игрока без привязки к цвету: матчит и w, и b (подстрока). */
  player?: string;
  query?: string;
  /** контроль времени; пусто — все (включая unknown). */
  tc?: TcFilter;
  /** результат; пусто — все (включая незавершённые `*`). */
  result?: ResultFilter;
}

const CYR_RE = /[а-яё]/;

/**
 * Нормализация имени для сравнения: нижний регистр → транслит кириллицы →
 * двойная фонетическая редукция. Двойная и симметричная с обеих сторон
 * сравнения, поэтому «carlsen», «Carlsen» и «Карлсен» сходятся в «karlsen».
 */
function normalizeName(src: string): string {
  const lower = src.toLowerCase();
  const latin = CYR_RE.test(lower) ? lower.replace(/[а-яё]/g, (ch) => CYR[ch] ?? ch) : lower;
  return reduceLatin(reduceLatin(latin));
}

/** Кеш индекса игроков: привязан к identity массива rows (как reducedCache). */
let playerCache: {
  rows: MetaRow[];
  index: Map<string, { white: number; black: number }>;
} | null = null;

/**
 * Индекс уникальных имён игроков → число партий за белых / за чёрных.
 * Однопроходный, строится лениво, кешируется на массив rows.
 */
export function playerIndex(rows: MetaRow[]): Map<string, { white: number; black: number }> {
  if (playerCache && playerCache.rows === rows) return playerCache.index;
  const index = new Map<string, { white: number; black: number }>();
  for (const row of rows) {
    const w = index.get(row.w);
    if (w) w.white++;
    else index.set(row.w, { white: 1, black: 0 });
    const b = index.get(row.b);
    if (b) b.black++;
    else index.set(row.b, { white: 0, black: 1 });
  }
  playerCache = { rows, index };
  return index;
}

/**
 * Подсказки игроков по вводу: совпадения по имени в любой роли (белые/чёрные),
 * без учёта регистра, кириллица через ту же редукцию, что в searchGames.
 * Сортировка: префикс (2) > подстрока (1), затем по суммарному числу партий,
 * затем по имени. Возвращает оригинальное написание.
 */
export function suggestPlayers(rows: MetaRow[], typed: string, limit = 8): PlayerSuggestion[] {
  const query = normalizeName(typed.trim());
  if (!query) return [];
  const index = playerIndex(rows);
  const found: (PlayerSuggestion & { match: number })[] = [];
  for (const [name, counts] of index) {
    const norm = normalizeName(name);
    const match = norm.startsWith(query) ? 2 : norm.includes(query) ? 1 : 0;
    if (!match) continue;
    found.push({ name, white: counts.white, black: counts.black, match });
  }
  found.sort(
    (a, b) =>
      b.match - a.match ||
      b.white + b.black - (a.white + a.black) ||
      a.name.localeCompare(b.name),
  );
  return found.slice(0, limit).map(({ name, white, black }) => ({ name, white, black }));
}

/** Строка топа игроков: каноническое имя и число партий за каждый цвет. */
export interface TopPlayer {
  name: string;
  /** всего партий (белые + чёрные) */
  games: number;
  white: number;
  black: number;
}

/** Кеш топа: отсортированный список целиком, привязан к identity rows (как playerCache). */
let topCache: {
  rows: MetaRow[];
  sorted: TopPlayer[];
} | null = null;

/**
 * Топ игроков базы по числу партий (белые + чёрные). Считается по готовому
 * playerIndex, сортировка: партии desc, затем имя asc. Полный отсортированный
 * список кешируется на массив rows; каждый вызов отдаёт только срез limit.
 */
export function topPlayers(rows: MetaRow[], limit = 50): TopPlayer[] {
  if (!topCache || topCache.rows !== rows) {
    const sorted: TopPlayer[] = [];
    for (const [name, counts] of playerIndex(rows)) {
      sorted.push({
        name,
        games: counts.white + counts.black,
        white: counts.white,
        black: counts.black,
      });
    }
    sorted.sort((a, b) => b.games - a.games || a.name.localeCompare(b.name));
    topCache = { rows, sorted };
  }
  return topCache.sorted.slice(0, Math.max(0, limit));
}

/**
 * Выборка партий по структурным фильтрам. white матчит ТОЛЬКО row.w, black —
 * ТОЛЬКО row.b (подстрока, нормированное сравнение как в suggestPlayers);
 * player — «любой цвет»: матчит w ИЛИ b (та же нормировка); query — свободный
 * текст по «белые + чёрные + турнир» (кириллица через редукцию, латиница —
 * обычный substring); tc и result — точные сегменты, AND с остальными. Строки
 * без tc считаются `unknown` (только «Все»). Пустые фильтры → пусто (не весь
 * индекс). Сортировка по дате desc, total — без учёта offset/limit (честный
 * счётчик).
 */
export function filterGames(
  rows: MetaRow[],
  filters: GameFilters,
  limit = 60,
  offset = 0,
): { total: number; slice: MetaRow[] } {
  const white = (filters.white ?? "").trim();
  const black = (filters.black ?? "").trim();
  const player = (filters.player ?? "").trim();
  const query = (filters.query ?? "").trim();
  const tc = filters.tc ?? "";
  const result = filters.result ?? "";
  if (!white && !black && !player && !query && !tc && !result) return { total: 0, slice: [] };

  // `draw` — это результат ничьей в нотации PGN; «*» (недоигранные) в сегменты
  // 1–0/0–1/½–½ не попадают, только в «Все».
  const wantResult = result === "draw" ? "1/2-1/2" : result;

  const nw = white ? normalizeName(white) : "";
  const nb = black ? normalizeName(black) : "";
  const np = player ? normalizeName(player) : "";

  const q = query.toLowerCase();
  const cyrQuery = q ? CYR_RE.test(q) : false;
  const qterms = q ? q.split(/\s+/).filter(Boolean) : [];
  // В кириллическом режиме термы тоже редуцируются — hay берём из общего кеша.
  const nqterms = cyrQuery
    ? qterms
        .map((t) => reduceLatin(t.replace(/[а-яё]/g, (ch) => CYR[ch] ?? ch)))
        .filter(Boolean)
    : [];
  // Запрос из одних «ъ/ь» вырождается в пустые термы — как в searchGames, 0.
  if (cyrQuery && qterms.length > 0 && nqterms.length === 0) return { total: 0, slice: [] };
  const hays = cyrQuery ? reducedHays(rows) : null;

  const matched: MetaRow[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (nw && !normalizeName(row.w).includes(nw)) continue;
    if (nb && !normalizeName(row.b).includes(nb)) continue;
    if (np && !normalizeName(row.w).includes(np) && !normalizeName(row.b).includes(np)) continue;
    if (tc && (row.tc ?? "unknown") !== tc) continue;
    if (wantResult && row.r !== wantResult) continue;
    if (qterms.length) {
      let ok = true;
      if (hays) {
        const hay = hays[i]!;
        for (const t of nqterms) {
          if (!hay.includes(t)) { ok = false; break; }
        }
      } else {
        const hay = `${row.w} ${row.b} ${row.e}`.toLowerCase();
        for (const t of qterms) {
          if (!hay.includes(t)) { ok = false; break; }
        }
      }
      if (!ok) continue;
    }
    matched.push(row);
  }

  matched.sort((a, b) => b.d.localeCompare(a.d));
  return { total: matched.length, slice: matched.slice(offset, offset + limit) };
}
