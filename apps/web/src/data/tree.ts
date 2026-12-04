/**
 * Дебютное дерево позиций (задача D3-2).
 *
 * tree.json — сводка первых K полуходов (K = 7 в текущей сборке): узел держит
 * счётчики, топ-20 id (индексы строк meta.json) и детей до глубины K. Узлы
 * глубины K с продолжениями помечены `seg: 1`: их дети лежат отдельным чанком
 * `/data/tree/<uci-путь через ->.json` (полное поддерево до maxd полуходов).
 *
 * Оба файла — статика, сгенерированная тем же прогоном build-index.mjs, что и
 * meta.json: индексы ids и содержимое дерева валидны только парой одной сборки.
 * tree.json грузится один раз (модульный кеш), лениво — при первом открытии
 * панели поиска по позиции, а не на старте приложения.
 */

import { boardEquals } from "chessops/board";
import { Chess } from "chessops/chess";
import { makeFen, parseFen } from "chessops/fen";
import { Material } from "chessops/setup";
import { parseUci } from "chessops/util";
import type { Position } from "chessops";

/** Узел дерева: последовательность uci-ходов от начальной позиции. */
export interface TreeNode {
  /** партий, прошедших через позицию */
  n: number;
  /** результаты этих партий */
  w: number;
  d: number;
  l: number;
  /** max и среднее (we+be) по партиям с известным Elo */
  emax: number;
  eavg: number;
  /** топ до 20 индексов строк meta.json */
  ids: number[];
  /** дети: uci-ход → узел (глубины < k) */
  c?: Record<string, TreeNode>;
  /** 1 — дети вынесены в чанк /data/tree/<путь>.json */
  seg?: 1;
}

/** Корень: дерево целиком до глубины k. */
export interface TreeRoot extends TreeNode {
  /** глубина, на которой tree.json обрывается в чанки */
  k: number;
  /** максимальная глубина дерева в полуходах */
  maxd: number;
}

/** Глубина дерева по умолчанию — до загрузки корня (maxd в данных = 12). */
export const TREE_PLY_LIMIT = 12;

let treeDoc: TreeRoot | null = null;
let treeRequest: Promise<TreeRoot> | null = null;

/** Корень уже в памяти (можно не показывать индикатор загрузки). */
export function treeReady(): boolean {
  return treeDoc !== null;
}

/** Загружает корень дерева. Один fetch на вкладку, повторный вызов — кеш. */
export function loadTree(): Promise<TreeRoot> {
  if (treeDoc) return Promise.resolve(treeDoc);
  if (!treeRequest) {
    treeRequest = fetch("/data/tree.json")
      .then((res) => {
        if (!res.ok) throw new Error(`tree.json: HTTP ${res.status}`);
        return res.json() as Promise<TreeRoot>;
      })
      .then((doc) => {
        treeDoc = doc;
        return doc;
      })
      .catch((err: unknown) => {
        // Ошибку не запоминаем: следующее открытие панели попробует снова.
        treeRequest = null;
        throw err;
      });
  }
  return treeRequest;
}

/** Сколько чанков держим в памяти: путь пользователя редко глубоко ветвится. */
const CHUNK_CACHE = 64;

const chunks = new Map<string, Promise<Record<string, TreeNode>>>();

function loadChunk(name: string): Promise<Record<string, TreeNode>> {
  const cached = chunks.get(name);
  if (cached) return cached;
  const request = fetch(`/data/tree/${name}.json`)
    .then((res) => {
      if (!res.ok) throw new Error(`чанк ${name}: HTTP ${res.status}`);
      return res.json() as Promise<Record<string, TreeNode>>;
    })
    .catch((err: unknown) => {
      chunks.delete(name);
      throw err;
    });
  chunks.set(name, request);
  if (chunks.size > CHUNK_CACHE) {
    for (const key of chunks.keys()) {
      if (key === name) continue;
      chunks.delete(key);
      break;
    }
  }
  return request;
}

/** Результат поиска узла по uci-пути. */
export interface TreeMatch {
  /** undefined — такой позиции в дереве нет */
  node: TreeNode | undefined;
  /** пришлось догрузить чанк (нужен индикатор загрузки) */
  fromChunk: boolean;
}

/**
 * Узел по uci-пути. Путь длиннее k требует чанк — о начале загрузки сообщаем
 * через onChunk (UI рисует индикатор на время запроса).
 */
export async function findPosition(
  path: readonly string[],
  onChunk?: () => void,
): Promise<TreeMatch> {
  const root = await loadTree();
  const k = Math.max(0, Math.min(root.k ?? 0, path.length));
  let node: TreeNode | undefined = root;
  for (let depth = 0; depth < k; depth++) {
    node = node.c?.[path[depth]!];
    if (!node) return { node: undefined, fromChunk: false };
  }
  if (path.length <= k) return { node, fromChunk: false };

  // Глубже k: дети узла-сегмента лежат в чанке с именем его собственного пути.
  const name = path.slice(0, k).join("-") || "root";
  onChunk?.();
  const chunk = await loadChunk(name);
  let cur: TreeNode | undefined = chunk[path[k]!];
  for (let depth = k + 1; depth < path.length; depth++) {
    cur = cur?.c?.[path[depth]!];
    if (!cur) return { node: undefined, fromChunk: true };
  }
  return { node: cur, fromChunk: true };
}

/* ------------------------------------------------------------------ */
/* E2: общая валидация FEN и поиск пути по дереву                       */
/* ------------------------------------------------------------------ */

/** Результат проверки FEN: каноническая запись или честная причина. */
export type FenCheck = { ok: true; fen: string } | { ok: false; error: string };

const FEN_ERROR_RU: Record<string, string> = {
  ERR_FEN: "не хватает полей — нужно 6: расстановка, ход, рокировки, взятие на проходе, полуходы, номер хода",
  ERR_BOARD: "не читается расстановка фигур",
  ERR_POCKETS: "фигуры в запасе — это не классические шахматы",
  ERR_TURN: "цвет хода должен быть «w» или «b»",
  ERR_CASTLING: "не читаются права рокировки",
  ERR_EP_SQUARE: "не читается поле взятия на проходе",
  ERR_REMAINING_CHECKS: "не читается счётчик шахов",
  ERR_HALFMOVES: "счётчик полуходов должен быть числом",
  ERR_FULLMOVES: "номер хода должен быть числом",
  ERR_EMPTY: "на доске нет фигур",
  ERR_OPPOSITE_CHECK: "сторона, которая не ходит, под шахом — так не бывает",
  ERR_PAWNS_ON_BACKRANK: "пешка стоит на первой или последней горизонтали",
  ERR_KINGS: "нужен ровно один король каждого цвета",
  ERR_VARIANT: "позиция из варианта шахмат — не поддерживается",
};

/**
 * Проверка FEN для поля ввода и редактора (chessops не экспортирует
 * validateFen): разбор, легальность расстановки (Chess.fromSetup) и
 * собственные лимиты — больше 9 ферзей или 8 пешек у одного цвета не бывает.
 * При успехе возвращает каноническую запись (счётчики сохраняются как в FEN).
 */
export function validateFen(input: string): FenCheck {
  const fen = input.trim();
  if (!fen) return { ok: false, error: "введите FEN" };
  const parsed = parseFen(fen);
  if (!parsed.isOk) {
    const code = parsed.error.message;
    return { ok: false, error: FEN_ERROR_RU[code] ?? `не разобрать FEN (${code})` };
  }
  const setup = parsed.value;
  const legal = Chess.fromSetup(setup);
  if (!legal.isOk) {
    const code = legal.error.message;
    return { ok: false, error: FEN_ERROR_RU[code] ?? `нелегальная позиция (${code})` };
  }
  for (const color of ["white", "black"] as const) {
    const queens = setup.board.pieces(color, "queen").size();
    if (queens > 9) {
      return { ok: false, error: `${queens} ферзей у одного цвета — больше 9 не бывает` };
    }
    const pawns = setup.board.pieces(color, "pawn").size();
    if (pawns > 8) {
      return { ok: false, error: `${pawns} пешек у одного цвета — больше 8 не бывает` };
    }
  }
  return { ok: true, fen: makeFen(setup) };
}

/** Найденный путь: uci-ходы от стандартного старта до узла дерева. */
export interface FenPath {
  /** ходы от стартовой позиции; пусто — сама стартовая позиция */
  path: string[];
  node: TreeNode;
}

const ROLES = ["pawn", "knight", "bishop", "rook", "queen", "king"] as const;

/**
 * Материал цели должен быть «вложен» в текущий: фигуры не восстанавливаются.
 * Лишние фигуры придётся съесть, а за полуход бывает не больше одного взятия:
 * если не хватает полуходов, ветка отпадает (для почти пустых целей это
 * отсекает дерево сразу, а не после полного перебора).
 */
function materialCovers(position: Position, target: Material, pliesLeft: number): boolean {
  const have = Material.fromBoard(position.board);
  let capturesNeeded = 0;
  for (const color of ["white", "black"] as const) {
    for (const role of ROLES) {
      const surplus = have[color][role] - target[color][role];
      if (surplus < 0) return false;
      // Короли не бьются — в счёт будущих взятий не идут.
      if (role !== "king") capturesNeeded += surplus;
    }
  }
  return capturesNeeded <= pliesLeft;
}

/** Совпадение позиции: расстановка, ход и права рокировки (ep не в счёт). */
function samePosition(position: Position, target: Position): boolean {
  return (
    position.turn === target.turn &&
    position.castles.castlingRights.equals(target.castles.castlingRights) &&
    boardEquals(position.board, target.board)
  );
}

/**
 * Путь от стандартного старта к позиции FEN по дебютному дереву (DFS до
 * TREE_PLY_LIMIT полуходов). Отсечения: материал цели не покрывается текущей
 * позицией — ветка отпадает целиком; права рокировки цели уже потеряны —
 * тоже. Возвращает первый найденный путь и узел либо null. Невалидный FEN —
 * исключение с русским текстом (поле ввода проверяет validateFen заранее).
 * Дерево грузится лениво; между пачками узлов управление отдаётся браузеру.
 */
export async function findFenPath(fen: string): Promise<FenPath | null> {
  const check = validateFen(fen);
  if (!check.ok) throw new Error(check.error);
  const parsed = parseFen(check.fen);
  if (!parsed.isOk) throw new Error("FEN не разобрался");
  const legal = Chess.fromSetup(parsed.value);
  if (!legal.isOk) throw new Error("FEN нелегален");
  const target = legal.value;

  const root = await loadTree();
  const k = Math.max(0, root.k ?? 0);
  const targetMaterial = Material.fromBoard(target.board);
  const targetRights = target.castles.castlingRights;

  // Всё, что нельзя догнать за лимит полуходов, отсекается ещё до загрузки дерева.
  if (!materialCovers(Chess.default(), targetMaterial, TREE_PLY_LIMIT)) return null;

  let visited = 0;

  /** Дети узла: до глубины k — из tree.json, глубже — из чанка сегмента. */
  const children = async (node: TreeNode, path: string[]): Promise<Array<[string, TreeNode]>> => {
    if (path.length < k) return Object.entries(node.c ?? {});
    if (path.length === k && node.seg === 1) {
      const chunk = await loadChunk(path.join("-") || "root");
      return Object.entries(chunk);
    }
    return Object.entries(node.c ?? {});
  };

  const dfs = async (
    node: TreeNode,
    position: Position,
    path: string[],
  ): Promise<FenPath | null> => {
    if (samePosition(position, target)) return { path: [...path], node };
    if (path.length >= TREE_PLY_LIMIT) return null;
    for (const [uci, child] of await children(node, path)) {
      const move = parseUci(uci);
      if (!move) continue;
      const next = position.clone();
      if (!next.isLegal(move)) continue;
      next.play(move);
      // Право рокировки потеряно навсегда — цель с этим правом недостижима.
      if (!targetRights.subsetOf(next.castles.castlingRights)) continue;
      // Полуход уже сделан: остаётся TREE_PLY_LIMIT - (path.length + 1).
      if (!materialCovers(next, targetMaterial, TREE_PLY_LIMIT - (path.length + 1))) continue;
      visited += 1;
      if (visited % 2000 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
      const found = await dfs(child, next, [...path, uci]);
      if (found) return found;
    }
    return null;
  };

  return dfs(root, Chess.default(), []);
}
