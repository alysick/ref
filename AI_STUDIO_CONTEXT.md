# Refresher — Контекст проекта для Google AI Studio

Этот документ описывает архитектуру, карту файлов, ключевые инварианты и ограничения среды запуска проекта **Refresher** (Deadlock Match & Profile Analytics). Прочитайте его целиком перед любыми правками кода.

## 1. Назначение проекта

**Refresher** — full-stack веб-приложение для:
- мониторинга свежих матчей **Deadlock** (AppID `1422450`) через `api.deadlock-api.com`;
- отслеживания онлайн-статуса игроков в Steam (`GetPlayerSummaries`, `radar_pool`, «Онлайн-радар»);
- оценки стоимости публичных инвентарей Steam (**CS2** `730`, **Dota 2** `570`, **Rust** `252490`) через Lolz Market Steam-Value API с фолбэком на прямой Steam Inventory через HTTP/SOCKS5-прокси;
- управления пулом Steam-аккаунтов (вход по `login:password + .maFile`/TOTP и QR через `steam-session`, авто-настройка приватности и статуса «Невидимка», авто-ротация прокси);
- автоматической и ручной отправки заявок в друзья с синхронизацией ника/аватара из метаданных матча, контролем лимитов Steam и авто-отменой по таймауту холда;
- живых Steam ЛС в реальном времени через SSE с полным досье игрока и синхронизируемыми заметками операторов;
- 6-шаговой аналитики воронки конверсии (`Матчи -> Проверено -> Порог $ -> Заявки -> Приняли -> Ответили в ЛС`).

## 2. Стек и требования к среде

- **Runtime:** Node.js **22+** (ESM, `"type": "module"`).
- **Backend:** TypeScript 5.9, Fastify 5, `@fastify/cors`, `@fastify/static`, SQLite (`node:sqlite` с фолбэком на `better-sqlite3`, режим WAL), `undici` 7.
- **Steam-стек:** `steam-user` 5, `steam-totp` 2, `steamcommunity` 3.50, `steam-session`, `qrcode`.
- **Frontend:** React 19, Vite 7, TypeScript 5.9, Tailwind CSS 3, `lucide-react`.
- **Real-time:** Server-Sent Events (`/api/events`).
- **Порты по умолчанию:** Backend `http://127.0.0.1:3001` (настраивается через `PORT` и `HOST`), Vite dev server `http://127.0.0.1:5173` (проксирует `/api` на `127.0.0.1:3001`).

## 3. Важное ограничение Google AI Studio и рабочий процесс

Браузерная песочница Google AI Studio Build **не умеет нативно запускать**:
- TCP/CM-сокеты Steam (`steam-user`);
- локальную базу SQLite (`node:sqlite` / `better-sqlite3`);
- прокси-туннелирование HTTP/HTTPS/SOCKS4/SOCKS5 (`ProxyAgent`, `socks-proxy-agent`).

Поэтому правильный сценарий работы:
1. Подключите этот GitHub-репозиторий к Google AI Studio (или загрузите контекст + нужные файлы).
2. Используйте AI Studio для чтения кода, проектирования изменений, правок во фронтенде (`src/`) и бэкенде (`server/`, `shared/`) и синхронизации изменений обратно в GitHub.
3. Реальный запуск, проверку живого Steam-пула и интеграционные тесты выполняйте локально на **Node.js 22+** (`npm run dev` или `npm run build && npm start`) либо на VPS с Node.js.
4. Не переписывайте серверную логику на браузерные моки, не удаляйте `steam-user`, SQLite или `undici`, если пользователь явно не попросил сделать отдельную демо-сборку.

## 4. Карта файлов проекта

### Общие типы и утилиты
- `shared/types.ts` — контракты API/SSE, `AppSettings`, `FeedCard`, `RadarPoolRow`, `SteamAccountPublic`, `SteamChatRecord`, `DispatchEventRecord`, `AnalyticsSnapshot`, `DEFAULT_SETTINGS`, `DEFAULT_RANKS`, а также чистые функции `countryCodeToMacroRegion` и `formatRegionAndCountry`.

### Backend (`server/`)
- `server/index.ts` — точка входа Fastify, раздача статики из `dist/`, SSE `/api/events`, все REST-эндпоинты (`/api/bootstrap`, `/api/status`, `/api/settings`, `/api/feed`, `/api/feed/lookup-steamid`, `/api/logs`, `/api/stream/poll-now`, `/api/radar/*`, `/api/analytics`, `/api/proxies/*`, `/api/accounts/*`, `/api/chats/*`, `/api/dispatch/*`).
- `server/db.ts` — слой SQLite (`node:sqlite` / `better-sqlite3`, WAL), авто-миграции, таблицы `app_settings`, `asset_cache`, `price_cache`, `seen_matches`, `radar_pool`, `inventory_cache`, `feed_entries` (с `event_time_ms` и сортировкой по свежести), `check_logs`, `analytics_events`, `steam_accounts`, `steam_chats`, `steam_messages`.
- `server/eventBus.ts` — SSE hub, широковещательная рассылка событий и запись логов в SQLite.
- `server/httpProxyPool.ts` — парсинг HTTP/HTTPS/SOCKS4/SOCKS5 прокси, health-мониторинг (`alive`/`dead`/`cooldown`), `pickWorkingProxy`, тестирование доступности и пинга.
- `server/steamClient.ts` — обёртка над Steam Web API (`GetPlayerSummaries`, `ResolveVanityURL`), конвертация `account_id <-> steamId64` через `BigInt(accountId) + 76561197960265728n`, парсеры идентификаторов и ссылок Steam.
- `server/valuationEngine.ts` — адаптивный token-aware ограничитель параллельности для Lolz Market Steam-Value API, short-circuit для режима `BY_GAME_OR`, параллельный `Promise.all` для `TOTAL_USD`, кэширование цен и защита от кэширования частичных ошибок на 18 ч.
- `server/deadlockProducer.ts` — опрос `/v1/matches/recently-fetched` (и опционально `/v1/matches/active`), кэш героев/рангов на 24 ч, независимый `Retry-After` по группам эндпоинтов, обогащение `/v1/matches/metadata`, `normalizeRegion`, `inferMatchRegionFromSummaries` (определение региона по большинству `loccountrycode` участников матча), детальная разбивка отсева в логах.
- `server/deadlockRadar.ts` — управление `radar_pool`, непрерывный параллельный пул воркеров оценки, отсечение фонового `radar_backfill` от основной ленты, «Онлайн-радар» Steam (переходы входа/выхода из Deadlock с 12 ч кулдауном), ручной поиск `lookupPlayerByQuery`.
- `server/steamPool.ts` — пул Steam-аккаунтов (`steam-user` + `steam-totp` + `steamcommunity` + `steam-session`), QR-авторизация, генерация 2FA TOTP, per-IP очередь веб-запросов `webRequestQueueByIp`, прямая отправка `ajaxsetprivacy/` и `actions/FileUploader` через `undici` с заголовками Chrome 131 / `Sec-Fetch-*` (и ручным multipart для SOCKS4/5), массовая настройка приватности и «Невидимки» (`privacy_applied_at`), защита принятых холдов (`accepted`), watchdog зависших переподключений (>45 с, бэкофф `15с -> 30с -> 60с -> 180с`, макс. 5 попыток), обработка `AccessDenied` / `friendRelationship`, синхронизация досье чатов.
- `server/friendDispatcher.ts` — очередь авто- и ручной отправки заявок в друзья (`DeadlockFriendDispatcher`), жёсткая проверка свежести при постановке в очередь и прямо перед отправкой, выбор пресета из участников матча с дедупликацией ников/SteamID, round-robin выбор аккаунта, карантин IP при `EResult 84` (включая `__DIRECT__`), 2-бот верификация для `EResult 15/17/24`.
- `server/searchPauseController.ts` — runtime-автопауза поиска при отсутствии свободных аккаунтов Steam без перезаписи пользовательских флагов `matchStreamEnabled` / `onlineRadarEnabled` в SQLite.

### Frontend (`src/`)
- `src/App.tsx` — каркас приложения, загрузка `/api/bootstrap`, SSE-подписка, сортировка входящих `feed_card` по свежести, пагинация «Показать ещё 100», переключатель тёмной/светлой темы.
- `src/api.ts` — типизированный клиент REST API и форматтеры (`formatUsd`, `formatMatchAge`, `formatModeLabel`, `formatSteamPresence`, `pinLookupCardFirst`).
- `src/index.css` — Liquid Glass CSS-переменные (тёмная чёрно-сине-белая и светлая бежево-зелёная темы), класс `.rank-obscurus-text`.
- `src/components/FeedTab.tsx` — лента матчей и радара, поиск по SteamID с закреплением #1, фильтры, статус авто-паузы, ручная отправка заявок, раскрываемый состав матча, пагинация, правая колонка «Лог проверок».
- `src/components/ChatsTab.tsx` — диалоги Steam ЛС в реальном времени и правое досье игрока (без блока логов и без кнопок шаблонов быстрых сообщений).
- `src/components/AccountsTab.tsx` — управление пулом Steam-аккаунтов, импорт `login:pass` + `.maFile`, QR-вход, массовая кнопка приватности и «Невидимки» с живым прогрессом, сброс прокси, отображение `privacyLastError`, `lastConnectionError` и `КД аватара: X мин`.
- `src/components/HistoryTab.tsx` — поиск и фильтрация по `radar_pool`, импорт списка ID, ручная переоценка, экспорт CSV/JSON.
- `src/components/AnalyticsTab.tsx` — 6-шаговая воронка конверсии (24 ч и всё время, с разбивкой `свежие / база`), таблица по аккаунтам, состояние диспетчера, разбивка по режимам, источникам и рангам.
- `src/components/SettingsTab.tsx` — ключи Steam Web API и Lolz API, пул прокси с проверкой, лимиты заявок и холдов, тумблер авто-паузы поиска, тема.

### Тесты (`tests/`)
- `tests/analytics.test.ts` — 44 unit-теста (`node:test` + `tsx`), покрывающие конвертацию SteamID, фильтры, оценку инвентарей, адаптивный лимитер, прокси-пул, диспетчер заявок, WAF-обход через `undici`, свежесть авто-отправки, авто-паузу, жёсткую отмену, приватность, досье чатов, определение региона, изоляцию `radar_backfill`, `avatarCooldownUntil` и watchdog переподключения.

## 5. Ключевые инварианты (не ломать при доработках)

1. **Дизайн и UI:**
   - Стиль Liquid Glass: тёмная чёрно-сине-белая и светлая бежево-зелёная темы.
   - **Без эмодзи** в функциональных элементах интерфейса и логах.
   - В названии в шапке нет бренда `Refresher` с иконкой — `<title>Refresher</title>` отображается только во вкладке браузера.
   - Для ранга `Obscurus` (tier `0`, `#64748b`) используйте класс `.rank-obscurus-text`, чтобы не было тёмного текста на тёмном фоне.
   - В `ChatsTab.tsx`: **не добавлять** блок логов в правое досье и **не возвращать** кнопки шаблонов быстрых сообщений над полем ввода.
2. **Авторизация Steam:**
   - **Без cookie-авторизации.** Только `login:password + .maFile` (TOTP) и QR-вход через `steam-session`.
3. **Неблокирующий поток и оценка:**
   - `deadlockProducer.ts` **не должен** делать `await` оценки инвентарей внутри `pollRecentlyFetched()`.
   - `valuationEngine.ts`: при наличии Lolz-токенов и `proxyPool.size() === 0` не делать синхронный прямой фолбэк на Steam Inventory (чтобы не ловить 429 на домашний IP). При частичной ошибке (`status === 'error'` и `totalUsd <= 0`) не кэшировать `$0` на 18 ч — ставить короткий cooldown `5 мин`.
4. **Лента vs фоновая база (`radar_backfill`):**
   - Фоновая дооценка старой базы `radar_pool` сохраняется только в `radar_pool`. Она **не должна** писать в `feed_entries`, слать SSE `feed_card` или запускать авто-отправку.
   - Лента (`GET /api/feed`, SSE `feed_card`, `FeedTab`) сортируется от самых свежих к старым: `COALESCE(NULLIF(event_time_ms, 0), NULLIF(match_end_time_ms, 0), created_at) DESC, id DESC`.
   - Пагинация `GET /api/feed` возвращает `{ items, totalCount, limit, offset }` (по умолчанию `limit = 200`), на фронтенде работает кнопка «Показать ещё 100».
5. **Единый формат региона:**
   - Используйте `formatRegionAndCountry(region, locCountryCode)` из `shared/types.ts`: `Europe · RU`, `Europe`, `CIS · RU`, `—`.
   - Если `deadlock-api` не вернул регион матча, используется `inferMatchRegionFromSummaries(...)` по большинству `loccountrycode` участников.
6. **Steam WAF (429) и загрузка аватаров:**
   - Смена приватности (`ajaxsetprivacy/`) и загрузка аватара (`actions/FileUploader`) выполняются напрямую через `undici` (или ручной multipart + `SocksProxyAgent` для SOCKS4/5) с заголовками Chrome 131 и `Sec-Fetch-*`, через per-IP очередь `webRequestQueueByIp`.
   - При реальном `429` на аватаре ставится `avatarCooldownUntil = +15 мин`. При `ignoreAvatarCooldown = false` такие аккаунты исключаются из свободного пула (`hasAvailableAccounts`, `summary.free`, `selectAvailableAccount`) и считаются в `inCooldown`.
7. **Защиты пула и диспетчера:**
   - Записи холда с `hold.status === 'accepted'` **никогда** не отменяются по таймауту и блокируют перезапись ника/профиля до ручного освобождения.
   - При `freeAccounts === 0` (и включённом `pauseSearchWhenNoAccounts`) `SearchPauseController` ставит поиск на паузу без сброса флагов в БД, очищает `pendingQueue` и `streamQueue`; при выходе из паузы сразу инициируется свежий опрос.
   - При остановке поиска активные запросы немедленно отменяются через `AbortController`.
   - Жёсткая проверка свежести при авто-отправке: `match_stream` строго `<= maxMatchAgeMinutes` (без запаса `+4 мин`), `online_radar` строго `<= 3 мин`.
   - Watchdog переподключения: зависшие > `45 с` в `connecting` клиенты уничтожаются и переподключаются с бэкоффом `15с -> 30с -> 60с -> 180с` (после 5 неудач -> `status: 'error'`).
   - В `friendDispatcher.ts`: ключ прямого IP — `__DIRECT__`; карантин на 15 мин при `EResult 84`; 2-бот верификация для `EResult 15/17/24`.
8. **Чаты (`AccessDenied`):**
   - `sendChatMessage` проверяет онлайн и `client.myFriends` (`EFriendRelationship.Friend = 3`), при `EResult 15 / AccessDenied` переводит чат в `unfriended` / `access_denied`.
   - При удалении из друзей (`friendRelationship` -> `None = 0`) чат также переводится в `unfriended` + SSE `chat_updated`.
9. **TypeScript-нюанс серверной сборки:**
   - `tsconfig.server.json` не включает DOM-типы (`lib: ["ES2022"]`). В файлах `server/*.ts` **не используйте** тип `BodyInit`; для `FormData` используйте импорт из `undici`, для `Blob` — из `node:buffer`.

## 6. Команды запуска и переменные окружения

```bash
npm install
npm run dev          # backend (:3001) + Vite frontend (:5173)
npm run typecheck    # tsc клиента и сервера
npm run build        # typecheck + vite build + tsc -p tsconfig.server.json
npm start            # запуск собранного сервера (dist-server/server/index.js)
npm test             # 44 unit-теста (node --test --import tsx tests/*.test.ts)
```

Опциональные переменные окружения:
- `PORT` — порт Fastify (по умолчанию `3001`).
- `HOST` — хост прослушивания (по умолчанию `0.0.0.0`).
- `ENABLE_ACTIVE_MATCHES_POLLING=true` — включить дополнительный опрос `/v1/matches/active`.
- `RADAR_ENRICH_ENABLED=true` — включить фоновое пополнение `radar_pool` через `match-history` / `mate-stats`.

## 7. Настройка после переноса (делается вручную в UI -> «Настройки»)

При первом запуске база создаётся автоматически в `data/deadlock-analytics.db` (папка `data/` находится в `.gitignore` и не должна коммититься в GitHub). Новый пользователь вводит свои данные прямо в интерфейсе:
1. **Steam Web API key** (обязателен для имён/аватаров/онлайн-радара).
2. **Токены Lolz Market API** (по одному на строку) и/или **HTTP/SOCKS5-прокси**.
3. **Steam-аккаунты** во вкладке «Аккаунты» (импорт `login:password` + `.maFile` или вход по QR).
4. Рекомендуется нажать кнопку массовой настройки приватности и «Невидимки» на всех онлайн-аккаунтах.
