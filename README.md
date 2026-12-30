# remnawave-traffic-guard

Сторонний сервис для панели [Remnawave](https://remna.st): следит, чтобы
пользователи не превышали лимит трафика за скользящее окно (по умолчанию
**50 ГБ за час**). За первые превышения присылает пользователю в основного
бота предупреждение (картинка + текст), после последнего — отключает.

Работает отдельным контейнером: обращается к панели только по HTTP API, не
зависит от других сервисов и не трогает их код и БД.

## Быстрый старт

1. В панели Remnawave создайте API-токен (**Settings → API Tokens**) со
   scope `users`: **Read** + **Write**. Не используйте Admin JWT.
2. На сервере:

```bash
git clone https://github.com/Ypags/remnawave-traffic-guard-.git remnawave-traffic-guard
cd remnawave-traffic-guard
cp .env.example .env
nano .env
```

Заполните минимум:

```env
REMNAWAVE_URL=https://panel.example.com
REMNAWAVE_API_TOKEN=ваш_токен
```

Если панель за Cloudflare Access — добавьте `CF_CLIENT_ID` /
`CF_CLIENT_SECRET`. Для алертов в Telegram — `TELEGRAM_BOT_TOKEN` и
`TELEGRAM_CHAT_ID`.

3. Запуск:

```bash
docker compose up -d --build
docker compose logs -f remnawave-traffic-guard
```

Ожидайте строку `Прогон завершён` с ненулевым `scannedTotal` — значит панель
доступна и токен рабочий. Полный час истории набирается не сразу: пока не
наберётся окно `WINDOW_MINUTES`, кандидатов на отключение почти не будет —
это нормально.

---

## Как это работает

1. Раз в `POLL_INTERVAL_SECONDS` (по умолчанию 5 минут) сервис выгружает
   **только активных** пользователей через `GET /api/users` с фильтром
   `status = ACTIVE` (постранично). Фильтр в Swagger помечен как `LIKE`, но на
   деле страница с ним отвечает почти так же быстро (0,35 с против 0,27 с), а
   страниц в 16 раз меньше: на панели с ~57 тыс. пользователей это 4 запроса
   вместо 57 и ~170 МБ в сутки вместо ~2,7 ГБ.
2. У каждого пользователя берётся `userTraffic.lifetimeUsedTrafficBytes` —
   накопительный счётчик **за всё время**, который не затрагивается
   периодическим сбросом по `trafficLimitStrategy` (в отличие от
   `userTraffic.usedTrafficBytes`). Именно поэтому для скользящего окна
   используется он.
3. Каждое значение складывается в локальную историю на диске
   (`data/state.json`) с таймстампом. Храним только точки внутри окна + одну
   точку «до» окна (якорь) — файл не растёт бесконечно.
4. Прирост = `последнее_значение − значение_на_начало_окна`. Если прирост
   `>= TRAFFIC_LIMIT_GB`, это превышение («страйк»). Если в подписке больше
   `DEVICES_INCLUDED` устройств, лимит выше на `EXTRA_DEVICE_GB` за каждое
   лишнее (`src/hourLimit.ts`); пробников это не касается.
5. **Предохранитель**: если кандидатов за один проход больше
   `CIRCUIT_BREAKER_MAX_USERS` — никого не отключаем, пишем в лог и шлём алерт в Telegram.
6. Иначе считаем страйки (`data/state.json`, поле `strikes`):
   - 1-й и 2-й страйк — «Предупреждение N из 3», 3-й — «Последнее · 3 из 3»
     (число задаёт `WARNINGS_BEFORE_BLOCK`);
   - следующий — отключение через `POST /api/users/{id}/actions/disable`
     и сообщение с кнопкой поддержки (`SUPPORT_URL`); счётчик обнуляется;
   - после каждого страйка окно пользователя начинается заново, поэтому
     следующий возможен только за новый полный час;
   - через `STRIKE_RESET_DAYS` дней после первого предупреждения счётчик
     обнуляется (дата обнуления есть в тексте предупреждения).
   История трафика хранится только для активных пользователей.
   Карточку рисует `src/card.ts` (SVG → PNG через resvg, шрифт Manrope
   в `assets/fonts`), тексты — `src/messages.ts`. Пример всех карточек:
   `npm run preview` (с `-- --send` — отправить в `TELEGRAM_CHAT_ID`).
   Админу об этом не пишем (всё в `data/actions.jsonl`), только если отключить
   не удалось.
7. Все действия пишутся в `data/actions.jsonl` (аудит).
8. История окна лежит на диске и переживает перезапуск контейнера.
9. **Детектор ферм** (`src/farmDetector.ts`) — против пачек фейковых пробных
   аккаунтов, которые качают каждый ниже лимита, а вместе — терабайты.
   Смотрит только на активные пробники (подписка от создания ≤ `TRIAL_MAX_DAYS`
   дней), платящих не трогает. Подозрительные связываются в группу, трафик группы
   считается вместе. `notify` — сообщение админу, когда группа
   превысила лимит, `block` — группа,
   превысившая лимит, отключается целиком. Проверка на живых данных без действий:
   `npm run farm-report` (или `-- 200` — за 200 дней).

**Правило пробников** (`src/trialRule.ts`, с 04.12.2026). Ферма гоняет через
новые пробники по 100–640 ГБ в час, и лестница «3 предупреждения» даёт ей
~3 часа на аккаунт. Поэтому для пробника (подписка не длиннее `TRIAL_MAX_DAYS`
от создания): дошёл до `TRIAL_CAP_GB` за всё время или превысил часовой лимит —
отключаем сразу. Сообщение: «оформите подписку; если вы не бот и достигли
лимита случайно — напишите в поддержку». Платящих не касается. Если поддержка
включила такой пробник обратно (`npm run unblock`), правило его больше не
трогает — дальше обычная лестница. Тесты: `npm test`.

Пути API сверены с `remnawave/backend` (версия **3.4.5**). На другой
major-версии панели проверьте, что маршруты не изменились.

## Переменные окружения

Полный список с комментариями — в `.env.example`.

| Переменная | По умолчанию | Что это |
|---|---|---|
| `REMNAWAVE_URL` | — | URL панели, например `https://panel.example.com` |
| `REMNAWAVE_API_TOKEN` | — | токен из панели |
| `CF_CLIENT_ID`, `CF_CLIENT_SECRET` | — | если панель за Cloudflare Access |
| `TRAFFIC_LIMIT_GB` | `50` | лимит трафика за окно |
| `DEVICES_INCLUDED` | `5` | до скольких устройств в подписке действует обычный лимит |
| `EXTRA_DEVICE_GB` | `10` | прибавка к лимиту за каждое устройство сверх этого (`0` — у всех один лимит) |
| `WINDOW_MINUTES` | `60` | размер скользящего окна |
| `POLL_INTERVAL_SECONDS` | `300` | как часто опрашивать панель |
| `CIRCUIT_BREAKER_MAX_USERS` | `5` | предохранитель: абсолютное число кандидатов |
| `WARNINGS_BEFORE_BLOCK` | `3` | предупреждений до отключения |
| `STRIKE_RESET_DAYS` | `30` | дней без превышений до обнуления счётчика |
| `SUPPORT_URL` | `https://t.me/GraniVPNSupport` | кнопка в сообщении о блокировке |
| `TELEGRAM_BOT_TOKEN` | — | токен основного бота (карточки пользователям + алерты админу) |
| `TELEGRAM_CHAT_ID` | — | куда слать алерты админу |
| `FARM_DETECTOR` | `notify` | детектор ферм: `off`, `notify` (только сообщения) или `block` |
| `FARM_GROUP_LIMIT_GB` | = `TRAFFIC_LIMIT_GB` | лимит трафика всей группы за окно |
| `FARM_MIN_CLONES` | `3` | сколько одинаковых устройств за сутки — клоны |
| `FARM_LOOKBACK_DAYS` | `11` | за сколько дней смотреть новые устройства |
| `FARM_MAX_SUSPECTS` | `40` | предохранитель: больше подозрительных — ничего не делать |
| `TRIAL_MAX_DAYS` | `10` | кого считать пробником (правило пробников и детектор ферм) |
| `TRIAL_CAP_GB` | `100` | потолок трафика на весь пробник (`0` — выключить) |
| `TRIAL_INSTANT_BLOCK` | `1` | пробник превысил часовой лимит — отключать сразу, без предупреждений |
| `FREE_USERS_FILE` | — | файл `{"updatedAt", "userIds"}`: старые аккаунты на бесплатной неделе, к ним тот же потолок `TRIAL_CAP_GB` (`src/freeWeek.ts`); нет файла или он старше часа — правило молчит |

### API-токен

1. Панель Remnawave → **Settings → API Tokens → Create**.
2. Имя любое, например `remnawave-traffic-guard`.
3. **Expiration (days)** — бессрочных токенов нет; поставьте большой срок
   (например `365`) и пересоздайте до истечения, иначе сервис начнёт получать
   `401` каждый цикл.
4. Scope **`users`**: Read + Write; **`nodes`** и **`hwid`**: Read (страна
   сервера и устройства на карточке; без них там будет «—»).
5. Токен показывается **один раз** — сразу скопируйте в `.env`.

### Алерты в Telegram

Токен любого бота + `TELEGRAM_CHAT_ID` (личный или группы; узнать id можно у
[@userinfobot](https://t.me/userinfobot)). Сервис только шлёт `sendMessage`.
Если не задать — алерты только в лог контейнера.

## Деплой (подробнее)

`docker-compose.yml` ограничивает ресурсы, чтобы сервис не мешал соседним
процессам на хосте:

```yaml
deploy:
  resources:
    limits:
      cpus: '0.3'
      memory: 150M
```

Compose v2 понимает `deploy` без swarm. У старого `docker-compose` v1 секция
игнорируется — раскомментируйте в файле `mem_limit: 150m` / `cpus: 0.3`.

Том `./data` хранит историю окна и журнал действий между рестартами.

**Как второй сервис в чужом `docker-compose.yml`:**

```yaml
  remnawave-traffic-guard:
    build: ./remnawave-traffic-guard
    container_name: remnawave-traffic-guard
    env_file:
      - ./remnawave-traffic-guard/.env
    volumes:
      - ./remnawave-traffic-guard/data:/app/data
    restart: unless-stopped
    deploy:
      resources:
        limits:
          cpus: '0.3'
          memory: 150M
```

## Проверка после запуска

```bash
docker compose logs -f remnawave-traffic-guard
```

- `Прогон завершён` с `scannedTotal/scannedActive/candidates` — панель
  отвечает; `candidates` в норме обычно `0`.
- `Пользователь отключён за превышение трафика` — срабатывание правила
  (сверьте `userId`/`username` в панели).
- Telegram — только аварии: предохранитель, ферма сверх лимита, не удалось отключить.
- `data/actions.jsonl` — журнал всех `disable`.

Первое время держите `CIRCUIT_BREAKER_MAX_USERS` небольшим (5 по умолчанию):
лучше лишний алерт «предохранитель», чем массовое отключение из‑за сбоя
счётчиков в панели.

## Вернуть пользователя

```bash
docker compose exec remnawave-traffic-guard node dist/tools/unblockUser.js <userId>
```

`<userId>` — числовой id Remnawave (не Telegram). Найти можно в
`data/actions.jsonl` (`"action":"disable"`) или в карточке пользователя в
панели.

Или напрямую через API:

```bash
curl -X POST "$REMNAWAVE_URL/api/users/<userId>/actions/enable" \
  -H "Authorization: Bearer $REMNAWAVE_API_TOKEN"
```

(при Cloudflare Access добавьте заголовки `CF-Access-Client-Id` и
`CF-Access-Client-Secret`).

## Безопасность токена

`REMNAWAVE_API_TOKEN` даёт чтение пользователей/трафика и
disable/enable. Храните `.env` с правами `600`, не коммитьте в git
(`.gitignore` уже исключает). Scope только `users:read` + `users:write` —
при утечке нет доступа к нодам и настройкам панели.

## Структура проекта

```
src/
  config.ts          — чтение и валидация .env
  env.ts             — мини-загрузчик .env
  remnawaveClient.ts — HTTP-клиент панели
  stateStore.ts       — скользящее окно на диске
  trafficGuard.ts     — основной цикл
  telegramNotifier.ts — алерты в Telegram
  actionsLog.ts       — JSONL-журнал действий
  tools/unblockUser.ts — CLI возврата пользователя
  index.ts            — точка входа
```

Runtime-зависимостей нет (Node 20 `fetch`). В dev — `typescript` и
`@types/node`.
