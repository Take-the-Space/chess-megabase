/**
 * Панель фильтров библиотеки: «Белые» (основное), «Чёрные» (опционально),
 * ⇄ — поменять местами, «Турнир или уточнение» — свободный текст,
 * сегменты «Контроль» (tc) и «Результат» — AND с остальными фильтрами.
 *
 * Автодополнение игроков (дебаунс 150 мс) — тут же: подсказки из
 * `suggestPlayers`, навигация ↑↓ Enter Esc, aria-combobox/listbox.
 * Панель живёт ВНЕ scroll-контейнера результатов, поэтому dropdown ничем
 * не обрезается.
 */

import { For, Show, createEffect, createSignal, onCleanup, onMount } from "solid-js";

import { suggestPlayers, type MetaRow, type PlayerSuggestion, type ResultFilter, type TcFilter } from "../data/library.ts";

export type FilterField = "white" | "black" | "query";

export interface FilterBarProps {
  rows: MetaRow[];
  white: string;
  black: string;
  query: string;
  tc: TcFilter;
  result: ResultFilter;
  /** Правка поля: applyNow — выбор подсказки/очистка применяют фильтр сразу. */
  onChange: (field: FilterField, value: string, applyNow?: boolean) => void;
  /** Сегмент «Контроль» / «Результат» — применяется сразу. */
  onSegment: (field: "tc" | "result", value: string) => void;
  onSwap: () => void;
}

/* ---------- Подсветка совпавшей части имени ---------- */

/*
 * Нормализация для подсветки: та же транслитерация и та же фонетическая
 * свёртка, что в data/library.ts (источник правды для матчинга — там).
 * Здесь нужна только длина/позиция совпадения, чтобы подкрасить символы
 * в оригинальном написании имени.
 */
const CYR_UI: Record<string, string> = {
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

const FOLDS: readonly (readonly [string, string])[] = [
  ["shch", "s"],
  ["sch", "s"],
  ["sh", "s"],
  ["zh", "z"],
  ["kh", "k"],
  ["ts", "k"],
  ["tz", "k"],
  ["ch", "k"],
  ["ck", "k"],
  ["ja", "a"],
  ["ju", "u"],
  ["ya", "a"],
  ["yu", "u"],
  ["iy", "i"],
  ["ia", "a"],
];

function reduceUi(src: string): string {
  let out = "";
  let i = 0;
  scan: while (i < src.length) {
    for (const [from, to] of FOLDS) {
      if (src.startsWith(from, i)) {
        out += to;
        i += from.length;
        continue scan;
      }
    }
    const ch = src[i]!;
    if (ch === "c") out += "k";
    else if (ch === "x") out += "ks";
    else if (ch === "w") out += "v";
    else if (ch === "j" || ch === "y") out += "i";
    else out += ch;
    i++;
  }
  return out;
}

function foldName(src: string): string {
  const lower = src.toLowerCase();
  const latin = /[а-яё]/.test(lower) ? lower.replace(/[а-яё]/g, (ch) => CYR_UI[ch] ?? ch) : lower;
  return reduceUi(reduceUi(latin));
}

/** Границы совпавшей части имени в оригинальном написании (или null). */
function matchRange(name: string, typed: string): [number, number] | null {
  const q = foldName(typed.trim());
  if (!q) return null;
  for (let start = 0; start < name.length; start++) {
    const tail = foldName(name.slice(start));
    if (!tail.startsWith(q)) {
      if (tail.length < q.length) return null;
      continue;
    }
    let end = start;
    while (end < name.length && foldName(name.slice(start, end)).length < q.length) end++;
    return [start, end];
  }
  return null;
}

const SUGGEST_DELAY = 150;

export interface PlayerFieldProps {
  id: string;
  label: string;
  placeholder: string;
  value: string;
  rows: MetaRow[];
  subtle?: boolean;
  onText: (value: string) => void;
  onPick: (value: string) => void;
  onClear: () => void;
  /** Enter без открытого списка подсказок (в FilterBar не задан). */
  onSubmit?: (value: string) => void;
}

export function PlayerField(props: PlayerFieldProps) {
  let wrapRef: HTMLDivElement | undefined;
  let inputRef: HTMLInputElement | undefined;

  const [options, setOptions] = createSignal<PlayerSuggestion[]>([]);
  const [open, setOpen] = createSignal(false);
  const [active, setActive] = createSignal(-1);
  /** Значение, для которого dropdown закрыт вручную (Escape/выбор). */
  const [dismissed, setDismissed] = createSignal<string | null>(null);

  const listId = `${props.id}-listbox`;
  let timer: number | undefined;

  const refresh = (delay: number) => {
    window.clearTimeout(timer);
    const typed = props.value.trim();
    if (!typed) {
      setOptions([]);
      setOpen(false);
      return;
    }
    timer = window.setTimeout(() => {
      if (document.activeElement !== inputRef) return;
      if (dismissed() === typed) return;
      const list = suggestPlayers(props.rows, typed, 8);
      setActive(-1);
      setOptions(list);
      setOpen(list.length > 0);
    }, delay);
  };

  createEffect(() => {
    // Зависимости: текст поля и (после загрузки) строки индекса.
    void props.value;
    void props.rows;
    refresh(SUGGEST_DELAY);
  });

  onCleanup(() => window.clearTimeout(timer));

  onMount(() => {
    const onDocDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (wrapRef && !wrapRef.contains(target)) setOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    onCleanup(() => document.removeEventListener("mousedown", onDocDown));
  });

  createEffect(() => {
    const index = active();
    if (!open() || index < 0) return;
    document.getElementById(`${props.id}-opt-${index}`)?.scrollIntoView({ block: "nearest" });
  });

  const pick = (index: number) => {
    const option = options()[index];
    if (!option) return;
    setDismissed(option.name);
    setActive(-1);
    setOpen(false);
    props.onPick(option.name);
    inputRef?.focus();
  };

  const clear = () => {
    setDismissed(null);
    setOptions([]);
    setOpen(false);
    props.onClear();
    inputRef?.focus();
  };

  const move = (delta: number) => {
    const count = options().length;
    if (!count) return;
    setOpen(true);
    const current = active();
    const next = current < 0 ? (delta > 0 ? 0 : count - 1) : (current + delta + count) % count;
    setActive(next);
  };

  return (
    <div class="relative min-w-0" ref={wrapRef}>
      <label class="label mb-1 block" for={props.id}>
        {props.label}
      </label>
      <div class="relative">
        <input
          id={props.id}
          ref={inputRef}
          type="text"
          class={`w-full border border-line px-3 py-2.5 pr-10 text-base text-text rounded-sm placeholder:text-faint transition-colors duration-150 focus:border-signal focus:outline-none ${
            props.subtle ? "bg-panel" : "bg-panel-2"
          }`}
          placeholder={props.placeholder}
          value={props.value}
          autocomplete="off"
          autocapitalize="none"
          spellcheck={false}
          enterkeyhint="search"
          role="combobox"
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-expanded={open() && options().length > 0}
          aria-controls={listId}
          aria-activedescendant={open() && active() >= 0 ? `${props.id}-opt-${active()}` : undefined}
          onFocus={() => {
            setDismissed(null);
            refresh(0);
          }}
          onClick={() => {
            // Клик по уже сфокусированному полю после выбора подсказки
            // должен снова раскрыть список (onFocus в этом случае не сработает).
            if (!open()) {
              setDismissed(null);
              refresh(0);
            }
          }}
          onBlur={() => setOpen(false)}
          onInput={(event) => {
            setDismissed(null);
            props.onText(event.currentTarget.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              event.stopPropagation();
              move(event.key === "ArrowDown" ? 1 : -1);
              return;
            }
            if (event.key === "Escape") {
              if (open()) {
                event.preventDefault();
                event.stopPropagation();
                setDismissed(props.value.trim());
                setOpen(false);
              }
              return;
            }
            if (event.key === "Enter") {
              if (open() && options().length) {
                event.preventDefault();
                event.stopPropagation();
                pick(active() >= 0 ? active() : 0);
              } else {
                props.onSubmit?.(props.value);
              }
            }
          }}
        />
        <Show when={props.value}>
          <button
            type="button"
            class="absolute inset-y-0 right-0 grid w-10 place-items-center text-muted transition-colors duration-150 hover:text-signal"
            aria-label={`Очистить поле «${props.label}»`}
            onClick={clear}
          >
            ×
          </button>
        </Show>
      </div>

      <Show when={open() && options().length > 0}>
        <ul
          id={listId}
          role="listbox"
          aria-label={`Подсказки: ${props.label}`}
          class="absolute left-0 right-0 top-full z-30 mt-1 max-h-64 overflow-y-auto border border-line bg-panel-2 rounded-sm"
        >
          <For each={options()}>
            {(option, index) => (
              <li
                id={`${props.id}-opt-${index()}`}
                role="option"
                aria-selected={index() === active()}
                class={`flex min-h-10 cursor-pointer items-baseline justify-between gap-3 px-3 py-2.5 text-sm transition-colors duration-150 ${
                  index() === active()
                    ? "bg-panel text-text"
                    : "text-muted hover:bg-panel hover:text-text"
                }`}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActive(index())}
                onClick={() => pick(index())}
              >
                <span class="min-w-0 truncate">
                  <Highlighted name={option.name} typed={props.value.trim()} />
                </span>
                <span class="shrink-0 font-mono text-xs text-faint tabular-nums">
                  · {(option.white + option.black).toLocaleString("ru")}
                </span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
}

function Highlighted(props: { name: string; typed: string }) {
  const range = () => matchRange(props.name, props.typed);
  return (
    <Show when={range()} fallback={props.name}>
      {(bounds) => (
        <>
          {props.name.slice(0, bounds()[0])}
          <span class="text-signal">{props.name.slice(bounds()[0], bounds()[1])}</span>
          {props.name.slice(bounds()[1])}
        </>
      )}
    </Show>
  );
}

/* ---------- Сегмент-контрол: «Контроль» и «Результат» ---------- */

interface SegmentOption {
  value: string;
  label: string;
  /** Полное название для скринридеров/подсказки, если метка сокращена. */
  ariaLabel?: string;
}

const TC_OPTIONS: readonly SegmentOption[] = [
  { value: "", label: "Все" },
  { value: "classical", label: "Классика" },
  { value: "rapid", label: "Рапид" },
  { value: "blitz", label: "Блиц" },
  { value: "bullet", label: "Буллет" },
];

const RESULT_OPTIONS: readonly SegmentOption[] = [
  { value: "", label: "Все" },
  { value: "1-0", label: "1–0", ariaLabel: "Победа белых 1–0" },
  { value: "draw", label: "½–½", ariaLabel: "Ничья ½–½" },
  { value: "0-1", label: "0–1", ariaLabel: "Победа чёрных 0–1" },
];

/**
 * Группа взаимоисключающих кнопок (aria-pressed) — только токены кита:
 * линии, panel/panel-2, сигнал. Сегменты переносятся на узких экранах,
 * цели не меньше 40px по высоте.
 */
function Segmented(props: {
  label: string;
  value: string;
  options: readonly SegmentOption[];
  onChange: (value: string) => void;
}) {
  return (
    <div class="min-w-0">
      <span class="label mb-1 block">{props.label}</span>
      <div class="flex flex-wrap gap-1" role="group" aria-label={props.label}>
        <For each={props.options}>
          {(option) => {
            const active = () => props.value === option.value;
            return (
              <button
                type="button"
                class={`min-h-10 flex-1 basis-16 whitespace-nowrap border px-2 py-2 text-sm rounded-sm transition-colors duration-150 ${
                  active()
                    ? "border-signal bg-panel-2 text-signal"
                    : "border-line bg-panel text-muted hover:border-line-strong hover:text-text"
                }`}
                aria-pressed={active()}
                aria-label={option.ariaLabel}
                title={option.ariaLabel}
                onClick={() => props.onChange(option.value)}
              >
                {option.label}
              </button>
            );
          }}
        </For>
      </div>
    </div>
  );
}

export function FilterBar(props: FilterBarProps) {
  return (
    <div class="panel grid gap-2 p-3 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_minmax(0,1fr)] lg:items-end">
      <PlayerField
        id="filter-white"
        label="Белые"
        placeholder="Например, Carlsen, Magnus"
        value={props.white}
        rows={props.rows}
        onText={(value) => props.onChange("white", value)}
        onPick={(value) => props.onChange("white", value, true)}
        onClear={() => props.onChange("white", "", true)}
      />

      <button
        type="button"
        class="btn min-h-10 min-w-10 justify-center justify-self-start self-end px-3"
        title="Поменять белых и чёрных местами"
        aria-label="Поменять местами белых и чёрных"
        onClick={() => props.onSwap()}
      >
        ⇄
      </button>

      <PlayerField
        id="filter-black"
        label="Чёрные"
        placeholder="любой соперник"
        value={props.black}
        rows={props.rows}
        subtle
        onText={(value) => props.onChange("black", value)}
        onPick={(value) => props.onChange("black", value, true)}
        onClear={() => props.onChange("black", "", true)}
      />

      <div class="min-w-0">
        <label class="label mb-1 block" for="filter-query">
          Турнир или уточнение
        </label>
        <input
          id="filter-query"
          type="text"
          class="w-full border border-line bg-panel px-3 py-2.5 text-base text-text rounded-sm placeholder:text-faint transition-colors duration-150 focus:border-signal focus:outline-none"
          placeholder="Турнир, город, год…"
          value={props.query}
          autocomplete="off"
          autocapitalize="none"
          spellcheck={false}
          enterkeyhint="search"
          onInput={(event) => props.onChange("query", event.currentTarget.value)}
        />
      </div>

      {/* AND-фильтры-сегменты: контроль времени и результат. */}
      <div class="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,0.75fr)] lg:col-span-4">
        <Segmented
          label="Контроль"
          value={props.tc}
          options={TC_OPTIONS}
          onChange={(value) => props.onSegment("tc", value)}
        />
        <Segmented
          label="Результат"
          value={props.result}
          options={RESULT_OPTIONS}
          onChange={(value) => props.onSegment("result", value)}
        />
      </div>
    </div>
  );
}
