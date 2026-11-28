# Карта справочника: раздел → что внутри → эндпоинт → скрипт

Номера строк — из текущей версии файла (`node doc-find.mjs --list` пересчитает после правок).
Открывать раздел: `node doc-find.mjs --section 7.6`.

## §1. База: URL, форматы, параметры, пагинация (стр. 26–67)

| Подраздел | Что внутри |
|---|---|
| 1.1 | `https://iss.moex.com/iss/...`; `/iss/index.json` — самодокументация (движки, рынки, доски с колонками); `/iss/engines.json` |
| 1.2 | `.json` / `.csv` / `.xml`; **CSV — windows-1251, разделитель `;`**; JSON — UTF-8; структура блока `metadata/columns/data` |
| 1.3 | `iss.meta=off`, `iss.only=`, `iss.dp=comma`, `start`/`limit`; несуществующий блок в `iss.only` молча игнорируется |
| 1.4 | **Пагинация неровная**: history — 100 строк + `history.cursor [INDEX,TOTAL,PAGESIZE]`; emitters — 20 по умолчанию, `limit=unlimited` работает; список рынка `bonds/securities.json` **не пагинируется** |
| 1.5 | Условия использования (цитата с moex.com/a2193) |

## §2. Списки бумаг и доски (стр. 68–154)

- **2.1 Полный список**: `/iss/engines/stock/markets/bonds/securities.json` — 3480 строк одним ответом, блоки `securities` (45 колонок) + `marketdata` (63). Все цены/доходности «на сейчас».
- **2.2 Доски**: `boards.json`; живое распределение — TQCB 3034, TQOD 219, TQRD 67, TQOB 63, TQOY 55, SPOB 42, остальные 27 досок пусты.
- **2.3 РПС (NDM) и OTC** — **не доски `stock/bonds`**, а отдельные движки: `stock/markets/ndm` (7761 бумага, доски OTCB/PSAU/PSOB/PTOB…), `otc/markets/ndm` («Облигации с ЦК», 16388 бумаг, OCBR/OCAR…), `otc/markets/bonds` (OCTR), `offboard/markets/bonds` (застыл на 2022). Колонки NDM-списка **другие** (25, нет MATDATE/COUPONVALUE).

## §3. Детали бумаги (стр. 155–184)

`/iss/securities/<SECID>.json` — блоки `description` (числа **строками**), `boards` (на каких рынках/досках торгуется), `securities`. Работает для любого ISIN независимо от движка. `description` — единственное место с `COUPONFREQUENCY`, `MATDATE`, `ISSUESIZE`, `BOND_TYPE`.

## §4. bondization: купоны, амортизация, оферты (стр. 185–234)

`/iss/securities/<SECID>/bondization.json` — блоки **`coupons`** (14 колонок), **`amortizations`** (13, колонка `amortdate`), **`offers`** (14). Блока `returns` не существует.
Колонки и смысл `facevalue`/`initialfacevalue` — в 4.1–4.3. **Режется до 20 строк, `limit=100` тоже не «всё»** → §9.2, 37, 41.

## §5. История и рыночные данные (стр. 235–282)

- **5.1 История**: `/iss/history/engines/stock/markets/bonds/securities/<SECID>.json` — **без доски в пути** (иначе теряются дни, §9.81); `from`/`till`; 100 строк/страница.
- **5.2 Marketdata**: `/iss/engines/stock/markets/bonds/securities/<SECID>.json` — текущие BID/OFFER/LAST/`NUMTRADES`/`VALTODAY`.
- Имена полей расходятся: `ACCRUEDINT` (списки) vs `ACCINT` (history), `YIELD` vs `YIELDCLOSE` (§9.6).

## §6. Эмитенты (стр. 283–325)

`/iss/emitters.json` (1486 эмитентов, 20 строк/страница), `/iss/emitters/<EMITTER_ID>.json`, `/iss/emitters/<ID>/securities.json`.
**6.1 СФП**: коды «сложного финансового продукта» в бесплатном ISS недоступны (`/iss/statistics/complex/securities` — подписка); бесплатный прокси — `BONDTYPE «Структурная облигация»` + `isStructuredName()` в `tools/bondmath.mjs`.

## §7. Индексы и прикладные задачи (стр. 326–673) — 123 КБ, самый большой

| Раздел | Задача | Эндпоинт / скрипт |
|---|---|---|
| 7.1 | Какие коды индексов реально есть, где живут (SNDX/RTSI) | `/iss/engines/stock/markets/index/boards.json` |
| 7.2 | Текущее значение и история индекса | `.../boards/SNDX/securities/RGBI.json` |
| 7.3 | Доходность индекса за дату по составу | `/iss/statistics/.../index/analytics/<IDX>.json` → `tools/index-yield.mjs` |
| 7.4 | Бумага → индексы → ПИФ/БПИФ → число бумаг в фонде; iNAV | обход составов + `CONSTITUENTS` → `tools/security-funds.mjs` |
| 7.5 | Отчёт по эмитенту: выпуски, оборот, членство в индексах, выпадения, тренд веса | `tools/issuer-report.mjs` |
| 7.6 | YTM размещаемого выпуска и спред к ОФЗ на равной дюрации | `tools/newbond-ytm.mjs` |
| 7.7 | Карта рынка «дюрация — доходность» + кредитные рейтинги | `/iss/cci/rating/companies/ecbd_<ID>.json` → `tools/market-map.mjs` |
| 7.8 | Амортизационные сделки (купить до амортизации) | `tools/amort-trade.mjs` |
| 7.9 | Офертные сделки (put по номиналу) | `tools/offer-trade.mjs` |
| 7.10 | Сделки РПС по размещаемому выпуску: цены, средневзвешенная | `tools/ndm-trades.mjs` |
| 7.11 | Даты погашения по реестрам ковенантов | `tools/covenant-maturities.mjs` |
| 7.12 | Выпуски, размещённые с даты, с рейтингом | `tools/new-issues.mjs` |
| 7.13 | Условия выпуска из презентации (PDF) + связь «купон ↔ YTM» | `tools/pdf-text.mjs` + `tools/newbond-ytm.mjs` |
| 7.15 | Карта флоатеров: спред к базе вместо доходности | `tools/floater-map.mjs`, `tools/newbond-floater.mjs` |
| 7.16 | Банковский сегмент: почему медиана «по рейтингу» врёт | — |
| 7.14 | Корпоративный сегмент (`SECTYPE=8`) и `KEYRATE` | `tools/market-map.mjs` |

Порядок в файле: **7.16 стоит перед 7.14** — это не ошибка чтения, так записано.

## §8. Готовые URL (стр. 674–690)

Копируй оттуда, когда нужен быстрый рабочий пример: список бумаг, bondization ОФЗ и корпората, история, индексы, РПС, доходности по доске, состав индекса.

## §9. Подводные камни (стр. 691–795) — 83 пункта

Индекс по темам — `references/pitfalls.md`. Точечно: `--pitfall N`.

## Приложение (стр. 796–801)

Методика проверки: ≈150 живых GET-запросов 2026-09-08, логи в `probe-out/*.log`. Нужна, когда надо понять, **откуда** взялось утверждение и насколько оно свежее.
