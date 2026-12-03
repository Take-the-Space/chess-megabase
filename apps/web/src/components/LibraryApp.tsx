/**
 * Библиотека партий: фильтрация по игрокам (белые/чёрные) + свободный текст
 * по локальному индексу и просмотрщик на доске lichess. Тело партии
 * подгружается со спящего Sailbox.
 */

import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";

import { isNormal, makeSquare, type Color, type Position } from "chessops";
import { Chess } from "chessops/chess";
import { makeFen } from "chessops/fen";
import { parsePgn, startingPosition } from "chessops/pgn";
import { parseSan } from "chessops/san";

import { ChessBoard } from "@chess-starter/chess";
import type { Key } from "@chess-starter/chess";

import { fetchGameBody, filterGames, formatMeta, loadMeta } from "../data/library.ts";
import type { GameFilters, MetaRow, ResultFilter, TcFilter } from "../data/library.ts";
import { FilterBar, type FilterField } from "./FilterBar.tsx";
import { PlayerProfile } from "./PlayerProfile.tsx";
import { LofiEngine } from "../lib/lofi.ts";

interface Frame {
  fen: string;
  turn: Color;
  check: boolean;
  san: string;
  lastMove: [Key, Key] | undefined;
}

function startFrame(position: Position): Frame {
  return {
    fen: makeFen(position.toSetup()),
    turn: position.turn,
    check: position.isCheck(),
    san: "",
    lastMove: undefined,
  };
}

function parseFrames(pgn: string): Frame[] {
  const game = parsePgn(pgn)[0];
  if (!game) return [startFrame(Chess.default())];
  const start = startingPosition(game.headers);
  let position: Position = start.isOk ? start.value : Chess.default();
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
      lastMove: isNormal(move) ? [makeSquare(move.from), makeSquare(move.to)] : undefined,
    });
  }
  return frames;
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

export function LibraryApp() {
  const initial = urlFilters();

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

  const lofi = new LofiEngine();

  const pickGame = async (row: MetaRow) => {
    setPlaying(false);
    setCursor(0);
    setCurrent(row);
    setPgn(undefined);
    setLoadNote("Запрашиваем партию…");
    try {
      const body = await fetchGameBody(row.i, setLoadNote);
      setPgn(body);
      setLoadNote("");
    } catch (e) {
      setLoadNote(e instanceof Error ? e.message : String(e));
    }
  };

  /**
   * Партия по id, которого нет в meta.json (старые ссылки на удалённые
   * дубликаты): тело берём с бокса по алиасу, метаданные — из заголовков PGN.
   */
  const pickAliasGame = async (id: string) => {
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

  const frames = createMemo(() => (pgn() ? parseFrames(pgn()!) : []));
  const frame = createMemo(() => {
    const f = frames();
    return f[Math.min(cursor(), f.length - 1)] ?? startFrame(Chess.default());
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

  onMount(() => {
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
      if (event.key === "ArrowLeft") { setPlaying(false); step(-1); }
      else if (event.key === "ArrowRight") { setPlaying(false); step(1); }
      else if (event.key === "Home") { setPlaying(false); go(0); }
      else if (event.key === "End") { setPlaying(false); go(frames().length - 1); }
      else if (event.key === " ") { event.preventDefault(); setPlaying((v) => !v); }
      else if (event.key.toLowerCase() === "m") toggleMusic();
    };
    window.addEventListener("keydown", onKey);
    onCleanup(() => window.removeEventListener("keydown", onKey));
  });

  onCleanup(() => lofi.stop());

  const resultOf = (row: MetaRow) => RESULT_RU[row.r] ?? row.r;

  return (
    <div class="mx-auto w-full max-w-[1080px] px-4 pb-10">
      {/* Панель фильтров: ВНЕ scroll-контейнера результатов, чтобы dropdown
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

      {/* Профиль игрока — в потоке над выдачей и доской; доска живёт ниже. */}
      <Show when={booted() ? profileName() : ""}>
        {(name) => (
          <div class="pb-4">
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

      <div class="grid gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
        {/* Результаты */}
        <div class="panel max-h-[70vh] overflow-y-auto p-3 lg:max-h-[720px]">
          <div class="flex items-baseline justify-between gap-2 px-1">
            <span class="section-title">Партии</span>
            <Show when={booted() && filtered()}>
              <span class="label tabular-nums">{gamesFound(total())}</span>
            </Show>
          </div>
          <Show when={booted() && (applied().player ?? "").trim()}>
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
          <div class="mt-2 grid gap-1">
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
                    <span class="block truncate text-sm">
                      <button
                        type="button"
                        class="lib-card-name pointer-events-auto"
                        title={`Профиль: ${row.w}`}
                        onClick={() => openProfile(row.w)}
                      >
                        {row.w}
                      </button>
                      <span class="text-faint"> — </span>
                      <button
                        type="button"
                        class="lib-card-name pointer-events-auto"
                        title={`Профиль: ${row.b}`}
                        onClick={() => openProfile(row.b)}
                      >
                        {row.b}
                      </button>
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

        {/* Доска + управление */}
        <div class="grid gap-4">
          <Show when={current()} fallback={
            <div class="panel grid place-items-center p-10">
              <p class="label">Найдите партию — например, «Морозевич» или «Гельфанд»</p>
            </div>
          }>
            <div class="mx-auto w-full max-w-[560px]">
              <div class="board-frame">
                <ChessBoard
                  fen={frame().fen}
                  orientation={orientation()}
                  turnColor={frame().turn}
                  dests={new Map()}
                  lastMove={frame().lastMove}
                  check={frame().check}
                  interactive={false}
                  onMove={() => {}}
                />
              </div>

              {/* avoid-ai-design-ignore: I2 — геометрические глифы управления доской, существующий выбор кита */}
              <div class="mt-3 flex flex-wrap items-center gap-2">
                <button class="btn" title="В начало (Home)" onClick={() => { setPlaying(false); go(0); }}>
                  ⏮ {/* avoid-ai-design-ignore: I2 */}
                </button>
                <button class="btn" title="Назад (←)" onClick={() => { setPlaying(false); step(-1); }}>
                  ◀ {/* avoid-ai-design-ignore: I2 */}
                </button>
                <button class="btn-primary" title="Автоплей (пробел)" onClick={() => setPlaying((v) => !v)}>
                  {playing() ? "⏸ Пауза" : "▶ Автоплей"} {/* avoid-ai-design-ignore: I2 */}
                </button>
                <button class="btn" title="Вперёд (→)" onClick={() => { setPlaying(false); step(1); }}>
                  ▶ {/* avoid-ai-design-ignore: I2 */}
                </button>
                <button class="btn" title="В конец (End)" onClick={() => { setPlaying(false); go(frames().length - 1); }}>
                  ⏭ {/* avoid-ai-design-ignore: I2 */}
                </button>
                <select
                  class="border border-line bg-panel-2 px-2 py-2 text-sm text-muted rounded-sm"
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
              </div>

              <div class="mt-2 flex flex-wrap items-center justify-between gap-2">
                <span class="label">
                  Ход {cursor() === 0 ? "—" : `${moveLabel(cursor() - 1)} ${frame().san}`} из {Math.max(0, frames().length - 1)}
                </span>
                <button class="btn-ghost" onClick={() => setOrientation((o) => (o === "white" ? "black" : "white"))}>
                  ⇅ Перевернуть доску
                </button>
              </div>

              {/* Заголовок и статус загрузки */}
              <div class="panel mt-4 p-4">
                <Show when={current()} fallback={null}>
                  {(c) => (
                    <span class="section-title">
                      <button
                        type="button"
                        class="lib-card-name"
                        title={`Профиль: ${c().w}`}
                        onClick={() => openProfile(c().w)}
                      >
                        {c().w}
                      </button>
                      <span class="text-faint"> — </span>
                      <button
                        type="button"
                        class="lib-card-name"
                        title={`Профиль: ${c().b}`}
                        onClick={() => openProfile(c().b)}
                      >
                        {c().b}
                      </button>
                      <span> {resultOf(c())}</span>
                    </span>
                  )}
                </Show>
                <Show when={current()}>
                  {(c) => <p class="label mt-1">{formatMeta(c())} · {c().p} полуходов</p>}
                </Show>
                <Show when={loadNote()}>
                  <p class="mt-2 text-sm text-signal">{loadNote()}</p>
                </Show>
              </div>
            </div>
          </Show>
        </div>
      </div>
    </div>
  );
}
