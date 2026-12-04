/**
 * Таб «Игроки» (E3): поиск игрока с подсказками как в FilterBar и топ-50
 * игроков базы по числу партий.
 *
 * Поиск переиспользует PlayerField (suggestPlayers, кириллица через ту же
 * редукцию); выбор подсказки или Enter открывает профиль тем же openProfile,
 * что и PlayerLink в выдаче. Топ считается topPlayers (кеш по ссылке rows)
 * и рисуется без виртуализации: 50 строк, каждая — PlayerLink + счётчик.
 * Панель монтируется лениво (E1), так что агрегация идёт при первом открытии.
 */

import { For, Show, createMemo, createSignal } from "solid-js";

import { suggestPlayers, topPlayers, type MetaRow } from "../data/library.ts";
import { PlayerField } from "./FilterBar.tsx";
import { PlayerLink } from "./PlayerLink.tsx";

export interface PlayersTabProps {
  rows: MetaRow[];
  /** открыть профиль по каноническому имени (тот же openProfile, что в выдаче) */
  onOpen: (name: string) => void;
}

/** «Carlsen, Magnus» → «Carlsen,Magnus»: индекс хранит имена без пробела после запятой. */
function canonicalName(src: string): string {
  return src.replace(/\s*,\s*/g, ",").replace(/\s+/g, " ").trim();
}

export function PlayersTab(props: PlayersTabProps) {
  const [typed, setTyped] = createSignal("");
  /** Честное сообщение, когда Enter не нашёл игрока в базе. */
  const [note, setNote] = createSignal("");

  const top = createMemo(() => topPlayers(props.rows, 50));

  const pick = (name: string) => {
    setTyped(name);
    setNote("");
    props.onOpen(name);
  };

  /** Enter без выбранной подсказки: находим ближайшее имя или честно сообщаем. */
  const submit = () => {
    const query = canonicalName(typed());
    if (!query) return;
    const hit = suggestPlayers(props.rows, query, 1)[0];
    if (hit) pick(hit.name);
    else setNote(`«${typed().trim()}» в базе не нашёлся — уточните написание.`);
  };

  return (
    <div class="panel players-tab p-3">
      <h2 class="section-title">Игроки</h2>

      <PlayerField
        id="players-search"
        label="Найти игрока"
        placeholder="Например, Carlsen, Magnus"
        value={typed()}
        rows={props.rows}
        onText={(value) => {
          setTyped(value);
          setNote("");
        }}
        onPick={pick}
        onClear={() => {
          setTyped("");
          setNote("");
        }}
        onSubmit={submit}
      />

      <Show when={note()}>
        <p class="players-note" role="status">
          {note()}
        </p>
      </Show>

      <div class="players-top">
        <div class="players-top-head">
          <h3 class="players-top-title">Топ игроков базы</h3>
          <span class="players-top-cap">по числу партий</span>
        </div>

        <Show
          when={top().length > 0}
          fallback={<p class="players-note">Данных базы пока нет — список появится после загрузки.</p>}
        >
          <ol class="players-list" aria-label="Топ игроков базы по числу партий">
            <For each={top()}>
              {(player, index) => (
                <li class="players-row">
                  <span class="players-rank" aria-hidden="true">
                    {index() + 1}
                  </span>
                  <span class="players-name">
                    <PlayerLink name={player.name} onOpen={pick} />
                  </span>
                  <span
                    class="players-games"
                    title={`${player.games.toLocaleString("ru")} партий: ${player.white.toLocaleString("ru")} за белых, ${player.black.toLocaleString("ru")} за чёрных`}
                  >
                    {player.games.toLocaleString("ru")}
                  </span>
                </li>
              )}
            </For>
          </ol>
        </Show>
      </div>
    </div>
  );
}
