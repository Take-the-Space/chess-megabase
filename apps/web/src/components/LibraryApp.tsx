/**
 * Библиотека партий: фильтрация по игрокам (белые/чёрные) + свободный текст
 * по локальному индексу и просмотрщик на доске lichess. Тело партии
 * подгружается со спящего Sailbox.
 */

import {
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from "solid-js";

import { isNormal, makeSquare, type Color, type Position } from "chessops";
import { Chess } from "chessops/chess";
import { makeFen, parseFen } from "chessops/fen";
import { parsePgn, startingPosition } from "chessops/pgn";
import { parseSan } from "chessops/san";
import { makeUci } from "chessops/util";

import { ChessBoard } from "@chess-starter/chess";
import type { Key } from "@chess-starter/chess";

import { fetchGameBody, filterGames, formatMeta, loadMeta } from "../data/library.ts";
import type { GameFilters, MetaRow, ResultFilter, TcFilter } from "../data/library.ts";
import { TREE_PLY_LIMIT, findFenPath, findPosition, validateFen } from "../data/tree.ts";
import type { TreeNode } from "../data/tree.ts";
import { FilterBar, type FilterField } from "./FilterBar.tsx";
import { PlayerLink } from "./PlayerLink.tsx";
import { PositionEditor } from "./PositionEditor.tsx";
import { PlayerProfile } from "./PlayerProfile.tsx";
import { PlayersTab } from "./PlayersTab.tsx";
import { LofiEngine, type LofiDebug } from "../lib/lofi.ts";

declare global {
  interface Window {
    /** Read-only снимок lofi-движка (SPEC M1): диагностика в проде и E2E. */
    __LOFI_DEBUG__?: () => LofiDebug;
  }
}

interface Frame {
  fen: string;
  turn: Color;
  check: boolean;
  san: string;
  /** ход, которым пришли в позицию, в uci (пусто у стартовой) */
  uci: string;
  lastMove: [Key, Key] | undefined;
}

function startFrame(position: Position): Frame {
  return {
    fen: makeFen(position.toSetup()),
    turn: position.turn,
    check: position.isCheck(),
    san: "",
    uci: "",
    lastMove: undefined,
  };
}

/** Начальная позиция — эталон для проверки «партия со стандартного старта». */
const STANDARD_FEN = makeFen(Chess.default().toSetup());

/**
 * Разбор партии в кадры позиций + признак стандартного старта. Кадр хранит
 * uci хода: из последовательности кадров собирается uci-путь для дерева
 * позиций (D3), без второго прохода по movetext.
 */
function parseGame(pgn: string): { frames: Frame[]; standard: boolean } {
  const game = parsePgn(pgn)[0];
  if (!game) return { frames: [startFrame(Chess.default())], standard: true };
  const start = startingPosition(game.headers);
  const startPosition: Position = start.isOk ? start.value : Chess.default();
  const standard = makeFen(startPosition.toSetup()) === STANDARD_FEN;
  let position: Position = startPosition;
  const frames = [startFrame(position)];
  for (const node of game.moves.mainline()) {
    const move = parseSan(position, node.san ?? "");
    if (!move) break;
    position = position.clone();
    position.play(move);
    frames.push({
      fen: makeFen(position.toSetup()),
      turn: position.turn,
      check: position.isCheck(),
      san: node.san ?? "",
      uci: makeUci(move),
      lastMove: isNormal(move) ? [makeSquare(move.from), makeSquare(move.to)] : undefined,
    });
  }
  return { frames, standard };
}

function moveLabel(ply: number): string {
  const number = Math.floor(ply / 2) + 1;
  return ply % 2 === 0 ? `${number}.` : `${number}...`;
}

const SPEEDS: { label: string; ms: number }[] = [
  { label: "Медленно", ms: 3200 },
  { label: "Спокойно", ms: 1800 },
  { label: "Бодро", ms: 900 },
];

/** Темп генеративной музыки (не путать со скоростью автоплея партии). */
const MUSIC_RATES: { label: string; rate: number }[] = [
  { label: "Медленно", rate: 0.75 },
  { label: "Спокойно", rate: 1 },
  { label: "Бодро", rate: 1.4 },
];

const RESULT_RU: Record<string, string> = {
  "1-0": "1–0",
  "0-1": "0–1",
  "1/2-1/2": "½",
  "*": "*",
};

/** Бейдж контроля времени во второй строке выдачи. */
const TC_RU: Record<string, string> = {
  classical: "Классика",
  rapid: "Рапид",
  blitz: "Блиц",
  bullet: "Буллет",
};

/** `unknown` и отсутствующий tc бейджа не получают: пустая строка — нечего рисовать. */
function tcLabel(tc: MetaRow["tc"]): string {
  return tc ? (TC_RU[tc] ?? "") : "";
}

/** Сколько партий докидывает «Показать ещё». */
const PAGE = 60;
/** Дебаунс применения фильтров: печатание не должно сканировать индекс. */
const APPLY_DELAY = 200;

/** «1 партия найдена» / «2 партии найдено» / «5 партий найдено». */
function gamesFound(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  const phrase =
    mod10 === 1 && mod100 !== 11
      ? "партия найдена"
      : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)
        ? "партии найдено"
        : "партий найдено";
  return `${count.toLocaleString("ru")} ${phrase}`;
}

/** «в 1 партии» / «в 2 партиях» / «в 21 партии» — заголовок панели позиции. */
function inGames(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  const noun = mod10 === 1 && mod100 !== 11 ? "партии" : "партиях";
  return `${count.toLocaleString("ru")} ${noun}`;
}

/** Сколько строк выдачи позиции видно сразу и максимум. */
const POS_FIRST = 5;
const POS_MOST = 20;
/** Дебаунс следования выдачи за позицией (ROADMAP D3: ~200–300 мс). */
const POS_DELAY = 250;

/** Состояние панели поиска по позиции (D3-2). */
type PosState =
  | { kind: "idle" }
  | { kind: "nonstandard" }
  | { kind: "deep" }
  | { kind: "empty" }
  | { kind: "absent" }
  | { kind: "error" }
  | { kind: "found"; total: number; ply: number; rows: MetaRow[] };

const POS_PANEL_KEY = "megabase.posPanel";

/** Панель поиска по позиции: состояние в sessionStorage, по умолчанию закрыта. */
function readPosPanel(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.sessionStorage.getItem(POS_PANEL_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Индекс хранит имена без пробела после запятой («Carlsen,Magnus»), а люди
 * печатают «Carlsen, Magnus». Для фильтра это одно и то же имя.
 */
function tidyName(value: string | undefined): string {
  return (value ?? "").replace(/\s*,\s*/g, ",").replace(/\s+/g, " ").trim();
}

/** Значения сегментов из ссылки; всё неизвестное — «Все» (пустая строка). */
const TC_VALUES = ["classical", "rapid", "blitz", "bullet"] as const;
const RESULT_VALUES = ["1-0", "0-1", "draw"] as const;

function parseTc(raw: string | null | undefined): TcFilter {
  const value = (raw ?? "").trim().toLowerCase();
  return (TC_VALUES as readonly string[]).includes(value) ? (value as TcFilter) : "";
}

function parseResult(raw: string | null | undefined): ResultFilter {
  const value = (raw ?? "").trim().toLowerCase();
  return (RESULT_VALUES as readonly string[]).includes(value) ? (value as ResultFilter) : "";
}

/**
 * Фильтры и профиль из ссылки: ?w=белые&b=чёрные&p=игрок&q=уточнение
 * &tc=blitz&result=1-0, профиль — ?player=каноническое-имя.
 */
function urlFilters(): {
  white: string;
  black: string;
  player: string;
  query: string;
  tc: TcFilter;
  result: ResultFilter;
  profile: string;
} {
  if (typeof window === "undefined")
    return { white: "", black: "", player: "", query: "", tc: "", result: "", profile: "" };
  const params = new URLSearchParams(window.location.search);
  return {
    white: params.get("w")?.trim() ?? "",
    black: params.get("b")?.trim() ?? "",
    player: params.get("p")?.trim() ?? "",
    query: params.get("q")?.trim() ?? "",
    tc: parseTc(params.get("tc")),
    result: parseResult(params.get("result")),
    profile: tidyName(params.get("player") ?? ""),
  };
}

/** Синхронизация фильтров в адресную строку без записи в историю. */
function syncUrl(filters: GameFilters) {
  const url = new URL(window.location.href);
  const put = (key: string, value: string | undefined) => {
    const trimmed = (value ?? "").trim();
    if (trimmed) url.searchParams.set(key, trimmed);
    else url.searchParams.delete(key);
  };
  put("w", filters.white);
  put("b", filters.black);
  put("p", filters.player);
  put("q", filters.query);
  put("tc", filters.tc);
  put("result", filters.result);
  const next = `${url.pathname}${url.search}${url.hash}`;
  const now = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (next !== now) window.history.replaceState(null, "", next);
}

/** Разделы страницы: таб-панели живут под доской. */
type TabKey = "games" | "positions" | "players";

const TABS: { key: TabKey; label: string }[] = [
  { key: "games", label: "Партии" },
  { key: "positions", label: "Позиции" },
  { key: "players", label: "Игроки" },
];

/**
 * Таб из ссылки: ?tab=positions / ?tab=players, «Партии» — без параметра.
 * Старые ссылки с ?player= (профиль) или ?game= (партия) открываются на
 * «Партиях»; неизвестный tab — тоже «Партии». Ссылка с позицией (?fen=)
 * открывает «Позиции».
 */
function tabFromUrl(): TabKey {
  if (typeof window === "undefined") return "games";
  const params = new URLSearchParams(window.location.search);
  if (params.get("player") || params.get("game")) return "games";
  const raw = (params.get("tab") ?? "").trim().toLowerCase();
  if (raw === "positions" || raw === "players") return raw;
  if ((params.get("fen") ?? "").trim()) return "positions";
  return "games";
}

/** FEN из ссылки (?fen=): пробелы по краям обрезаются, внутри — как есть. */
function fenFromUrl(): string {
  if (typeof window === "undefined") return "";
  return (new URLSearchParams(window.location.search).get("fen") ?? "").trim();
}

/**
 * FEN, который можно нарисовать на доске: разбор без проверки легальности —
 * редактор показывает и недоделанную позицию, а поиск по ней блокирует
 * отдельная проверка validateFen.
 */
function displayFen(raw: string): string | undefined {
  const fen = raw.trim();
  if (!fen) return undefined;
  const parsed = parseFen(fen);
  return parsed.isOk ? makeFen(parsed.value) : undefined;
}

/** Смена таба — только адресная строка, без записи в историю. */
function syncTabUrl(key: TabKey) {
  const url = new URL(window.location.href);
  if (key === "games") url.searchParams.delete("tab");
  else url.searchParams.set("tab", key);
  const next = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(null, "", next);
}

export function LibraryApp() {
  const initial = urlFilters();
  const initialFen = fenFromUrl();

  const [meta, setMeta] = createSignal<MetaRow[]>([]);
  const [bootNote, setBootNote] = createSignal("Загрузка…");
  const [bootError, setBootError] = createSignal("");
  const [booted, setBooted] = createSignal(false);

  const [white, setWhite] = createSignal(initial.white);
  const [black, setBlack] = createSignal(initial.black);
  const [player, setPlayer] = createSignal(initial.player);
  const [query, setQuery] = createSignal(initial.query);
  const [tc, setTc] = createSignal<TcFilter>(initial.tc);
  const [result, setResult] = createSignal<ResultFilter>(initial.result);

  /** Открытый профиль: точное каноническое имя из row.w / row.b. */
  const [profileName, setProfileName] = createSignal(initial.profile);

  /** Активный таб (из ?tab=) и монтировались ли панели: табы ленивые. */
  const firstTab = tabFromUrl();
  const [tab, setTab] = createSignal<TabKey>(firstTab);
  const [mountedPanels, setMountedPanels] = createSignal<Record<TabKey, boolean>>({
    games: true,
    positions: firstTab === "positions",
    players: firstTab === "players",
  });
  const tabButtons: Partial<Record<TabKey, HTMLButtonElement>> = {};

  /** Переключение таба: панель монтируется при первом открытии, адрес — replace. */
  const selectTab = (key: TabKey) => {
    setTab(key);
    if (!mountedPanels()[key]) {
      setMountedPanels((prev) => ({ ...prev, [key]: true }));
    }
    syncTabUrl(key);
  };

  /** Клавиатура таббара: ←/→/Home/End, фокус остаётся на кнопке. */
  const onTabKey = (event: KeyboardEvent) => {
    const index = TABS.findIndex((item) => item.key === tab());
    let next = index;
    if (event.key === "ArrowLeft") next = (index + TABS.length - 1) % TABS.length;
    else if (event.key === "ArrowRight") next = (index + 1) % TABS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = TABS.length - 1;
    else return;
    event.preventDefault();
    const item = TABS[next]!;
    selectTab(item.key);
    tabButtons[item.key]?.focus();
  };

  /** Сколько строк держим в выборке: 60, 120, 180… */
  const [limit, setLimit] = createSignal(PAGE);
  const [total, setTotal] = createSignal(0);
  const [results, setResults] = createSignal<MetaRow[]>([]);
  /** Фильтры, которым соответствуют показанные результаты (для счётчика). */
  const [applied, setApplied] = createSignal<GameFilters>({
    white: initial.white,
    black: initial.black,
    player: initial.player,
    query: initial.query,
    tc: initial.tc,
    result: initial.result,
  });

  /** Выбор подсказки/сброс поля применяются без дебаунса. */
  let immediate = true;

  const [current, setCurrent] = createSignal<MetaRow | undefined>(undefined);
  const [pgn, setPgn] = createSignal<string | undefined>(undefined);
  const [loadNote, setLoadNote] = createSignal("");

  const [cursor, setCursor] = createSignal(0);
  const [orientation, setOrientation] = createSignal<Color>("white");
  const [playing, setPlaying] = createSignal(false);
  const [speed, setSpeed] = createSignal(1);
  const [musicOn, setMusicOn] = createSignal(false);
  const [musicTempo, setMusicTempo] = createSignal(1);

  /** Поле FEN: сырой ввод и позиция, которую показывает доска (пусто — партия). */
  const [fenText, setFenText] = createSignal(initialFen);
  const [boardFen, setBoardFen] = createSignal<string | undefined>(displayFen(initialFen));
  /** Откуда позиция панели: за курсором партии или за полем FEN. */
  const [posSource, setPosSource] = createSignal<"cursor" | "fen">(
    displayFen(initialFen) ? "fen" : "cursor",
  );

  /** Панель поиска по позиции: открыта/закрыта (sessionStorage, дефолт — нет). */
  const [posPanel, setPosPanel] = createSignal(readPosPanel());
  const [posState, setPosState] = createSignal<PosState>({ kind: "idle" });
  /** Идёт загрузка корня дерева или чанка ветки. */
  const [posLoading, setPosLoading] = createSignal(false);
  /** Сколько строк выдачи позиции показано: 5 → до 20. */
  const [posShown, setPosShown] = createSignal(POS_FIRST);
  /** Ручной повтор после ошибки загрузки дерева. */
  const [posNonce, setPosNonce] = createSignal(0);
  /** Поколение запроса: ответ устаревшего пути не перетирает свежий. */
  let posGen = 0;
  /** Панель выдачи: к ней прокручиваем после явного поиска по FEN. */
  let posPanelEl: HTMLDivElement | undefined;

  const lofi = new LofiEngine();

  const togglePosPanel = () => {
    const next = !posPanel();
    setPosPanel(next);
    try {
      window.sessionStorage.setItem(POS_PANEL_KEY, next ? "1" : "0");
    } catch {
      /* нет sessionStorage — состояние живёт до перезагрузки */
    }
  };

  /** Клик по партии: открыть и встать на позицию совпадения (ply полуходов). */
  const pickGame = async (row: MetaRow, ply = 0) => {
    // Партия вытесняет позицию из FEN: доска снова следует за курсором.
    setFenText("");
    setBoardFen(undefined);
    setPosSource("cursor");
    setPlaying(false);
    setCursor(0);
    setCurrent(row);
    setPgn(undefined);
    setLoadNote("Запрашиваем партию…");
    try {
      const body = await fetchGameBody(row.i, setLoadNote);
      setPgn(body);
      setLoadNote("");
      // Кадры уже пересчитаны от нового pgn — прыжок на позицию узла.
      if (ply > 0) go(ply);
    } catch (e) {
      setLoadNote(e instanceof Error ? e.message : String(e));
    }
  };

  /**
   * Партия по id, которого нет в meta.json (старые ссылки на удалённые
   * дубликаты): тело берём с бокса по алиасу, метаданные — из заголовков PGN.
   */
  const pickAliasGame = async (id: string) => {
    setFenText("");
    setBoardFen(undefined);
    setPosSource("cursor");
    setPlaying(false);
    setCursor(0);
    setCurrent(undefined);
    setPgn(undefined);
    setLoadNote("Запрашиваем партию…");
    try {
      const body = await fetchGameBody(id, setLoadNote);
      const tag = (name: string) =>
        body.match(new RegExp(`\\[${name} "([^"]*)"\\]`))?.[1] ?? "";
      const movetext = body.slice(body.indexOf("\n\n") + 2).trim();
      const row: MetaRow = {
        i: id,
        w: tag("White"),
        b: tag("Black"),
        r: tag("Result"),
        d: tag("Date"),
        e: tag("Event"),
        eco: tag("ECO"),
        p: Math.max(0, movetext.split(/\s+/).length - 1),
      };
      setCurrent(row);
      setPgn(body);
      setLoadNote("");
    } catch (e) {
      setLoadNote(e instanceof Error ? e.message : String(e));
    }
  };

  const boot = async () => {
    setBootError("");
    setBootNote("Загрузка…");
    try {
      const rows = await loadMeta(setBootNote);
      setMeta(rows);
      setBooted(true);
      setBootNote("");
      // ?game=<id> из ссылки — грузим сразу.
      const wanted = new URLSearchParams(window.location.search).get("game");
      if (wanted) {
        const row = rows.find((r) => r.i === wanted);
        // id нет в индексе — это алиас удалённого дубликата: грузим с бокса.
        if (row) void pickGame(row);
        else void pickAliasGame(wanted);
      }
    } catch (e) {
      setBootNote("");
      setBootError(`Индекс не загрузился: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  onMount(() => void boot());

  // Применение фильтров: дебаунс, счётчик total без лимита, пагинация offset'ом.
  createEffect(() => {
    const rows = meta();
    const filters: GameFilters = {
      white: tidyName(white()),
      black: tidyName(black()),
      player: tidyName(player()),
      query: query(),
      tc: tc(),
      result: result(),
    };
    const take = limit();
    if (!rows.length) return;
    const delay = immediate ? 0 : APPLY_DELAY;
    const timer = window.setTimeout(() => {
      immediate = false;
      const { total: found, slice } = filterGames(rows, filters, take, 0);
      setTotal(found);
      setResults(slice);
      setApplied(filters);
      syncUrl(filters);
    }, delay);
    onCleanup(() => clearTimeout(timer));
  });

  const change = (field: FilterField, value: string, applyNow = false) => {
    immediate = applyNow;
    setLimit(PAGE);
    if (field === "white") setWhite(value);
    else if (field === "black") setBlack(value);
    else setQuery(value);
  };

  /** Сегменты «Контроль» / «Результат»: применяются сразу, без дебаунса. */
  const changeSegment = (field: "tc" | "result", value: string) => {
    immediate = true;
    setLimit(PAGE);
    if (field === "tc") setTc(value as TcFilter);
    else setResult(value as ResultFilter);
  };

  const swapSides = () => {
    immediate = true;
    setLimit(PAGE);
    const nextWhite = black();
    const nextBlack = white();
    setWhite(nextWhite);
    setBlack(nextBlack);
  };

  const showMore = () => {
    immediate = true;
    setLimit((value) => value + PAGE);
  };

  /** Открыть профиль по каноническому имени; фильтры и доска не трогаются. */
  const openProfile = (name: string) => {
    const exact = tidyName(name);
    if (exact) setProfileName(exact);
  };

  const closeProfile = () => setProfileName("");

  /**
   * «Партии игрока»: player=имя, белые/чёрные и query очищаются (tc/result —
   * это отдельные сегменты, их не сбрасываем). Панель профиля закрывается.
   */
  const applyPlayer = (name: string, q = "") => {
    immediate = true;
    setLimit(PAGE);
    setWhite("");
    setBlack("");
    setPlayer(tidyName(name));
    setQuery(q);
    setProfileName("");
  };

  /** Снять фильтр «игрок» из чипа. */
  const clearPlayer = () => {
    immediate = true;
    setLimit(PAGE);
    setPlayer("");
  };

  // Профиль в ссылке: ?player=имя (без записи в историю).
  createEffect(() => {
    if (typeof window === "undefined") return;
    const name = profileName();
    const url = new URL(window.location.href);
    const current = url.searchParams.get("player") ?? "";
    if (current === name) return;
    if (name) url.searchParams.set("player", name);
    else url.searchParams.delete("player");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  });

  /** Заполнен ли хотя бы один фильтр (по применённому состоянию). */
  const filtered = () =>
    Boolean(
      (applied().white ?? "").trim() ||
        (applied().black ?? "").trim() ||
        (applied().player ?? "").trim() ||
        (applied().query ?? "").trim() ||
        applied().tc ||
        applied().result,
    );

  const parsed = createMemo(() => parseGame(pgn() ?? ""));
  const frames = createMemo(() => (pgn() ? parsed().frames : []));
  const frame = createMemo(() => {
    const f = frames();
    return f[Math.min(cursor(), f.length - 1)] ?? startFrame(Chess.default());
  });

  /** uci-путь текущей позиции: ходы кадров от стартовой до курсора. */
  const uciPath = createMemo(() => {
    const list = frames();
    const upto = Math.min(cursor(), list.length - 1);
    const path: string[] = [];
    for (let i = 1; i <= upto; i++) {
      const move = list[i]?.uci;
      if (!move) break;
      path.push(move);
    }
    return path;
  });

  /** Поле FEN: пусто / канонический FEN / ошибка, которую видно под полем. */
  const fenField = createMemo(() => {
    const raw = fenText().trim();
    if (!raw) return { kind: "empty" } as const;
    const check = validateFen(raw);
    return check.ok
      ? ({ kind: "ok", fen: check.fen } as const)
      : ({ kind: "error", error: check.error } as const);
  });

  /** Текст ошибки FEN (пустая строка — ошибки нет): для честной подписи под полем. */
  const fenError = createMemo(() => {
    const field = fenField();
    return field.kind === "error" ? field.error : "";
  });

  /** Кадр позиции из FEN: рисуем то, что разбирается, легальность — отдельно. */
  const fenFrame = createMemo(() => {
    const fen = boardFen();
    if (!fen) return undefined;
    const parsedFen = parseFen(fen);
    if (!parsedFen.isOk) return undefined;
    const setup = parsedFen.value;
    const legal = Chess.fromSetup(setup);
    return {
      fen,
      turn: setup.turn,
      check: legal.isOk ? legal.value.isCheck() : false,
      san: "",
      uci: "",
      lastMove: undefined,
    } satisfies Frame;
  });

  /** Кадр доски: позиция из FEN, иначе кадр партии под курсором. */
  const displayFrame = createMemo(() => fenFrame() ?? frame());
  const fenMode = () => Boolean(boardFen());

  /** Правка поля FEN: при ошибке доска не меняется, подпись — под полем. */
  const onFenInput = (value: string) => {
    setFenText(value);
    const check = validateFen(value);
    if (check.ok) {
      setBoardFen(check.fen);
      setPosSource("fen");
      return;
    }
    if (!value.trim()) {
      setBoardFen(undefined);
      setPosSource("cursor");
    }
  };

  /** Правка в редакторе: FEN собран, доска показывает позицию сразу. */
  const onEditorFen = (fen: string) => {
    setFenText(fen);
    setBoardFen(displayFen(fen));
    setPosSource("fen");
  };

  /** Вернуться от позиции к партии: поле очищается, доска — за курсором. */
  const clearFen = () => {
    setFenText("");
    setBoardFen(undefined);
    setPosSource("cursor");
  };

  /** Открыть панель поиска по позиции (состояние — в sessionStorage). */
  const openPosPanel = () => {
    setPosPanel(true);
    try {
      window.sessionStorage.setItem(POS_PANEL_KEY, "1");
    } catch {
      /* нет sessionStorage — состояние живёт до перезагрузки */
    }
  };

  /**
   * Поиск введённого FEN по дебютному дереву. Найденный путь отдаётся тому же
   * состоянию панели, что и поиск по курсору (D3): выдача тем же рендером.
   */
  const searchFen = async () => {
    const field = fenField();
    if (field.kind !== "ok") return;
    openPosPanel();
    setPosSource("fen");
    setPosShown(POS_FIRST);
    const gen = ++posGen;
    setPosLoading(true);
    try {
      const match = await findFenPath(field.fen);
      if (gen !== posGen) return;
      if (!match) {
        setPosState({ kind: "absent" });
        return;
      }
      if (match.node.n === 0) {
        setPosState({ kind: "empty" });
        return;
      }
      const rows = meta();
      const games = match.node.ids
        .map((index) => rows[index])
        .filter((row): row is MetaRow => Boolean(row));
      setPosState({
        kind: "found",
        total: match.node.n,
        ply: match.path.length,
        rows: games,
      });
      posPanelEl?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch {
      if (gen !== posGen) return;
      setPosState({ kind: "error" });
    } finally {
      if (gen === posGen) setPosLoading(false);
    }
  };

  /** Повтор после ошибки: FEN ищется заново, курсор — ещё один прогон эффекта. */
  const retryPos = () => {
    if (posSource() === "fen") void searchFen();
    else setPosNonce((value) => value + 1);
  };

  // Позиция из FEN — не партия: просмотр партии сбрасывается, курсор в ноль.
  createEffect(() => {
    if (!boardFen()) return;
    setPlaying(false);
    setCursor(0);
    setCurrent(undefined);
    setPgn(undefined);
    setLoadNote("");
  });

  // FEN — в ссылку (?fen=): перезагрузка вернёт ту же позицию.
  createEffect(() => {
    if (typeof window === "undefined") return;
    const fen = boardFen() ?? "";
    const url = new URL(window.location.href);
    if ((url.searchParams.get("fen") ?? "") === fen) return;
    if (fen) url.searchParams.set("fen", fen);
    else url.searchParams.delete("fen");
    // URLSearchParams пишет пробел как «+», в ссылке — %20 как в encodeURIComponent.
    const next = `${url.pathname}${url.search}${url.hash}`.replace(/\+/g, "%20");
    window.history.replaceState(null, "", next);
  });

  /**
   * Выдача панели следует за позицией: дебаунс 250 мс, ответы устаревших
   * запросов отбрасываются по поколению. Дерево и чанки грузятся лениво.
   */
  createEffect(() => {
    if (!posPanel()) return;
    // Позиция из FEN живёт своей выдачей: курсор партии её не перетирает.
    if (posSource() === "fen") return;
    const rows = meta();
    const path = uciPath();
    const standard = parsed().standard;
    const hasGame = Boolean(current());
    // Ручной повтор — просто ещё один прогон того же запроса.
    posNonce();
    if (!hasGame || !rows.length) {
      setPosState({ kind: "idle" });
      return;
    }
    const gen = ++posGen;
    setPosShown(POS_FIRST);
    const timer = window.setTimeout(() => {
      void (async () => {
        if (gen !== posGen) return;
        if (!standard) {
          setPosLoading(false);
          setPosState({ kind: "nonstandard" });
          return;
        }
        const ply = path.length;
        if (ply > TREE_PLY_LIMIT) {
          setPosLoading(false);
          setPosState({ kind: "deep" });
          return;
        }
        setPosLoading(true);
        try {
          const match = await findPosition(path);
          if (gen !== posGen) return;
          const node: TreeNode | undefined = match.node;
          if (!node || node.n === 0) {
            setPosState({ kind: "empty" });
            return;
          }
          // ids уже отсортированы в дереве (сумма Elo → дата): рендерим в этом порядке.
          const games = node.ids
            .map((index) => rows[index])
            .filter((row): row is MetaRow => Boolean(row));
          setPosState({ kind: "found", total: node.n, ply, rows: games });
        } catch {
          if (gen !== posGen) return;
          setPosState({ kind: "error" });
        } finally {
          if (gen === posGen) setPosLoading(false);
        }
      })();
    }, POS_DELAY);
    onCleanup(() => clearTimeout(timer));
  });

  /** Найденные партии текущей позиции: состояние found в удобной форме. */
  const posFound = createMemo(() => {
    const state = posState();
    return state.kind === "found" ? state : undefined;
  });

  const go = (target: number) => {
    const last = frames().length - 1;
    setCursor(Math.max(0, Math.min(target, last)));
  };
  const step = (delta: number) => go(cursor() + delta);

  createEffect(() => {
    if (!playing()) return;
    const timer = window.setInterval(() => {
      if (cursor() >= frames().length - 1) {
        setPlaying(false);
        return;
      }
      step(1);
    }, SPEEDS[speed()]!.ms);
    onCleanup(() => clearInterval(timer));
  });

  const toggleMusic = () => {
    if (musicOn()) {
      lofi.stop();
      setMusicOn(false);
    } else {
      void lofi.start();
      setMusicOn(true);
    }
  };

  /** Темп музыки: применяется и до старта — движок запомнит rate. */
  const changeTempo = (rate: number) => {
    lofi.setTempo(rate);
    setMusicTempo(rate);
  };

  onMount(() => {
    // Диагностический хук lofi-движка (SPEC M1): вешается один раз.
    window.__LOFI_DEBUG__ = () => lofi.debug();
    const onKey = (event: KeyboardEvent) => {
      // Клавиши доски не должны срабатывать из полей фильтров (и из dropdown).
      if (
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        event.target instanceof HTMLSelectElement ||
        (event.target instanceof HTMLElement && event.target.isContentEditable)
      ) {
        return;
      }
      // Фокус на табе — клавиатурой управляет таббар, не доска.
      if (event.target instanceof HTMLElement && event.target.getAttribute("role") === "tab") {
        return;
      }
      if (event.key.toLowerCase() === "m") {
        toggleMusic();
        return;
      }
      // Позиция из FEN не ходит: стрелки и пробел молчат.
      if (fenMode()) return;
      if (event.key === "ArrowLeft") { setPlaying(false); step(-1); }
      else if (event.key === "ArrowRight") { setPlaying(false); step(1); }
      else if (event.key === "Home") { setPlaying(false); go(0); }
      else if (event.key === "End") { setPlaying(false); go(frames().length - 1); }
      else if (event.key === " ") { event.preventDefault(); setPlaying((v) => !v); }
    };
    window.addEventListener("keydown", onKey);
    onCleanup(() => window.removeEventListener("keydown", onKey));
  });

  onCleanup(() => lofi.stop());

  const resultOf = (row: MetaRow) => RESULT_RU[row.r] ?? row.r;

  return (
    <div class="mx-auto w-full max-w-[1080px] px-4 pb-10">
      {/* Таббар разделов: над всем контентом, доска — сразу под ним. */}
      <div class="lib-tabs" role="tablist" aria-label="Разделы библиотеки" onKeyDown={onTabKey}>
        <For each={TABS}>
          {(item) => (
            <button
              type="button"
              role="tab"
              id={`lib-tab-${item.key}`}
              aria-controls={`lib-panel-${item.key}`}
              aria-selected={tab() === item.key ? "true" : "false"}
              tabindex={tab() === item.key ? 0 : -1}
              ref={(el) => {
                tabButtons[item.key] = el;
              }}
              class={tab() === item.key ? "lib-tab lib-tab--active" : "lib-tab"}
              onClick={() => selectTab(item.key)}
            >
              {item.label}
            </button>
          )}
        </For>
      </div>

      {/* Доска с просмотрщиком: смонтирована один раз, живёт во всех табах. */}
      <section class="lib-stage" aria-label="Просмотрщик партии">
        <div class="mx-auto w-full max-w-[560px]">
          <div class="board-frame">
            <ChessBoard
              fen={displayFrame().fen}
              orientation={orientation()}
              turnColor={displayFrame().turn}
              dests={new Map()}
              lastMove={displayFrame().lastMove}
              check={displayFrame().check}
              interactive={false}
              onMove={() => {}}
            />
          </div>

          {/* avoid-ai-design-ignore: I2 — геометрические глифы управления доской, существующий выбор кита */}
          <div class="mt-3 flex flex-wrap items-center gap-2">
            <button
              class="btn"
              title="В начало (Home)"
              disabled={fenMode()}
              onClick={() => { setPlaying(false); go(0); }}
            >
              ⏮ {/* avoid-ai-design-ignore: I2 */}
            </button>
            <button
              class="btn"
              title="Назад (←)"
              disabled={fenMode()}
              onClick={() => { setPlaying(false); step(-1); }}
            >
              ◀ {/* avoid-ai-design-ignore: I2 */}
            </button>
            <button
              class="btn-primary"
              title="Автоплей (пробел)"
              disabled={fenMode()}
              onClick={() => setPlaying((v) => !v)}
            >
              {playing() ? "⏸ Пауза" : "▶ Автоплей"} {/* avoid-ai-design-ignore: I2 */}
            </button>
            <button
              class="btn"
              title="Вперёд (→)"
              disabled={fenMode()}
              onClick={() => { setPlaying(false); step(1); }}
            >
              ▶ {/* avoid-ai-design-ignore: I2 */}
            </button>
            <button
              class="btn"
              title="В конец (End)"
              disabled={fenMode()}
              onClick={() => { setPlaying(false); go(frames().length - 1); }}
            >
              ⏭ {/* avoid-ai-design-ignore: I2 */}
            </button>
            <select
              class="border border-line bg-panel-2 px-2 py-2 text-sm text-muted rounded-sm"
              aria-label="Скорость автоплея (перелистывание ходов)"
              title="Скорость автоплея (перелистывание ходов)"
              value={speed()}
              onChange={(e) => setSpeed(Number(e.currentTarget.value))}
            >
              {SPEEDS.map((s, i) => (
                <option value={i}>{s.label}</option>
              ))}
            </select>
            <button
              class={`btn ${musicOn() ? "border-signal text-signal" : ""}`}
              title="Генеративная lofi-музыка (M)"
              onClick={toggleMusic}
            >
              {musicOn() ? "♫ Музыка" : "♪ Тишина"} {/* avoid-ai-design-ignore: I2 */}
            </button>
            <div class="tempo-segment" role="group" aria-label="Темп музыки">
              {MUSIC_RATES.map((t) => (
                <button
                  type="button"
                  class={`btn ${musicTempo() === t.rate ? "border-signal text-signal" : ""}`}
                  aria-label={`Темп музыки: ${t.label}`}
                  aria-pressed={musicTempo() === t.rate}
                  title={`Темп музыки: ${t.label}`}
                  onClick={() => changeTempo(t.rate)}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          <div class="mt-2 flex flex-wrap items-center justify-between gap-2">
            <span class="label">
              {fenMode()
                ? "Позиция из FEN"
                : `Ход ${cursor() === 0 ? "—" : `${moveLabel(cursor() - 1)} ${frame().san}`} из ${Math.max(0, frames().length - 1)}`}
            </span>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class={`btn min-h-10 ${posPanel() ? "border-signal text-signal" : ""}`}
                aria-pressed={posPanel()}
                title="Партии с текущей позицией"
                onClick={togglePosPanel}
              >
                <svg class="pos-icon" viewBox="0 0 16 16" aria-hidden="true">
                  <circle cx="6.5" cy="6.5" r="4.5" fill="none" stroke="currentColor" stroke-width="1.5" />
                  <path d="M10 10 L14 14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
                </svg>
                Поиск по позиции
              </button>
              <button class="btn-ghost" onClick={() => setOrientation((o) => (o === "white" ? "black" : "white"))}>
                ⇅ Перевернуть доску
              </button>
            </div>
          </div>

          {/* Панель поиска по позиции: в потоке под доской, следует за курсором. */}
          <Show when={posPanel()}>
            <div
              class="panel pos-panel mt-4 p-3"
              ref={(el) => {
                posPanelEl = el;
              }}
            >
              <div class="pos-head">
                <span class="section-title">Поиск по позиции</span>
                <button
                  type="button"
                  class="pos-close"
                  aria-label="Свернуть панель поиска по позиции"
                  title="Свернуть"
                  onClick={togglePosPanel}
                >
                  ×
                </button>
              </div>

              <Show when={posLoading()}>
                <p class="pos-note pos-loading" role="status">Загрузка дерева позиций…</p>
              </Show>

              <Switch>
                <Match when={posState().kind === "idle"}>
                  <p class="pos-note">Откройте партию — панель покажет другие партии с её позицией.</p>
                </Match>
                <Match when={posState().kind === "nonstandard"}>
                  <p class="pos-note">Партия начинается с нестандартной позиции — вне дебютного дерева.</p>
                </Match>
                <Match when={posState().kind === "deep"}>
                  <p class="pos-note">Позиция глубже дебютного дерева (12 полуходов) — фаза 2.</p>
                </Match>
                <Match when={posState().kind === "empty"}>
                  <p class="pos-note">Редкая позиция — в базе не встречалась.</p>
                </Match>
                <Match when={posState().kind === "absent"}>
                  <p class="pos-note">
                    В дебютном дереве такой позиции нет: поиск идёт до 12 полуходов от
                    стандартного старта.
                  </p>
                </Match>
                <Match when={posState().kind === "error"}>
                  <div class="pos-note">
                    Дерево позиций не загрузилось.{" "}
                    <button
                      type="button"
                      class="btn-ghost min-h-10"
                      onClick={retryPos}
                    >
                      Повторить
                    </button>
                  </div>
                </Match>
                <Match when={posFound()}>
                  {(state) => (
                    <>
                      <p class="pos-count">Позиция встречается в {inGames(state().total)}</p>
                      <div class="lib-list mt-2 grid gap-1">
                        <For each={state().rows.slice(0, posShown())}>
                          {(row) => (
                            <div
                              class={`relative border-l-2 transition-colors ${
                                current()?.i === row.i
                                  ? "border-signal bg-panel-2"
                                  : "border-transparent hover:border-line hover:bg-panel-2"
                              }`}
                            >
                              <button
                                type="button"
                                class="absolute inset-0 z-10 m-0 w-full cursor-pointer border-0 bg-transparent p-0"
                                aria-label={`Открыть партию ${row.w} — ${row.b}`}
                                onClick={() => void pickGame(row, state().ply)}
                              />
                              <div class="pointer-events-none relative z-20 px-2 py-1.5">
                                <span class="lib-card-line">
                                  <PlayerLink name={row.w} onOpen={openProfile} />
                                  <span class="text-faint"> — </span>
                                  <PlayerLink name={row.b} onOpen={openProfile} />
                                </span>
                                <span class="lib-meta">
                                  <span class="muted meta-text">{formatMeta(row)}</span>
                                  <Show when={tcLabel(row.tc)}>
                                    {(label) => <span class="meta-badge">{label()}</span>}
                                  </Show>
                                </span>
                              </div>
                            </div>
                          )}
                        </For>
                      </div>
                      <Show when={state().total > POS_MOST}>
                        <p class="pos-cap">
                          топ-{POS_MOST} из {state().total.toLocaleString("ru")} по Elo
                        </p>
                      </Show>
                      <Show when={posShown() < Math.min(state().rows.length, POS_MOST)}>
                        <button
                          class="btn mt-1 min-h-10 w-full justify-center"
                          onClick={() => setPosShown(POS_MOST)}
                        >
                          Показать ещё
                        </button>
                      </Show>
                    </>
                  )}
                </Match>
              </Switch>
            </div>
          </Show>

          {/* Статус партии: условный, доска при этом остаётся на месте. */}
          <div class="panel mt-4 p-4">
            <Show
              when={current()}
              fallback={
                <p class="label">
                  {fenMode()
                    ? "Позиция из FEN — партия не открыта. Нажмите на строку в выдаче, чтобы вернуться к партиям."
                    : "Партия не выбрана — откройте её из списка ниже или из поиска по позиции."}
                </p>
              }
            >
              {(c) => (
                <>
                  <span class="section-title lib-card-line">
                    <PlayerLink name={c().w} onOpen={openProfile} size="sm" />
                    <span class="text-faint"> — </span>
                    <PlayerLink name={c().b} onOpen={openProfile} size="sm" />
                    <span class="lib-result"> {resultOf(c())}</span>
                  </span>
                  <p class="label mt-1">{formatMeta(c())} · {c().p} полуходов</p>
                </>
              )}
            </Show>
            <Show when={loadNote()}>
              <p class="mt-2 text-sm text-signal">{loadNote()}</p>
            </Show>
          </div>
        </div>
      </section>

      {/* Профиль игрока — вне таб-контента: открыт из любого таба. */}
      <Show when={booted() ? profileName() : ""}>
        {(name) => (
          <div class="mt-4">
            <PlayerProfile
              rows={meta()}
              name={name()}
              onClose={closeProfile}
              onGames={(who) => applyPlayer(who)}
              onEco={(who, group) => applyPlayer(who, group)}
              onOpponent={(who) => openProfile(who)}
            />
          </div>
        )}
      </Show>

      {/* Таб «Партии»: фильтры + выдача, смонтирована с первого рендера. */}
      <section
        class="lib-tabpanel mx-auto w-full max-w-[760px]"
        role="tabpanel"
        id="lib-panel-games"
        aria-labelledby="lib-tab-games"
        hidden={tab() !== "games"}
      >
        <Show when={mountedPanels().games}>
          {/* Панель фильтров: вне scroll-контейнера результатов, чтобы dropdown
              подсказок не обрезался. */}
          <div class="py-3">
            <Show
              when={booted()}
              fallback={
                <div class="panel flex flex-wrap items-center justify-between gap-3 p-3">
                  <Show
                    when={bootError()}
                    fallback={<span class="label" role="status">{bootNote()}</span>}
                  >
                    {(message) => (
                      <>
                        <span class="text-sm text-signal">{message()}</span>
                        <button class="btn min-h-10" onClick={() => void boot()}>
                          Повторить
                        </button>
                      </>
                    )}
                  </Show>
                </div>
              }
            >
              <FilterBar
                rows={meta()}
                white={white()}
                black={black()}
                query={query()}
                tc={tc()}
                result={result()}
                onChange={change}
                onSegment={changeSegment}
                onSwap={swapSides}
              />
            </Show>
          </div>

          {/* Результаты */}
          <div class="panel p-3">
            <div class="flex items-baseline justify-between gap-2 px-1">
              <span class="section-title">Партии</span>
              <Show when={booted() && filtered()}>
                <span class="label tabular-nums">{gamesFound(total())}</span>
              </Show>
            </div>
            <Show when={(applied().player ?? "").trim()}>
              <div class="mt-2 px-1">
                <span class="lib-player-chip">
                  <span class="lib-player-chip-label">{applied().player}</span>
                  <button
                    type="button"
                    class="lib-player-chip-x"
                    aria-label="Сбросить фильтр по игроку"
                    title="Сбросить фильтр по игроку"
                    onClick={clearPlayer}
                  >
                    ×
                  </button>
                </span>
              </div>
            </Show>
            <div class="lib-list mt-2 grid gap-1">
              <For each={results()}>
                {(row) => (
                  <div
                    class={`relative border-l-2 transition-colors ${
                      current()?.i === row.i
                        ? "border-signal bg-panel-2"
                        : "border-transparent hover:border-line hover:bg-panel-2"
                    }`}
                  >
                    {/* Прозрачная кнопка-оверлей: вся карточка открывает партию. */}
                    <button
                      type="button"
                      class="absolute inset-0 z-10 m-0 w-full cursor-pointer border-0 bg-transparent p-0"
                      aria-label={`Открыть партию ${row.w} — ${row.b}`}
                      onClick={() => void pickGame(row)}
                    />
                    <div class="pointer-events-none relative z-20 px-2 py-1.5">
                      <span class="lib-card-line">
                        <PlayerLink name={row.w} onOpen={openProfile} />
                        <span class="text-faint"> — </span>
                        <PlayerLink name={row.b} onOpen={openProfile} />
                      </span>
                      {/* Вторая строка: текст первым, дальше нейтральные бейджи;
                          на 360px переносится, бейджи не рвутся (nowrap). */}
                      <span class="lib-meta">
                        <span class="muted meta-text">{formatMeta(row)}</span>
                        <Show when={row.r !== "*"}>
                          <span class="meta-badge">{resultOf(row)}</span>
                        </Show>
                        <Show when={tcLabel(row.tc)}>
                          {(label) => <span class="meta-badge">{label()}</span>}
                        </Show>
                      </span>
                    </div>
                  </div>
                )}
              </For>

              {/* Пустые состояния: панель никогда не молчит. */}
              <Show when={booted() && !filtered()}>
                <p class="px-2 py-1.5 text-sm text-faint">
                  Укажите игрока — например, «Карлсен» или «Morozevich». Поле «Чёрные» можно не
                  заполнять.
                </p>
              </Show>
              <Show when={booted() && filtered() && total() === 0}>
                <p class="px-2 py-1.5 text-sm text-faint">
                  Ничего не найдено. Проверьте написание или попробуйте другую транскрипцию имени
                  (Carlsen, Morozevich).
                </p>
              </Show>

              <Show when={results().length < total()}>
                <button class="btn mt-1 min-h-10 w-full justify-center" onClick={showMore}>
                  Показать ещё
                </button>
              </Show>
            </div>
          </div>
        </Show>
      </section>

      {/* Таб «Позиции» (E2): каркас панели ленивый, контент — следующий шаг. */}
      <section
        class="lib-tabpanel mx-auto w-full max-w-[760px]"
        role="tabpanel"
        id="lib-panel-positions"
        aria-labelledby="lib-tab-positions"
        hidden={tab() !== "positions"}
      >
        <Show when={mountedPanels().positions}>
          <div class="panel pos-tab p-3">
            <h2 class="section-title">Позиции</h2>

            <div class="pos-fen">
              <label class="pos-fen-label" for="pos-fen-input">
                FEN позиции
              </label>
              <input
                id="pos-fen-input"
                class="pos-fen-input"
                classList={{ "pos-fen-input--error": fenField().kind === "error" }}
                type="text"
                inputmode="text"
                spellcheck={false}
                autocomplete="off"
                autocapitalize="off"
                placeholder="rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
                value={fenText()}
                onInput={(event) => onFenInput(event.currentTarget.value)}
              />
              <Show when={fenError()}>
                {(message) => (
                  <p class="pos-fen-error" role="alert">
                    Не получилось: {message()}.
                  </p>
                )}
              </Show>
            </div>

            <div class="pos-fen-actions">
              <button
                type="button"
                class="btn-primary min-h-10"
                disabled={!booted() || fenField().kind !== "ok"}
                title={
                  fenField().kind === "ok"
                    ? "Найти партии с этой позицией"
                    : "Сначала введите или соберите корректную позицию"
                }
                onClick={() => void searchFen()}
              >
                Найти партии
              </button>
              <Show when={boardFen()}>
                <button type="button" class="btn min-h-10" onClick={clearFen}>
                  Вернуться к партии
                </button>
              </Show>
            </div>

            <p class="pos-hint">
              Вставьте FEN или соберите позицию на сетке. Поиск идёт по дебютному дереву — до 12
              полуходов от стандартного старта.
            </p>

            <PositionEditor fen={fenText()} onChange={onEditorFen} />
          </div>
        </Show>
      </section>

      {/* Таб «Игроки» (E3): поиск с подсказками + топ базы по партиям. */}
      <section
        class="lib-tabpanel mx-auto w-full max-w-[760px]"
        role="tabpanel"
        id="lib-panel-players"
        aria-labelledby="lib-tab-players"
        hidden={tab() !== "players"}
      >
        <Show when={mountedPanels().players}>
          <PlayersTab rows={meta()} onOpen={openProfile} />
        </Show>
      </section>
    </div>
  );
}
