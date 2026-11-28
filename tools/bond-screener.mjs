// Скринер облигаций MOEX ISS: бумаги с доходностью >= порога и погашением дальше N дней.
// На выходе — список бумаг + список эмитентов (CSV в data/, таблица в терминале).
//
// Запуск:  node tools/bond-screener.mjs [--yield 20] [--days 30]
//          [--boards TQCB,TQOB,TQOD,TQOY,TQRD] [--csv data/...csv] [--emit-csv data/...csv]
//          [--sleep 100] [--limit-emit 0] [--quiet] [--no-cache]
//
// Источники (см. docs/research/moex-api-bonds.md):
//  - securities рынка bonds (не пагинируется, ~3500 строк): MATDATE, YIELDATPREVWAPRICE, ISIN...
//  - marketdata_yields по доскам: EFFECTIVEYIELD (YTM, инtraday-расчёт биржи) — основной источник;
//    если бумаги там нет (не торговалась) — фолбэк на YIELDATPREVWAPRICE.
//  - marketdata по доскам: NUMTRADES. В marketdata_yields его НЕТ, а EFFECTIVEYIELD там есть
//    и у бумаги без сделок (§9.63) — расчёт по несвежей цене. Поэтому при NUMTRADES=0 берём
//    YIELDATPREVWAPRICE (расчёт по цене прошлой сессии), а не intraday-оценку.
//  - /iss/securities/<SECID>.json -> EMITTER_ID (по каждой бумаге-кандидату; кэш data/iss-emitter-cache.json)
//  - /iss/emitters.json (пагинация start=) -> название/ИНН эмитента (кэш data/iss-emitters-cache.json)
//
// Скринер не считает "истинную" YTM по купонам — берёт расчёт биржи. Доходности валютных
// бумаг (TQOD/TQOY/TQOE) — в % своей валюты, доску видно в выводе.

import { iss, sleep, colIndex } from './iss-lib.mjs';
import { isStructuredName } from './bondmath.mjs';
import { DESC_CACHE, parseDescription, applyDescription, normalizeDescEntry } from './iss-desc.mjs';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';

// ---------- аргументы ----------
const argv = process.argv.slice(2);
function arg(name, def) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
}
function flag(name) { return argv.includes('--' + name); }

const MIN_YIELD = parseFloat(arg('yield', '20'));
const MIN_DAYS = parseInt(arg('days', '30'), 10);
// Доп. отсекачи «дичи» (по просьбе пользователя):
//  --short-days N : убрать бумаги с погашением ближе N дней (неликвидные «короткие» дают
//                   мусорные YTM, напр ВТБ С1-733 39д -> 36%); 0 = выключено;
//  --keep-structured : оставить структурные ноты (BONDTYPE «Структурная облигация», СберКИБ/ВТБ);
//  --keep-gov        : оставить госы/субъектов (SECTYPE 3/4: ОФЗ, RUS-30, BLR-27, области);
//  --keep-defaults   : оставить бумаги эмитентов в дефолте (HASDEFAULT=1 в description).
//  (Коды СФП 4/8/800 — эталонный маркер структурок — в ISS только под подпиской, см. §6.)
const SHORT_DAYS = parseInt(arg('short-days', '90'), 10);
const KEEP_STRUCT = flag('keep-structured');
const KEEP_GOV = flag('keep-gov');
const BOARDS = arg('boards', 'TQCB,TQOB,TQOD,TQOY,TQRD').split(',').map((s) => s.trim().toUpperCase());
const SLEEP = parseInt(arg('sleep', '100'), 10);
const QUIET = flag('quiet');
const USE_CACHE = !flag('no-cache');
const TODAY = new Date();
const CUTOFF = new Date(TODAY.getTime() + MIN_DAYS * 864e5).toISOString().slice(0, 10);
const STAMP = TODAY.toISOString().slice(0, 10);
const CSV_BONDS = arg('csv', `data/bonds-yield${MIN_YIELD}-${STAMP}.csv`);
const CSV_EMIT = arg('emit-csv', `data/emitters-yield${MIN_YIELD}-${STAMP}.csv`);

const log = (...a) => { if (!QUIET) console.log(...a); };

// ---------- вспомогательное ----------
function rowsToObjs(block) {
  const ci = colIndex(block);
  return block.data.map((r) => {
    const o = {};
    for (const [k, i] of Object.entries(ci)) o[k] = r[i];
    return o;
  });
}

function loadCache(p) {
  try { return USE_CACHE && existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {}; } catch { return {}; }
}

// Дефолт 300% отсекает явный мусор YIELDATPREVWAPRICE по неликвиду (371704 и т.п.),
// но у реально дефолтных бумаг YTM может быть и выше — --max-yield 0 отключает фильтр.
const YIELD_SANITY = parseFloat(arg('max-yield', '300'));
function saveCache(p, o) {
  if (!USE_CACHE) return;
  mkdirSync('data', { recursive: true });
  writeFileSync(p, JSON.stringify(o));
}

function csv(rows, path) {
  const esc = (v) => {
    v = v == null ? '' : String(v);
    return /[";\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  };
  const head = Object.keys(rows[0] || {});
  const body = [head.join(';'), ...rows.map((r) => head.map((k) => esc(r[k])).join(';'))].join('\r\n');
  mkdirSync('data', { recursive: true });
  writeFileSync(path, '\uFEFF' + body + '\r\n');
}

// простой пул параллельности
async function pool(items, worker, size) {
  const out = new Array(items.length);
  let i = 0;
  async function run() {
    while (i < items.length) {
      const k = i++;
      out[k] = await worker(items[k], k);
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, run));
  return out;
}

// ---------- 1. список бумаг ----------
log(`Запрос списка облигаций (доски: ${BOARDS.join(',')}), порог ${MIN_YIELD}%, погашение > ${CUTOFF}`);
const secRes = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.only': 'securities', 'iss.meta': 'off' });
if (!secRes.json?.securities) { console.error('Не удалось получить securities:', secRes.error); process.exit(1); }
const allSec = rowsToObjs(secRes.json.securities).filter((s) => BOARDS.includes(s.BOARDID));

// ---------- 2. доходности marketdata_yields по доскам ----------
const myMap = new Map(); // SECID -> {EFFECTIVEYIELD, YIELDDATETYPE, DURATION, board}
for (const board of BOARDS) {
  const r = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.only': 'marketdata_yields', board, 'iss.meta': 'off' });
  if (!r.json?.marketdata_yields) continue;
  for (const m of rowsToObjs(r.json.marketdata_yields)) {
    if (m.EFFECTIVEYIELD == null) continue;
    const prev = myMap.get(m.SECID);
    if (!prev || (m.SYSTIME || '') >= (prev.SYSTIME || '')) Object.assign(m, {}), myMap.set(m.SECID, m);
  }
  await sleep(SLEEP);
}
log(`marketdata_yields: ${myMap.size} бумаг с EFFECTIVEYIELD`);

// ---------- 2b. сделки за день (marketdata) ----------
// §9.63: marketdata_yields отдаёт EFFECTIVEYIELD и у бумаги без сделок (NUMTRADES=0, VALTODAY=0) —
// это расчёт не по сегодняшней сделке. Колонки NUMTRADES в блоке доходностей нет вообще,
// поэтому берём её из marketdata отдельным проходом по доскам.
const tradesMap = new Map(); // SECID -> NUMTRADES за день
for (const board of BOARDS) {
  const r = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.only': 'marketdata', board, 'iss.meta': 'off' });
  if (!r.json?.marketdata) continue;
  const c = colIndex(r.json.marketdata);
  for (const row of r.json.marketdata.data) {
    const n = Number(row[c.NUMTRADES] || 0);
    tradesMap.set(row[c.SECID], Math.max(n, tradesMap.get(row[c.SECID]) ?? 0));
  }
  await sleep(SLEEP);
}
const noTrades = [...tradesMap.values()].filter((n) => n === 0).length;
log(`marketdata: сделки известны по ${tradesMap.size} бумагам (без сделок за день: ${noTrades})`);

// ---------- 3. фильтр ----------
const cands = [];
let dropped = 0, cutGov = 0, cutStruct = 0, cutIos = 0, cutShort = 0;
const SHORT_CUTOFF = new Date(TODAY.getTime() + Math.max(MIN_DAYS, SHORT_DAYS) * 864e5).toISOString().slice(0, 10);
for (const s of allSec) {
  if (!s.MATDATE || s.MATDATE <= CUTOFF) continue; // погашение не дальше дедлайна
  const my = myMap.get(s.SECID);
  const trades = tradesMap.get(s.SECID) ?? 0;
  let y = my ? my.EFFECTIVEYIELD : null;
  let src = 'EFFECTIVEYIELD';
  // §9.63: без сделок EFFECTIVEYIELD посчитана по несвежей цене — берём расчёт по цене прошлой сессии.
  if (trades === 0 && s.YIELDATPREVWAPRICE != null) { y = s.YIELDATPREVWAPRICE; src = 'YIELDATPREVWAPRICE(нет сделок)'; }
  else if (y == null) { y = s.YIELDATPREVWAPRICE; src = 'YIELDATPREVWAPRICE'; }
  const hit = y != null && y >= MIN_YIELD; // чтобы в статистике считать только реальных кандидатов
  if (!KEEP_GOV && (s.SECTYPE === '3' || s.SECTYPE === '4')) { if (hit) cutGov++; continue; } // гос/субъект (ОФЗ, RUS-30, BLR-27, области)
  // Структурные ноты ловятся по BONDTYPE, ИОС — только по имени серии (§9.39: у ИОС BONDTYPE
  // обычный, а «доходность» считается от базового актива). Счётчики раздельные: это разные пласты.
  if (!KEEP_STRUCT) {
    if (/структурн/i.test(String(s.BONDTYPE ?? ''))) { if (hit) cutStruct++; continue; }
    if (isStructuredName(`${s.SHORTNAME ?? ''} ${s.SECNAME ?? ''}`)) { if (hit) cutIos++; continue; }
  }
  // «очень короткие»: для бумаг с пут-офертой реальная дистанция — ближайшая оферта, а не MATDATE
  let effDate = s.MATDATE;
  if (/оферт/i.test(String(s.BONDSUBTYPE ?? '')) && s.OFFERDATE && s.OFFERDATE > TODAY.toISOString().slice(0, 10)) {
    effDate = s.OFFERDATE < effDate ? s.OFFERDATE : effDate;
  }
  if (SHORT_DAYS > 0 && effDate <= SHORT_CUTOFF) { if (hit) cutShort++; continue; }
  if (!hit) continue;
  if (YIELD_SANITY > 0 && y > YIELD_SANITY) { dropped++; continue; } // мусорная доходность неликвида
  cands.push({
    SECID: s.SECID, ISIN: s.ISIN || '', BOARD: s.BOARDID, NAME: s.SHORTNAME || s.SECNAME || '',
    MATDATE: s.MATDATE, EFF_DATE: effDate, YIELD: y, YIELD_SRC: src, TRADES: trades,
    BONDTYPE: s.BONDTYPE || '', BONDSUBTYPE: s.BONDSUBTYPE || '',
    Y_TO: my?.YIELDDATETYPE || '', CURRENCY: s.CURRENCYID || '', PREVDATE: s.PREVDATE || '',
  });
}
// дедуп по SECID (бумага может быть на нескольких досках) — оставляем первую, но помечаем доски
const bySec = new Map();
for (const c of cands) {
  const p = bySec.get(c.SECID);
  if (!p) bySec.set(c.SECID, c);
  else if (!p.BOARD.includes(c.BOARD)) p.BOARD += '/' + c.BOARD;
}
const bonds = [...bySec.values()].sort((a, b) => b.YIELD - a.YIELD);
log(`Кандидатов: ${bonds.length} (из ${allSec.length} бумаг на выбранных досках)`);
if (dropped) log(`  отсечено: Y>${YIELD_SANITY}% — ${dropped}`);
if (cutGov) log(`  отсечено: гос/субъект (SECTYPE 3/4) — ${cutGov}`);
if (cutStruct) log(`  отсечено: структурные ноты (BONDTYPE) — ${cutStruct}`);
if (cutIos) log(`  отсечено: ИОС по имени серии (§9.39: в BONDTYPE не помечены) — ${cutIos}`);
if (cutShort) log(`  отсечено: очень короткие (погаш./оферта ≤ ${SHORT_DAYS} дн) — ${cutShort}`);
if (!bonds.length) { console.log('Ничего не найдено.'); process.exit(0); }

// ---------- 4. эмитенты (+ доп. маркировка из description) ----------
// Про СФП: коды «типа сложного финансового продукта» (4/8 = структурные, 800 = запрещённые
// после теста 8 и т.д.) есть только в /iss/statistics/complex/securities — ПОДПИСОЧНЫЙ
// (проверено 2026-09-09: HTML «Информация доступна только подписчикам»; параметр sfptype
// игнорируется). Публичный прокси — BONDTYPE «Структурная облигация» (покрывает все «ноты»).
// Из бесплатного description берём EMITTER_ID и признаки квалификации/дефолта.
// Схема записи и разбор ответа — в `iss-desc.mjs` (общий с market-map.mjs и floater-map.mjs),
// кэш `data/iss-emitter-cache.json` тоже общий.
const EM_CACHE = DESC_CACHE;
const EM_LIST = 'data/iss-emitters-cache.json'; // EMITTER_ID -> {TITLE, INN}
const KEEP_DEFAULTS = flag('keep-defaults');

const secEmit = {};
for (const [k, v] of Object.entries(loadCache(EM_CACHE))) {
  const e = normalizeDescEntry(v);
  if (e) secEmit[k] = e;
}
const emitInfo = loadCache(EM_LIST);

const need = bonds.filter((b) => {
  const e = secEmit[b.SECID];
  // def обязателен: без него не работает отсев дефолтных эмитентов (HASDEFAULT)
  return !e?.id || e.def === undefined || e.tdef === undefined;
});
log(`EMITTER_ID есть в кэше для ${bonds.length - need.length}, запрашиваю ${need.length} бумаг...`);
let done = 0;
await pool(need, async (b) => {
  const r = await iss(`/iss/securities/${b.SECID}.json`, { 'iss.only': 'description', 'iss.meta': 'off' });
  secEmit[b.SECID] = applyDescription(secEmit[b.SECID], parseDescription(r.json));
  if (++done % 100 === 0) log(`  ...${done}/${need.length}`);
  await sleep(SLEEP);
}, 4);
saveCache(EM_CACHE, secEmit);

// список эмитентов целиком (одна пагинированная выгрузка, кэш)
const knownIds = new Set(bonds.map((b) => secEmit[b.SECID]?.id).filter(Boolean));
const missingIds = [...knownIds].filter((id) => !(id in emitInfo));
if (missingIds.length || !Object.keys(emitInfo).length) {
  log(`Подтягиваю справочник эмитентов (нужно ${knownIds.size})...`);
  // недокументированный limit=unlimited (указал пользователь, проверено 2026-09-09):
  // эмитенты (1486) и analytics отдаются целиком одним запросом; history — нет (остает 100).
  const r = await iss('/iss/emitters.json', { 'iss.only': 'emitters', 'iss.meta': 'off', limit: 'unlimited' });
  const arr = r.json?.emitters?.data;
  if (arr?.length) {
    const ci = colIndex(r.json.emitters);
    for (const row of arr) {
      const id = String(row[ci.EMITTER_ID]);
      if (knownIds.has(id)) emitInfo[id] = { TITLE: row[ci.TITLE], SHORT: row[ci.SHORT_TITLE], INN: row[ci.INN] };
    }
    log(`  загружено ${Object.keys(emitInfo).length}/${knownIds.size} за 1 запрос`);
    saveCache(EM_LIST, emitInfo);
  } else {
    for (let start = 1; ; start += 1000) {
      const r2 = await iss('/iss/emitters.json', { 'iss.only': 'emitters', 'iss.meta': 'off', limit: '1000', start });
      const a2 = r2.json?.emitters?.data;
      if (!a2 || !a2.length) break;
      const ci = colIndex(r2.json.emitters);
      for (const row of a2) {
        const id = String(row[ci.EMITTER_ID]);
        if (knownIds.has(id)) emitInfo[id] = { TITLE: row[ci.TITLE], SHORT: row[ci.SHORT_TITLE], INN: row[ci.INN] };
      }
      if (Object.keys(emitInfo).length >= knownIds.size) break;
      await sleep(SLEEP);
    }
    saveCache(EM_LIST, emitInfo);
  }
}

let cutDef = 0;
const bondsF = [];
for (const b of bonds) {
  const em = secEmit[b.SECID] || {};
  const e = emitInfo[em.id || ''] || {};
  b.EMITTER_ID = em.id || '';
  b.ISSUER = e.TITLE || e.SHORT || '';
  b.INN = e.INN || '';
  b.KVAL = em.kval ?? ''; b.QGROUP = em.qgroup ?? ''; b.HASDEFAULT = em.def ?? ''; b.TECHDEFAULT = em.tdef ?? '';
  // HASDEFAULT=1 — эмитент в дефолте: доходность «красивая», но бумага, скорее всего, мусор.
  if (!KEEP_DEFAULTS && String(b.HASDEFAULT) === '1') { cutDef++; continue; }
  bondsF.push(b);
}
bonds.length = 0; bonds.push(...bondsF);
if (cutDef) log(`  отсечено: эмитенты в дефолте (HASDEFAULT=1) — ${cutDef}`);
if (!bonds.length) { console.log('После отсева ничего не осталось (или пуст входной список).'); process.exit(0); }

// ---------- 5. группировка по эмитентам ----------
const byEmit = new Map();
for (const b of bonds) {
  const key = b.EMITTER_ID || b.ISSUER || b.SECID;
  if (!byEmit.has(key)) byEmit.set(key, { ISSUER: b.ISSUER || '—', INN: b.INN, EMITTER_ID: b.EMITTER_ID, n: 0, maxY: 0, bonds: [] });
  const g = byEmit.get(key);
  g.n++; g.maxY = Math.max(g.maxY, b.YIELD); g.bonds.push(b);
}
const emitters = [...byEmit.values()].sort((a, b) => b.maxY - a.maxY || b.n - a.n);

// ---------- 6. вывод ----------
csv(bonds.map((b) => ({
  ISSUER: b.ISSUER, INN: b.INN, EMITTER_ID: b.EMITTER_ID, SECID: b.SECID, ISIN: b.ISIN, BOARD: b.BOARD,
  NAME: b.NAME, BONDTYPE: b.BONDTYPE, BONDSUBTYPE: b.BONDSUBTYPE, MATDATE: b.MATDATE, NEAREST: b.EFF_DATE,
  YIELD: b.YIELD, YIELD_SRC: b.YIELD_SRC, TRADES: b.TRADES, Y_TO: b.Y_TO, CURRENCY: b.CURRENCY, KVAL: b.KVAL, HASDEFAULT: b.HASDEFAULT, TECHDEFAULT: b.TECHDEFAULT,
})), CSV_BONDS);
csv(emitters.map((e) => ({
  ISSUER: e.ISSUER, INN: e.INN, EMITTER_ID: e.EMITTER_ID, BONDS: e.n, MAX_YIELD: +e.maxY.toFixed(2),
  BEST_SECID: e.bonds.sort((a, b) => b.YIELD - a.YIELD)[0].SECID,
  MATDATES: e.bonds.map((b) => b.MATDATE).sort()[0] + '..' + e.bonds.map((b) => b.MATDATE).sort().pop(),
})), CSV_EMIT);
log(`CSV бумаг:     ${CSV_BONDS}`);
log(`CSV эмитентов: ${CSV_EMIT}`);

// таблица в терминал (узкая: эмитент, ИНН, кол-во, макс. Y)
const w = (s, n) => (s = String(s ?? '')).length > n ? s.slice(0, n - 1) + '…' : s.padEnd(n);
console.log(`\nЭмитенты: облигации с Y >= ${MIN_YIELD}% и погашением позже ${CUTOFF} — всего ${emitters.length} эмитентов / ${bonds.length} бумаг\n`);
console.log(w('Эмитент', 46) + w('ИНН', 12) + w('бум.', 5) + 'максY');
console.log('─'.repeat(72));
for (const e of emitters.slice(0, 60)) {
  const name = (e.ISSUER || '—').replace(/^["«\s]+|["»\s"]+$/g, '');
  console.log(w(name, 46) + w(e.INN || '', 12) + w(e.n, 5) + e.maxY.toFixed(2));
}
if (emitters.length > 60) console.log(`… ещё ${emitters.length - 60} — в CSV`);
