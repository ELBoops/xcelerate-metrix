<div align="center">

# 📦 XCELERATE × metrix
### Система прогнозирования спроса и рекомендаций постановок SKU в торговые точки

![Hackathon](https://img.shields.io/badge/Hackathon-XCELERATE%202026-6366f1?style=for-the-badge)
![Python](https://img.shields.io/badge/ML-Python%203.10+-3776AB?style=for-the-badge&logo=python&logoColor=white)
![TypeScript](https://img.shields.io/badge/Backend-TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/Frontend-React%20%2B%20CSS%20Modules-61DAFB?style=for-the-badge&logo=react&logoColor=black)
![Supabase](https://img.shields.io/badge/DB%20%26%20Realtime-Supabase-3ECF8E?style=for-the-badge&logo=supabase&logoColor=white)
![Telegram](https://img.shields.io/badge/Field%20App-Telegram%20Bot-26A5E4?style=for-the-badge&logo=telegram&logoColor=white)

[Быстрый старт для жюри](#-быстрый-старт-для-жюри-и-автопроверки) • [Структура](#-структура-репозитория) • [Зоны команды](#-распределение-ролей) • [Локальный запуск](#-локальный-запуск-для-команды) • [Схема БД](#-контракт-данных-supabase) • [Git-правила](#-правила-работы-в-git)

</div>

---

## 🎯 О проекте

Решение для кейса **metrix** на хакатоне **XCELERATE (12–13 декабря 2026)**.  
Платформа помогает дистрибьютору решать три задачи: сегментировать **3 000 торговых точек** по **40 SKU**, прогнозировать продажи новых постановок на январь–февраль 2027 и формировать ежемесячный план для **30 торговых представителей (ТП)** и **5 супервайзеров**.

### Архитектура системы

```text
[ data/*.csv ] ──▶ [ ml/run.py (Python, офлайн) ]
                        │
                        ├──▶ submission/ (categories.csv, forecast.csv, plan.csv)   ← Автопроверка жюри
                        │
                        └──▶ ml/export_web.json ──▶ [ backend/src/seed.ts ]
                                                          │
                                                          ▼
                                               [ Supabase (PostgreSQL) ]
                                                  ▲               │
                             Отметки из поля      │               │ Realtime WebSocket
                           (Поставил / Отказ)     │               ▼
                       [ Telegram-бот ТП ] ◀──────┴──▶ [ React-дашборд супервайзера ]
```

> **Ключевой принцип:** ML-ядро (`ml/run.py`) полностью автономно. Для воспроизведения прогнозов и проверки метрик **S1 / S2 / S3** не требуются Node.js, Supabase или Telegram.

---

## ⚡ Быстрый старт для жюри и автопроверки

1. Поместите исходные файлы датасета в папку `data/` (путь задаётся константой `DATA` в начале `ml/run.py`).
2. Установите зависимости и запустите расчёт одной командой:

```bash
pip install -r ml/requirements.txt
python ml/run.py
```

После завершения работы (фиксированный `seed`, без ручных шагов, время выполнения до 30 минут) в папке `submission/` будут сформированы:

| Файл | Колонки | Назначение |
| :--- | :--- | :--- |
| `categories.csv` | `outlet_id, sku_id, category` | Интерпретируемые категории точек по каждому SKU (3–6 + `KA`) |
| `forecast.csv` | `outlet_id, sku_id, units_per_month` | Прогноз продаж для всех `4 000` пар из `test_pairs.csv` |
| `plan.csv` | `rep_id, outlet_id, sku_id, action, units, amount_kzt, kg, reason` | План для каждого ТП: `current`, до 15 `new` и `do_not_sell` |

---

## 📁 Структура репозитория

```text
xcelerate-metrix/
├── data/                                # Исходные CSV из архива кейса (в .gitignore)
├── ml/
│   ├── run.py                           # Один запуск: DATA -> submission/*.csv + export_web.json
│   └── requirements.txt                 # Зависимости Python
├── submission/                          # Финальные артефакты для сдачи
│   ├── categories.csv
│   ├── forecast.csv
│   ├── plan.csv
│   └── method.md                        # 1 страница о методе по шаблону кейса
├── backend/                             # TypeScript: API + Telegram-бот + сидер БД
│   ├── src/
│   │   ├── bot.ts                       # Telegram-бот для ТП (grammY / Telegraf)
│   │   ├── server.ts                    # REST API (или Route Handlers в Next.js)
│   │   ├── seed.ts                      # Разовая заливка CSV/JSON в Supabase
│   │   └── supabase.ts                  # Клиент Supabase
│   └── package.json
└── web/                                 # React + TypeScript + CSS Modules
    ├── src/
    │   ├── pages/                       # (или app/ при использовании Next.js)
    │   │   ├── SupervisorDashboard/     # Сводка SV1–SV5 + Realtime прогресс из бота
    │   │   ├── RepPlan/                 # Топ-15 новых постановок + стоп-лист do_not_sell
    │   │   ├── OutletCard/              # ДНК корзины в %, аналоги, калибровка новых точек
    │   │   └── ModelInsights/           # Наша модель vs starter, разбор ошибок и мифов
    │   └── styles/
    │       └── tokens.module.css        # Единые CSS-переменные (цвета, отступы, сетка)
    └── package.json
```

---

## 👥 Распределение ролей

| Направление | Папки | Основные задачи |
| :--- | :--- | :--- |
| **ML & Data** | `ml/`, `submission/` | Очистка дублей, возвратов и ошибок количества в `shipments.csv`; модель прогноза (S1); интерпретируемые категории (S2); отбор топ-15 `new` с учётом риска `min_pack` (S3); написание `method.md` |
| **Backend & Bot** | `backend/`, Supabase | Создание таблиц в Supabase + включение Realtime на `field_events`; скрипт `seed.ts`; API в `server.ts`; Telegram-бот `bot.ts` (выбор ТП `R01–R30`, карточка точки, кнопки «Поставил ✅ / Отказ ❌») |
| **Frontend** | `web/` | Дизайн-система в `tokens.module.css`; 4 экрана дашборда; графики профиля корзины и метрик; живая подписка на обновления из Telegram в `SupervisorDashboard` |

---

## 🛠 Локальный запуск для команды

### 1. Требования
- **Python** `3.10+`
- **Node.js** `20+` (`npm` или `pnpm`)
- Доступ к общему проекту **Supabase** и токен тестового бота от `@BotFather`

### 2. Переменные окружения

Создайте файлы локально (ключи запросите у тимлида — **не пушить в Git**):

**`backend/.env`**
```env
SUPABASE_URL=https://<project-id>.supabase.co
SUPABASE_SERVICE_KEY=<service-role-key>
TELEGRAM_BOT_TOKEN=<telegram-bot-token>
PORT=4000
```

**`web/.env.local`**
```env
NEXT_PUBLIC_SUPABASE_URL=https://<project-id>.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=<anon-public-key>
NEXT_PUBLIC_API_URL=http://localhost:4000
```
> *Если фронтенд собран на Vite, замените префикс `NEXT_PUBLIC_` на `VITE_`.*

### 3. Пошаговый запуск

```bash
# Шаг 1. Сгенерировать CSV и витрину export_web.json
pip install -r ml/requirements.txt
python ml/run.py

# Шаг 2. Залить агрегаты в Supabase (повторять только после обновления модели)
cd backend
npm install
npx tsx src/seed.ts

# Шаг 3. Запустить REST API и Telegram-бота (в двух отдельных терминалах)
npm run dev:server
npm run dev:bot

# Шаг 4. Запустить фронтенд (в новом терминале)
cd ../web
npm install
npm run dev
```

---

## 🖥 Интерфейс metrix Forecast

Статический интерфейс аналитической платформы находится в `web/index.html`. Откройте файл в браузере, чтобы посмотреть сводку супервайзера, план ТП, карточку точки и анализ модели. Макет поддерживает навигацию, поиск и экспорт CSV; отметки в демонстрации не отправляются в Supabase.

## 🗄 Контракт данных (Supabase)

> ⚠️ **Важно:** сырой `shipments.csv` (`578 тыс.` строк) в базу **не загружаем**. Сидер заливает только готовые агрегаты из `submission/` и `ml/export_web.json`.

| Таблица | Содержимое | Кто использует |
| :--- | :--- | :--- |
| `reps` | `rep_id`, `rep_name`, `supervisor_id` | Web, Bot |
| `skus` | `sku_id`, `name`, `sku_group`, `price_kzt`, `weight_kg`, `min_pack` | Web, Bot |
| `outlets` | Карточка точки + `monthly_revenue_kzt`, `basket_shares` (JSONB), `calibration_weight` (0..1 для новых точек), `similar_outlets` (JSONB) | Web (`OutletCard`), Bot |
| `plan_items` | Строки `plan.csv` + `prob_pass_min_pack`, `expected_value_kzt`, `reason` | Web (`RepPlan`), Bot |
| `outlet_sku_categories` | Строки `categories.csv` (`outlet_id`, `sku_id`, `category`) | Web (`OutletCard`) |
| `field_events` ⚡ | **Realtime ON.** События из Telegram (`placed`, `rejected_space`, `rejected_price`, `revisit`) | Bot (запись) ➔ Web (чтение) |
| `model_report` | JSON с метриками нашей модели vs `starter.ipynb` и 3 главными ошибками | Web (`ModelInsights`) |

---

## 🌿 Правила работы в Git

1. Ветка **`main`** всегда остаётся рабочей — перед пушем/мерджем проект должен запускаться без ошибок.
2. Разработка ведётся в ветках по зонам ответственности:
   - `ml/<feature>` — признаки, модели, валидация
   - `backend/<feature>` — API, сидер, Telegram-бот
   - `web/<feature>` — страницы, компоненты, стили
3. В `.gitignore` обязательно добавлены: `data/*.csv`, `.env`, `.env.local`, `node_modules/`, `__pycache__/`, `.next/`, `dist/`.
4. Перед мерджем изменений в `ml/run.py` проверяем авто-валидацию:
   - повторный запуск даёт идентичный результат (`seed` зафиксирован);
   - в `forecast.csv` ровно `4 000` строк без `NaN` и значений `< 0`;
   - в `plan.csv` не более `15` строк `action = new` на каждого ТП, без пересечений с `val_pairs.csv` и уже стоящими товарами.

---

## ✅ Чек-лист перед сдачей

- [ ] `python ml/run.py` чисто отрабатывает с нуля на исходной папке `data/` быстрее 30 минут.
- [ ] Актуальные файлы `categories.csv`, `forecast.csv`, `plan.csv` лежат в `submission/`.
- [ ] Заполнен `submission/method.md` (1 страница, все 10 пунктов шаблона кейса).
- [ ] `backend/src/seed.ts` прогнан на финальных результатах модели.
- [ ] Проверен живой цикл на демо: **клик в Telegram-боте ➔ запись в `field_events` ➔ мгновенное обновление `SupervisorDashboard`**.
- [ ] Готова 5-минутная презентация с разбором ошибок и живым демо.
