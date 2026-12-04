/**
 * Редактор позиции (E2): палитра фигур, собственная сетка 8×8, переключатель
 * хода. Наружу отдаёт FEN через onChange; о незаконной расстановке честно
 * предупреждает у себя — поиск по такому FEN блокирует родитель.
 *
 * Рокировки выводятся из расстановки: король на e1/e8 и ладья на углу —
 * право есть, ушла фигура — права нет. Взятие на проходе всегда пустое.
 */

import { For, Show, createEffect, createMemo, createSignal } from "solid-js";

import type { Color, Role, Square } from "chessops";
import { Board } from "chessops/board";
import { Chess } from "chessops/chess";
import { makeFen, parseFen } from "chessops/fen";
import { SquareSet } from "chessops/squareSet";

import { validateFen } from "../data/tree.ts";

interface Props {
  /** FEN от родителя (пустая строка — доска не задана). */
  fen: string;
  /** Вызывается с готовым FEN при каждой правке. */
  onChange: (fen: string) => void;
}

type Selection = { color: Color; role: Role } | "erase" | null;

const PALETTE_ROLES: { role: Role; letter: string; title: string }[] = [
  { role: "king", letter: "K", title: "Король" },
  { role: "queen", letter: "Q", title: "Ферзь" },
  { role: "rook", letter: "R", title: "Ладья" },
  { role: "bishop", letter: "B", title: "Слон" },
  { role: "knight", letter: "N", title: "Конь" },
  { role: "pawn", letter: "P", title: "Пешка" },
];

const SIDES: { color: Color; prefix: string; title: string }[] = [
  { color: "white", prefix: "w", title: "Белые" },
  { color: "black", prefix: "b", title: "Чёрные" },
];

const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"];
const RANKS = [7, 6, 5, 4, 3, 2, 1, 0];

const COLOR_RU: Record<Color, string> = { white: "Белые", black: "Чёрные" };

function pieceUrl(color: Color, letter: string): string {
  const prefix = color === "white" ? "w" : "b";
  return `/piece/cburnett/${prefix}${letter}.svg`;
}

/** Подпись фигуры для aria-label: «Белые Ферзь». */
function pieceTitle(piece: { color: Color; role: Role }): string {
  const entry = PALETTE_ROLES.find((r) => r.role === piece.role);
  return `${COLOR_RU[piece.color]} ${entry?.title ?? piece.role}`;
}

/** Права рокировки по расстановке: король на старте и ладья на углу. */
function autoCastlingRights(board: Board): SquareSet {
  let rights = SquareSet.empty();
  const corner = (color: Color, kingSquare: Square, corners: Square[]) => {
    if (board.kingOf(color) !== kingSquare) return;
    for (const square of corners) {
      const piece = board.get(square);
      if (piece && piece.color === color && piece.role === "rook") {
        rights = rights.with(square);
      }
    }
  };
  corner("white", 4, [0, 7]);
  corner("black", 60, [56, 63]);
  return rights;
}

export function PositionEditor(props: Props) {
  const initial = Chess.default();
  const [board, setBoard] = createSignal<Board>(initial.board.clone());
  const [turn, setTurn] = createSignal<Color>("white");
  const [halfmoves, setHalfmoves] = createSignal(0);
  const [fullmoves, setFullmoves] = createSignal(1);
  const [selected, setSelected] = createSignal<Selection>(null);

  /** FEN, который редактор отдал последним: эхо от родителя не перетирает сетку. */
  let lastEmitted = "";

  createEffect(() => {
    const fen = props.fen.trim();
    if (fen === lastEmitted) return;
    if (!fen) {
      // Родитель сбросил позицию — сетка возвращается к начальной расстановке.
      setBoard(Chess.default().board.clone());
      setTurn("white");
      setHalfmoves(0);
      setFullmoves(1);
      setSelected(null);
      return;
    }
    const parsed = parseFen(fen);
    if (!parsed.isOk) return;
    const setup = parsed.value;
    setBoard(setup.board.clone());
    setTurn(setup.turn);
    setHalfmoves(setup.halfmoves);
    setFullmoves(setup.fullmoves);
  });

  const currentFen = createMemo(() =>
    makeFen({
      board: board(),
      pockets: undefined,
      turn: turn(),
      castlingRights: autoCastlingRights(board()),
      epSquare: undefined,
      remainingChecks: undefined,
      halfmoves: halfmoves(),
      fullmoves: fullmoves(),
    }),
  );

  /** Предупреждение о расстановке, которую нельзя искать по дереву. */
  const problem = createMemo(() => {
    const check = validateFen(currentFen());
    return check.ok ? "" : check.error;
  });

  const publish = (
    nextBoard: Board,
    nextTurn: Color = turn(),
    nextHalfmoves: number = halfmoves(),
    nextFullmoves: number = fullmoves(),
  ) => {
    const fen = makeFen({
      board: nextBoard,
      pockets: undefined,
      turn: nextTurn,
      castlingRights: autoCastlingRights(nextBoard),
      epSquare: undefined,
      remainingChecks: undefined,
      halfmoves: nextHalfmoves,
      fullmoves: nextFullmoves,
    });
    lastEmitted = fen;
    setBoard(nextBoard);
    setTurn(nextTurn);
    setHalfmoves(nextHalfmoves);
    setFullmoves(nextFullmoves);
    props.onChange(fen);
  };

  /** Клик по клетке: поставить выбранную фигуру или стереть. */
  const paint = (square: Square) => {
    const selection = selected();
    const next = board().clone();
    if (!selection) return;
    if (selection === "erase") {
      if (!next.has(square)) return;
      next.take(square);
    } else {
      next.set(square, { color: selection.color, role: selection.role });
    }
    publish(next);
  };

  const clearBoard = () => {
    setSelected(null);
    publish(Board.empty(), turn(), 0, 1);
  };

  const resetBoard = () => {
    setSelected(null);
    const start = Chess.default();
    publish(start.board.clone(), "white", 0, 1);
  };

  const setTurnTo = (color: Color) => {
    if (turn() === color) return;
    publish(board(), color);
  };

  return (
    <div class="pos-editor">
      <div class="pos-editor-palette" role="group" aria-label="Палитра фигур">
        <For each={SIDES}>
          {(side) => (
            <div class="pos-editor-side">
              <span class="pos-editor-side-label">{side.title}</span>
              <For each={PALETTE_ROLES}>
                {(entry) => {
                  const active = () => {
                    const selection = selected();
                    return (
                      selection !== null &&
                      selection !== "erase" &&
                      selection.color === side.color &&
                      selection.role === entry.role
                    );
                  };
                  return (
                    <button
                      type="button"
                      class="pos-editor-piece"
                      classList={{ "pos-editor-piece--active": active() }}
                      aria-pressed={active()}
                      aria-label={`${side.title}: ${entry.title}`}
                      onClick={() =>
                        setSelected({ color: side.color, role: entry.role })
                      }
                    >
                      <img
                        src={pieceUrl(side.color, entry.letter)}
                        alt=""
                        draggable={false}
                      />
                    </button>
                  );
                }}
              </For>
            </div>
          )}
        </For>
        <button
          type="button"
          class="pos-editor-piece pos-editor-eraser"
          classList={{ "pos-editor-piece--active": selected() === "erase" }}
          aria-pressed={selected() === "erase"}
          aria-label="Ластик: убрать фигуру с клетки"
          onClick={() => setSelected("erase")}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="M4 17.5 13.5 8l5 5-6.5 6.5H7L4 17.5Z"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linejoin="round"
            />
            <path d="M4 19.5h16" stroke="currentColor" stroke-width="1.6" />
          </svg>
        </button>
      </div>

      <div class="pos-editor-board">
        <div class="pos-grid" role="grid" aria-label="Сетка редактора позиции">
          <For each={RANKS}>
            {(rank) => (
              <div class="pos-grid-row" role="row">
                <span class="pos-grid-coord" aria-hidden="true">
                  {rank + 1}
                </span>
                <For each={FILES}>
                  {(_, file) => {
                    const square = (rank * 8 + file()) as Square;
                    const piece = createMemo(() => board().get(square));
                    const light = (rank + file()) % 2 === 1;
                    return (
                      <button
                        type="button"
                        role="gridcell"
                        class="pos-cell"
                        classList={{
                          "pos-cell--light": light,
                          "pos-cell--dark": !light,
                        }}
                        aria-label={`${FILES[file()]}${rank + 1}: ${
                          piece() ? pieceTitle(piece()!) : "пусто"
                        }`}
                        onClick={() => paint(square)}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          const next = board().clone();
                          if (!next.has(square)) return;
                          next.take(square);
                          publish(next);
                        }}
                      >
                        <Show when={piece()}>
                          {(p) => {
                            const role = PALETTE_ROLES.find((r) => r.role === p().role);
                            return (
                              <img
                                class="pos-cell-img"
                                src={pieceUrl(p().color, role?.letter ?? "P")}
                                alt={pieceTitle(p())}
                                draggable={false}
                              />
                            );
                          }}
                        </Show>
                      </button>
                    );
                  }}
                </For>
              </div>
            )}
          </For>
          <div class="pos-grid-row pos-grid-row--files" role="row">
            <span class="pos-grid-coord" aria-hidden="true" />
            <For each={FILES}>
              {(file) => (
                <span class="pos-grid-coord pos-grid-file" aria-hidden="true">
                  {file}
                </span>
              )}
            </For>
          </div>
        </div>
      </div>

      <div class="pos-editor-tools">
        <div class="pos-editor-turn" role="group" aria-label="Чей ход">
          <button
            type="button"
            class="btn pos-editor-tool"
            aria-pressed={turn() === "white"}
            onClick={() => setTurnTo("white")}
          >
            Ход белых
          </button>
          <button
            type="button"
            class="btn pos-editor-tool"
            aria-pressed={turn() === "black"}
            onClick={() => setTurnTo("black")}
          >
            Ход чёрных
          </button>
        </div>
        <div class="pos-editor-buttons">
          <button type="button" class="btn pos-editor-tool" onClick={clearBoard}>
            Очистить
          </button>
          <button type="button" class="btn pos-editor-tool" onClick={resetBoard}>
            Начальная расстановка
          </button>
        </div>
      </div>

      <Show when={problem()}>
        <p class="pos-editor-warn">
          Такую позицию нельзя искать: {problem()}.
        </p>
      </Show>
    </div>
  );
}
