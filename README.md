# Bots Strike — серверная основа для Render

Это первый этап переноса мультиплеера: отдельный Node.js-сервис на Render управляет комнатами, кодами подключения и пересылкой игровых сообщений Socket.IO.

**Важно:** на этом этапе хост комнаты всё ещё рассчитывает состояние матча. Это сервер ретрансляции/комнат, а не полностью authoritative-сервер. Для полноценной защиты от читов нужно отдельно перенести на сервер симуляцию, попадания, урон и правила матча.

## Размещение на Render

1. Создай новый GitHub-репозиторий и загрузи в него `package.json`, `server.js` и `README.md`.
2. На Render выбери **New → Web Service** и подключи этот репозиторий.
3. Runtime: **Node**.
4. Build Command: `npm install`
5. Start Command: `npm start`
6. После Deploy открой адрес сервиса. Должен появиться JSON с `ok: true`.
7. В Environment можно добавить `ALLOWED_ORIGIN` со значением адреса опубликованной игры, например `https://твой-проект.vercel.app`. Пока можно оставить переменную пустой для первичной проверки.

Render сам задаёт `PORT`; код уже его использует.

## События Socket.IO для подключения HTML

- `room:create` с `{ name }` → callback с `{ ok, code, players, isHost }`
- `room:join` с `{ code, name }` → callback с результатом входа
- `game:message` — отправить игровой пакет участникам комнаты
- `room:players` — обновлённый список игроков
- `room:player_joined` — новый игрок
- `room:closed` — хост вышел
- `room:leave` — выйти из комнаты

Подключение клиента: `io("https://АДРЕС-СЕРВЕРА-RENDER")`.

## Следующий этап

Заменить в HTML текущие `Peer` / `MP.peer` / `mconns` на Socket.IO и адаптировать `mpNew`, `mpSend`, `mpMsg`, `mpLeave`. Не публикуй Metered TURN username/password из старого HTML: уже опубликованные учётные данные нужно отозвать/ротировать в панели Metered.
