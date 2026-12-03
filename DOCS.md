# DOCS — chess-megabase

Веб-приложение для поиска по шахматной мегабазе (131 019 уникальных партий):
поиск по игрокам/турнирам, фильтры по цвету/контролю/результату, просмотр партий
на интерактивной доске.

Прод: https://tts-chess-megabase.iosurun.workers.dev/app/

## Запуск локально

```bash
pnpm install          # один раз
pnpm --filter web dev # дев-сервер Astro (apps/web)
pnpm --filter web build  # прод-сборка в apps/web/dist
pnpm --filter web typecheck  # tsc -p tsconfig.check.json (проверка типов)
node scripts/qa-smoke.mjs   # смоук-тест поиска/фильтров: 31 проверка против apps/web/public/data/meta.json
```

Требования: Node >= 20, pnpm 10 (workspace: `apps/web` + пакеты `packages/*`).

Смоук-тест запускается без сборки и без браузера: он импортирует
`apps/web/src/data/library.ts` напрямую (Node >= 22, type stripping) и сверяет
поиск/фильтры с текущим `meta.json` — состав и порядок выдачи кириллицы,
фолбэки, AND-фильтры, честный счётчик. Проверка приложения в сборке —
`npx wrangler dev` (SPA-режим воркера, `http://127.0.0.1:8787/app/`).

## Деплой

Cloudflare Workers, конфиг `wrangler.jsonc` в корне:

```bash
npx wrangler deploy
```

Статика (включая `apps/web/dist` и `apps/web/public/data/meta.json`) отдаётся
воркером; деплой не трогает данные индекса — он пересобирается только если
меняется источник мегабазы.

## Архитектура

- **Фронт:** Astro 7 (static output) + Solid.js (`LibraryApp.tsx` — весь UI
  поиска и доски), UnoCSS, шахматная доска на собственном рендере (`ChessBoard`).
- **Индекс:** `apps/web/public/data/meta.json` — компактный JSON на 131 019
  партий (21.52 МБ, бюджет — < 25 MiB). Ключи строк: `i` (id), `w`/`b`
  (белые/чёрные), `r` (результат), `d` (дата AAAA.ММ.ДД), `e` (турнир), `eco`,
  `p` (полуходы), `we`/`be` (Elo сторон, 0 если нет тега), `t` (контроль
  времени: classical/rapid/blitz/bullet/unknown).
- **Кеш индекса:** IndexedDB (`chess-megabase` → store `meta`) по ETag: при
  загрузке делается HEAD-запрос, если ETag совпал с кешем — индекс читается
  офлайн из IDB, иначе качается по сети и кладётся в кеш.
- **Тела партий:** PGN тянутся с спящего Sailbox-а (`BOX_URL` в
  `apps/web/src/data/library.ts`, wake-on-demand) с ретраями до ~20 попыток
  (бокс просыпается десятки секунд); статус пробуждения показывается в UI.
- **Поиск** (`searchGames` в `apps/web/src/data/library.ts`), два пути:
  - **Латинский (исходный):** substring по `w b e` в нижнем регистре; скоринг:
    совпадение в начале строки / после пробела или запятой → 2, иначе → 1;
    сортировка по дате (новые сверху), потом по score; лимит результатов (в UI
    — 60, с debounce 180 мс).
  - **Кириллический:** включается, если в запросе есть `[а-яё]`. Pass 1 —
    транслит запроса по таблице `CYR` (щ→shch, ж→zh, х→kh, ц→ts, ч→ch, ш→sh,
    й→y, ю→yu, я→ya, ъ/ь→"" и т.д.). Pass 2 — фонетическая редукция `reduceLatin`
    **обеих** сторон (запроса и хейстеков): свёртка диграфов/букв так, чтобы
    транслит и оригинальная латиница дали одинаковую форму
    (shch/sch→s, zh→z, kh→k, ts/tz→k, ch/ck/c→k, sh→s, ja/ya/ia→a, ju/yu→u,
    j/y→i, iy→i, x→ks, w→v). Пример: «Карлсен» → `karlsen` = reduce("Carlsen").
    Редуцированные хейстеки (`${w} ${b} ${e}`.toLowerCase() → reduce) строятся
    лениво при первом кириллическом запросе и кешируются на уровне модуля
    (`reducedCache`, привязан к identity массива rows). Скоринг/сортировка/лимит
    — те же, что в латинском пути. Запрос, состоящий из одних «ъ/ь» (после
    транслита — пустые термы), возвращает 0 результатов (guard).
  - **Фолбэк на редуцированный поиск:** если латинский (нередуцированный)
    проход дал 0 хитов при непустом запросе, автоматически выполняется
    редуцированный скан того же запроса (`nq = reduceLatin(q)`, транслит не
    нужен — кириллица уже ушла в свою ветку) по `reducedHays(rows)` с тем же
    скорингом/сортировкой/лимитом. Логика скана живёт в общей функции
    `scanReduced(rows, hays, nq, limit)`, её используют обе ветки.
    Примеры: «Bakrot» → Bacrot (559 партий), «Martinez Alkantara» →
    Martinez Alcantara (538). «Karlsen» — **не** фолбэк: plain-поиск находит
    1 реального игрока Karlsen, а фолбэк запускается только при полном нуле.
    «Карлсен» идёт кириллическим путём, как раньше. Запросы с >0 хитов
    обычного поиска работают байт-в-байт прежним путём, ни одного лишнего
    скана.
  - **Стоимость фолбэка:** первый фолбэк-запрос (как и первый кириллический)
    платит ~400–600 мс за построение редуцированного индекса — один раз за
    сессию, дальше `reducedCache` переиспользуется.
- **Empty state:** если запрос непуст и ничего не нашлось, в панели «Партии»
  показывается «Ничего не найдено. Попробуйте другую транскрипцию имени…».

## Фильтрация «Белые / Чёрные»

Структурная фильтрация по цвету (компонент `FilterBar.tsx` + `LibraryApp.tsx`,
данные в `library.ts`):

- **Индекс игроков** (`playerIndex`): однопроходный Map «имя → {партий белыми,
  партий чёрными}» по всем строкам meta.json, кеш привязан к identity массива
  rows. На текущем индексе — 11 272 уникальных имён, строится за ~30 мс.
- **Автодополнение** (`suggestPlayers`): совпадения по имени в обеих ролях,
  без учёта регистра, кириллица через ту же нормализацию, что в `searchGames`
  (транслит + двойная фонетическая редукция: «Карлсен» находит «Carlsen,M»).
  Сортировка: префикс > подстрока, затем по суммарному числу партий. В dropdown
  — до 8 подсказок с числом партий, подсветкой совпавшей части, клавиатурой
  (↑↓ Enter Esc) и полным aria-набором (combobox/listbox/activedescendant).
- **Выборка** (`filterGames(rows, {white, black, query, tc, result}, limit, offset)`):
  `white` матчит только белых (`row.w`), `black` — только чёрных (`row.b`),
  `query` — свободный текст по «белые + чёрные + турнир» (кириллица + редуциро-
  ванный путь, как в searchGames), `tc` — контроль времени, `result` — результат
  (0-1/1-0/1/2-1/2). Все условия соединяются по AND. Сортировка по дате desc.
  Пустые все фильтры → `{total: 0}` (не весь индекс). `searchGames` не изменён —
  им работает поле «Турнир или уточнение».
- **UI:** поля «Белые» (основное) и «Чёрные» (опциональное, placeholder «любой
  соперник») + кнопка ⇄ (поменять местами) и × у заполненного поля (очистить,
  фокус возвращается в поле). Выбор подсказки применяет фильтр сразу; правка
  полей — с дебаунсом 200 мс. Счётчик честный: total без лимита, ru-формы
  («1 партия / 2 партии / 5 партий найдено»). Пагинация по 60 с кнопкой
  «Показать ещё». Поле «Турнир или уточнение» — прежний свободный поиск.
- **Состояния:** пустые поля → подсказка «Укажите игрока…»; 0 результатов →
  «Ничего не найдено» + совет про транскрипцию; ошибка индекса → «Повторить».
- **URL:** фильтры синхронизируются в `?w=&b=&tc=&result=` (в дополнение к
  `&game=`) через `history.replaceState` и восстанавливаются при загрузке
  страницы (поддерживаются и старые ссылки только с `?w=&b=`).
- **Мобильная раскладка:** на 360px поля в столбец, dropdown не обрезается,
  шрифт инпутов 16px (защита от iOS-зума в Telegram WebView), горизонтального
  скролла нет.
- **Просмотрщик не затронут:** клавиши доски (←→ Home End пробел M) глушатся
  при фокусе в полях фильтров и dropdown-навигации, но работают при фокусе
  на body.
- **QA (02.12.2026):** сборка/typecheck зелёные; Node-регресс `searchGames`
  52/52 byte-identical + кириллица 22/22; E2E 14 сценариев + 8 доп. проверок
  (пара из подсказок, `?game=`-автозагрузка, ошибка индекса + «Повторить»,
  клавиши вне полей, только «Чёрные») — PASS, консоль без ошибок;
  detect.mjs — 0 находок. Счётчики UI сходятся с Node (в актуальном индексе:
  Carlsen белыми 4 345, чёрными 4 242).
- **QA (03.12.2026, после D1a, индекс 131 019):** смоук
  `node scripts/qa-smoke.mjs` — 31/31 (кириллица по составу и порядку против
  независимого редуктора SPEC, фолбэки, AND-фильтры с честным total:
  Carlsen белыми 4 361, пара Carlsen–Morozevich 16, Carlsen+blitz 1 919,
  Carlsen+ничья 1 094); E2E на wrangler dev — 27/27 (tc-сегменты
  classical 61 455 / rapid 18 581 / blitz 46 691 / bullet 3 546, честный
  счётчик, `?tc=`/`?result=`-восстановление, 360px, консоль чистая);
  проверка ошибки индекса → «Повторить» и recovery — PASS;
  `?game=`-автозагрузка, клавиши доски, только «Чёрные» — PASS;
  detect.mjs (avoid-ai-design) — 0 находок; meta.json 21.52 МБ < 25 MiB;
  IndexedDB-кеш (`chess-megabase` → store `meta`) заполняется по ETag
  (HEAD-запрос, wrangler отдаёт ETag и `max-age=0, must-revalidate`).

## Фильтры «Контроль» и «Результат» (задача C)

Третий блок фильтров в `FilterBar.tsx` — сегментные кнопки:

- **Контроль** (`[role="group"][aria-label="Контроль"]`): Все / Классика /
  Рапид / Блиц / Буллет. Значение `tc` = `'' | classical | rapid | blitz |
  bullet` — точное сравнение с полем `tc` строки meta.json.
- **Результат** (`aria-label="Результат"`): Все / 1–0 / Ничья / 0–1.
  Значение `result` = `'' | 1-0 | draw | 0-1` — точное сравнение с `row.r`.
- Фильтры соединяются с white/black/query по AND; счётчик «N партий найдено» —
  честный total без лимита 60.
- **URL:** `?tc=blitz`, `?result=0-1` и их комбинации с `?w=&b=&game=`
  восстанавливаются при загрузке и синхронизируются через `replaceState`.
- **Читаемость второй строки** в списках партий: цвет `#94a7b4`
  (`rgb(148,167,180)`, токен `--kit-muted`), размер ≥ 12px — вторая строка
  (турнир · дата · контроль) остаётся читаемой на тёмном фоне и не сливается
  с первой на ширине 360px (проверено E2E: строки не слипаются и не рвутся
  при 360px).

# Контроль времени (tc): классификация и распределение (задача C)

## Откуда берётся tc

Классификатор `classifyTc` в `scripts/build-index.mjs` (конфиг
`scripts/tc-map.json`) на этапе сборки индекса пишет в meta.json поле `tc`.
Порядок правил (строго по SPEC, включая QA C5-фикс):

1. **Реальный TimeControl** (`scripts/tc-broadcast.json`, id → raw TC —
   backfill из lichess dumps, 284/483 broadcast-строк, 0 конфликтов):
   `seconds = base*60 + 40*inc`, затем пороги.
2. **chess.com-категория**: `e = «Chess.com online (bullet|blitz|rapid)»` —
   категория берётся из имени события напрямую.
3. **Exact-оверрайды** (`tc-map.json → exact`): по точному имени события
   (Knockout Combined → unknown — смешанный формат).
3.5. **Simul/correspondence → unknown** (`patternsAfter`) — ЯВНО ДО
   паттернов: QA поймал, что паттерн `online|internet` по `s` перебивал
   simul («Internet USCF Simul» размечался rapid); явный маркер в имени
   события сильнее площадки.
4. **Паттерны** (`tc-map.patterns`) по `s` (URL/площадка) и `e` в порядке
   файла: bullet/relampago → bullet, G5/banter/speed/titled/arena → blitz,
   blindfold/rapid/online/pro league/EWC/GCL/meltwater-тур → rapid,
   4NCL/olymp → classical и т.д.
5. **patternsAfter-остатки** (correspondence → unknown).
6. **default: classical** (pgnmentor-коллекции — отобранные OTB-события).

Пороги: `seconds < 180` → bullet; `< 550` → blitz; `< 3600` → rapid;
иначе classical. Примеры: 1+1 = 100s → bullet, 3+0 = 180s → blitz,
5+1 = 340s → blitz, 10+0 = 600s → rapid, 15+10 = 1300s → rapid,
45+30 = 3900s → classical.

Примеры классификации событий (смоук QA): World Blitz 2019 → blitz;
Bullet Chess Winners 2023 → bullet; Corus A → classical; chess.com Speed
Chess 2023 → blitz; Titled Arena Apr 3rd 2021 → blitz; GCT Rapid
YourNextMove → rapid; World Rapid 2024 → rapid; Amber Blindfold → rapid;
Total Chess WC Tour Pilot Knockout Combined → unknown; Simul → unknown.

## Распределение в текущем meta.json (131 019 партий)

| tc | партий |
|---|---|
| classical | 61 455 |
| blitz | 46 691 |
| rapid | 18 581 |
| bullet | 3 546 |
| unknown | 746 |

unknown — это в основном симульные партии (486) и события без TC.

## QA (03.12.2026, задача C)

- Сборка + typecheck зелёные; Node-смоук классификатора: 11 событий + 4
  пороговых TC + все 217 реальных TimeControl из `scripts/tc-broadcast.json`
  против meta — PASS (0 мисматчей).
- E2E локально (wrangler dev :4321): 27/27 — сегменты tc кликаются, счётчик
  сходится с независимым пересчётом из meta.json (classical 61 188, rapid
  18 495, blitz 45 863, bullet 3 536), AND-комбинации (Carlsen+blitz+1-0 =
  1 356, Carlsen+rapid+1-0 = 389), `?tc=blitz` → 1 914 и `?result=0-1` →
  36 373 восстанавливаются, Carlsen белыми 4 345, пара Carlsen–Morozevich
  (белыми) 16, «Показать ещё» 63 → 120, 360px, консоль 0 errors, вторая
  строка #94a7b4 ≥ 12px.
- E2E на проде: 17/17 — прод ещё на сборке задачи B (без tc-сегментов и без
  tc в meta, все t=unknown); tc-проверки там помечены «ожидаемо пропущено»
  до следующего деплоя.

## Известные ограничения

- Первый кириллический поиск платит ~600 мс за построение редуцированного
  индекса (131k строк, один раз за сессию/перезагрузку страницы).
- Фонетика не идеальна: «Раджабов» (radzabov vs Radjabov→radabov) и
  «Дин Лижэнь» (lizen vs liren) не матчатся.
- Латинские опечатки: «Karlsen» вместо «Carlsen» находится частично — обычный
  поиск возвращает 1 реального игрока Karlsen (фолбэк при этом не запускается),
  а прочие редуцированные варианты латиницы («Bakrot» → Bacrot, «Martinez
  Alkantara» → Martinez Alcantara) находятся через фолбэк на редуцированный
  поиск при 0 хитов.
- Украинские/белорусские буквы (і, ї, є, ґ, ў) не входят в таблицу транслита —
  запросы с ними ищутся только по латинской части.
- Тела партий доступны, только пока Sailbox-библиотека проснулась; после долгого
  простоя первая загрузка партии занимает время на пробуждение.

---

# Пайплайн чистки данных (задача A)

## Что делает `scripts/build-index.mjs`

Однокомандный пайплайн без зависимостей (Node ≥ 18), ~18 секунд:

1. **Вход**: `.data-source/*.pgn` (24 исходные коллекции, снятые с бокса
   `/data/canonical`) и `.data-source/index.jsonl` (115 142 строки
   `{id,src,off,len,w,b,we,be,r,d,e,s,eco,plies}`).
2. **Канонизация имён** по глоссарию `scripts/players.json`:
   - `manual` — ручные решения по якорям и неоднозначным группам;
   - беззапятые имена («Ding Liren») → «ПервыйТокен,Остальное», кроме
     `noCommaKeep` (движки, команды, онлайн-хэндлы);
   - отрезание суффиксов федераций (CHN/NED/GER/…);
   - авто-слияние префиксов внутри одной фамилии (784 группы, например
     «Kramnik,V» → «Kramnik,Vladimir»); имена с `:`/`/` не сливаются;
   - канонический формат — «Фамилия,Имя» **без пробела** после запятой
     (`x.replace(/,\s+/g, ",")`): именно так `tidyName`/`normalizeName`
     приложения сравнивают имена, иначе фильтр ломается.
3. **Дедупликация**: ключ `canonical(W)|canonical(B)|Date|sha256(movetext)`;
   хранитель — лексикографически минимальный id; удалённые id пишутся в
   `index.jsonl` как алиасы (тот же `src/off/len`). 17 573 дубля, все
   кросс-файловые; уникальных партий — 97 569.
4. **Выход** (`.data-out/`): `canonical/*.pgn` (тела байт-в-байт равны
   исходникам, кроме тегов `[White]/[Black]`; не-ASCII имена кодируются
   обратно в cp1252), `index.jsonl` (97 569 + 17 573 алиаса = 115 142 строк),
   `meta.json` (97 569 строк), `report.json` (числа до/после по якорям,
   слитые группы имён).

## Архитектура пайплайна

```
.data-source/                     .data-out/                       куда идёт
├─ *.pgn (24 коллекции) ──┐
└─ index.jsonl (115 142) ─┴─ scripts/build-index.mjs ──┬─ canonical/*.pgn ────→ бокс /data/canonical
   scripts/players.json (глоссарий)                    ├─ index.jsonl (115 142) → бокс /data/index.jsonl
                                                       ├─ meta.json (97 569) ───→ apps/web/public/data/
                                                       └─ report.json           → только для отчёта
```

Дальше два независимых таргета:

- **Прод (Cloudflare Workers)** — только статика: `meta.json` зашит в сборку
  (`public/data/`), деплоится `wrangler deploy`. Все поиски/фильтры работают
  по meta.json целиком на клиенте.
- **Бокс (Sail Sailbox)** — тела PGN: `server.py` держит
  `canonical/*.pgn` + `index.jsonl`, при старте пересобирает `library.sqlite`,
  отдаёт `GET /g/<id>` (тело партии, нужен заголовок `x-db-key`) и
  `GET /stats`. Фронт обращается к боксу только за телами партий
  (`?game=<id>`, включая алиасы удалённых дублей) — подсказки и фильтры
  с бокса не зависят.

Инварианты, на которых всё держится: id партий не меняются; алиас-строка в
index.jsonl указывает на `src/off/len` **выжившей** партии (проверено: все
17 573 алиаса указывают на локацию хранителя); тела в canonical отличаются
от исходных байт-в-байт только строками `[White]/[Black]`.

## Как задеплоить результат

```bash
node scripts/build-index.mjs                     # пересборка (.data-out/)
cp .data-out/meta.json apps/web/public/data/meta.json
pnpm --filter web build && ./node_modules/.bin/tsc -p apps/web/tsconfig.check.json
sail box resume sb_15ca5b18-9463-491a-81ae-07f260ec300e
sail box cp -r --user 0:0 .data-out/canonical sb_...:/data/stage-canonical
sail box cp --user 0:0 .data-out/index.jsonl sb_...:/data/index.new.jsonl
# на боксе: mv stage-canonical → canonical, swap index.jsonl,
# rm library.sqlite, перезапуск python3 /data/server.py (пересоберёт sqlite)
# проверка бокса (x-db-key обязателен):
#   curl -s -H "x-db-key: <ключ>" https://<box>/stats        # должно быть 115142 games
#   curl -s -H "x-db-key: <ключ>" https://<box>/g/<alias-id> # PGN выжившей партии
./node_modules/.bin/wrangler deploy              # meta.json — статический ассет
# проверка прода: ETag /data/meta.json изменился; /app/ открывается,
# ?game=<alias> и ?game=<хранитель> грузят партию без ошибок в консоли
sail box pause sb_...
```

## Фолбэк алиасов на фронтенде

meta.json содержит только уникальные id; старые ссылки `?game=<alias>` на
удалённые дубликаты обслуживает `LibraryApp.pickAliasGame`: id нет в
meta.json → тело партии берётся с бокса по алиасу, метаданные собираются из
заголовков PGN. Функции `library.ts` (searchGames/suggestPlayers/filterGames)
не изменялись — канонизацию выполняют данные.

## Результат чистки

97 569 уникальных партий из 115 142 (−17 573 дубля); варианты имён
9 277 → 8 403. Числа до→после по всем 24 якорям — в `.data-out/report.json`.
Смоук на проде: подсказка «Карлсен» 7 819, фильтр Белые=«Carlsen, Magnus»
3 959 = строкам meta; Белые=«Anand,Viswanathan» 2 160 счётчика = 2 158
строк + 2 командные игры Pro-Biz Cup (составное имя
«Anand,Viswanathan:Borgialli,Mihail Harasic», substring-семантика фильтра).

# Задача B: расширение базы — новые якоря + свежие партии (2026-07…2026-12)

## Источники данных и лицензии

| Источник | Что | Лицензия / условия |
|---|---|---|
| pgnmentor.com | полные карьеры 10 новых якорей (как старые 24 коллекции) | free for personal use — источник указывается здесь; коммерческое использование недопустимо |
| database.lichess.org/broadcast/ | дампы `lichess_db_broadcast_2026-07..2026-11.pgn.zst` (~116 MB) — OTB-партии | CC-BY-SA 1.0 (указана в этом DOCS) |
| api.chess.com/pub/player/{u}/games/{YYYY}/{MM} | онлайн-партии верифицированных аккаунтов якорей | открытый pubdata API, публикуемые данные |

TWIC (theweekinchess.com/zips, ~2 MB/неделя) рассматривался как запасная
альтернатива lichess-дампам для OTB и в пайплайн не включён.

## Инжест-скрипты и идемпотентность

- `scripts/ingest-pgnmentor.mjs` — карьеры новых якорей из
  `.data-new/pgnmentor/<Name>/<Name>.pgn` в `.data-source`.
- `scripts/ingest-broadcasts.mjs` — OTB из lichess-дампов: матч по фамилии
  (без разделителей) + префикс имени, гейт Elo ≥ 2500 якорной стороны
  (без-Elo партии отбрасываются), нормализация movetext (комментарии стрипаются,
  номера ходов схлопываются). Свежие OTB-партии: 1693 (дампы 2026-07…11).
- `scripts/ingest-chesscom.mjs` — онлайн-архивы 12 верифицированных аккаунтов
  (magnuscarlsen, hikaru, firouzja2003, fabianocaruana, lyonbeast, levonaronian,
  lachesisq, gukeshdommaraju, rpragchess, juditpolgar, peterleko, gmwso),
  username переписывается в каноническое имя, e = «Chess.com online (<time_class>)»,
  s = online. Свежие онлайн-партии: 5099.
- Идемпотентность: `.data-new/broadcast-state.json` (ключ — GameURL broadcast,
  1693 записи) и `.data-new/chesscom-state.json` (ключ — URL партии, 5099
  записей) хранят уже инжестнутое; повторный запуск скрипта не создаёт дублей.
  `.data-new/` не коммитится, это рабочий state инжеста.

## Якоря

34 коллекции в базе = 24 старых + 10 новых (pgnmentor): Gukesh,D ·
Erigaisi,Arjun · Praggnanandhaa,R · Abdusattorov,Nodirbek · Karpov,Anatoly ·
Tal,Mihail · Polgar,Judit · Duda,J · Wei,Yi · Yu,Yangyi (все raw-варианты
пинованы в `scripts/players.json`). 35-й якорь Vidit,S отложен: на pgnmentor
его нет, его 467 партий уже в базе как соперник.

## Свежесть (фактическая картина по 34 якорям, meta.json)

Свежие партии 2026-07…12 есть у 27 якорей; без свежих — 7 легенд, не
играющих сейчас (karpov, kasparov, kramnik, morozevich, polgarj, svidler,
tal — у них нет верифицированных chess.com-аккаунтов и матчей в дампах с
Elo ≥ 2500). Онлайн (chess.com) покрыт по 2026-12 включительно; lichess-дампы
заканчиваются 2026-11, поэтому декабрь 2026 в OTB-сегменте пока не покрыт —
закрывается следующим месячным дампом или TWIC (~2 MB/неделя) как запасной
канал. Максимум по якорям (OTB+online): caruana 1057, nakamura 2040
(кап 2000/якорь по chess.com достигнут), firouzja 508, vachierlagrave 434.

## Новый формат build-index.mjs (правка под CRLF)

pgnmentor отдаёт коллекции с CRLF. `scripts/build-index.mjs` после правки:

- **CRLF-нормализация в дедупе:** normMovetext нормализует `\r` до сплита
  заголовков — иначе заголовки партий не парсятся и дедуп-ключ (белые|чёрные|
  дата|movetext) не собирается; без правки дубли pgnmentor×lichess×chess.com
  оставались бы в базе.
- **Пересчёт plies на билде:** plies считается по фактическому movetext тела
  (pgnmentor-CRLF-строки до правки получали plies=0).
- Итог пересборки: 153 052 строк индекса → 129 828 уникальных партий +
  23 224 алиаса удалённых дублей; meta.json 17.85 MB (< лимита 25 MiB).

## Деплой и приёмка (фактически)

Бокс sb_15ca5b18 (pgn-library): canonical + index.jsonl залиты, server.py
поднялся, `/stats` → 153 052 games. `wrangler deploy` — версия b2f27e26;
ETag `/data/meta.json` обновился (`3dcfca2624e5821c49fffa229abef9d4`),
прод-смоук: «Карлсен» 4 345, доска рендерит, консоль без ошибок, старые и
новые `?game=` живы. Бокс после работы — pause.

# Задача D1a: Elo/раунд в meta + пилот TWIC (2026-12-03)

## Что изменилось в данных

- **Elo в meta.json:** `we`/`be` (int, 0 если тега нет в PGN). Покрытие
  (обе стороны > 0): 127 965/131 019 (97.7%); по источникам kept: broadcast
  99.6%, chesscom 100%, pgnmentor 97.5%.
- **Раунд:** только в index.jsonl (`ro`), в meta НЕ включён — с `ro` meta
  22.48 МБ (превышение бюджета 22 МБ), без `ro` — 21.52 МБ.
- Формат meta: плоский массив игр `{i,w,b,r,d,e,eco,p,tc,we,be}`;
  filterGames/searchGames не менялись.

## TWIC-пилот (лицензия и правила)

Лицензия TWIC (theweekinchess.com/twic): «TWIC magazine is free for personal
use only. All rights are reserved.» → полный бэкфилл НЕ разрешён. Выполнен
только пилот: 8 выпусков twic1666–1673 (ноябрь 2026), 1506 партий по 21 якорю
(caruana/erigaisi 174, duda 170, nakamura 157…). Продолжение канала — только
после явного разрешения правообладателя.

`scripts/ingest-twic.mjs` (идемпотентный):
- state `.data-new/twic-state.json` (sha1 → префикс), повторный запуск — 0 дублей
  (проверено: skipped=1506=written);
- id `{якорь}-NNNNN`, якоря из `scripts/players.json`;
- TC нормализуется `normTwicTc` в `scripts/tc-broadcast.json` (формат «мин+инк»):
  «90/30+30:0»→«60+0», «40/5400+30:1800+30»→«120+30», «G/90; +30»→«90+30»,
  «1h30»→«90min», кавычки→сек; 53 варианта TC корпуса нормализуются;
- CRLF-файлы TWIC нормализуются при чтении (`\r\n`→`\n`);
- пустой TimeControl (19 151 партия корпуса) → нет записи → classifyTc по
  паттернам события/default.

Категории TWIC-партий: blitz 901 / classical 336 / rapid 131 / bullet 10 /
без записи 128 (пустой TC-тег). Остаточная неточность: «Total Chess Pilot KO
1–6» (144 партии, «180+2») классифицированы classical вместо blitz — в Event
нет «Blitz», правка классификатора отложена.

## Пересборка и релиз (фактически)

- meta.json: 131 019 игр, 22 564 123 б (21.52 МБ); tc: classical 61 455 /
  blitz 46 691 / rapid 18 581 / bullet 3 546 / unknown 746 (не вырос).
- Бокс sb_15ca5b18 (pgn-library): canonical (34 .pgn) + index.jsonl
  (154 558 строк) залиты, library.sqlite пересобрана, `/stats` → 154 558
  games; тела WCh-2026 (Sindarov–Gukesh, Elo 2782/2710) и TWIC-партий
  отдаются по оффсетам.
- Сборка: `pnpm --filter web build` + `tsc` — OK. E2E локально 27/27,
  прод-смоук 20/20, `?game=gukesh-02445` — доска рендерит, консоль чистая.
- `wrangler deploy`: версия 97267230-acf5-43fa-b6c8-486e06eea11f; ETag meta
  `c58a9196…` → `9e467cda…`.
- Коммит 3ee60e1 → main.
