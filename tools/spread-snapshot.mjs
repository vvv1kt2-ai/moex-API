// ============================================================
//  СНИМОК СПРЕДОВ bid-ask ПО ВСЕЛЕННОЙ ОБЛИГАЦИЙ
//
//  Задача: понять, есть ли на рынке бумаги, где спред bid-ask шире
//  порога «две комиссии + сбор» (тариф ВТБ, порог 9–15 б.п.).
//
//  Источник котировок: /iss/engines/stock/markets/bonds/securities.json
//  (блоки securities + marketdata: BID, OFFER, SPREAD, LAST, VALTODAY,
//  NUMTRADES, DURATION). Глубины стакана в ISS НЕТ (orderbook — подписка),
//  поэтому снимок — только лучшие цены на момент запроса.
//
//  Оборот: медиана дневного VALUE за N последних торговых дней,
//  /iss/history/.../securities/<SECID>/yields.json (в блоке history
//  обычного /securities/ VALTODAY нет — проверено).
//
//  Рейтинги — из кэшей data/iss-rating-cache.json (ключ EMITTER_ID) и
//  data/iss-emitter-cache.json (ключ SECID -> id/def/tdef). Сеть для
//  рейтингов не дёргается: чего нет в кэше — считается «н/д» и отсекается.
//
//  Запуск:
//    node tools/spread-snapshot.mjs [--min-rating AA-] [--days 20]
//         [--min-turnover 1000000] [--price-lo 80] [--price-hi 120]
//         [--csv data/spread-snapshot-<дата>.csv] [--json]
// ============================================================

import fs from 'node:fs';
import { iss, sleep } from './iss-lib.mjs';
import { todayMsk, addDays, RATING_ORDER } from './bondmath.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : def;
};
const has = (name) => process.argv.includes('--' + name);

const MIN_RATING = arg('min-rating', 'AA-');
const DAYS = parseInt(arg('days', '20'), 10);
const MIN_TURNOVER = parseFloat(arg('min-turnover', '1000000'));
const PRICE_LO = parseFloat(arg('price-lo', '80'));
const PRICE_HI = parseFloat(arg('price-hi', '120'));
const TODAY = todayMsk();
const CSV_OUT = arg('csv', `data/spread-snapshot-${TODAY}.csv`);
const RATING_CACHE = 'data/iss-rating-cache.json';
const EMITTER_CACHE = 'data/iss-emitter-cache.json';
const PACE = 110;

const log = (...a) => console.log(...a);
const loadJson = (p, def) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return def; } };
const median = (arr) => {
  const a = arr.filter((x) => x != null && Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
const f2 = (x) => (x == null ? '' : x.toFixed(2));
const rowsToObjs = (block) => {
  if (!block || !block.columns) return [];
  return block.data.map((r) => Object.fromEntries(block.columns.map((c, i) => [c, r[i]])));
};

// ---------- 1. кэши рейтингов ----------
const ratingCache = loadJson(RATING_CACHE, {});
const emitterCache = loadJson(EMITTER_CACHE, {});
const ratingIdx = (code) => RATING_ORDER.indexOf(code);
const MIN_IDX = ratingIdx(MIN_RATING);

// ---------- 2. список бумаг + текущие котировки ----------
log(`\nСнимок спредов на ${TODAY} (порог рейтинга: ${MIN_RATING})\n`);

const listRes = await iss('/iss/engines/stock/markets/bonds/securities.json', {
  'iss.meta': 'off',
  'iss.only': 'securities,marketdata',
  'securities.columns': 'SECID,SHORTNAME,SECTYPE,BONDTYPE,BONDSUBTYPE,COUPON_DETAILS,MATDATE,LISTLEVEL',
  'marketdata.columns': 'SECID,BID,OFFER,SPREAD,LAST,VALTODAY,NUMTRADES,DURATION,YIELD',
});
if (!listRes.json) { console.error('ISS недоступен:', listRes.error); process.exit(1); }

const secRows = rowsToObjs(listRes.json.securities);
const mdMap = new Map(rowsToObjs(listRes.json.marketdata).map((r) => [r.SECID, r]));
log(`В списке рынка облигаций: ${secRows.length} бумаг, с блоком marketdata: ${mdMap.size}`);

const isStructural = (b) => /Структурн|ИОС/i.test(String(b.BONDTYPE || '') + ' ' + String(b.BONDSUBTYPE || ''));
const isFloater = (b) =>
  /Плавающ|переменн|Ключевая ставка|RUONIA|ИПЦ/i.test(String(b.COUPON_DETAILS || '')) ||
  /переменн|плавающ/i.test(String(b.BONDTYPE || ''));

// ---------- 3. фильтры ----------
const dropped = { gov: 0, structural: 0, noRating: 0, default: 0, noQuote: 0, cross: 0, price: 0 };
const universe = [];

for (const s of secRows) {
  const md = mdMap.get(s.SECID);
  const sectype = String(s.SECTYPE || '');
  if (sectype === '3' || sectype === '4') { dropped.gov++; continue; }
  if (isStructural(s)) { dropped.structural++; continue; }

  const em = emitterCache[s.SECID];
  const emitterId = em?.id ?? null;
  const rc = emitterId ? ratingCache[String(emitterId)] : null;
  const best = rc?.best ?? (rc?.items || []).filter((i) => i.score != null).sort((a, z) => z.score - a.score)[0] ?? null;
  const rating = best?.code ?? null;
  if (!rating || ratingIdx(rating) < 0 || ratingIdx(rating) > MIN_IDX) { dropped.noRating++; continue; }
  if (String(em?.def) === '1' || String(em?.tdef) === '1') { dropped.default++; continue; }

  const bid = md?.BID ?? null;
  const offer = md?.OFFER ?? null;
  if (!(bid > 0) || !(offer > 0)) { dropped.noQuote++; continue; }
  if (!(offer > bid)) { dropped.cross++; continue; }

  const mid = (bid + offer) / 2;
  if (mid < PRICE_LO || mid > PRICE_HI) { dropped.price++; continue; }

  const spreadBp = ((offer - bid) / mid) * 10000;
  const durRaw = md?.DURATION ?? null;
  const durYears = durRaw == null ? null : durRaw > 50 ? durRaw / 365 : durRaw;

  universe.push({
    secid: s.SECID,
    name: s.SHORTNAME,
    rating,
    agency: best?.agency ?? '',
    ratingDate: best?.date ?? '',
    emitterId,
    bondtype: s.BONDTYPE ?? '',
    couponDetails: s.COUPON_DETAILS ?? '',
    floater: isFloater(s),
    matdate: s.MATDATE ?? '',
    listlevel: s.LISTLEVEL ?? '',
    bid, offer, mid,
    spreadBp,
    spreadPct: spreadBp / 100,
    last: md?.LAST ?? null,
    valtoday: md?.VALTODAY ?? null,
    numtrades: md?.NUMTRADES ?? null,
    durationDays: durRaw,
    durationYears: durYears,
    yieldPct: md?.YIELD ?? null,
    medTurnover: null,
    daysTraded: null,
  });
}

log(`После фильтров: ${universe.length} бумаг`);
log(`  отсечено: гос/субфед ${dropped.gov}, структурные ${dropped.structural}, ` +
    `нет рейтинга ≥${MIN_RATING} ${dropped.noRating}, дефолт ${dropped.default}, ` +
    `нет двусторонней котировки ${dropped.noQuote}, перекос/кросс ${dropped.cross}, цена вне ${PRICE_LO}–${PRICE_HI}% ${dropped.price}`);

// ---------- 4. медианный оборот за N дней ----------
// ISS отдаёт историю только постранично (100 строк) и без VALTODAY, а один
// запрос по бумаге идёт ~1 с. Поэтому оборот снимаем ТОЛЬКО по бумагам,
// прошедшим фильтр по спреду (--turnover-min-spread, по умолчанию 15 б.п.),
// и качаем их пулом (--conc, по умолчанию 4).
const TURNOVER_MIN_SPREAD = parseFloat(arg('turnover-min-spread', '15'));
const CONC = Math.max(1, parseInt(arg('conc', '4'), 10));
const from = addDays(TODAY, -Math.max(45, DAYS * 2 + 10));
const needTurnover = universe.filter((b) => b.spreadBp >= TURNOVER_MIN_SPREAD);
log(`\nОборот: качаю медиану VALUE за ${DAYS} торговых дней для ${needTurnover.length} бумаг ` +
    `(спред ≥${TURNOVER_MIN_SPREAD} б.п.), пул ${CONC}`);

let cursor = 0, done = 0;
async function worker() {
  while (cursor < needTurnover.length) {
    const b = needTurnover[cursor++];
    const r = await iss(`/iss/history/engines/stock/markets/bonds/securities/${b.secid}/yields.json`, {
      'iss.meta': 'off',
      'iss.only': 'history',
      'history.columns': 'TRADEDATE,VALUE,NUMTRADES',
      from, till: TODAY,
    });
    const rows = rowsToObjs(r.json?.history).slice(-DAYS);
    b.medTurnover = median(rows.map((x) => x.VALUE));
    b.daysTraded = rows.filter((x) => (x.NUMTRADES ?? 0) > 0).length;
    if (++done % 25 === 0) log(`  оборот: ${done}/${needTurnover.length}`);
    await sleep(PACE);
  }
}
await Promise.all(Array.from({ length: CONC }, worker));

// ---------- 5. корзины ----------
const BUCKETS = [[0, 10], [10, 20], [20, 30], [30, 50], [50, 100], [100, Infinity]];
const bucketLabel = ([a, z]) => (z === Infinity ? '>100' : `${a}–${z}`);
const bucketOf = (bp) => BUCKETS.find(([a, z]) => bp >= a && bp < z);

const stat = { fix: BUCKETS.map(() => 0), floater: BUCKETS.map(() => 0) };
for (const b of universe) {
  const i = BUCKETS.indexOf(bucketOf(b.spreadBp));
  if (i >= 0) stat[b.floater ? 'floater' : 'fix'][i]++;
}
const floaters = universe.filter((b) => b.floater);
const fixes = universe.filter((b) => !b.floater);

log(`\nТип купона: фиксы ${fixes.length}, флоатеры ${floaters.length}`);
log('\nРаспределение спреда (б.п.):');
log('  корзина   фиксы  флоатеры  всего');
BUCKETS.forEach((bk, i) => {
  const a = stat.fix[i], f = stat.floater[i];
  log(`  ${bucketLabel(bk).padEnd(8)} ${String(a).padStart(6)} ${String(f).padStart(9)} ${String(a + f).padStart(7)}`);
});

// ---------- 6. перспективные корзины ----------
const liquid = (b) => (b.medTurnover ?? 0) >= MIN_TURNOVER;
const pass15 = universe.filter((b) => b.spreadBp >= 15 && liquid(b));
const pass50 = universe.filter((b) => b.spreadBp >= 50 && liquid(b));
const pass15all = universe.filter((b) => b.spreadBp >= 15);
const pass50all = universe.filter((b) => b.spreadBp >= 50);

log(`\nСпред ≥15 б.п.: ${pass15all.length} бумаг; из них с медианным оборотом ≥${(MIN_TURNOVER / 1e6).toFixed(1)} млн ₽/день: ${pass15.length}`);
log(`Спред ≥50 б.п.: ${pass50all.length} бумаг; из них с оборотом ≥${(MIN_TURNOVER / 1e6).toFixed(1)} млн ₽/день: ${pass50.length}`);
log(`  (в т.ч. флоатеров: ≥15 б.п. ${pass15all.filter((b) => b.floater).length}, ликвидных ${pass15.filter((b) => b.floater).length}; ` +
    `≥50 б.п. ${pass50all.filter((b) => b.floater).length}, ликвидных ${pass50.filter((b) => b.floater).length})`);

// самая многочисленная перспективная корзина среди ликвидных
const promBuckets = BUCKETS.map((bk, i) => ({
  bk, i,
  rows: pass15.filter((b) => BUCKETS.indexOf(bucketOf(b.spreadBp)) === i),
})).sort((a, z) => z.rows.length - a.rows.length);
const top = promBuckets[0];
log(`\nСамая многочисленная перспективная корзина: ${bucketLabel(top.bk)} б.п. — ${top.rows.length} ликвидных бумаг`);

const examples = [...top.rows].sort((a, z) => (z.medTurnover ?? 0) - (a.medTurnover ?? 0)).slice(0, 10);
log('\nПримеры (сортировка по обороту):');
log('  SECID           рейтинг  купон    спред   оборот      дюрация');
for (const b of examples) {
  log(`  ${b.secid.padEnd(15)} ${b.rating.padEnd(8)} ${(b.floater ? 'флоатер' : 'фикс').padEnd(8)} ` +
      `${b.spreadBp.toFixed(1).padStart(6)} ${((b.medTurnover ?? 0) / 1e6).toFixed(1).padStart(8)} млн ` +
      `${b.durationYears == null ? '—' : b.durationYears.toFixed(2)} г.`);
}

// ---------- 7. выгрузка ----------
const COLS = ['SECID', 'SHORTNAME', 'RATING', 'AGENCY', 'RATING_DATE', 'EMITTER_ID', 'COUPON_TYPE',
  'BONDTYPE', 'COUPON_DETAILS', 'MATDATE', 'LISTLEVEL', 'BID', 'OFFER', 'MID', 'SPREAD_ABS',
  'SPREAD_BP', 'SPREAD_PCT', 'LAST', 'VALTODAY', 'NUMTRADES', 'DURATION_DAYS', 'DURATION_YEARS',
  'YIELD', 'MEDIAN_TURNOVER_RUB', 'MEDIAN_TURNOVER_MLN', 'DAYS_TRADED'];
const esc = (v) => {
  const s = v == null ? '' : String(v);
  return /[";\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const lines = [COLS.join(';')];
for (const b of [...universe].sort((a, z) => z.spreadBp - a.spreadBp)) {
  lines.push([
    b.secid, b.name, b.rating, b.agency, b.ratingDate, b.emitterId, b.floater ? 'флоатер' : 'фикс',
    b.bondtype, b.couponDetails, b.matdate, b.listlevel, f2(b.bid), f2(b.offer), f2(b.mid),
    f2(b.offer - b.bid), f2(b.spreadBp), f2(b.spreadPct), f2(b.last), b.valtoday ?? '', b.numtrades ?? '',
    b.durationDays ?? '', b.durationYears == null ? '' : b.durationYears.toFixed(2), f2(b.yieldPct),
    b.medTurnover == null ? '' : Math.round(b.medTurnover), b.medTurnover == null ? '' : (b.medTurnover / 1e6).toFixed(2),
    b.daysTraded ?? '',
  ].map(esc).join(';'));
}
fs.writeFileSync(CSV_OUT, '\uFEFF' + lines.join('\n'), 'utf8');
log(`\nCSV: ${CSV_OUT} (${universe.length} строк)`);

if (has('json')) {
  const jsonOut = CSV_OUT.replace(/\.csv$/, '.json');
  fs.writeFileSync(jsonOut, JSON.stringify({ date: TODAY, minRating: MIN_RATING, days: DAYS, buckets: BUCKETS, universe }, null, 1));
  log(`JSON: ${jsonOut}`);
}
