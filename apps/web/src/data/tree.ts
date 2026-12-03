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
