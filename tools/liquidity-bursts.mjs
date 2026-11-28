// ============================================================
//  ЭПИЗОДИЧНОСТЬ ТОРГОВЛИ: ВСПЫШКИ ЛИКВИДНОСТИ ПО БУМАГАМ
//
//  Задача: измерить, идёт ли поток сделок ровно или периодами
//  («десятки сделок за несколько дней, потом тишина»), и насколько
//  широко бумага ходит внутри дня (верхняя граница того, что вообще
//  можно поймать, не глядя на стакан).
//
//  Источник: /iss/history/engines/stock/markets/bonds/securities/<SECID>.json
//  (блок `history`: TRADEDATE, BOARDID, NUMTRADES, VALUE, VOLUME,
//  HIGH, LOW, CLOSE). Ловушки, заложенные в код:
//    • history по бумаге требует from/till — параметр date молча
//      подменяется всей историей выпуска (§9.49);
//    • ответ пагинируется по 100 строк (history.cursor), поэтому
//      строки докачиваются циклом по start;
//    • строка в history есть и в день без сделок (NUMTRADES=0,
//      VALUE=0, HIGH/LOW/CLOSE=null) — это «день без торгов», а не
//      пропуск (§9.58). Новые выпуски начинаются с даты листинга,
//      поэтому «дней без сделок» считается только внутри окна бумаги;
//    • за текущую сессию history ещё пуст: последняя строка — прошлый
//      торговый день, сегодняшний день в выборку не попадает (§9.50);
//    • на одну дату может быть несколько строк (разные доски) —
//      они складываются: NUMTRADES/VALUE суммой, HIGH/LOW — крайними,
//      CLOSE — последним непустым.
//
//  Метрики на бумагу (окно — последние N торговых сессий, по умолчанию 60):
//    1. медиана и p90 дневного VALUE; число дней с VALUE ≥ 1 млн и ≥ 3 млн ₽;
//    2. «взрывность»: доля дней с VALUE ≥ 3× медианы; максимальная серия
//       подряд идущих дней с NUMTRADES ≥ 10 и число таких серий (≥2 и ≥3 дней);
//    3. дневной размах (HIGH−LOW)/CLOSE в б.п. — медиана и p90;
//    4. устойчивость: медиана оборота последних 20 сессий против предыдущих 40;
//    5. дни без сделок (NUMTRADES=0) и дни с торгами.
//
//  Ядро — бумаги снапшота спредов с медианным оборотом ≥ --core-turnover
//  (по умолчанию 1 млн ₽/день), остальные — «вне ядра».
//
//  Запуск:
//    node tools/liquidity-bursts.mjs [--snapshot data/spread-snapshot-<дата>.csv]
//         [--days 60] [--core-turnover 1000000] [--conc 4] [--pace 120]
//         [--csv data/liquidity-bursts-<дата>.csv] [--json] [--refresh] [--quiet]
// ============================================================

import fs from 'node:fs';
import { iss, sleep } from './iss-lib.mjs';
import { todayMsk, addDays } from './bondmath.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : def;
};
const has = (name) => process.argv.includes('--' + name);

const TODAY = todayMsk();
const SNAPSHOT = arg('snapshot', `data/spread-snapshot-${TODAY}.csv`);
const DAYS = Math.max(10, parseInt(arg('days', '60'), 10));
const CORE_TURNOVER = parseFloat(arg('core-turnover', '1000000'));
const CONC = Math.max(1, parseInt(arg('conc', '4'), 10));
const PACE = Math.max(0, parseInt(arg('pace', '120'), 10));
const CSV_OUT = arg('csv', `data/liquidity-bursts-${TODAY}.csv`);
const CACHE = 'data/iss-liquidity-hist-cache.json';
const QUIET = has('quiet');

// запас календарных дней: 60 сессий ≈ 88 календарных, берём 115 с запасом
const FROM = addDays(TODAY, -Math.round(DAYS * 1.9) - 5);
const TILL = TODAY;

const log = (...a) => { if (!QUIET) console.log(...a); };
const loadJson = (p, def) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return def; } };

// ---------- статистика ----------
const median = (arr) => {
  const a = arr.filter((x) => x != null && Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
// квантиль по ближайшему рангу (p90 = значение 90-го процентиля)
const quantile = (arr, q) => {
  const a = arr.filter((x) => x != null && Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const i = Math.min(a.length - 1, Math.max(0, Math.ceil(q * a.length) - 1));
  return a[i];
};
const sum = (arr) => arr.reduce((s, x) => s + (Number.isFinite(x) ? x : 0), 0);

/** серии подряд идущих true: максимум и число серий длиной ≥2 и ≥3 */
function streaks(flags) {
  const lens = [];
  let cur = 0;
  for (const f of flags) {
    if (f) cur++;
    else { if (cur) lens.push(cur); cur = 0; }
  }
  if (cur) lens.push(cur);
  return {
    max: lens.length ? Math.max(...lens) : 0,
    runs2: lens.filter((n) => n >= 2).length,
    runs3: lens.filter((n) => n >= 3).length,
    runs: lens.length,
  };
}

// ---------- чтение снапшота ----------
const splitCsv = (line) => {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ';') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
};

if (!fs.existsSync(SNAPSHOT)) {
  console.error(`Нет снапшота ${SNAPSHOT} — сначала прогони tools/spread-snapshot.mjs`);
  process.exit(1);
}
const raw = fs.readFileSync(SNAPSHOT, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
const head = splitCsv(raw[0]);
const col = (n) => head.indexOf(n);
const need = ['SECID', 'SHORTNAME', 'RATING', 'COUPON_TYPE', 'MEDIAN_TURNOVER_RUB'];
for (const n of need) if (col(n) < 0) { console.error(`В снапшоте нет колонки ${n}`); process.exit(1); }

const universe = raw.slice(1).map((l) => {
  const c = splitCsv(l);
  return {
    secid: c[col('SECID')],
    name: c[col('SHORTNAME')],
    rating: c[col('RATING')],
    coupon: c[col('COUPON_TYPE')] || '',
    snapshotTurnover: Number(c[col('MEDIAN_TURNOVER_RUB')] || 0),
    hasSnapTurnover: (c[col('MEDIAN_TURNOVER_RUB')] || '') !== '',
  };
}).filter((b) => b.secid);

log(`\nЭпизодичность торговли на ${TODAY}: ${universe.length} бумаг из ${SNAPSHOT}`);
log(`Окно: последние ${DAYS} торговых сессий (from=${FROM}, till=${TILL}), пул ${CONC}, пауза ${PACE} мс\n`);

// ---------- кэш истории ----------
const cache = loadJson(CACHE, { meta: {}, bonds: {} });
const cacheOk = !has('refresh') && cache.meta?.from === FROM && cache.meta?.till === TILL;
if (!cacheOk) cache.bonds = {};
const cacheHit = universe.filter((b) => Array.isArray(cache.bonds[b.secid])).length;
log(`Кэш истории: ${cacheOk ? cacheHit + '/' + universe.length : 'не используется (новое окно или --refresh)'}`);

// ---------- загрузка истории ----------
const HIST_COLS = 'TRADEDATE,BOARDID,NUMTRADES,VALUE,VOLUME,HIGH,LOW,CLOSE';

async function fetchHistory(secid) {
  const rows = [];
  let start = 0, total = Infinity;
  for (let page = 0; page < 12 && start < total; page++) {
    const r = await iss(`/iss/history/engines/stock/markets/bonds/securities/${secid}.json`, {
      'iss.meta': 'off', from: FROM, till: TILL, start,
      'history.columns': HIST_COLS,
    });
    if (!r.json?.history) return { rows, error: r.error || 'нет блока history' };
    const b = r.json.history;
    const ix = {};
    b.columns.forEach((c, i) => (ix[c] = i));
    for (const row of b.data) {
      rows.push([
        row[ix.TRADEDATE], row[ix.BOARDID] ?? '',
        row[ix.NUMTRADES] ?? 0, row[ix.VALUE] ?? 0, row[ix.VOLUME] ?? 0,
        row[ix.HIGH] ?? null, row[ix.LOW] ?? null, row[ix.CLOSE] ?? null,
      ]);
    }
    const cur = r.json['history.cursor']?.data?.[0];
    total = cur ? cur[1] : rows.length;
    if (!b.data.length) break;
    start = rows.length;
  }
  return { rows };
}

let done = 0, failed = [];
let cursor = 0;
const todo = universe.filter((b) => !Array.isArray(cache.bonds[b.secid]));

async function worker() {
  while (cursor < todo.length) {
    const b = todo[cursor++];
    const { rows, error } = await fetchHistory(b.secid);
    if (error && !rows.length) { failed.push(`${b.secid}: ${error}`); }
    else cache.bonds[b.secid] = rows;
    if (++done % 50 === 0) log(`  история: ${done}/${todo.length}`);
    if (PACE) await sleep(PACE);
  }
}
if (todo.length) await Promise.all(Array.from({ length: CONC }, worker));

cache.meta = { from: FROM, till: TILL };
fs.writeFileSync(CACHE, JSON.stringify(cache), 'utf8');
if (failed.length) log(`  сбоев: ${failed.length} (${failed.slice(0, 3).join('; ')})`);

// ---------- метрики ----------
/** строки одной бумаги -> дни: несколько досок на дату складываются */
function toDays(rows) {
  const m = new Map();
  for (const r of rows) {
    const [date, , n, value, vol, high, low, close] = r;
    let d = m.get(date);
    if (!d) { d = { date, n: 0, value: 0, vol: 0, high: null, low: null, close: null }; m.set(date, d); }
    d.n += Number(n) || 0;
    d.value += Number(value) || 0;
    d.vol += Number(vol) || 0;
    if (high != null) d.high = d.high == null ? high : Math.max(d.high, high);
    if (low != null) d.low = d.low == null ? low : Math.min(d.low, low);
    if (close != null) d.close = close;
  }
  return [...m.values()].sort((a, z) => (a.date < z.date ? -1 : 1));
}

for (const b of universe) {
  const all = toDays(cache.bonds[b.secid] || []);
  const days = all.slice(-DAYS); // последние N сессий (у новых выпусков — сколько есть)
  const values = days.map((d) => d.value);
  const med = median(values);
  const totalVal = sum(values);

  const ranges = days
    .filter((d) => d.n > 0 && d.high != null && d.low != null && d.close > 0 && d.high >= d.low)
    .map((d) => ((d.high - d.low) / d.close) * 10000);

  const tradeFlags = days.map((d) => d.n >= 10);
  const st = streaks(tradeFlags);

  const last20 = days.slice(-20);
  const prev40 = days.slice(0, Math.max(0, days.length - 20));

  const sortedVal = [...values].sort((x, y) => y - x);
  const top6 = sum(sortedVal.slice(0, Math.max(1, Math.round(days.length * 0.1))));

  Object.assign(b, {
    isCore: b.snapshotTurnover >= CORE_TURNOVER,
    liquid60: med != null && med >= CORE_TURNOVER,
    sessions: days.length,
    firstDate: days.length ? days[0].date : '',
    lastDate: days.length ? days[days.length - 1].date : '',
    medValue: med,
    p90Value: quantile(values, 0.9),
    days1m: values.filter((v) => v >= 1e6).length,
    days3m: values.filter((v) => v >= 3e6).length,
    burstShare: med && med > 0 ? (values.filter((v) => v >= 3 * med).length / days.length) * 100 : null,
    maxStreak: st.max,
    runs2: st.runs2,
    runs3: st.runs3,
    medRangeBp: median(ranges),
    p90RangeBp: quantile(ranges, 0.9),
    rangeDays: ranges.length,
    zeroDays: days.filter((d) => d.n === 0).length,
    activeDays: days.filter((d) => d.n > 0).length,
    medTrades: median(days.map((d) => d.n)),
    medLast20: median(last20.map((d) => d.value)),
    medPrev40: prev40.length ? median(prev40.map((d) => d.value)) : null,
    trendRatio: (() => {
      const a = median(last20.map((d) => d.value));
      const p = prev40.length ? median(prev40.map((d) => d.value)) : null;
      if (a == null || p == null || p <= 0) return null;
      return a / p;
    })(),
    topShare: totalVal > 0 ? (top6 / totalVal) * 100 : null,
    totalValue: totalVal,
  });
}

const core = universe.filter((b) => b.isCore).sort((a, z) => (z.medValue ?? 0) - (a.medValue ?? 0));
const rest = universe.filter((b) => !b.isCore);

// ---------- отчёт в консоль ----------
const f1 = (x) => (x == null ? '—' : x.toFixed(1));
const f2 = (x) => (x == null ? '—' : x.toFixed(2));
const mln = (x) => (x == null ? '—' : (x / 1e6).toFixed(1));

const noSnapTurnover = universe.filter((b) => !b.hasSnapTurnover).length;
const liquid = universe.filter((b) => b.liquid60);
log(`\nВселенная: ${universe.length} бумаг. Ядро снапшота (оборот ≥ ${(CORE_TURNOVER / 1e6).toFixed(1)} млн ₽/день): ${core.length}`);
log(`Ликвидных по 60 сессиям (медиана ≥ ${(CORE_TURNOVER / 1e6).toFixed(1)} млн ₽): ${liquid.length}, из них ≥10 млн: ${universe.filter((b) => (b.medValue ?? 0) >= 1e7).length}`);
log(`  вне ядра снапшота: ${liquid.filter((b) => !b.isCore).length}; в снапшоте оборот не считался у ${noSnapTurnover} бумаг (там он мерялся только при спреде ≥15 б.п.)\n`);

log('ЯДРО: оборот, вспышки, размах');
log('  SECID         тип   мед.об.  ≥1млн  ≥3млн  ≥3×мед  серия  серий  размах  p90   б/торг');
log('                      млн ₽   дней   дней    %      ≥10    ≥3д    б.п.   б.п.   дней');
for (const b of core) {
  log(`  ${b.secid.padEnd(13)} ${(b.coupon === 'флоатер' ? 'фл' : 'фикс').padEnd(5)} ` +
    `${mln(b.medValue).padStart(7)} ${String(b.days1m).padStart(6)} ${String(b.days3m).padStart(6)} ` +
    `${f1(b.burstShare).padStart(7)} ${String(b.maxStreak).padStart(6)} ${String(b.runs3).padStart(6)} ` +
    `${f1(b.medRangeBp).padStart(7)} ${f1(b.p90RangeBp).padStart(5)} ${String(b.zeroDays).padStart(6)}`);
}

const continuous = core.filter((b) => b.maxStreak >= b.sessions).length;
log(`\nНепрерывный поток (≥10 сделок во все сессии окна): ${continuous} из ${core.length}; ` +
  `хотя бы один день без сделок: ${core.filter((b) => b.zeroDays > 0).length}`);

const ge = (arr, k) => arr.filter((b) => (b.medRangeBp ?? -1) >= k).length;
log(`\nМедианный дневной размах: ≥20 б.п. — ${ge(core, 20)} из ${core.length}; ≥40 б.п. — ${ge(core, 40)}; ` +
  `≥100 б.п. — ${ge(core, 100)}`);
log(`p90 размаха ≥40 б.п. — ${core.filter((b) => (b.p90RangeBp ?? 0) >= 40).length} бумаг`);

// «живут в средний день»: медианное число сделок в день
const alive = (arr, k) => arr.filter((b) => (b.medTrades ?? 0) >= k).length;
const aliveVal = (arr, k) => arr.filter((b) => (b.medValue ?? 0) >= k).length;
log(`\nСредний день во всей вселенной (${universe.length} бумаг):`);
log(`  медиана сделок ≥10: ${alive(universe, 10)}; ≥3: ${alive(universe, 3)}; ≥1: ${alive(universe, 1)}; ` +
  `ноль: ${universe.filter((b) => (b.medTrades ?? 0) === 0).length}`);
log(`  медианный оборот ≥1 млн: ${aliveVal(universe, 1e6)}; ≥100 тыс: ${aliveVal(universe, 1e5)}; ` +
  `<10 тыс: ${aliveVal(universe, 0) - aliveVal(universe, 1e4)}`);

// концентрация оборота: доля 10% лучших дней
const topShareCore = median(core.map((b) => b.topShare));
log(`\nКонцентрация: у ядровых бумаг медианная доля 10% лучших дней в обороте — ${f1(topShareCore)}%`);

// кандидаты в ротационный список: ≥3 серии по ≥3 дней с NUMTRADES ≥10
const burstyAll = rest.filter((b) => b.runs3 >= 3);
const burstyLong = burstyAll.filter((b) => b.sessions >= 20);
const burstyThin = burstyLong.filter((b) => !b.liquid60);
log(`\nВне ядра (${rest.length} бумаг): взрывной профиль (≥3 серии по ≥3 дней с ≥10 сделками) — ` +
  `${burstyAll.length}, из них с историей ≥20 сессий — ${burstyLong.length} ` +
  `(медианный оборот < 1 млн ₽ — ${burstyThin.length})`);
const cand = [...burstyLong].sort((a, z) => (z.medValue ?? 0) - (a.medValue ?? 0));
if (cand.length) {
  log('  примеры (SECID, мед.об. млн ₽, серий ≥3д, серия ≥10, размах б.п., дней с торгами):');
  for (const b of cand.slice(0, 12)) {
    log(`    ${b.secid} ${b.name.slice(0, 22).padEnd(23)} ${mln(b.medValue).padStart(6)} ` +
      `${String(b.runs3).padStart(2)} ${String(b.maxStreak).padStart(3)} ${f1(b.medRangeBp).padStart(6)} ${b.activeDays}/${b.sessions}`);
  }
}

// устойчивость ядра
const up = core.filter((b) => b.trendRatio != null && b.trendRatio >= 1.5);
const down = core.filter((b) => b.trendRatio != null && b.trendRatio <= 0.67);
log(`\nУстойчивость ядра (медиана 20 последних сессий / 40 предыдущих): разгон ≥1.5× — ${up.length}, ` +
  `затухание ≤0.67× — ${down.length}`);
for (const b of [...core].filter((b) => b.trendRatio != null).sort((a, z) => z.trendRatio - a.trendRatio).slice(0, 3)) {
  log(`  разгон: ${b.secid} ${f2(b.trendRatio)}× (${mln(b.medPrev40)} → ${mln(b.medLast20)} млн ₽)`);
}
for (const b of [...core].filter((b) => b.trendRatio != null).sort((a, z) => a.trendRatio - z.trendRatio).slice(0, 3)) {
  log(`  затухание: ${b.secid} ${f2(b.trendRatio)}× (${mln(b.medPrev40)} → ${mln(b.medLast20)} млн ₽)`);
}

// ---------- выгрузка ----------
const COLS = ['SECID', 'SHORTNAME', 'RATING', 'COUPON_TYPE', 'IS_CORE', 'LIQUID_60D', 'SESSIONS', 'FIRST_DATE', 'LAST_DATE',
  'MEDIAN_TURNOVER_RUB', 'MEDIAN_TURNOVER_MLN', 'P90_TURNOVER_RUB', 'DAYS_GE_1M', 'DAYS_GE_3M',
  'BURST_SHARE_PCT', 'MAX_STREAK_10', 'RUNS_GE2', 'RUNS_GE3', 'MED_RANGE_BP', 'P90_RANGE_BP', 'RANGE_DAYS',
  'ZERO_TRADE_DAYS', 'ACTIVE_DAYS', 'MED_TRADES', 'MED_LAST20_RUB', 'MED_PREV40_RUB', 'TREND_RATIO',
  'TOP10_SHARE_PCT', 'TOTAL_TURNOVER_RUB'];
const esc = (v) => {
  const s = v == null ? '' : String(v);
  return /[";\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const csvRows = [COLS.join(';')];
const sorted = [...universe].sort((a, z) => (z.medValue ?? 0) - (a.medValue ?? 0));
for (const b of sorted) {
  csvRows.push([
    b.secid, b.name, b.rating, b.coupon, b.isCore ? 'ядро' : '', b.liquid60 ? 'да' : '', b.sessions, b.firstDate, b.lastDate,
    b.medValue == null ? '' : Math.round(b.medValue), b.medValue == null ? '' : (b.medValue / 1e6).toFixed(2),
    b.p90Value == null ? '' : Math.round(b.p90Value), b.days1m, b.days3m,
    b.burstShare == null ? '' : b.burstShare.toFixed(1), b.maxStreak, b.runs2, b.runs3,
    b.medRangeBp == null ? '' : b.medRangeBp.toFixed(1), b.p90RangeBp == null ? '' : b.p90RangeBp.toFixed(1),
    b.rangeDays, b.zeroDays, b.activeDays, b.medTrades ?? '',
    b.medLast20 == null ? '' : Math.round(b.medLast20), b.medPrev40 == null ? '' : Math.round(b.medPrev40),
    b.trendRatio == null ? '' : b.trendRatio.toFixed(2),
    b.topShare == null ? '' : b.topShare.toFixed(1), Math.round(b.totalValue),
  ].map(esc).join(';'));
}
fs.writeFileSync(CSV_OUT, '\uFEFF' + csvRows.join('\n'), 'utf8');
log(`\nCSV: ${CSV_OUT} (${universe.length} строк)`);

if (has('json')) {
  const jsonOut = CSV_OUT.replace(/\.csv$/, '.json');
  fs.writeFileSync(jsonOut, JSON.stringify({
    date: TODAY, from: FROM, till: TILL, days: DAYS, coreTurnover: CORE_TURNOVER,
    core: core.map(({ secid, coupon, medValue, days1m, days3m, burstShare, maxStreak, runs3, medRangeBp, p90RangeBp, zeroDays, trendRatio, topShare }) =>
      ({ secid, coupon, medValue, days1m, days3m, burstShare, maxStreak, runs3, medRangeBp, p90RangeBp, zeroDays, trendRatio, topShare })),
    burstyCandidates: burstyLong.map((b) => b.secid),
    universe,
  }, null, 1));
  log(`JSON: ${jsonOut}`);
}
