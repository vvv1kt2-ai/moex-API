// ============================================================
//  ВОРОНКА ОТБОРА ВСЕЛЕННОЙ ДЛЯ ВНУТРИДНЕВНОГО МЕЙКИНГА
//
//  Задача: «пристрелочное сканирование» — показать, сколько бумаг
//  остаётся на каждом шаге отбора, и что попадает в итоговый список.
//
//  Шаги (каждый считается от предыдущего):
//    1. рейтинг выпуска (кэш data/iss-rating-issue-cache.json), иначе
//       лучший рейтинг эмитента (data/iss-rating-cache.json по
//       EMITTER_ID из data/iss-emitter-cache.json) — не ниже AA−;
//    2. минус структурные ноты и ИОС (BONDTYPE/BONDSUBTYPE), минус
//       SECTYPE 3/4 (ОФЗ, гос, субфедералы), минус HASDEFAULT/TECHDEFAULT
//       (флаги def/tdef из кэша эмитентов);
//    3. минус цена mid вне 80…120% и бумаги без двусторонней котировки
//       (BID/OFFER в marketdata; глубина стакана в ISS — подписка);
//    4. медианный дневной оборот (VALUE) за N последних сессий ≥ порога;
//    5. тренд-фильтр: наклон линейной регрессии закрытий (б.п./сессию),
//       суммарное изменение цены за окно (%) и R² — за 20 и за 60 сессий;
//       отсекаются бумаги с |изменением| больше порога (по умолчанию 2%
//       за 20 сессий);
//    6. минус бумаги с офертой/амортизацией/погашением в ближайшие
//       EVENT_DAYS дней (событие искажает цену).
//
//  Источники:
//    • список бумаг и котировки — /iss/engines/stock/markets/bonds/securities.json;
//    • история — кэш data/iss-liquidity-hist-cache.json (строки
//      [TRADEDATE, BOARDID, NUMTRADES, VALUE, VOLUME, HIGH, LOW, CLOSE]);
//      чего нет в кэше — докачивается постранично (100 строк на страницу);
//    • bondization — /iss/securities/<SECID>/bondization.json (limit=100,
//      пагинация купонов И амортизаций; блок offers).
//
//  Ловушки, заложенные в код:
//    • в history строка есть и в день без сделок (NUMTRADES=0, CLOSE=null) —
//      такие дни входят в медиану оборота (это честный «нулевой» день), но
//      не в регрессию по закрытиям;
//    • за текущую сессию history ещё пуст — последняя строка вчерашняя;
//    • рейтинги берутся ТОЛЬКО из кэшей (как в spread-snapshot.mjs): бумага,
//      которой нет в кэше эмитентов, считается «н/д» и отсекается на шаге 1;
//    • история индекса KEYRATE (база «ключевая ставка») в ISS начинается
//      только 24.08.2026 (41 сессия) и всё это время равна 14,00%, индекса
//      RUONIA в ISS нет — поэтому тренд спреда к базе считается лишь за
//      20 сессий и только для «КС + X» флоатеров; за 60 сессий данных нет;
//    • у флоатера цена прижата к 100%, поэтому тренд-фильтр по цене его
//      почти не режет — это ожидаемо и оговорено в отчёте;
//    • история bid-ask в ISS отсутствует, поэтому «спред» в выгрузке —
//      снимок на момент запроса, а не медиана за окно.
//
//  Запуск:
//    node tools/funnel-scan.mjs [--days 60] [--min-turnover 1000000]
//         [--min-rating AA-] [--price-lo 80 --price-hi 120]
//         [--trend 1,2,3] [--trend-main 2] [--event-days 30]
//         [--watch ISIN,...] [--csv data/funnel-scan-<дата>.csv]
//         [--json] [--conc 4] [--pace 120] [--refresh] [--quiet]
// ============================================================

import fs from 'node:fs';
import { iss, sleep } from './iss-lib.mjs';
import { todayMsk, addDays, daysBetween, RATING_ORDER } from './bondmath.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : def;
};
const has = (name) => process.argv.includes('--' + name);

const TODAY = todayMsk();
const DAYS = Math.max(20, parseInt(arg('days', '60'), 10));
const MIN_TURNOVER = parseFloat(arg('min-turnover', '1000000'));
const MIN_RATING = arg('min-rating', 'AA-');
const PRICE_LO = parseFloat(arg('price-lo', '80'));
const PRICE_HI = parseFloat(arg('price-hi', '120'));
const TREND_TH = arg('trend', '1,2,3').split(',').map(Number).filter((x) => Number.isFinite(x));
const TREND_MAIN = parseFloat(arg('trend-main', '2'));
const EVENT_DAYS = Math.max(0, parseInt(arg('event-days', '30'), 10));
const CSV_OUT = arg('csv', `data/funnel-scan-${TODAY}.csv`);
const CONC = Math.max(1, parseInt(arg('conc', '4'), 10));
const PACE = Math.max(0, parseInt(arg('pace', '120'), 10));
const REFRESH = has('refresh');
const QUIET = has('quiet');
const WATCH = arg('watch', 'RU000A109B33,RU000A107UW1,RU000A109KY4,RU000A107HR8,RU000A10F5J8')
  .split(',').map((s) => s.trim()).filter(Boolean);

const HIST_CACHE = 'data/iss-liquidity-hist-cache.json';
const RATING_CACHE = 'data/iss-rating-cache.json';
const EMITTER_CACHE = 'data/iss-emitter-cache.json';
const ISSUE_RATING_CACHE = 'data/iss-rating-issue-cache.json';

const log = (...a) => { if (!QUIET) console.log(...a); };
const loadJson = (p, def) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return def; } };
const rowsToObjs = (block) => {
  if (!block || !block.columns) return [];
  return block.data.map((r) => Object.fromEntries(block.columns.map((c, i) => [c, r[i]])));
};

const median = (arr) => {
  const a = arr.filter((x) => x != null && Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
const f1 = (x) => (x == null ? '—' : x.toFixed(1));
const f2 = (x) => (x == null ? '—' : x.toFixed(2));
const mln = (x) => (x == null ? '—' : (x / 1e6).toFixed(1));

/** Линейная регрессия y по номеру сессии: наклон (б.п./сессию), Δ% и R² */
function regress(ys) {
  const n = ys.length;
  if (n < 5) return null;
  const mx = (n - 1) / 2;
  const my = ys.reduce((s, y) => s + y, 0) / n;
  let sxx = 0, sxy = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = i - mx, dy = ys[i] - my;
    sxx += dx * dx; sxy += dx * dy; syy += dy * dy;
  }
  const slope = sxx > 0 ? sxy / sxx : 0;
  const r2 = syy > 1e-12 ? (sxy * sxy) / (sxx * syy) : 1; // идеально плоская линия
  const change = ys[0] ? (ys[n - 1] / ys[0] - 1) * 100 : null;
  return { slopeBp: slope * 100, changePct: change, r2, n };
}

// ---------- кэши рейтингов ----------
const ratingCache = loadJson(RATING_CACHE, {});
const emitterCache = loadJson(EMITTER_CACHE, {});
const issueRatingCache = loadJson(ISSUE_RATING_CACHE, {});
const ratingIdx = (code) => RATING_ORDER.indexOf(code);
const MIN_IDX = ratingIdx(MIN_RATING);

const bestOf = (rec) => rec?.best
  ?? (rec?.items || []).filter((i) => i.score != null).sort((a, z) => z.score - a.score)[0]
  ?? null;

function ratingOf(secid) {
  const issue = bestOf(issueRatingCache[secid]);
  const em = emitterCache[secid];
  const emr = em?.id != null ? bestOf(ratingCache[String(em.id)]) : null;
  const best = issue || emr;
  return {
    code: best?.code ?? null,
    agency: best?.agency ?? '',
    date: best?.date ?? '',
    src: issue ? 'выпуск' : emr ? 'эмитент' : '',
    emitterId: em?.id ?? null,
    def: em?.def, tdef: em?.tdef,
  };
}

// ---------- 0. список бумаг и котировки ----------
log(`\nВоронка отбора на ${TODAY}. Оборот/тренд: ${DAYS} сессий, порог оборота ${(MIN_TURNOVER / 1e6).toFixed(1)} млн ₽, рейтинг ≥${MIN_RATING}\n`);

const listRes = await iss('/iss/engines/stock/markets/bonds/securities.json', {
  'iss.meta': 'off',
  'iss.only': 'securities,marketdata',
  'securities.columns': 'SECID,SHORTNAME,SECTYPE,BONDTYPE,BONDSUBTYPE,COUPON_DETAILS,MATDATE,LISTLEVEL',
  'marketdata.columns': 'SECID,BID,OFFER,SPREAD,LAST,VALTODAY,NUMTRADES,DURATION,YIELD',
});
if (!listRes.json) { console.error('ISS недоступен:', listRes.error); process.exit(1); }
const rawSecRows = rowsToObjs(listRes.json.securities);
// в списке рынка одна бумага идёт по нескольким доскам (TQOB+SPOB и т.п.) —
// считаем бумаги, а не строки: дедупликация по SECID (3484 строки -> 3174 бумаги)
const secRows = [...new Map(rawSecRows.map((r) => [r.SECID, r])).values()];
const mdMap = new Map(rowsToObjs(listRes.json.marketdata).map((r) => [r.SECID, r]));
log(`В списке рынка облигаций: ${secRows.length} бумаг (${rawSecRows.length} строк по доскам)`);

const isStructural = (b) => /Структурн|ИОС/i.test(
  String(b.bondtype || b.BONDTYPE || '') + ' ' + String(b.bondsubtype || b.BONDSUBTYPE || ''));
const floaterBase = (b) => {
  const s = String(b.couponDetails || b.COUPON_DETAILS || '');
  if (/Ключевая ставка/i.test(s)) return 'КС';
  if (/RUONIA/i.test(s)) return 'RUONIA';
  if (/ИПЦ/i.test(s)) return 'ИПЦ';
  return null;
};
const isFloater = (b) => !!floaterBase(b)
  || /Плавающ|переменн/i.test(String(b.bondtype || b.BONDTYPE || ''));

const funnel = [];
const pushStep = (title, left, prev) => {
  funnel.push({ step: title, left, cut: prev == null ? 0 : prev - left });
  return left;
};
pushStep('0. Все бумаги рынка облигаций', secRows.length, null);

// ---------- шаг 1: рейтинг ----------
const s1 = [];
const allBonds = [];
for (const s of secRows) {
  const md = mdMap.get(s.SECID);
  const bid = md?.BID ?? null, offer = md?.OFFER ?? null;
  const mid = bid > 0 && offer > 0 ? (bid + offer) / 2 : null;
  const b = {
    secid: s.SECID, name: s.SHORTNAME, sectype: String(s.SECTYPE || ''),
    bondtype: s.BONDTYPE ?? '', bondsubtype: s.BONDSUBTYPE ?? '',
    couponDetails: s.COUPON_DETAILS ?? '', matdate: s.MATDATE ?? '',
    listlevel: s.LISTLEVEL ?? '',
    rating: ratingOf(s.SECID),
    floater: isFloater(s), base: floaterBase(s),
    bid, offer, mid,
    spreadBp: mid ? ((offer - bid) / mid) * 10000 : null,
    last: md?.LAST ?? null, valtoday: md?.VALTODAY ?? null, numtrades: md?.NUMTRADES ?? null,
    durationDays: md?.DURATION ?? null, yieldPct: md?.YIELD ?? null,
    stage: null, reason: '',
  };
  allBonds.push(b);
  const r = b.rating.code;
  if (!r) { b.stage = 1; b.reason = 'нет рейтинга в кэшах (н/д)'; continue; }
  if (ratingIdx(r) < 0 || ratingIdx(r) > MIN_IDX) { b.stage = 1; b.reason = `рейтинг ${r} ниже ${MIN_RATING}`; continue; }
  s1.push(b);
}
pushStep(`1. Рейтинг ≥${MIN_RATING}`, s1.length, secRows.length);

// ---------- шаг 2: структурные/ИОС, гос, дефолты ----------
const s2 = [];
for (const b of s1) {
  if (b.sectype === '3' || b.sectype === '4') { b.stage = 2; b.reason = `SECTYPE ${b.sectype} (ОФЗ/гос/субфед)`; continue; }
  if (isStructural(b)) { b.stage = 2; b.reason = 'структурная нота/ИОС'; continue; }
  if (String(b.rating.def) === '1') { b.stage = 2; b.reason = 'HASDEFAULT=1'; continue; }
  if (String(b.rating.tdef) === '1') { b.stage = 2; b.reason = 'TECHDEFAULT=1'; continue; }
  s2.push(b);
}
pushStep('2. Минус структурные/ИОС, гос, дефолты', s2.length, s1.length);

// ---------- шаг 3: котировки и цена ----------
const s3 = [];
for (const b of s2) {
  if (!(b.bid > 0) || !(b.offer > 0)) { b.stage = 3; b.reason = 'нет двусторонней котировки'; continue; }
  if (!(b.offer > b.bid)) { b.stage = 3; b.reason = 'кросс/перекос котировок'; continue; }
  if (b.mid < PRICE_LO || b.mid > PRICE_HI) { b.stage = 3; b.reason = `цена ${b.mid.toFixed(1)}% вне ${PRICE_LO}–${PRICE_HI}`; continue; }
  s3.push(b);
}
pushStep(`3. Цена ${PRICE_LO}–${PRICE_HI}% + двусторонняя котировка`, s3.length, s2.length);

// ---------- история: кэш + докачка ----------
const cache = loadJson(HIST_CACHE, { meta: {}, bonds: {} });
const HIST_COLS = 'TRADEDATE,BOARDID,NUMTRADES,VALUE,VOLUME,HIGH,LOW,CLOSE';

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

const FROM = addDays(TODAY, -Math.round(DAYS * 1.9) - 5);
async function fetchHistory(secid) {
  const rows = [];
  let start = 0, total = Infinity;
  for (let page = 0; page < 12 && start < total; page++) {
    const r = await iss(`/iss/history/engines/stock/markets/bonds/securities/${secid}.json`, {
      'iss.meta': 'off', from: FROM, till: TODAY, start, 'history.columns': HIST_COLS,
    });
    if (!r.json?.history) break;
    const b = r.json.history;
    const ix = {}; b.columns.forEach((c, i) => (ix[c] = i));
    for (const row of b.data) {
      rows.push([row[ix.TRADEDATE], row[ix.BOARDID] ?? '', row[ix.NUMTRADES] ?? 0,
        row[ix.VALUE] ?? 0, row[ix.VOLUME] ?? 0, row[ix.HIGH] ?? null, row[ix.LOW] ?? null, row[ix.CLOSE] ?? null]);
    }
    const cur = r.json['history.cursor']?.data?.[0];
    total = cur ? cur[1] : rows.length;
    if (!b.data.length) break;
    start = rows.length;
    if (PACE) await sleep(PACE);
  }
  return rows;
}

const cacheHits = s3.filter((b) => Array.isArray(cache.bonds[b.secid])).length;
const todo = REFRESH ? s3 : s3.filter((b) => !Array.isArray(cache.bonds[b.secid]));
log(`\nИстория: кэш ${cacheHits}/${s3.length}, докачиваю ${todo.length} (${FROM}…${TODAY})`);
let doneHist = 0, cursor = 0;
async function histWorker() {
  while (cursor < todo.length) {
    const b = todo[cursor++];
    const rows = await fetchHistory(b.secid);
    if (rows.length) cache.bonds[b.secid] = rows; // только в памяти, файл кэша не трогаем
    if (++doneHist % 50 === 0) log(`  история: ${doneHist}/${todo.length}`);
    if (PACE) await sleep(PACE);
  }
}
if (todo.length) await Promise.all(Array.from({ length: CONC }, histWorker));

// ---------- шаг 4: медианный оборот ----------
const s4 = [];
let noHist = 0;
for (const b of s3) {
  const days = toDays(cache.bonds[b.secid] || []).slice(-DAYS);
  b.days = days;
  b.sessions = days.length;
  b.medTurnover = median(days.map((d) => d.value));
  b.daysTraded = days.filter((d) => d.n > 0).length;
  if (!days.length || b.medTurnover == null) { noHist++; b.stage = 4; b.reason = 'нет истории'; continue; }
  if (b.medTurnover < MIN_TURNOVER) { b.stage = 4; b.reason = `оборот ${mln(b.medTurnover)} млн ₽ < ${(MIN_TURNOVER / 1e6).toFixed(1)}`; continue; }
  s4.push(b);
}
pushStep(`4. Медианный оборот ≥${(MIN_TURNOVER / 1e6).toFixed(1)} млн ₽/${DAYS} сессий`, s4.length, s3.length);

// ---------- шаг 5: тренд ----------
const WINDOWS = [20, Math.max(20, DAYS)];
function trendOf(b, w) {
  const ys = b.days.slice(-w).map((d) => d.close).filter((x) => x != null && x > 0);
  const minN = w >= 60 ? 30 : 10;
  if (ys.length < minN) return null;
  return regress(ys);
}
for (const b of s4) {
  b.tr20 = trendOf(b, 20);
  b.tr60 = trendOf(b, WINDOWS[1]);
}
const hasTrend = s4.filter((b) => b.tr20);
const s5 = [];
for (const b of s4) {
  if (!b.tr20) { b.stage = 5; b.reason = 'мало данных для тренда'; continue; }
  if (Math.abs(b.tr20.changePct) > TREND_MAIN) { b.stage = 5; b.reason = `тренд ${b.tr20.changePct.toFixed(2)}% за 20 сессий`; continue; }
  s5.push(b);
}
pushStep(`5. Тренд |Δ20| ≤${TREND_MAIN}%`, s5.length, s4.length);

// пороги тренда — сколько остаётся на каждом
const trendTable = WINDOWS.map((w) => ({
  window: w,
  rows: TREND_TH.map((th) => ({
    th,
    left: s4.filter((b) => {
      const t = w >= 60 ? b.tr60 : b.tr20;
      return t && Math.abs(t.changePct) <= th;
    }).length,
  })),
}));

// ---------- база флоатеров: KEYRATE ----------
let ksRows = [];
try {
  const r = await iss('/iss/history/engines/stock/markets/index/securities/KEYRATE.json', {
    'iss.meta': 'off', from: addDays(TODAY, -Math.round(DAYS * 1.9) - 10), till: TODAY,
  });
  const b = r.json?.history;
  if (b) {
    const ix = {}; b.columns.forEach((c, i) => (ix[c] = i));
    ksRows = b.data.map((row) => ({ date: String(row[ix.TRADEDATE]).slice(0, 10), value: row[ix.CLOSE] }))
      .filter((x) => x.value != null).sort((a, z) => (a.date < z.date ? -1 : 1));
  }
} catch { /* без базы — тренд спреда не считаем */ }
const ksAt = (date) => {
  let v = null;
  for (const r of ksRows) { if (r.date <= date) v = r.value; else break; }
  return v;
};

// ---------- bondization: события и спред флоатера ----------
async function bondization(secid) {
  const coupons = [], amort = [], offers = [];
  for (let start = 0; start < 1200; start += 100) {
    const r = await iss(`/iss/securities/${secid}/bondization.json`, { 'iss.meta': 'off', limit: 100, start });
    if (!r.json?.coupons) return null;
    const c = rowsToObjs(r.json.coupons);
    const a = rowsToObjs(r.json.amortizations);
    const o = rowsToObjs(r.json.offers);
    coupons.push(...c); amort.push(...a); offers.push(...o);
    if (c.length < 100 && a.length < 100) break; // страница короткая по обоим блокам — конец
    if (PACE) await sleep(PACE);
  }
  return { coupons, amort, offers };
}

const EVENT_HORIZON = addDays(TODAY, EVENT_DAYS);
const inWindow = (d) => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d) && d !== '0000-00-00' && d > TODAY && d <= EVENT_HORIZON;

function findEvent(b, bz) {
  const events = [];
  for (const o of bz.offers) {
    const d = [o.offerdate, o.offerdateend, o.offerdatestart].find(inWindow);
    if (d) events.push({ type: 'оферта', date: d, kind: o.offertype || '', price: o.price });
  }
  for (const a of bz.amort) {
    if (String(a.data_source) === 'maturity') continue; // погашение считаем по MATDATE
    if (inWindow(a.amortdate) && Number(a.value) > 0) events.push({ type: 'амортизация', date: a.amortdate, kind: a.data_source || '', value: a.value });
  }
  if (inWindow(String(b.matdate).slice(0, 10))) events.push({ type: 'погашение', date: b.matdate, kind: '', value: null });
  events.sort((a, z) => (a.date < z.date ? -1 : 1));
  return events[0] || null;
}

/** Ставка последнего объявленного купона и спред к базе (п.п.) + Δ спреда за 20 сессий */
function floaterSpread(b, bz) {
  if (!b.floater) return { rate: null, spreadPp: null, chg20Pp: null, days: null };
  const withVal = bz.coupons
    .filter((c) => c.value != null && c.coupondate && c.coupondate <= TODAY)
    .map((c) => ({ ...c, date: String(c.coupondate).slice(0, 10), start: String(c.startdate || '').slice(0, 10) }))
    .sort((a, z) => (a.date < z.date ? -1 : 1));
  if (!withVal.length) return { rate: null, spreadPp: null, chg20Pp: null, days: null };
  const rateOf = (c) => {
    const days = c.start ? daysBetween(c.date, c.start) : null;
    if (!days || days <= 0) return null;
    const face = Number(c.facevalue) || 1000;
    return (Number(c.value) / face) * (365 / days) * 100;
  };
  const last = withVal[withVal.length - 1];
  const rate = rateOf(last);
  const baseNow = b.base === 'КС' ? ksAt(TODAY) : null;
  const spreadPp = rate != null && baseNow != null ? rate - baseNow : null;

  // Δ спреда за 20 сессий — только если есть история базы на всё окно
  let chg20Pp = null, nDays = null;
  if (b.base === 'КС' && ksRows.length) {
    const dates = (b.days || []).slice(-20).map((d) => d.date);
    if (dates.length >= 10 && ksAt(dates[0]) != null) {
      const series = [];
      for (const d of dates) {
        // период, в который попадает дата; если он ещё не объявлен (купон в будущем),
        // тянем ставку последнего известного периода — иначе ряд обрывается
        const c = withVal.find((x) => x.start && x.start < d && d <= x.date)
          || [...withVal].reverse().find((x) => x.date <= d) || withVal[0];
        const r0 = c ? rateOf(c) : null;
        const ks = ksAt(d);
        if (r0 == null || ks == null) { series.length = 0; break; }
        series.push((r0 - ks) * 100); // б.п.
      }
      if (series.length >= 10) { chg20Pp = series[series.length - 1] - series[0]; nDays = series.length; }
    }
  }
  return { rate, spreadPp, chg20Pp, days: nDays };
}

log(`\nСобытия и купоны: bondization для ${s5.length} бумаг (горизонт ${EVENT_DAYS} дн.)`);
let doneBz = 0, bzCursor = 0;
const bzMap = new Map();
async function bzWorker() {
  while (bzCursor < s5.length) {
    const b = s5[bzCursor++];
    const bz = await bondization(b.secid);
    if (bz) bzMap.set(b.secid, bz);
    if (++doneBz % 40 === 0) log(`  bondization: ${doneBz}/${s5.length}`);
    if (PACE) await sleep(PACE);
  }
}
if (s5.length) await Promise.all(Array.from({ length: CONC }, bzWorker));

// ---------- шаг 6: события ----------
const s6 = [];
for (const b of s5) {
  const bz = bzMap.get(b.secid);
  const ev = bz ? findEvent(b, bz) : null;
  const fs = bz ? floaterSpread(b, bz) : { rate: null, spreadPp: null, chg20Pp: null };
  Object.assign(b, { event: ev, floaterRate: fs.rate, floaterSpreadPp: fs.spreadPp, spreadChg20Pp: fs.chg20Pp, bz: !!bz });
  if (ev) { b.stage = 6; b.reason = `${ev.type} ${ev.date}`; continue; }
  b.stage = 7; b.reason = 'прошла';
  s6.push(b);
}
pushStep(`6. Минус события в ${EVENT_DAYS} днях (оферта/амортизация/погашение)`, s6.length, s5.length);

// ---------- отчёт в консоль ----------
const final = [...s6].sort((a, z) => (z.medTurnover ?? 0) - (a.medTurnover ?? 0));
log('\nВОРОНКА');
log('  шаг                                                    осталось  отсеяно');
for (const s of funnel) {
  log(`  ${s.step.padEnd(54)} ${String(s.left).padStart(8)} ${String(s.cut).padStart(8)}`);
}

log(`\nПорог тренда (остаётся из ${s4.length} после оборота):`);
log('  окно     ' + TREND_TH.map((t) => `≤${t}%`.padStart(8)).join(''));
for (const row of trendTable) {
  log(`  ${String(row.window).padStart(2)} сес.  ` + row.rows.map((r) => String(r.left).padStart(8)).join(''));
}
log(`  (бумаг с достаточной историей для регрессии: 20 сес. — ${hasTrend.length}, ${WINDOWS[1]} сес. — ${s4.filter((b) => b.tr60).length})`);

const fl = final.filter((b) => b.floater), fx = final.filter((b) => !b.floater);
log(`\nИтог: ${final.length} бумаг — флоатеров ${fl.length}, фиксов ${fx.length}`);
const medSpread = median(final.map((b) => b.spreadBp));
log(`Медианный спред (снимок) по итогу: ${f1(medSpread)} б.п.; ≥15 б.п. — ${final.filter((b) => b.spreadBp >= 15).length}, ≥50 б.п. — ${final.filter((b) => b.spreadBp >= 50).length}`);

log('\nИТОГОВЫЙ СПИСОК (топ-30 по обороту)');
log('  SECID           имя                  рейт  купон     оборот  спред  накл20   Δ20%   R²20');
for (const b of final.slice(0, 30)) {
  log(`  ${b.secid.padEnd(15)} ${String(b.name).slice(0, 20).padEnd(21)} ${b.rating.code.padEnd(5)} ` +
    `${(b.floater ? 'флоатер' : 'фикс').padEnd(8)} ${mln(b.medTurnover).padStart(6)} ` +
    `${f1(b.spreadBp).padStart(6)} ${f2(b.tr20.slopeBp).padStart(7)} ${f2(b.tr20.changePct).padStart(7)} ${f2(b.tr20.r2).padStart(5)}`);
}

// ---------- контрольные бумаги ----------
if (WATCH.length) {
  log('\nКОНТРОЛЬНЫЕ БУМАГИ');
  for (const w of WATCH) {
    const b = allBonds.find((x) => x.secid === w);
    if (!b) { log(`  ${w}: нет в списке рынка облигаций`); continue; }
    const parts = [
      `${b.secid} ${b.name}`,
      `рейтинг ${b.rating.code ?? 'н/д'}${b.rating.src ? ` (${b.rating.src})` : ''}`,
      b.mid != null ? `цена ${b.mid.toFixed(2)}%` : `bid/offer ${b.bid ?? '—'}/${b.offer ?? '—'}`,
      `оборот ${mln(b.medTurnover)} млн`,
      b.tr20 ? `Δ20 ${b.tr20.changePct.toFixed(2)}% (наклон ${b.tr20.slopeBp.toFixed(2)} б.п./сес., R² ${b.tr20.r2.toFixed(2)})` : 'тренд н/д',
    ];
    if (b.event) parts.push(`событие ${b.event.type} ${b.event.date}`);
    log(`  ${b.stage === 7 ? 'ПРОШЛА' : 'нет'} — ${parts.join('; ')}`);
    log(`      причина: ${b.reason}`);
  }
}

// ---------- выгрузка ----------
const COLS = ['SECID', 'SHORTNAME', 'RATING', 'RATING_SOURCE', 'COUPON_TYPE', 'FLOATER_BASE', 'MATDATE', 'LISTLEVEL',
  'BID', 'OFFER', 'MID', 'SPREAD_BP', 'MED_TURNOVER_RUB', 'MED_TURNOVER_MLN', 'SESSIONS', 'DAYS_TRADED',
  'SLOPE20_BP_DAY', 'CHANGE20_PCT', 'R2_20', 'SLOPE60_BP_DAY', 'CHANGE60_PCT', 'R2_60',
  'FLOATER_RATE', 'FLOATER_SPREAD_PP', 'SPREAD_CHG20_PP', 'DURATION_DAYS'];
const esc = (v) => {
  const s = v == null ? '' : String(v);
  return /[";\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const lines = [COLS.join(';')];
for (const b of final) {
  lines.push([
    b.secid, b.name, b.rating.code, b.rating.src, b.floater ? 'флоатер' : 'фикс', b.base || '', b.matdate, b.listlevel,
    f2(b.bid), f2(b.offer), f2(b.mid), f2(b.spreadBp),
    Math.round(b.medTurnover), (b.medTurnover / 1e6).toFixed(2), b.sessions, b.daysTraded,
    f2(b.tr20.slopeBp), f2(b.tr20.changePct), f2(b.tr20.r2),
    b.tr60 ? f2(b.tr60.slopeBp) : '', b.tr60 ? f2(b.tr60.changePct) : '', b.tr60 ? f2(b.tr60.r2) : '',
    b.floaterRate == null ? '' : f2(b.floaterRate),
    b.floaterSpreadPp == null ? '' : f2(b.floaterSpreadPp),
    b.spreadChg20Pp == null ? '' : f2(b.spreadChg20Pp),
    b.durationDays ?? '',
  ].map(esc).join(';'));
}
fs.writeFileSync(CSV_OUT, '\uFEFF' + lines.join('\n'), 'utf8');
log(`\nCSV: ${CSV_OUT} (${final.length} строк)`);

if (has('json')) {
  const jsonOut = CSV_OUT.replace(/\.csv$/, '.json');
  fs.writeFileSync(jsonOut, JSON.stringify({
    date: TODAY, params: { days: DAYS, minTurnover: MIN_TURNOVER, minRating: MIN_RATING, priceLo: PRICE_LO, priceHi: PRICE_HI, trendMain: TREND_MAIN, eventDays: EVENT_DAYS },
    historyWindow: { from: FROM, till: TODAY, cachedBonds: cacheHits },
    funnel, trendTable,
    droppedAfterTurnover: allBonds.filter((b) => b.stage >= 5 && b.stage < 7)
      .map((b) => ({ secid: b.secid, name: b.name, stage: b.stage, reason: b.reason, change20Pct: b.tr20?.changePct ?? null })),
    counts: { total: secRows.length, final: final.length, floaters: fl.length, fixes: fx.length, medianSpreadBp: medSpread },
    final: final.map((b) => ({
      secid: b.secid, name: b.name, rating: b.rating.code, ratingSource: b.rating.src,
      floater: b.floater, base: b.base, matdate: b.matdate, listlevel: b.listlevel,
      bid: b.bid, offer: b.offer, mid: b.mid, spreadBp: b.spreadBp,
      medTurnover: b.medTurnover, sessions: b.sessions, daysTraded: b.daysTraded,
      tr20: b.tr20, tr60: b.tr60,
      floaterRate: b.floaterRate, floaterSpreadPp: b.floaterSpreadPp, spreadChg20Pp: b.spreadChg20Pp,
      durationDays: b.durationDays,
    })),
    watch: WATCH.map((w) => {
      const b = allBonds.find((x) => x.secid === w);
      return b ? { secid: w, name: b.name, passed: b.stage === 7, stage: b.stage, reason: b.reason, rating: b.rating.code, mid: b.mid, medTurnover: b.medTurnover, tr20: b.tr20, event: b.event } : { secid: w, passed: false, reason: 'нет в списке рынка облигаций' };
    }),
  }, null, 1));
  log(`JSON: ${jsonOut}`);
}
