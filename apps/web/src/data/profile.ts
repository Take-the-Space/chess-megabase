/**
 * Профиль игрока: однопроходная агрегация по индексу метаданных (MetaRow[]).
 *
 * Никаких сетевых запросов и пересборок: всё считается из тех же строк, что
 * уже лежат в памяти. Результат кешируется по identity массива rows + имени —
 * повторное открытие профиля бесплатно (как playerCache в library.ts).
 */

import type { MetaRow, TcCategory } from "./library.ts";

/** Группа ECO — первая буква кода дебюта. */
export type EcoGroup = "A" | "B" | "C" | "D" | "E";

/** Счёт партий: всего (включая незавершённые `*`) + W/D/L. */
export interface Tally {
  games: number;
  wins: number;
  draws: number;
  losses: number;
}

/** Соперник: каноническое имя и личный счёт партий. */
export interface OpponentStat extends Tally {
  name: string;
}

/** Точка рейтинговой кривой: месяц и последний известный в нём Elo. */
export interface RatingPoint {
  /** YYYY.MM */
  month: string;
  /** дата партии, из которой взят Elo (YYYY.MM.DD) */
  date: string;
  elo: number;
}

/** Код ECO и число партий. */
export interface VariationStat {
  eco: string;
  games: number;
}

/** ECO-группа: счёт и топ вариаций внутри неё. */
export interface EcoGroupStat {
  group: EcoGroup;
  games: number;
  /** до 8 самых частых кодов ECO этой группы */
  variations: VariationStat[];
}

/**
 * Всё, что нужно панели профиля. Пустые блоки UI не рисует: `rating` пуст без
 * Elo, `ecoGroups` содержит только непустые группы и т.д.
 */
export interface ProfileData {
  name: string;
  /** число партий игрока любым цветом */
  games: number;
  /** годы карьеры по валидным датам; null — ни одной валидной даты */
  years: { from: number; to: number } | null;
  white: Tally;
  black: Tally;
  total: Tally;
  /** рейтинговая кривая по месяцам, по возрастанию времени */
  rating: RatingPoint[];
  /** до 10 соперников по числу партий */
  opponents: OpponentStat[];
  /** только непустые группы, по убыванию числа партий */
  ecoGroups: EcoGroupStat[];
  /** распределение по контролю времени */
  tc: Record<TcCategory, number>;
}

const ECO_GROUPS: readonly EcoGroup[] = ["A", "B", "C", "D", "E"];

/** Промежуточный результат однопроходной агрегации (до сортировок). */
interface Aggregate {
  white: Tally;
  black: Tally;
  from: number;
  to: number;
  opponents: Map<string, OpponentStat>;
  ecoCounts: Map<string, number>;
  tc: Record<TcCategory, number>;
  /** ключ — ГГГГММ одним числом: числовые ключи в Map в разы дешевле строковых. */
  monthly: Map<number, { date: string; day: number; elo: number }>;
}

/**
 * Горячий цикл: один проход по rows, точное совпадение канонического имени.
 * Намеренно без хелперов и регулярок, а пост-обработка вынесена отдельно:
 * бюджет — 50 мс на 131k, и код функции влияет на время первого вызова.
 */
function aggregate(rows: MetaRow[], name: string): Aggregate {
  const white: Tally = { games: 0, wins: 0, draws: 0, losses: 0 };
  const black: Tally = { games: 0, wins: 0, draws: 0, losses: 0 };
  const opponents = new Map<string, OpponentStat>();
  const ecoCounts = new Map<string, number>();
  const tc: Record<TcCategory, number> = {
    classical: 0,
    rapid: 0,
    blitz: 0,
    bullet: 0,
    unknown: 0,
  };
  const monthly = new Map<number, { date: string; day: number; elo: number }>();
  let from = 0;
  let to = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const asWhite = row.w === name;
    if (!asWhite && row.b !== name) continue;

    // 1/0 для W/L/D с точки зрения игрока; `*` даёт ноль везде (только games).
    const r = row.r;
    const win = r === (asWhite ? "1-0" : "0-1") ? 1 : 0;
    const loss = r === (asWhite ? "0-1" : "1-0") ? 1 : 0;
    const draw = r === "1/2-1/2" ? 1 : 0;
    const tally = asWhite ? white : black;
    tally.games++;
    tally.wins += win;
    tally.draws += draw;
    tally.losses += loss;

    // Год: Number("????") = NaN — маска и мусор отсеиваются сравнением.
    const ds = row.d;
    const year = Number(ds.slice(0, 4));
    const goodYear = year >= 1000 && year <= 3000;
    if (goodYear) {
      if (!from || year < from) from = year;
      if (!to || year > to) to = year;
    }

    const opp = asWhite ? row.b : row.w;
    let opponent = opponents.get(opp);
    if (!opponent) {
      opponent = { name: opp, games: 0, wins: 0, draws: 0, losses: 0 };
      opponents.set(opp, opponent);
    }
    opponent.games++;
    opponent.wins += win;
    opponent.draws += draw;
    opponent.losses += loss;

    if (row.eco) ecoCounts.set(row.eco, (ecoCounts.get(row.eco) ?? 0) + 1);

    tc[row.tc ?? "unknown"]++;

    // Кривая: Elo своего цвета, только известный (>0) и только с валидным
    // месяцем; в месяце остаётся последняя по дате партия. День «??» — маска,
    // тоже даёт 0: партия уступает любой другой в этом месяце.
    const elo = asWhite ? row.we : row.be;
    if (goodYear && elo !== undefined && elo > 0 && ds.charCodeAt(4) === 46) {
      const month = Number(ds.slice(5, 7));
      if (month >= 1 && month <= 12) {
        const hi = ds.charCodeAt(8) - 48;
        const lo = ds.charCodeAt(9) - 48;
        const day = hi >= 0 && hi <= 9 && lo >= 0 && lo <= 9 ? hi * 10 + lo : 0;
        const key = year * 100 + month;
        const prev = monthly.get(key);
        if (!prev || day >= prev.day) monthly.set(key, { date: ds, day, elo });
      }
    }
  }

  return { white, black, from, to, opponents, ecoCounts, tc, monthly };
}

/**
 * Сравнение строк по коду символа: для ASCII (месяцы YYYY.MM, коды ECO, имена)
 * даёт устойчивый порядок без ленивой инициализации ICU, которую тянет
 * localeCompare — на холодном старте это десятки миллисекунд.
 */
function cmpStr(x: string, y: string): number {
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Пост-обработка агрегата: сортировки, топы и итоговый ProfileData. */
function finishProfile(name: string, a: Aggregate): ProfileData {
  const months = [...a.monthly.keys()].sort((x, y) => x - y);
  const rating: RatingPoint[] = [];
  for (let i = 0; i < months.length; i++) {
    const key = months[i]!;
    const point = a.monthly.get(key)!;
    const mm = key % 100;
    rating.push({
      month: `${Math.floor(key / 100)}.${mm < 10 ? "0" : ""}${mm}`,
      date: point.date,
      elo: point.elo,
    });
  }

  const topOpponents = [...a.opponents.values()]
    .sort((x, y) => y.games - x.games || cmpStr(x.name, y.name))
    .slice(0, 10);

  const ecoGroups: EcoGroupStat[] = [];
  for (const group of ECO_GROUPS) {
    let games = 0;
    const variations: VariationStat[] = [];
    for (const [eco, n] of a.ecoCounts) {
      if (eco[0] !== group) continue;
      games += n;
      variations.push({ eco, games: n });
    }
    if (!games) continue;
    variations.sort((x, y) => y.games - x.games || cmpStr(x.eco, y.eco));
    variations.length = Math.min(variations.length, 8);
    ecoGroups.push({ group, games, variations });
  }
  ecoGroups.sort((x, y) => y.games - x.games || cmpStr(x.group, y.group));

  const total: Tally = {
    games: a.white.games + a.black.games,
    wins: a.white.wins + a.black.wins,
    draws: a.white.draws + a.black.draws,
    losses: a.white.losses + a.black.losses,
  };

  return {
    name,
    games: total.games,
    years: a.from && a.to ? { from: a.from, to: a.to } : null,
    white: a.white,
    black: a.black,
    total,
    rating,
    opponents: topOpponents,
    ecoGroups,
    tc: a.tc,
  };
}

/** Кеш профилей: привязан к identity массива rows (как playerCache). */
let profileCache: { rows: MetaRow[]; profiles: Map<string, ProfileData> } | null = null;

/**
 * Профиль игрока по точному каноническому имени. Считается один раз на пару
 * (массив rows, имя), дальше отдаётся из кеша. Неизвестное имя — пустой профиль
 * с нулями (UI просто не рисует пустые блоки).
 */
export function buildProfile(rows: MetaRow[], name: string): ProfileData {
  const who = name.trim();
  if (!profileCache || profileCache.rows !== rows) {
    profileCache = { rows, profiles: new Map() };
  }
  const cached = profileCache.profiles.get(who);
  if (cached) return cached;
  const profile = finishProfile(who, aggregate(rows, who));
  profileCache.profiles.set(who, profile);
  return profile;
}
