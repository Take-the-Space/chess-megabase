/**
 * Имя игрока + иконка-человек: оба элемента открывают профиль (E-UX).
 *
 * Иконка — inline SVG (stroke=currentColor), без библиотек иконок. Кнопка
 * иконки имеет зону клика 40×40, но занимает в строке ~20px (padding через
 * отрицательные margin) — на мобильном попасть легко, имя не съедается.
 * Контейнер не рвёт строку: длинное имя обрезается ellipsis'ом.
 */

export interface PlayerLinkProps {
  /** каноническое имя из данных («Фамилия,Имя») */
  name: string;
  /** клик по имени или иконке — открыть профиль */
  onOpen: (name: string) => void;
  /** sm — иконка чуть меньше (профиль, плотные строки) */
  size?: "sm" | "md";
}

export function PlayerLink(props: PlayerLinkProps) {
  const open = () => props.onOpen(props.name);

  return (
    <span class={`player-link ${props.size === "sm" ? "player-link--sm" : ""}`}>
      <button
        type="button"
        class="lib-card-name player-link-name"
        title={`Профиль: ${props.name}`}
        onClick={open}
      >
        {props.name}
      </button>
      <button
        type="button"
        class="player-link-icon"
        aria-label={`Открыть профиль: ${props.name}`}
        title={`Профиль: ${props.name}`}
        onClick={open}
      >
        <svg
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="10" cy="6.6" r="3.1" />
          <path d="M4.2 16.8c.9-3.1 3.1-4.9 5.8-4.9s4.9 1.8 5.8 4.9" />
        </svg>
      </button>
    </span>
  );
}
