# Настройка интеграций

Docker Compose читает локальный `.env`. Полный перечень параметров приведён в [шаблоне](../.env.example). Для двух установок используются разные боты и календари.

## Модель

Для облачного провайдера задаются `LLM_BASE_URL` (обычно заканчивается на `/v1`), `LLM_MODEL` и `LLM_API_KEY`. Для LM Studio на Docker Desktop укажите `http://host.docker.internal:1234/v1` и идентификатор загруженной модели. Для сервера без авторизации адаптеру достаточно непустого значения `lm-studio` в поле ключа. Модель должна поддерживать вызов инструментов.

Резервный провайдер подключается параметрами `LLM_FALLBACK_BASE_URL`, `LLM_FALLBACK_MODEL` и `LLM_FALLBACK_API_KEY`. SlotPilot обращается к уже запущенному серверу модели. Барбершоп наследует основного провайдера или использует свои параметры с префиксом `BARBERSHOP_LLM_`.

## Telegram и календарь

Токен бота выдаёт BotFather. Для клиники используется `TELEGRAM_BOT_TOKEN`, для барбершопа — `BARBERSHOP_TELEGRAM_BOT_TOKEN`. Для локальной установки подходит long polling. Каждый токен обслуживает один процесс polling. Для webhook у приложения должен быть доступный Telegram адрес HTTPS и отдельный секрет.

Для Google Calendar нужны включённый Calendar API, идентификатор календаря и OAuth-данные аккаунта с правами на события. Параметры клиники — `GOOGLE_CALENDAR_ID`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`. Для барбершопа используются одноимённые параметры с префиксом `BARBERSHOP_` и отдельный ID календаря. Для импорта внешних событий включите соответствующий `GOOGLE_IMPORT_ENABLED=true`.

После настройки обеих интеграций:

```sh
docker compose --profile telegram-polling --profile google-calendar up -d --build --wait
docker compose -f docker-compose.barbershop.yml --profile telegram-polling --profile google-calendar up -d --build --wait
```

Запись SlotPilot меняют в чате или админке. Занятое событие, созданное вручную в Google, резервирует интервал. Метка вида `[smirnova]` в заголовке связывает его с конкретным специалистом. Без известной метки интервал занят для всей команды. Изменение времени события в Google само по себе не переносит исходную запись SlotPilot.

## Разработка и проверки

```sh
python -m pip install -r requirements.lock.txt
python -m pytest -q
python -m evals.run
python -m evals.live
```

Последняя команда обращается к настроенной модели и расходует её квоту. Данные записей для каждого сценария изолированы во временной SQLite. Для конкурентных тестов укажите `DATABASE_URL` и `TEST_DATABASE_URL` отдельной тестовой PostgreSQL и предварительно выполните `python -m alembic upgrade head`.

Админки слушают loopback по умолчанию. Сайт и API чата для пациентов размещаются на одном доступном им сервере. Рабочие переопределения YAML и базы находятся в локальном хранилище установки. Имя Compose-проекта `slotpilot-demo` сохранено для совместимости с томом данных барбершопа.
