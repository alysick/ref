# Refresher

Веб-дашборд для мониторинга свежих матчей **Deadlock** (AppID `1422450`), отслеживания онлайн-статуса игроков в Steam, оценки публичных инвентарей (CS2 / Dota 2 / Rust), управления пулом Steam-аккаунтов и общения в Steam ЛС в реальном времени через SSE.

Для передачи контекста ИИ-ассистенту (в том числе в **Google AI Studio**) используйте файл [AI_STUDIO_CONTEXT.md](./AI_STUDIO_CONTEXT.md).

## Требования

- **Node.js 22+** (используется `node:sqlite` с автоматическим фолбэком на `better-sqlite3`).
- Свой ключ **Steam Web API**, токены **Lolz Market API** (и/или список HTTP/SOCKS5-прокси).

## Быстрый старт

```bash
npm install
npm run dev
```

- Frontend (Vite): `http://127.0.0.1:5173`
- Backend (Fastify): `http://127.0.0.1:3001`

### Продакшн-сборка и тесты

```bash
npm run build
npm test
npm start
```

## Переменные окружения (опционально)

- `PORT` — порт backend-сервера (по умолчанию `3001`).
- `HOST` — адрес прослушивания (по умолчанию `0.0.0.0`).
- `ENABLE_ACTIVE_MATCHES_POLLING=true` — включить дополнительный опрос `/v1/matches/active`.
- `RADAR_ENRICH_ENABLED=true` — включить фоновое пополнение `radar_pool` через `match-history` и `mate-stats`.

## Безопасность

Папка `data/` (SQLite-база с настройками, API-ключами, токенами, прокси и сессиями Steam-аккаунтов) добавлена в `.gitignore`. Не публикуйте её в репозитории.
