// Сделки РПС по бумаге: на всех досках, включая ВНЕБИРЖЕВОЙ сегмент (otc), с многодневным
//跟踪 размещения на доске PSAU (первичное размещение может идти не один день).
//
// Задача периодическая, поэтому:
//   • каждый прогон пишет снимок data/ndm-trades-<SECID>-<дата>.json и печатает ДЕЛЬТУ
//     к предыдущему прогону — внутри дня (к прошлому прогону сегодня) или день-к-дню
//     (первый прогон за дату сравнивается с последним прогоном предыдущей даты);
//     дельта раздельная: размещение PSAU / вторичный РПС / ОТС / T+;
//   • «размещение» и «вторичка» считаются РАЗДЕЛЬНО: первичка идёт по номиналу, вторичка
//     с дисконтом, и общая средневзвешенная по доскам их смешивает;
//   • размещение показывается НАКОПИТЕЛЬНО ПО ДНЯМ (PSAU у разных выпусков идёт от одного
//     дня до нескольких недель: СЗА БО-08 RU000A10FZQ0 размещался 19 торговых дней,
//     02.09→28.09.2026, накопив 131 211 шт), поэтому «сколько размещено» — это сумма по дням,
//     а не цифра одного дня.
//
// Источники:
//   • trades.json — отдельные сделки ТОЛЬКО текущей сессии (днём это единственный источник деталей);
//   • history — дневной агрегат по доскам (NUMTRADES/WAPRICE/VOLUME/VALUE/LOW/HIGH), появляется
//     ПОСЛЕ закрытия сессии; за сегодня intraday пуст. Именно history даёт многодневную картину.
//     Отдельных сделок за прошлые дни в ISS нет вообще (§9.21).
//
// Использование:
//   node tools/ndm-trades.mjs <SECID|ISIN> [ключи]
//     --date ГГГГ-ММ-ДД   дата (по умолчанию сегодня по МСК)
//     --from ГГГГ-ММ-ДД   начало периода для накопительной картины размещения
//                         (по умолчанию ISSUEDATE бумаги, иначе −120 дней от даты)
//     --all               опросить ВСЕ рынки из /iss/securities/<SECID> (репо, обеспечение,
//                         квоты — там сделок обычно нет), а не только торговые режимы
//     --trades            печатать все сделки, а не последние 10
//     --no-snapshot       не писать снимок и не считать дельту
//     --csv/--json/--html ФАЙЛ [--open]   выгрузки (HTML самодостаточный, открывается офлайн)
//     --quiet             без «шапки» бумаги
//
// Торговые режимы по умолчанию (роль → площадка):
//   РПС биржевой            stock/ndm      — PSAU (размещение), PSOB, PTOB
//   РПС внебиржевой         otc/ndm        — OCBR/OCBU/OCBY (двусторонние), OCAR/OCAU/OCAY (адресные)
//   РПС нерезиденты         stock/nonresndm — CTOB
//   ОТС                     otc/bonds      — OCTR/OCTU;  stock/otc — SOTC
//   T+ биржевой (справочно) stock/bonds    — TQCB/TQOB…
//
// Ловушки ISS, заложенные в код (проверено живыми запросами 2026-09-29):
//   1. trades.json — только текущая сессия; пагинация start/limit работает (качаем по 1000).
//   2. /iss/history/.../securities/<SECID>.json ИГНОРИРУЕТ `date` и отдаёт всю историю бумаги;
//      фильтр — только from/till (проверено: date=2026-09-07 вернул 19 разных дат).
//   3. История — дневной агрегат по доскам, а не сделки (см. §9.21).
//   4. За сегодня history пуст и по бумаге, и по рынку — intraday работает только trades.json.
//   5. Колонки trades различаются по рынкам (в otc/ndm нет TRADEDATE, в stock/bonds есть BUYSELL):
//      разбор только по именам колонок.
//   6. VALUE = цена% × количество × номинал/100 (без НКД); средневзвешенную считаем по PRICE×QUANTITY,
//      чтобы не зависеть от текущего остатка номинала (§9.34–35).
//   7. Бумага может быть ЗАРЕГИСТРИРОВАНА на внебиржевой площадке и не иметь там ни одной сделки —
//      это разные вещи; наличие проверяем по /iss/engines/<e>/markets/<m>/securities/<SECID>.json.
import { iss, colIndex, descMap } from './iss-lib.mjs';
import { todayMsk, addDays } from './bondmath.mjs';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawn } from 'node:child_process';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- площадки ----------
// role: rps-stock — биржевой РПС; rps-otc — внебиржевой РПС (в т.ч. нерезиденты);
//       otc — ОТС-режимы; tplus — основной биржевой T+ (справочно); other — прочие рынки (--all).
const VENUES = [
  { key: 'stock/ndm', label: 'РПС биржевой', role: 'rps-stock', dflt: true },
  { key: 'otc/ndm', label: 'РПС внебиржевой (с ЦК)', role: 'rps-otc', dflt: true },
  { key: 'stock/nonresndm', label: 'РПС с ЦК нерезиденты', role: 'rps-otc', dflt: true },
  { key: 'otc/bonds', label: 'ОТС: Облигации Т+', role: 'otc', dflt: true },
  { key: 'stock/otc', label: 'ОТС (движок stock)', role: 'otc', dflt: true },
  { key: 'stock/bonds', label: 'T+ биржевой (справочно)', role: 'tplus', dflt: true },
];
const ROLE_LABEL = {
  'rps-stock': 'РПС биржевой',
  'rps-otc': 'РПС внебиржевой',
  otc: 'ОТС',
  tplus: 'T+ (справочно)',
  other: 'прочие режимы',
};
// Доски первичного размещения (первичка по номиналу)
const PLACEMENT_BOARDS = new Set(['PSAU', 'MPAU']);

// ---------- аргументы ----------
const argv = process.argv.slice(2);
const opts = { secid: null, date: null, from: null, all: false, trades: false, snapshot: true, csv: null, json: null, html: null, open: false, quiet: false };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--date') opts.date = argv[++i];
  else if (a === '--from') opts.from = argv[++i];
  else if (a === '--all') opts.all = true;
  else if (a === '--trades') opts.trades = true;
  else if (a === '--no-snapshot') opts.snapshot = false;
  else if (a === '--csv') opts.csv = argv[++i];
  else if (a === '--json') opts.json = argv[++i];
  else if (a === '--html') opts.html = argv[++i];
  else if (a === '--open') opts.open = true;
  else if (a === '--quiet') opts.quiet = true;
  else if (!a.startsWith('--')) opts.secid = a;
}
if (!opts.secid) {
  console.log('usage: node tools/ndm-trades.mjs <SECID|ISIN> [--date ГГГГ-ММ-ДД] [--from ГГГГ-ММ-ДД] [--all] [--trades] [--no-snapshot] [--csv ф] [--json ф] [--html ф] [--open] [--quiet]');
  process.exit(1);
}
const SECID = opts.secid.toUpperCase();
const DATE = opts.date || todayMsk();
const IS_TODAY = DATE === todayMsk();

// ---------- утилиты ----------
const w = (s) => [...String(s ?? '')].length;
const pad = (s, n) => { s = String(s ?? ''); return s + ' '.repeat(Math.max(0, n - w(s))); };
const padL = (s, n) => { s = String(s ?? ''); return ' '.repeat(Math.max(0, n - w(s))) + s; };
const num = (v, d = 0) => (v === null || v === undefined || Number.isNaN(v) ? '—' : Number(v).toLocaleString('ru-RU', { minimumFractionDigits: d, maximumFractionDigits: d }));
const nowMsk = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
const log = (s = '') => console.log(s);

// ---------- справочник бумаги ----------
const secResp = await iss(`/iss/securities/${SECID}.json`, { 'iss.only': 'description,boards', 'iss.meta': 'off' });
if (secResp.error) { console.error(`ISS: ${secResp.error} (${secResp.status})\n${secResp.body || ''}`); process.exit(1); }
const D = descMap(secResp.json.description);
const ISSUE_SIZE = D.ISSUESIZE ? Number(D.ISSUESIZE) : null;
const FACE = Number(D.INITIALFACEVALUE) || 1000;
const boardsAll = (() => {
  const b = secResp.json.boards;
  const ix = colIndex(b);
  return b.data.map((r) => ({
    boardid: r[ix.boardid], title: r[ix.title], engine: r[ix.engine], market: r[ix.market],
    isTraded: r[ix.is_traded], currency: r[ix.currencyid], key: `${r[ix.engine]}/${r[ix.market]}`,
  }));
})();
const boardTitle = new Map(boardsAll.map((b) => [b.boardid, b.title]));

// ---------- набор площадок ----------
const venueKeys = opts.all
  ? [...new Set(boardsAll.map((b) => b.key))].sort((a, b) => a.localeCompare(b))
  : VENUES.filter((v) => v.dflt).map((v) => v.key);
const venues = venueKeys.map((k) => {
  const known = VENUES.find((v) => v.key === k);
  const [engine, market] = k.split('/');
  return { key: k, engine, market, label: known ? known.label : `прочий режим ${k}`, role: known ? known.role : 'other' };
});

// ---------- наличие бумаги на площадке ----------
async function marketPresence(engine, market) {
  const r = await iss(`/iss/engines/${engine}/markets/${market}/securities/${SECID}.json`, { 'iss.only': 'securities', 'iss.meta': 'off' });
  if (r.error || !r.json?.securities) return { rows: [], error: r.error || `HTTP ${r.status}` };
  const b = r.json.securities;
  const ix = colIndex(b);
  return {
    rows: b.data.map((row) => ({
      board: row[ix.BOARDID], title: boardTitle.get(row[ix.BOARDID]) || '',
      isTraded: boardsAll.find((x) => x.boardid === row[ix.BOARDID])?.isTraded ?? null,
      currency: row[ix.CURRENCYID] ?? null,
    })),
  };
}

// ---------- сделки текущей сессии ----------
const PAGE = 1000;
async function fetchLive(engine, market) {
  const rows = [];
  for (let start = 0, page = 0; page < 40; page++, start += PAGE) {
    const r = await iss(`/iss/engines/${engine}/markets/${market}/securities/${SECID}/trades.json`, { start, limit: PAGE, 'iss.meta': 'off' });
    if (r.error) return { rows, error: `${r.error} (${r.status})` };
    const b = r.json.trades;
    if (!b || !b.data.length) break;
    const ix = colIndex(b);
    for (const row of b.data) {
      rows.push({
        tradeNo: row[ix.TRADENO] ?? null,
        time: row[ix.TRADETIME] ?? null,
        board: row[ix.BOARDID] ?? null,
        price: row[ix.PRICE] ?? null,
        qty: row[ix.QUANTITY] ?? null,
        value: row[ix.VALUE] ?? null,
        yield: ix.YIELD !== undefined ? row[ix.YIELD] : null,
        accrued: ix.ACCRUEDINT !== undefined ? row[ix.ACCRUEDINT] : null,
        tradeDate: ix.TRADEDATE !== undefined ? row[ix.TRADEDATE] : null,
        buySell: ix.BUYSELL !== undefined ? row[ix.BUYSELL] : null,
      });
    }
    if (b.data.length < PAGE) break;
    await sleep(120);
  }
  return { rows };
}

// ---------- дневной агрегат по доскам за период ----------
async function fetchHistoryRange(engine, market, from, till) {
  const rows = [];
  let truncated = false;
  for (let start = 0, page = 0; ; page++, start += 100) {
    if (page >= 40) { truncated = true; break; } // 4000 строк — выше крыши для одной доски одной бумаги
    const r = await iss(`/iss/history/engines/${engine}/markets/${market}/securities/${SECID}.json`, { from, till, start, limit: 100, 'iss.meta': 'off' });
    if (r.error) return { rows, error: `${r.error} (${r.status})` };
    const b = r.json.history;
    if (!b) break;
    const ix = colIndex(b);
    for (const row of b.data) {
      const volume = row[ix.VOLUME];
      const value = row[ix.VALUE];
      // У доски размещения PSAU ISS не заполняет WAPRICE (null) — считаем среднюю цену из VALUE/VOLUME:
      // VALUE / (VOLUME × номинал) × 100. Сходится с WAPRICE там, где он есть (проверено на TQCB).
      const implied = volume && value ? (value / (volume * FACE)) * 100 : null;
      rows.push({
        date: row[ix.TRADEDATE], board: row[ix.BOARDID], numTrades: row[ix.NUMTRADES],
        waprice: row[ix.WAPRICE], price: row[ix.WAPRICE] ?? implied, impliedPrice: implied,
        volume, value,
        open: row[ix.OPEN], low: row[ix.LOW], high: row[ix.HIGH], close: row[ix.CLOSE],
        yield: ix.YIELD !== undefined ? row[ix.YIELD] : null,
      });
    }
    if (b.data.length < 100) break;
    await sleep(120);
  }
  return { rows, truncated };
}

// ---------- агрегаторы ----------
// aggLive — только для детальных сделок текущей сессии (дельта по номерам сделок, первая/последняя, BUYSELL).
function aggLive(rows) {
  const sumQty = rows.reduce((s, r) => s + (r.qty || 0), 0);
  const sumVal = rows.reduce((s, r) => s + (r.value || 0), 0);
  const sumPq = rows.reduce((s, r) => s + (r.price || 0) * (r.qty || 0), 0);
  const withY = rows.filter((r) => r.yield !== null && r.yield !== undefined);
  const yQty = withY.reduce((s, r) => s + (r.qty || 0), 0);
  const prices = rows.map((r) => r.price).filter((p) => p !== null && p !== undefined);
  const times = rows.map((r) => r.time).filter(Boolean).sort();
  return {
    count: rows.length, qty: sumQty, value: sumVal,
    wavg: sumQty ? sumPq / sumQty : null,
    min: prices.length ? Math.min(...prices) : null,
    max: prices.length ? Math.max(...prices) : null,
    wavgYield: yQty ? withY.reduce((s, r) => s + r.yield * (r.qty || 0), 0) / yQty : null,
    first: times[0] ?? null, last: times.at(-1) ?? null,
    accrued: rows.filter((r) => r.accrued !== null && r.accrued !== undefined).at(-1)?.accrued ?? null,
    buy: rows.filter((r) => r.buySell === 'B').length,
    sell: rows.filter((r) => r.buySell === 'S').length,
  };
}

// Нормализованная строка дня: детальная сделка (intraday) и дневной агрегат (history) приводятся
// к одному виду, чтобы отчёт одинаково работал и в день торгов, и за прошлую дату.
const normLive = (r) => ({ board: r.board, count: 1, qty: r.qty || 0, value: r.value || 0, price: r.price, low: r.price, high: r.price, yield: r.yield, time: r.time, accrued: r.accrued, tradeNo: r.tradeNo, buySell: r.buySell, source: 'trades' });
const normHist = (r) => ({ board: r.board, count: r.numTrades || 0, qty: r.volume || 0, value: r.value || 0, price: r.price, low: r.low, high: r.high, yield: r.yield, time: null, accrued: null, tradeNo: null, buySell: null, source: 'history' });
function aggRows(rows) {
  const qty = rows.reduce((s, r) => s + (r.qty || 0), 0);
  const value = rows.reduce((s, r) => s + (r.value || 0), 0);
  const count = rows.reduce((s, r) => s + (r.count || 0), 0);
  const wsum = rows.reduce((s, r) => s + (r.price || 0) * (r.qty || 0), 0);
  const lows = rows.map((r) => r.low).filter((x) => x !== null && x !== undefined);
  const highs = rows.map((r) => r.high).filter((x) => x !== null && x !== undefined);
  const withY = rows.filter((r) => r.yield !== null && r.yield !== undefined && r.qty);
  const yQty = withY.reduce((s, r) => s + (r.qty || 0), 0);
  const times = rows.map((r) => r.time).filter(Boolean).sort();
  return {
    count, qty, value,
    wavg: qty ? wsum / qty : null,
    min: lows.length ? Math.min(...lows) : null,
    max: highs.length ? Math.max(...highs) : null,
    wavgYield: yQty ? withY.reduce((s, r) => s + r.yield * (r.qty || 0), 0) / yQty : null,
    first: times[0] ?? null, last: times.at(-1) ?? null,
    accrued: rows.filter((r) => r.accrued !== null && r.accrued !== undefined).at(-1)?.accrued ?? null,
    buy: rows.filter((r) => r.buySell === 'B').length,
    sell: rows.filter((r) => r.buySell === 'S').length,
  };
}

// ---------- сбор данных ----------
const HIST_FROM = opts.from || (D.ISSUEDATE && /^\d{4}-\d{2}-\d{2}$/.test(D.ISSUEDATE) ? D.ISSUEDATE : (D.STARTDATEMOEX && /^\d{4}-\d{2}-\d{2}$/.test(D.STARTDATEMOEX) ? D.STARTDATEMOEX : addDays(DATE, -120)));
const notes = [];
const venueData = [];
for (const v of venues) {
  const pres = await marketPresence(v.engine, v.market);
  const entry = { venue: v, presence: pres.rows, live: [], hist: [], notes: [] };
  if (pres.error) { entry.notes.push(`наличие не проверено: ${pres.error}`); }
  if (!pres.rows.length) {
    entry.notes.push('бумага на этой площадке не зарегистрирована — сделок быть не может');
    venueData.push(entry);
    continue;
  }
  if (IS_TODAY) {
    const live = await fetchLive(v.engine, v.market);
    if (live.error) entry.notes.push(`сделки недоступны: ${live.error}`);
    entry.live = live.rows.filter((r) => !r.tradeDate || r.tradeDate === DATE);
  }
  const hist = await fetchHistoryRange(v.engine, v.market, HIST_FROM, DATE);
  if (hist.error) entry.notes.push(`история недоступна: ${hist.error}`);
  if (hist.truncated) entry.notes.push(`история обрезана на 4000 строках (период с ${HIST_FROM}) — сузьте период ключом --from`);
  entry.hist = hist.rows;
  venueData.push(entry);
}
const missing = venueData.filter((d) => !d.presence.length);
if (missing.length) notes.push(`не зарегистрирована на площадках: ${missing.map((d) => d.venue.key).join(', ')}`);

// «сегодня» в истории ещё нет — это нормально, а не отсутствие сделок
const todayHistRows = venueData.flatMap((d) => d.hist.filter((r) => r.date === DATE).map((r) => ({ ...r, venueKey: d.venue.key, role: d.venue.role })));
// детальные сделки (для таблицы сделок и дельты) — только intraday
const liveAll = venueData.flatMap((d) => d.live.map((r) => ({ ...r, venueKey: d.venue.key, role: d.venue.role })));
const liveOf = (roles) => liveAll.filter((r) => roles.includes(r.role));
// строки дня для всех агрегатов: днём — детальные сделки, за прошлую дату — дневной агрегат history
for (const d of venueData) d.day = IS_TODAY ? d.live.map(normLive) : d.hist.filter((r) => r.date === DATE).map(normHist);
const dayAll = venueData.flatMap((d) => d.day.map((r) => ({ ...r, venueKey: d.venue.key, role: d.venue.role })));
const dayOf = (roles) => dayAll.filter((r) => roles.includes(r.role));
const RPS_ROLES = ['rps-stock', 'rps-otc'];
const DAY_SOURCE = IS_TODAY ? 'детальные сделки текущей сессии' : 'дневной агрегат history';

const totRpsStock = aggRows(dayOf(['rps-stock']));
const totRpsOtc = aggRows(dayOf(['rps-otc']));
const totRps = aggRows(dayOf(RPS_ROLES));
const totOtc = aggRows(dayOf(['otc']));
const totTplus = aggRows(dayOf(['tplus']));
const totOther = aggRows(dayOf(['other']));

// ---------- размещение против вторички ----------
const rpsRows = dayOf(RPS_ROLES);
const placementRows = rpsRows.filter((r) => PLACEMENT_BOARDS.has(r.board));
const secondaryRows = rpsRows.filter((r) => !PLACEMENT_BOARDS.has(r.board));
const placementAgg = aggRows(placementRows);
const secondaryAgg = aggRows(secondaryRows);
const secondaryParAgg = aggRows(secondaryRows.filter((r) => r.price >= 100));
const secondaryDiscAgg = aggRows(secondaryRows.filter((r) => r.price < 100));

// ---------- накопительное размещение по дням (history + сегодняшний intraday) ----------
const placementHistAll = venueData.flatMap((d) => d.hist.filter((r) => PLACEMENT_BOARDS.has(r.board)).map((r) => ({ ...r, venueKey: d.venue.key })));
const placementByDay = new Map();
for (const r of placementHistAll) {
  const cur = placementByDay.get(r.date) || { date: r.date, numTrades: 0, qty: 0, value: 0, wsum: 0, source: 'history' };
  cur.numTrades += r.numTrades || 0; cur.qty += r.volume || 0; cur.value += r.value || 0; cur.wsum += (r.price || 0) * (r.volume || 0);
  placementByDay.set(r.date, cur);
}
if (IS_TODAY && placementRows.length) {
  placementByDay.set(DATE, { date: DATE, numTrades: placementAgg.count, qty: placementAgg.qty, value: placementAgg.value, wsum: (placementAgg.wavg || 0) * placementAgg.qty, source: 'trades.json (intraday)' });
}
const placementCurve = [...placementByDay.values()].sort((a, b) => a.date.localeCompare(b.date)).map((d) => ({ ...d, wavg: d.qty ? d.wsum / d.qty : null }));
let cumQty = 0, cumValue = 0;
for (const d of placementCurve) {
  cumQty += d.qty; cumValue += d.value;
  d.cumQty = cumQty; d.cumValue = cumValue;
  d.pctOfIssue = ISSUE_SIZE ? 100 * cumQty / ISSUE_SIZE : null;
}
const placementCumQty = placementCurve.length ? placementCurve.at(-1).cumQty : 0;
const placementCumValue = placementCurve.length ? placementCurve.at(-1).cumValue : 0;
const placementRemaining = ISSUE_SIZE ? Math.max(0, ISSUE_SIZE - placementCumQty) : null;
const placementDays = placementCurve.filter((d) => d.qty > 0).length;

// ---------- уровни цен (РПС: биржевой + внебиржевой) ----------
const priceMap = new Map();
for (const r of rpsRows) {
  const cur = priceMap.get(r.price) || { price: r.price, count: 0, qty: 0, value: 0 };
  cur.count++; cur.qty += r.qty || 0; cur.value += r.value || 0;
  priceMap.set(r.price, cur);
}
const priceLevels = [...priceMap.values()].sort((a, b) => b.price - a.price);

// ---------- снимок и дельта (внутри дня или день-к-дню) ----------
const snapPath = `data/ndm-trades-${SECID}-${DATE}.json`;
function loadSnap(path) {
  if (!existsSync(path)) return null;
  try {
    const s = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(s.runs) && s.runs.length ? s.runs.at(-1) : null;
  } catch { return null; }
}
function snapshotDates(secid) {
  try {
    return readdirSync('data')
      .map((f) => /^ndm-trades-(.+)-(\d{4}-\d{2}-\d{2})\.json$/.exec(f))
      .filter((m) => m && m[1] === secid)
      .map((m) => m[2])
      .filter((d, i, a) => a.indexOf(d) === i)
      .sort();
  } catch { return []; }
}
const liveRps = liveOf(RPS_ROLES);
const livePlacement = liveRps.filter((r) => PLACEMENT_BOARDS.has(r.board));
const liveSecondary = liveRps.filter((r) => !PLACEMENT_BOARDS.has(r.board));
const liveOtc = liveOf(['otc']);
const liveTplus = liveOf(['tplus']);
const runRecord = {
  savedAt: nowMsk(), date: DATE,
  source: IS_TODAY ? 'trades.json (текущая сессия)' : 'history (дневной агрегат)',
  totals: { rpsStock: totRpsStock, rpsOtc: totRpsOtc, rps: totRps, otc: totOtc, tplus: totTplus, other: totOther },
  boards: dayAll.length ? Object.values(dayAll.reduce((acc, r) => {
    const k = `${r.venueKey}|${r.board}`;
    (acc[k] ||= { venue: r.venueKey, role: r.role, board: r.board, rows: [] }).rows.push(r);
    return acc;
  }, {})).map((b) => ({ venue: b.venue, role: b.role, board: b.board, ...aggRows(b.rows) })) : [],
  placementVsSecondary: {
    placementBoards: [...PLACEMENT_BOARDS],
    placement: placementAgg, secondary: secondaryAgg,
    secondaryPar: secondaryParAgg, secondaryDiscount: secondaryDiscAgg,
    issueSize: ISSUE_SIZE,
    placementShareOfIssue: ISSUE_SIZE ? placementAgg.qty / ISSUE_SIZE : null,
    secondaryShareOfIssue: ISSUE_SIZE ? secondaryAgg.qty / ISSUE_SIZE : null,
  },
  placement: { cumulativeQty: placementCumQty, cumulativeValue: placementCumValue, days: placementDays, remaining: placementRemaining, curve: placementCurve },
  priceLevels,
  history: todayHistRows,
  tradeNos: {
    rps: liveRps.map((r) => r.tradeNo).filter((x) => x !== null),
    placement: livePlacement.map((r) => r.tradeNo).filter((x) => x !== null),
    secondary: liveSecondary.map((r) => r.tradeNo).filter((x) => x !== null),
    otc: liveOtc.map((r) => r.tradeNo).filter((x) => x !== null),
    tplus: liveTplus.map((r) => r.tradeNo).filter((x) => x !== null),
  },
};

// предыдущий прогон: сначала в файле этой же даты, иначе — последний прогон предыдущей даты
const prevSameDay = loadSnap(snapPath);
const prevDates = snapshotDates(SECID).filter((d) => d < DATE);
const prevDayDate = prevDates.length ? prevDates.at(-1) : null;
const prevRun = prevSameDay || (prevDayDate ? loadSnap(`data/ndm-trades-${SECID}-${prevDayDate}.json`) : null);
const prevIsOtherDay = !prevSameDay && !!prevRun;

let delta = null;
// Дельта считается только по детальным сделкам текущей сессии: за прошлые даты ISS сделок не отдаёт,
// сравнивать номера нечего. Для прошлых дат снимок всё равно пишется (история накопительной картины).
if (opts.snapshot && prevRun && IS_TODAY) {
  const seg = (nowRows, prevNos) => {
    const known = new Set(prevNos || []);
    const fresh = nowRows.filter((r) => r.tradeNo !== null && !known.has(r.tradeNo));
    const a = aggLive(fresh);
    return { ...a, byDifference: false, newPrices: [...new Set(fresh.map((r) => r.price))].sort((x, y) => y - x), lastTime: a.last, freshCount: fresh.length };
  };
  const prevNos = Array.isArray(prevRun.tradeNos) ? { rps: prevRun.tradeNos } : (prevRun.tradeNos || {});
  const dRps = seg(liveRps, prevNos.rps || []);
  const dPlace = seg(livePlacement, prevNos.placement || []);
  const dSec = seg(liveSecondary, prevNos.secondary || []);
  const dOtc = seg(liveOtc, prevNos.otc || []);
  const dTp = seg(liveTplus, prevNos.tplus || []);
  const anyNew = dRps.freshCount + dOtc.freshCount + dTp.freshCount > 0;
  const rpsChanged = totRps.count !== (prevRun.totals?.rps?.count ?? -1);
  if (anyNew || rpsChanged) {
    delta = {
      prevSavedAt: prevRun.savedAt, prevDate: prevRun.date, dayOverDay: prevIsOtherDay,
      rps: dRps, placement: dPlace, secondary: dSec, otc: dOtc, plus: dTp,
      wavgBefore: prevRun.totals?.rps?.wavg ?? null, wavgNow: totRps.wavg,
      countBefore: prevRun.totals?.rps?.count ?? null, countNow: totRps.count,
      placementBefore: prevRun.placement?.cumulativeQty ?? prevRun.placementVsSecondary?.placement?.qty ?? null,
      placementNow: placementCumQty,
    };
  }
}
if (opts.snapshot) {
  mkdirSync('data', { recursive: true });
  let store = { secid: SECID, date: DATE, runs: [] };
  if (existsSync(snapPath)) {
    try { store = JSON.parse(readFileSync(snapPath, 'utf8')); if (!Array.isArray(store.runs)) store.runs = []; } catch { /* повреждён — начинаем заново */ }
  }
  store.runs.push(runRecord);
  if (store.runs.length > 60) store.runs = store.runs.slice(-60);
  writeFileSync(snapPath, JSON.stringify(store, null, 1), 'utf8');
}

// ---------- печать ----------
if (!opts.quiet) {
  log(`${SECID} — ${D.SHORTNAME || D.NAME || ''}${D.NAME && D.SHORTNAME ? ` (${D.NAME})` : ''}`);
  const bits = [];
  if (D.ISSUEDATE) bits.push(`размещение с ${D.ISSUEDATE}`);
  if (D.MATDATE) bits.push(`погашение ${D.MATDATE}`);
  if (D.COUPONPERCENT) bits.push(`купон ${D.COUPONPERCENT}% (${D.COUPONFREQUENCY || '?'}/год)`);
  if (D.AMORTBOND == 1) bits.push('амортизируемая');
  if (bits.length) log(bits.join(' · '));
  if (ISSUE_SIZE) log(`объём выпуска ${num(ISSUE_SIZE)} шт × ${num(FACE)} ₽ = ${num(ISSUE_SIZE * FACE)} ₽`);
  log(`дата ${DATE} · снято ${nowMsk()} МСК · источник: ${IS_TODAY ? 'trades.json — сделки текущей сессии' : 'history — дневной агрегат по доскам'}`);
  log(`период накопительной картины: с ${HIST_FROM}`);
  log();
}
for (const n of notes) log(`⚠ ${n}`);
for (const d of venueData) for (const n of d.notes) log(`⚠ ${d.venue.key}: ${n}`);
if (notes.length || venueData.some((d) => d.notes.length)) log();

// --- площадки: что опрошено и что найдено ---
log('ОПРОШЕННЫЕ ПЛОЩАДКИ');
log([pad('РОЛЬ', 18), pad('ПЛОЩАДКА', 16), padL('ДОСОК', 6), padL('СДЕЛОК', 12), padL('ОБЪЁМ, шт', 12), padL('ОБЪЁМ, ₽', 16), pad('СОСТОЯНИЕ', 40)].join(' '));
log('-'.repeat(126));
for (const d of venueData) {
  const a = aggRows(d.day);
  const state = !d.presence.length ? 'бумага не зарегистрирована'
    : (a.count ? `сделки есть (${DAY_SOURCE})` : (IS_TODAY ? 'зарегистрирована, сделок нет' : 'сделок за дату нет'));
  log([pad(ROLE_LABEL[d.venue.role], 18), pad(d.venue.key, 16), padL(num(d.presence.length), 6), padL(num(a.count), 12), padL(num(a.qty), 12), padL(num(a.value), 16), pad(state, 40)].join(' '));
}
log('-'.repeat(126));

// --- сделки по доскам ---
const boardRows = [];
for (const d of venueData) {
  const byBoard = new Map();
  for (const r of d.day) (byBoard.get(r.board) || byBoard.set(r.board, []).get(r.board)).push(r);
  for (const [board, rows] of byBoard) boardRows.push({ venueKey: d.venue.key, role: d.venue.role, board, title: boardTitle.get(board) || '', agg: aggRows(rows), isPlacement: PLACEMENT_BOARDS.has(board) });
}
boardRows.sort((a, b) => b.agg.count - a.agg.count);
if (boardRows.length) {
  log('\nСДЕЛКИ ПО ДОСКАМ (РПС + ОТС + T+)');
  log([pad('РОЛЬ', 18), pad('ПЛОЩАДКА', 16), pad('ДОСКА', 7), pad('НАЗВАНИЕ', 30), padL('СДЕЛОК', 7), padL('ОБЪЁМ, шт', 12), padL('ОБЪЁМ, ₽', 16), padL('МИН', 9), padL('МАКС', 9), padL('СРЕДНЕВЗВ', 11), padL('ДОХОДН.', 8), padL('ПЕРВАЯ', 9), padL('ПОСЛЕДНЯЯ', 9)].join(' '));
  log('-'.repeat(190));
  const fmt = (role, venue, board, title, a) => [pad(role, 18), pad(venue, 16), pad(board, 7), pad(String(title).slice(0, 30), 30), padL(num(a.count), 7), padL(num(a.qty), 12), padL(num(a.value), 16), padL(num(a.min, 2), 9), padL(num(a.max, 2), 9), padL(num(a.wavg, 4), 11), padL(a.wavgYield === null ? '—' : num(a.wavgYield, 2), 8), padL(a.first || '—', 9), padL(a.last || '—', 9)].join(' ');
  for (const b of boardRows) log(fmt(ROLE_LABEL[b.role], b.venueKey, b.board, b.title + (b.isPlacement ? ' ← размещение' : ''), b.agg));
  log('-'.repeat(190));
}

// --- итоги по режимам ---
log('\nИТОГИ ПО РЕЖИМАМ');
log([pad('РЕЖИМ', 26), padL('СДЕЛОК', 8), padL('ОБЪЁМ, шт', 12), padL('ОБЪЁМ, ₽', 16), padL('МИН', 9), padL('МАКС', 9), padL('СРЕДНЕВЗВ', 11), padL('ДОХОДН.', 8)].join(' '));
log('-'.repeat(112));
const fmtTot = (name, a) => log([pad(name, 26), padL(num(a.count), 8), padL(num(a.qty), 12), padL(num(a.value), 16), padL(num(a.min, 2), 9), padL(num(a.max, 2), 9), padL(num(a.wavg, 4), 11), padL(a.wavgYield === null ? '—' : num(a.wavgYield, 2), 8)].join(' '));
fmtTot('РПС биржевой (stock/ndm)', totRpsStock);
fmtTot('РПС внебиржевой (otc/ndm…)', totRpsOtc);
fmtTot('РПС ВСЕГО', totRps);
fmtTot('ОТС (otc/bonds, stock/otc)', totOtc);
fmtTot('T+ биржевой (справочно)', totTplus);
if (totOther.count) fmtTot('прочие режимы', totOther);
log('-'.repeat(112));

// --- размещение против вторички ---
if (placementRows.length || secondaryRows.length) {
  log('\nРАЗМЕЩЕНИЕ (доска ' + [...PLACEMENT_BOARDS].join('/') + ') против ВТОРИЧНОГО РПС');
  log([pad('ЧТО', 32), padL('СДЕЛОК', 8), padL('ОБЪЁМ, шт', 12), padL('ОБЪЁМ, ₽', 16), padL('МИН', 9), padL('МАКС', 9), padL('СРЕДНЕВЗВ', 11), padL('ДОХОДН.', 8), padL('ПЕРВАЯ', 9), padL('ПОСЛЕДНЯЯ', 9)].join(' '));
  log('-'.repeat(160));
  log(fmtTotT('Размещение (PSAU)', placementAgg));
  log(fmtTotT('Вторичный РПС (все прочие)', secondaryAgg));
  if (secondaryRows.length) {
    log(fmtTotT('  из него по номиналу (≥100)', secondaryParAgg));
    log(fmtTotT('  из него с дисконтом (<100)', secondaryDiscAgg));
  }
  log('-'.repeat(160));
}
function fmtTotT(name, a) { return [pad(name, 32), padL(num(a.count), 8), padL(num(a.qty), 12), padL(num(a.value), 16), padL(num(a.min, 2), 9), padL(num(a.max, 2), 9), padL(num(a.wavg, 4), 11), padL(a.wavgYield === null ? '—' : num(a.wavgYield, 2), 8), padL(a.first || '—', 9), padL(a.last || '—', 9)].join(' '); }

// --- накопительное размещение по дням ---
if (placementCurve.length || ISSUE_SIZE) {
  log('\nРАЗМЕЩЕНИЕ ПО ДНЯМ (накопительно; первичка может идти не один день)');
  if (!placementCurve.length) log('  данных о сделках на доске размещения за период нет');
  else {
    log([pad('ДАТА', 12), padL('СДЕЛОК', 8), padL('ОБЪЁМ ЗА ДЕНЬ, шт', 18), padL('СРЕДНЕВЗВ', 10), padL('НАКОПЛЕНО, шт', 14), padL('НАКОПЛЕНО, ₽', 18), padL('% ВЫПУСКА', 11), pad('ИСТОЧНИК', 24)].join(' '));
    log('-'.repeat(126));
    for (const d of placementCurve) log([pad(d.date, 12), padL(num(d.numTrades), 8), padL(num(d.qty), 18), padL(num(d.wavg, 4), 10), padL(num(d.cumQty), 14), padL(num(d.cumValue), 18), padL(d.pctOfIssue === null ? '—' : num(d.pctOfIssue, 2) + '%', 11), pad(d.source, 24)].join(' '));
    log('-'.repeat(126));
    log(`  дней с размещением: ${num(placementDays)}${placementCurve.length ? ` (${placementCurve[0].date} … ${placementCurve.at(-1).date})` : ''}`);
    log(`  накоплено размещения: ${num(placementCumQty)} шт на ${num(placementCumValue)} ₽`);
    if (ISSUE_SIZE) {
      const pct = 100 * placementCumQty / ISSUE_SIZE;
      log(`  от объёма выпуска ${num(ISSUE_SIZE)} шт: ${num(pct, 2)}%${placementRemaining > 0 ? `, остаток ${num(placementRemaining)} шт` : ''}`);
      if (placementRemaining > 0) {
        log(`  ⚠ первичка может идти не один день: судить о ходе размещения можно только по НАКОПЛЕННОМУ объёму,`);
        log(`    а не по объёму одного дня; остаток ${num(placementRemaining)} шт (${num(100 - pct, 2)}% выпуска) ещё не размещён`);
      } else {
        log(`  ⚠ накопленный объём сравнялся с объёмом выпуска — это признак завершения размещения, но не доказательство:`);
        log(`    проверьте следующим прогоном, есть ли ещё сделки на доске размещения (у PSAU бывают и «хвосты»)`);
      }
    }
  }
}

// --- уровни цен ---
if (priceLevels.length) {
  log('\nЦЕНЫ РПС ПО УРОВНЯМ (биржевой + внебиржевой, по убыванию)');
  log([padL('ЦЕНА', 10), padL('СДЕЛОК', 8), padL('ДОЛЯ СДЕЛОК', 12), padL('ОБЪЁМ, шт', 12), padL('ДОЛЯ ОБЪЁМА', 12), padL('ОБЪЁМ, ₽', 16)].join(' '));
  const shown = priceLevels.slice(0, 25);
  for (const p of shown) log([padL(num(p.price, 4), 10), padL(num(p.count), 8), padL(num(100 * p.count / totRps.count, 2) + '%', 12), padL(num(p.qty), 12), padL(num(100 * p.qty / totRps.qty, 2) + '%', 12), padL(num(p.value), 16)].join(' '));
  if (priceLevels.length > shown.length) log(`  … ещё ${priceLevels.length - shown.length} уровней (полностью — в --json/--csv)`);
}

// --- сделки (детальные — только текущая сессия; за прошлые даты ISS сделок не отдаёт) ---
const sortedTrades = [...liveRps].sort((a, b) => String(a.time).localeCompare(String(b.time)));
const shownTrades = opts.trades ? sortedTrades : sortedTrades.slice(-10);
if (shownTrades.length) {
  log(`\nСДЕЛКИ РПС: ${opts.trades ? `все ${sortedTrades.length}` : `последние ${shownTrades.length} из ${sortedTrades.length}`}`);
  log([pad('ВРЕМЯ', 9), pad('ПЛОЩАДКА', 16), pad('ДОСКА', 7), padL('ЦЕНА', 10), padL('КОЛ-ВО', 10), padL('ОБЪЁМ, ₽', 16), padL('ДОХОДН.', 8), padL('НКД', 8)].join(' '));
  for (const r of shownTrades) log([pad(r.time || '—', 9), pad(r.venueKey, 16), pad(r.board, 7), padL(num(r.price, 4), 10), padL(num(r.qty), 10), padL(num(r.value), 16), padL(r.yield === null ? '—' : num(r.yield, 2), 8), padL(r.accrued === null ? '—' : num(r.accrued, 2), 8)].join(' '));
} else if (!IS_TODAY) {
  log('\nДетальных сделок за запрошенную дату в ISS нет — только дневной агрегат по доскам (см. таблицы выше)');
}

// --- дневной агрегат ISS ---
if (todayHistRows.length) {
  log('\nДНЕВНОЙ АГРЕГАТ ISS (history) ЗА ДАТУ — сверка');
  log([pad('ПЛОЩАДКА', 16), pad('ДОСКА', 7), padL('СДЕЛОК', 8), padL('ОБЪЁМ, шт', 12), padL('ОБЪЁМ, ₽', 16), padL('ЦЕНА', 10), padL('LOW', 8), padL('HIGH', 8), padL('CLOSE', 8), pad('ЦЕНА ИЗ', 12)].join(' '));
  for (const h of todayHistRows) log([pad(h.venueKey || '', 16), pad(h.board, 7), padL(num(h.numTrades), 8), padL(num(h.volume), 12), padL(num(h.value), 16), padL(num(h.price, 4), 10), padL(num(h.low, 2), 8), padL(num(h.high, 2), 8), padL(num(h.close, 2), 8), pad(h.waprice === null || h.waprice === undefined ? 'VALUE/VOLUME' : 'WAPRICE', 12)].join(' '));
  if (todayHistRows.some((h) => h.waprice === null || h.waprice === undefined)) log('  (ISS не заполняет WAPRICE у доски размещения — цена посчитана из VALUE/(VOLUME×номинал))');
} else if (IS_TODAY) {
  log('\nДневной агрегат ISS (history) за сегодня ещё не опубликован — intraday его нет ни по бумаге, ни по рынку');
}

// --- дельта ---
if (delta) {
  const kind = delta.dayOverDay ? `день к дню: прошлый прогон за ${delta.prevDate}` : `к прошлому прогону сегодня`;
  log(`\nΔ ${kind} (${delta.prevSavedAt} МСК → ${runRecord.savedAt} МСК)`);
  const line = (name, d) => {
    if (!d) return;
    if (!d.count) return log(`  ${name}: новых сделок нет`);
    log(`  ${name}: +${num(d.count)} сдел., +${num(d.qty)} шт на +${num(d.value)} ₽${d.wavg !== null ? `, средневзвеш. новых ${num(d.wavg, 4)}` : ''}${d.lastTime ? `, последняя ${d.lastTime}` : ''}${d.newPrices.length ? `, цены: ${d.newPrices.map((p) => num(p, 4)).join(', ')}` : ''}`);
  };
  line('размещение', delta.placement);
  line('вторичный РПС (вкл. otc/ndm)', delta.secondary);
  line('ОТС (otc/bonds, stock/otc)', delta.otc);
  line('T+ (справочно)', delta.plus);
  log(`  всего новых сделок РПС: ${num(delta.rps.freshCount)}, объём ${num(delta.rps.qty)} шт на ${num(delta.rps.value)} ₽`);
  log(`  всего сделок РПС: ${num(delta.countBefore)} → ${num(delta.countNow)}`);
  log(`  средневзвешенная РПС: ${num(delta.wavgBefore, 4)} → ${num(delta.wavgNow, 4)}`);
  if (delta.placementBefore !== null && delta.placementNow !== null) log(`  накопленное размещение: ${num(delta.placementBefore)} → ${num(delta.placementNow)} шт`);
} else if (opts.snapshot && prevRun) {
  log('\nΔ: ни одной новой сделки с прошлого прогона — цифры те же.');
} else if (opts.snapshot && IS_TODAY) {
  log(`\nСнимок записан: ${snapPath} — повторный запуск покажет прирост сделок и сдвиг средневзвешенной.`);
} else if (opts.snapshot) {
  log(`\nСнимок записан за прошлую дату: ${snapPath}. Дельта считается только внутри текущей сессии — за прошлые даты ISS детальных сделок не отдаёт, прирост по номеру сделки посчитать не из чего.`);
}
if (opts.snapshot) log(`Снимок: ${snapPath} (прогонов в файле: ${(() => { try { return JSON.parse(readFileSync(snapPath, 'utf8')).runs.length; } catch { return '?'; } })()})`);

// ---------- выгрузки ----------
if (opts.csv) {
  const head = 'date;role;venue;segment;board;source;tradeno;time;price;qty;value;yield;accrued;buy_sell';
  const lines = [head];
  const seg = (r) => (!RPS_ROLES.includes(r.role) ? ROLE_LABEL[r.role] : (PLACEMENT_BOARDS.has(r.board) ? 'размещение' : 'вторичный РПС'));
  // за сегодня — детальные сделки; за прошлую дату — дневной агрегат по доскам (одна строка на доску)
  const csvRows = IS_TODAY ? liveAll : dayAll;
  for (const r of csvRows) lines.push([DATE, ROLE_LABEL[r.role], r.venueKey, seg(r), r.board, r.source ?? (IS_TODAY ? 'trades' : 'history'), r.tradeNo ?? '', r.time ?? '', r.price, r.qty, r.value, r.yield ?? '', r.accrued ?? '', r.buySell ?? ''].join(';'));
  mkdirSync(dirname(resolve(opts.csv)), { recursive: true });
  writeFileSync(opts.csv, '\ufeff' + lines.join('\n') + '\n', 'utf8');
  log(`\n💾 CSV: ${opts.csv} (${csvRows.length} ${IS_TODAY ? 'сделок' : 'строк-досок (дневной агрегат)'})`);
}
if (opts.json) {
  mkdirSync(dirname(resolve(opts.json)), { recursive: true });
  writeFileSync(opts.json, JSON.stringify({
    meta: { secid: SECID, date: DATE, savedAt: nowMsk(), source: runRecord.source, periodFrom: HIST_FROM, description: D },
    venues: venueData.map((d) => ({ key: d.venue.key, label: d.venue.label, role: d.venue.role, registered: d.presence.length > 0, boards: d.presence, notes: d.notes })),
    boards: runRecord.boards,
    totals: runRecord.totals,
    placementVsSecondary: runRecord.placementVsSecondary,
    placement: runRecord.placement,
    priceLevels, history: todayHistRows, delta,
    trades: liveAll,
    dayRows: dayAll,
  }, null, 1), 'utf8');
  log(`💾 JSON: ${opts.json}`);
}
if (opts.html) {
  const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const venueTr = venueData.map((d) => { const a = aggRows(d.day); return `<tr class="${d.presence.length ? '' : 'dim'}"><td>${esc(ROLE_LABEL[d.venue.role])}</td><td>${esc(d.venue.key)}</td><td class="n">${num(d.presence.length)}</td><td class="n">${num(a.count)}</td><td class="n">${num(a.qty)}</td><td class="n">${num(a.value)}</td><td>${d.presence.length ? (a.count ? 'сделки есть' : 'сделок нет') : 'не зарегистрирована'}</td></tr>`; }).join('\n');
  const boardTr = boardRows.map((b) => `<tr><td>${esc(ROLE_LABEL[b.role])}</td><td>${esc(b.venueKey)}</td><td>${esc(b.board)}${b.isPlacement ? ' ← размещение' : ''}</td><td>${esc(b.title)}</td><td class="n">${num(b.agg.count)}</td><td class="n">${num(b.agg.qty)}</td><td class="n">${num(b.agg.value)}</td><td class="n">${num(b.agg.min, 2)}</td><td class="n">${num(b.agg.max, 2)}</td><td class="n"><b>${num(b.agg.wavg, 4)}</b></td><td class="n">${b.agg.wavgYield === null ? '—' : num(b.agg.wavgYield, 2)}</td><td class="n">${esc(b.agg.first || '—')}</td><td class="n">${esc(b.agg.last || '—')}</td></tr>`).join('\n');
  const curveTr = placementCurve.map((d) => `<tr><td>${esc(d.date)}</td><td class="n">${num(d.numTrades)}</td><td class="n">${num(d.qty)}</td><td class="n">${num(d.wavg, 4)}</td><td class="n">${num(d.cumQty)}</td><td class="n">${num(d.cumValue)}</td><td class="n">${d.pctOfIssue === null ? '—' : num(d.pctOfIssue, 2) + '%'}</td><td>${esc(d.source)}</td></tr>`).join('\n');
  const priceTr = priceLevels.map((p) => `<tr><td class="n">${num(p.price, 4)}</td><td class="n">${num(p.count)}</td><td class="n">${num(100 * p.count / totRps.count, 2)}%</td><td class="n">${num(p.qty)}</td><td class="n">${num(100 * p.qty / totRps.qty, 2)}%</td><td class="n">${num(p.value)}</td></tr>`).join('\n');
  const tradeTr = sortedTrades.map((r) => `<tr><td class="n">${esc(r.time)}</td><td>${esc(r.venueKey)}</td><td>${esc(r.board)}</td><td class="n">${num(r.price, 4)}</td><td class="n">${num(r.qty)}</td><td class="n">${num(r.value)}</td><td class="n">${r.yield === null ? '—' : num(r.yield, 2)}</td><td class="n">${r.accrued === null ? '—' : num(r.accrued, 2)}</td></tr>`).join('\n');
  const html = `<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8"><title>РПС ${esc(SECID)} ${esc(DATE)}</title>
<style>
 body{font:14px/1.45 -apple-system,Segoe UI,Roboto,Arial,sans-serif;margin:24px;color:#1a1a1a;background:#fafafa}
 h1{font-size:19px;margin:0 0 2px} h2{font-size:15px;margin:22px 0 8px}
 .sub{color:#666;margin-bottom:14px}
 table{border-collapse:collapse;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.08);margin-bottom:8px}
 th,td{border-bottom:1px solid #eee;padding:5px 9px;text-align:left;white-space:nowrap}
 th{background:#f2f4f7;font-weight:600;position:sticky;top:0}
 td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
 tr.dim{color:#999} tr.total{background:#eef6ff;font-weight:600}
 .kpi{display:flex;gap:18px;flex-wrap:wrap;margin:10px 0 4px}
 .kpi div{background:#fff;border:1px solid #e6e6e6;border-radius:8px;padding:8px 14px}
 .kpi b{display:block;font-size:18px}
 .warn{color:#a15c00;background:#fff8e6;border:1px solid #f0dfb0;border-radius:6px;padding:6px 10px;margin:6px 0}
</style></head><body>
<h1>РПС: ${esc(SECID)} — ${esc(D.SHORTNAME || '')} ${esc(D.NAME ? `(${D.NAME})` : '')}</h1>
<div class="sub">${esc([D.ISSUEDATE ? `размещение с ${D.ISSUEDATE}` : '', D.MATDATE ? `погашение ${D.MATDATE}` : '', D.COUPONPERCENT ? `купон ${D.COUPONPERCENT}%` : ''].filter(Boolean).join(' · '))}<br>
дата ${esc(DATE)} · снято ${esc(nowMsk())} МСК · источник: ${esc(runRecord.source)} · период с ${esc(HIST_FROM)}</div><div class="kpi">
 <div>сделок РПС<b>${num(totRps.count)}</b>${num(totRpsOtc.count)} внебиржевых</div>
 <div>объём РПС<b>${num(totRps.qty)} шт</b>${num(totRps.value)} ₽</div>
 <div>средневзвешенная<b>${num(totRps.wavg, 4)}</b></div>
 <div>размещение накоплено<b>${num(placementCumQty)} шт</b>${ISSUE_SIZE ? num(100 * placementCumQty / ISSUE_SIZE, 2) + '% выпуска' : ''}</div>
 <div>вторичный РПС<b>${num(secondaryAgg.qty)} шт</b>${num(secondaryAgg.wavg, 4)}</div>
 <div>ОТС<b>${num(totOtc.count)} сдел.</b>${num(totOtc.qty)} шт</div>
</div>
${[...notes, ...venueData.flatMap((d) => d.notes.map((n) => `${d.venue.key}: ${n}`))].map((n) => `<div class="warn">⚠ ${esc(n)}</div>`).join('\n')}
<h2>Опрошенные площадки</h2>
<table><thead><tr><th>Роль</th><th>Площадка</th><th class="n">Досок</th><th class="n">Сделок</th><th class="n">Объём, шт</th><th class="n">Объём, ₽</th><th>Состояние</th></tr></thead><tbody>
${venueTr}
</tbody></table>
<h2>Итоги по режимам</h2>
<table><thead><tr><th>Режим</th><th class="n">Сделок</th><th class="n">Объём, шт</th><th class="n">Объём, ₽</th><th class="n">Мин</th><th class="n">Макс</th><th class="n">Средневзв.</th><th class="n">Доходн.</th></tr></thead><tbody>
${[['РПС биржевой', totRpsStock], ['РПС внебиржевой (otc/ndm…)', totRpsOtc], ['РПС всего', totRps], ['ОТС (otc/bonds, stock/otc)', totOtc], ['T+ (справочно)', totTplus]].map(([n, a]) => `<tr class="${n.startsWith('РПС всего') ? 'total' : ''}"><td>${esc(n)}</td><td class="n">${num(a.count)}</td><td class="n">${num(a.qty)}</td><td class="n">${num(a.value)}</td><td class="n">${num(a.min, 2)}</td><td class="n">${num(a.max, 2)}</td><td class="n">${num(a.wavg, 4)}</td><td class="n">${a.wavgYield === null ? '—' : num(a.wavgYield, 2)}</td></tr>`).join('\n')}
</tbody></table>
<h2>Сделки по доскам</h2>
<table><thead><tr><th>Роль</th><th>Площадка</th><th>Доска</th><th>Название</th><th class="n">Сделок</th><th class="n">Объём, шт</th><th class="n">Объём, ₽</th><th class="n">Мин</th><th class="n">Макс</th><th class="n">Средневзв.</th><th class="n">Доходн.</th><th class="n">Первая</th><th class="n">Последняя</th></tr></thead><tbody>
${boardTr}
</tbody></table>
${placementRows.length || secondaryRows.length ? `<h2>Размещение против вторичного РПС (${esc(DATE)}, ${esc(DAY_SOURCE)})</h2>
<table><thead><tr><th>Что</th><th class="n">Сделок</th><th class="n">Объём, шт</th><th class="n">Объём, ₽</th><th class="n">Мин</th><th class="n">Макс</th><th class="n">Средневзв.</th><th class="n">Доходн.</th></tr></thead><tbody>
<tr class="total"><td>Размещение (PSAU)</td><td class="n">${num(placementAgg.count)}</td><td class="n">${num(placementAgg.qty)}</td><td class="n">${num(placementAgg.value)}</td><td class="n">${num(placementAgg.min, 2)}</td><td class="n">${num(placementAgg.max, 2)}</td><td class="n">${num(placementAgg.wavg, 4)}</td><td class="n">${placementAgg.wavgYield === null ? '—' : num(placementAgg.wavgYield, 2)}</td></tr>
<tr><td>Вторичный РПС (все прочие)</td><td class="n">${num(secondaryAgg.count)}</td><td class="n">${num(secondaryAgg.qty)}</td><td class="n">${num(secondaryAgg.value)}</td><td class="n">${num(secondaryAgg.min, 2)}</td><td class="n">${num(secondaryAgg.max, 2)}</td><td class="n">${num(secondaryAgg.wavg, 4)}</td><td class="n">${secondaryAgg.wavgYield === null ? '—' : num(secondaryAgg.wavgYield, 2)}</td></tr>
<tr><td>&nbsp;&nbsp;из него по номиналу (≥100)</td><td class="n">${num(secondaryParAgg.count)}</td><td class="n">${num(secondaryParAgg.qty)}</td><td class="n">${num(secondaryParAgg.value)}</td><td class="n">${num(secondaryParAgg.min, 2)}</td><td class="n">${num(secondaryParAgg.max, 2)}</td><td class="n">${num(secondaryParAgg.wavg, 4)}</td><td class="n">—</td></tr>
<tr><td>&nbsp;&nbsp;из него с дисконтом (&lt;100)</td><td class="n">${num(secondaryDiscAgg.count)}</td><td class="n">${num(secondaryDiscAgg.qty)}</td><td class="n">${num(secondaryDiscAgg.value)}</td><td class="n">${num(secondaryDiscAgg.min, 2)}</td><td class="n">${num(secondaryDiscAgg.max, 2)}</td><td class="n">${num(secondaryDiscAgg.wavg, 4)}</td><td class="n">—</td></tr>
</tbody></table>` : ''}
<h2>Размещение по дням (накопительно)</h2>
<table><thead><tr><th>Дата</th><th class="n">Сделок</th><th class="n">Объём за день, шт</th><th class="n">Средневзв.</th><th class="n">Накоплено, шт</th><th class="n">Накоплено, ₽</th><th class="n">% выпуска</th><th>Источник</th></tr></thead><tbody>
${curveTr || '<tr><td colspan="8">данных нет</td></tr>'}
</tbody></table>
<div class="sub">дней с размещением: ${num(placementDays)} · накоплено ${num(placementCumQty)} шт на ${num(placementCumValue)} ₽${ISSUE_SIZE ? ` · от выпуска ${num(placementCumQty / ISSUE_SIZE * 100, 2)}%${placementRemaining > 0 ? `, остаток ${num(placementRemaining)} шт` : ' — накопленный объём сравнялся с выпуском (признак завершения, требует подтверждения следующим прогоном)'}` : ''}</div>
${delta ? `<h2>Δ ${delta.dayOverDay ? `день к дню (прошлый прогон за ${esc(delta.prevDate)})` : 'к прошлому прогону'}</h2><table><tbody>
<tr><td>размещение</td><td class="n">+${num(delta.placement.count)}</td><td>вторичный РПС (вкл. otc/ndm)</td><td class="n">+${num(delta.secondary.count)}</td><td>ОТС</td><td class="n">+${num(delta.otc.count)}</td><td>T+ (справочно)</td><td class="n">+${num(delta.plus.count)}</td></tr>
<tr><td>всего РПС</td><td class="n">${num(delta.countBefore)} → ${num(delta.countNow)}</td><td>средневзвешенная</td><td class="n">${num(delta.wavgBefore, 4)} → ${num(delta.wavgNow, 4)}</td><td>накопленное размещение</td><td class="n">${num(delta.placementBefore)} → ${num(delta.placementNow)}</td><td></td><td></td></tr>
</tbody></table>` : ''}
<h2>Цены РПС по уровням</h2>
<table><thead><tr><th class="n">Цена</th><th class="n">Сделок</th><th class="n">Доля сделок</th><th class="n">Объём, шт</th><th class="n">Доля объёма</th><th class="n">Объём, ₽</th></tr></thead><tbody>
${priceTr}
</tbody></table>
<h2>Сделки РПС (${sortedTrades.length})</h2>
${sortedTrades.length ? `<table><thead><tr><th class="n">Время</th><th>Площадка</th><th>Доска</th><th class="n">Цена</th><th class="n">Кол-во</th><th class="n">Объём, ₽</th><th class="n">Доходн.</th><th class="n">НКД</th></tr></thead><tbody>
${tradeTr}
</tbody></table>` : '<div class="sub">детальных сделок за эту дату в ISS нет — только дневной агрегат по доскам (таблица выше)</div>'}
</body></html>`;
  mkdirSync(dirname(resolve(opts.html)), { recursive: true });
  writeFileSync(opts.html, html, 'utf8');
  log(`💾 HTML: ${opts.html}`);
  if (opts.open) { try { spawn('cmd.exe', ['/c', 'start', '', resolve(opts.html)], { stdio: 'inherit', detached: true }).unref(); log('🌐 Открыто в браузере'); } catch { log(`Откройте вручную: ${resolve(opts.html)}`); } }
}
