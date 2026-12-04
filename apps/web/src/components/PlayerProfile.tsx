/**
 * Панель профиля игрока (задача D2-2).
 *
 * Данные целиком считает buildProfile (кэш по identity rows + имени), здесь —
 * только представление: шапка с именем/годами/партиями, рейтинговая кривая,
 * W/D/L по цветам, ECO-группы, топ-соперники и распределение по контролю.
 * Панель живёт в потоке над сеткой результатов/доски; пустые блоки не рисуются.
 */

import { For, Show, createMemo, onMount } from "solid-js";

import { buildProfile } from "../data/profile.ts";
import type { EcoGroupStat, OpponentStat, RatingPoint, Tally } from "../data/profile.ts";
import { fideProfileUrl } from "../data/fide.ts";
import type { MetaRow } from "../data/library.ts";
import { PlayerLink } from "./PlayerLink.tsx";

export interface PlayerProfileProps {
  rows: MetaRow[];
  /** точное каноническое имя из row.w / row.b («Фамилия,Имя») */
  name: string;
  onClose: () => void;
  /** «Партии игрока»: player=имя, белые/чёрные и query очищаются */
  onGames: (name: string) => void;
  /** партии игрока с уточнением по ECO-группе */
  onEco: (name: string, group: string) => void;
  /** клик по сопернику открывает его профиль */
  onOpponent: (name: string) => void;
}

const fmt = (value: number) => value.toLocaleString("ru");

/** «1 партия» / «2 партии» / «5 партий». */
function plural(count: number, one: string, few: string, many: string): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

const TC_ITEMS: { key: "classical" | "rapid" | "blitz" | "bullet" | "unknown"; label: string }[] = [
  { key: "classical", label: "Классика" },
  { key: "rapid", label: "Рапид" },
  { key: "blitz", label: "Блиц" },
  { key: "bullet", label: "Буллет" },
  { key: "unknown", label: "Без метки" },
];

const TC_BAR: { key: "classical" | "rapid" | "blitz" | "bullet"; label: string }[] = [
  { key: "classical", label: "Классика" },
  { key: "rapid", label: "Рапид" },
  { key: "blitz", label: "Блиц" },
  { key: "bullet", label: "Буллет" },
];

const WDL_SEGMENTS: { key: "wins" | "draws" | "losses"; label: string }[] = [
  { key: "wins", label: "Победы" },
  { key: "draws", label: "Ничьи" },
  { key: "losses", label: "Поражения" },
];

export function PlayerProfile(props: PlayerProfileProps) {
  const profile = createMemo(() => buildProfile(props.rows, props.name));
  const fide = createMemo(() => fideProfileUrl(props.name));
  // Неизвестное имя (0 партий не бывает у реального игрока) — панели нет.
  return (
    <Show when={profile().games > 0}>
      <ProfilePanel props={props} profile={profile} fide={fide} />
    </Show>
  );
}

function ProfilePanel(props: {
  props: PlayerProfileProps;
  profile: () => ReturnType<typeof buildProfile>;
  fide: () => string | null;
}) {
  const p = props.props;
  const profile = props.profile;
  const fide = props.fide;

  const years = () => {
    const span = profile().years;
    if (!span) return "";
    return span.from === span.to ? `${span.from}` : `${span.from}–${span.to}`;
  };
  const gamesText = () =>
    `${fmt(profile().games)} ${plural(profile().games, "партия", "партии", "партий")}`;

  const ecoMax = () => profile().ecoGroups[0]?.games ?? 0;
  const tcKnown = () =>
    profile().tc.classical + profile().tc.rapid + profile().tc.blitz + profile().tc.bullet;

  let root: HTMLElement | undefined;
  onMount(() => root?.scrollIntoView({ block: "nearest" }));

  return (
    <section
      ref={root}
      class="profile-panel panel"
      aria-label={`Профиль игрока ${p.name}`}
    >
      <div class="profile-head">
        <div class="profile-head-main">
          <button type="button" class="btn-ghost profile-back" onClick={p.onClose}>
            ← Назад к поиску
          </button>
          <h2 class="profile-name">{p.name}</h2>
          <p class="profile-sub">
            <Show when={years()}>
              <span>{years()}</span>
              <span class="text-faint" aria-hidden="true">·</span>
            </Show>
            <span class="font-mono tabular-nums">{gamesText()}</span>
          </p>
        </div>
        <div class="profile-actions">
          <button
            type="button"
            class="btn profile-cta"
            onClick={() => p.onGames(p.name)}
          >
            Партии игрока
          </button>
          <Show when={fide()}>
            {(url) => (
              <a class="btn" href={url()} target="_blank" rel="noopener noreferrer">
                ФИДЕ-профиль
              </a>
            )}
          </Show>
        </div>
      </div>

      <div class="profile-blocks">
        <Show when={profile().rating.length > 0}>
          <section class="profile-block profile-block--wide">
            <h3 class="profile-block-title">Рейтинг</h3>
            <RatingChart points={profile().rating} />
          </section>
        </Show>

        <Show when={profile().total.games > 0}>
          <section class="profile-block">
            <h3 class="profile-block-title">Результаты по цветам</h3>
            <div class="profile-wdl">
              <Show when={profile().white.games > 0}>
                <WdlRow label="Белые" tally={profile().white} />
              </Show>
              <Show when={profile().black.games > 0}>
                <WdlRow label="Чёрные" tally={profile().black} />
              </Show>
            </div>
            <div class="profile-legend">
              <span>
                <i class="profile-swatch profile-swatch--win" aria-hidden="true" />
                Победы
              </span>
              <span>
                <i class="profile-swatch profile-swatch--draw" aria-hidden="true" />
                Ничьи
              </span>
              <span>
                <i class="profile-swatch profile-swatch--loss" aria-hidden="true" />
                Поражения
              </span>
            </div>
          </section>
        </Show>

        <Show when={profile().ecoGroups.length > 0}>
          <section class="profile-block">
            <h3 class="profile-block-title">Дебюты по ECO</h3>
            <div class="profile-eco">
              <For each={profile().ecoGroups}>
                {(group) => (
                  <EcoRow
                    group={group}
                    max={ecoMax()}
                    onPick={() => p.onEco(p.name, group.group)}
                  />
                )}
              </For>
            </div>
          </section>
        </Show>

        <Show when={profile().total.games > 0}>
          <section class="profile-block">
            <h3 class="profile-block-title">Контроль времени</h3>
            <div class="profile-tc">
              <Show when={tcKnown() > 0}>
                <div class="profile-tc-bar" role="presentation">
                  <For each={TC_BAR}>
                    {(item) => (
                      <Show when={profile().tc[item.key] > 0}>
                        <span
                          class={`profile-tc-seg profile-tc-seg--${item.key}`}
                          style={{ width: `${(profile().tc[item.key] / tcKnown()) * 100}%` }}
                          title={`${item.label}: ${fmt(profile().tc[item.key])}`}
                        />
                      </Show>
                    )}
                  </For>
                </div>
              </Show>
              <div class="profile-tc-grid">
                <For each={TC_ITEMS}>
                  {(item) => (
                    <div class="profile-tc-cell">
                      <span class="label">{item.label}</span>
                      <span class="stat-num profile-tc-num">
                        {item.key === "unknown" || !profile().tc[item.key]
                          ? "—"
                          : fmt(profile().tc[item.key])}
                      </span>
                    </div>
                  )}
                </For>
              </div>
            </div>
          </section>
        </Show>

        <Show when={profile().opponents.length > 0}>
          <section class="profile-block profile-block--wide">
            <h3 class="profile-block-title">Соперники</h3>
            <div class="profile-opps">
              <For each={profile().opponents}>
                {(opponent) => (
                  <OpponentRow opponent={opponent} onPick={() => p.onOpponent(opponent.name)} />
                )}
              </For>
            </div>
          </section>
        </Show>
      </div>
    </section>
  );
}

/* ------------------------------ Рейтинг ------------------------------ */

function RatingChart(props: { points: RatingPoint[] }) {
  const chart = createMemo(() => {
    const points = props.points;
    if (!points.length) return null;

    const W = 600;
    const H = 200;
    const left = 46;
    const right = W - 12;
    const top = 14;
    const bottom = H - 24;
    const plotW = right - left;
    const plotH = bottom - top;

    let minElo = Infinity;
    let maxElo = -Infinity;
    const xs: number[] = [];
    for (const point of points) {
      if (point.elo < minElo) minElo = point.elo;
      if (point.elo > maxElo) maxElo = point.elo;
      xs.push(Number(point.month.slice(0, 4)) * 12 + Number(point.month.slice(5, 7)));
    }
    const lo = minElo === maxElo ? minElo - 10 : minElo;
    const hi = minElo === maxElo ? maxElo + 10 : maxElo;

    const x0 = xs[0]!;
    const x1 = xs[xs.length - 1]!;
    const sx =
      x1 === x0
        ? (_x: number) => left + plotW / 2
        : (x: number) => left + ((x - x0) / (x1 - x0)) * plotW;
    const sy = (elo: number) => top + (1 - (elo - lo) / (hi - lo)) * plotH;

    const dots = points.map((point, index) => ({
      x: sx(xs[index]!),
      y: sy(point.elo),
      elo: point.elo,
      date: point.date,
    }));
    const line = dots
      .map((dot, index) => `${index ? "L" : "M"}${dot.x.toFixed(1)},${dot.y.toFixed(1)}`)
      .join(" ");

    return {
      left,
      right,
      top,
      bottom,
      line,
      dots,
      hLines: [0.25, 0.5, 0.75].map((t) => top + t * plotH),
      vLines: [0.25, 0.5, 0.75].map((t) => left + t * plotW),
      hiLabel: Math.round(hi),
      loLabel: Math.round(lo),
      yearFrom: points[0]!.month.slice(0, 4),
      yearTo: points[points.length - 1]!.month.slice(0, 4),
    };
  });

  return (
    <Show when={chart()}>
      {(g) => (
        <svg
          class="profile-chart"
          viewBox="0 0 600 200"
          role="img"
          aria-label={`Кривая рейтинга: ${props.points.length} ${plural(
            props.points.length,
            "точка",
            "точки",
            "точек",
          )}, от ${g().loLabel} до ${g().hiLabel} Elo`}
        >
          <g class="profile-chart-grid" aria-hidden="true">
            <For each={g().hLines}>
              {(y) => <line x1={g().left} x2={g().right} y1={y} y2={y} />}
            </For>
            <For each={g().vLines}>
              {(x) => <line x1={x} x2={x} y1={g().top} y2={g().bottom} />}
            </For>
          </g>

          <Show when={g().dots.length > 1}>
            <path class="profile-chart-line" d={g().line} aria-hidden="true" />
          </Show>

          <For each={g().dots}>
            {(dot) => (
              <circle class="profile-dot" cx={dot.x} cy={dot.y} r="2.6">
                <title>{`${dot.date} · ${dot.elo} Elo`}</title>
              </circle>
            )}
          </For>

          <g class="profile-chart-label" aria-hidden="true">
            <text x={g().left - 6} y={g().top + 4} text-anchor="end">
              {g().hiLabel}
            </text>
            <text x={g().left - 6} y={g().bottom} text-anchor="end">
              {g().loLabel}
            </text>
            <text x={g().left} y={g().bottom + 16} text-anchor="start">
              {g().yearFrom}
            </text>
            <Show when={g().yearTo !== g().yearFrom}>
              <text x={g().right} y={g().bottom + 16} text-anchor="end">
                {g().yearTo}
              </text>
            </Show>
          </g>
        </svg>
      )}
    </Show>
  );
}

/* ---------------------------- W / D / L ---------------------------- */

function WdlRow(props: { label: string; tally: Tally }) {
  const total = () => props.tally.games || 1;

  return (
    <div class="profile-wdl-row">
      <span class="profile-wdl-label">{props.label}</span>
      <div class="profile-wdl-bar">
        <For each={WDL_SEGMENTS}>
          {(segment) => (
            <Show when={props.tally[segment.key] > 0}>
              <span
                class={`profile-wdl-seg profile-wdl-seg--${segment.key}`}
                style={{ width: `${(props.tally[segment.key] / total()) * 100}%` }}
                title={`${segment.label}: ${fmt(props.tally[segment.key])}`}
              />
            </Show>
          )}
        </For>
      </div>
      <span class="profile-wdl-nums font-mono tabular-nums">
        <span class="profile-wdl-num--win">{fmt(props.tally.wins)}</span>
        <span class="text-faint"> / </span>
        <span class="profile-wdl-num--draw">{fmt(props.tally.draws)}</span>
        <span class="text-faint"> / </span>
        <span class="profile-wdl-num--loss">{fmt(props.tally.losses)}</span>
      </span>
    </div>
  );
}

/* ------------------------------ Дебюты ------------------------------ */

function EcoRow(props: { group: EcoGroupStat; max: number; onPick: () => void }) {
  const share = () => (props.max ? (props.group.games / props.max) * 100 : 0);
  const variations = () =>
    props.group.variations
      .slice(0, 4)
      .map((variation) => `${variation.eco} ${fmt(variation.games)}`)
      .join(" · ");

  return (
    <button
      type="button"
      class="profile-eco-row"
      onClick={props.onPick}
      title={`Партии игрока с дебютами группы ${props.group.group}`}
    >
      <span class="profile-eco-letter">{props.group.group}</span>
      <span class="profile-eco-bar">
        <span style={{ width: `${share()}%` }} />
      </span>
      <span class="profile-eco-count font-mono tabular-nums">{fmt(props.group.games)}</span>
      <span class="profile-eco-vars">{variations()}</span>
    </button>
  );
}

/* ----------------------------- Соперники ---------------------------- */

function OpponentRow(props: { opponent: OpponentStat; onPick: () => void }) {
  const balance = () => props.opponent.wins - props.opponent.losses;
  const balanceClass = () =>
    balance() > 0 ? "profile-opp-balance--pos" : balance() < 0 ? "profile-opp-balance--neg" : "";
  const balanceText = () => (balance() > 0 ? `+${balance()}` : `${balance()}`);

  return (
    <div
      class="profile-opp"
      title={`Победы ${props.opponent.wins} · ничьи ${props.opponent.draws} · поражения ${props.opponent.losses}`}
    >
      {/* Прозрачная кнопка-оверлей: вся строка (кроме ссылки на профиль) — «партии соперника». */}
      <button
        type="button"
        class="profile-opp-open"
        aria-label={`Профиль соперника: ${props.opponent.name}`}
        onClick={props.onPick}
      />
      <span class="profile-opp-name">
        <PlayerLink name={props.opponent.name} onOpen={() => props.onPick()} size="sm" />
      </span>
      <span class="profile-opp-games font-mono tabular-nums">
        {fmt(props.opponent.games)} {plural(props.opponent.games, "партия", "партии", "партий")}
      </span>
      <span class={`profile-opp-balance font-mono tabular-nums ${balanceClass()}`}>
        {balanceText()}
      </span>
    </div>
  );
}
