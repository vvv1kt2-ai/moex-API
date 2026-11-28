// amort-trade.mjs — отбор «амортизационных» сделок: облигации с рейтингом от A и выше,
// у которых в ближайшее окно (по умолчанию месяц) будет амортизация не менее 5% номинала,
// а текущая цена не выше 95% — и расчёт доходности сделки «купил за неделю до амортизации,
// продал через день после получения купона и амортизации по той же цене в процентах».
//
// Запуск:
//   node tools/amort-trade.mjs
//   node tools/amort-trade.mjs --rating A --basis initial --min-amort 5 --days 45
//   node tools/amort-trade.mjs --html data/amort-trade.html --open
//   node tools/amort-trade.mjs --secids RU000A0JTB96,RU000A0JRU46     (проверить конкретные выпуски)
//
// Ключи:
//   --rating A-         минимальный рейтинг (АКРА/Эксперт РА/НРА/НКР; по умолчанию A- = вся группа «A»)
//   --no-rating-filter  не фильтровать по рейтингу (показать и бумаги без рейтинга)
//   --max-price 95      максимальная текущая цена, % от текущего остатка номинала
//   --days 30           окно поиска амортизации, дней от сегодня
//   --buy-days 7        за сколько дней до амортизации покупаем
//   --sell-days 1       через сколько дней после выплаты продаём
//   --min-amort 5       минимальная амортизация, % (база — см. --basis)
//   --basis current     база процента амортизации: current — от ТЕКУЩЕГО остатка номинала,
//                       initial — от первоначального номинала (как в решениях о выпуске)
//   --maturity include|exclude|only   учитывать ли финальное погашение наравне с амортизацией
//   --coupon required|any  требовать ли купон в дату амортизации (по умолчанию required)
//   --min-value 0       минимальный оборот за последнюю сессию, ₽ (0 — не фильтровать)
//   --stale-days 30     окно проверки свежести цены и ликвидности (0 — не проверять)
//   --min-turnover 0    минимальный суммарный оборот за окно --stale-days, ₽
//   --currency SUR|all  валюта номинала (по умолчанию только рублёвые)
//   --boards TQCB,TQOB,TQOD,TQOY,TQRD   доски рынка облигаций
//   --keep-structured   не отсекать структурные и инвестиционные облигации (ИОС): у них график
//                       обещает номинал, а реальная выплата зависит от базового актива
//   --keep-defaults     не отсекать эмитентов с HASDEFAULT=1
//   --secids A,B,C      считать только эти выпуски (разведка/проверка)
//   --price-source trade|last|yieldprice|prev|wap   откуда брать текущую цену
//                       (по умолчанию trade — цена последней реальной сделки из истории)
//   --csv/--json/--html ФАЙЛ, --open    выгрузки (HTML — самодостаточная таблица)
//   --sleep 120 --pool 4 --limit N --rating-ttl 3 --manual data/ratings-manual.json --quiet
//
// ЭКОНОМИКА СДЕЛКИ (на 1 облигацию, все суммы в рублях):
//   покупка за --buy-days до даты амортизации:  −(цена/100 × номинал_до + НКД_покупки)
//   в дату амортизации получаем:                + купон периода + амортизация ₽
//   продажа через --sell-days:                  +(цена/100 × номинал_после + НКД_продажи)
//   прибыль = амортизация × (1 − цена/100) + купон + (НКД_продажи − НКД_покупки)
// Смысл сделки: амортизация гасится по номиналу (100%), а куплена была по цене ниже 100%;
// после амортизации остаток номинала меньше, поэтому продажа «по той же цене в процентах» —
// это меньше рублей, и дисконт по погашенной части остаётся в прибыли.
//
// МЕТОДИЧЕСКИЕ ТОНКОСТИ (проверено живыми запросами 2026-09-27, §9.34–38 отчёта):
//  · цена ISS — процент от ТЕКУЩЕГО остатка номинала (у Новосибирска-2017 номинал 50 ₽, цена 94,1%);
//  · амортизация в bondization задана в % и ₽ от ПЕРВОНАЧАЛЬНОГО номинала, а не от остатка;
//  · у амортизируемых бумаг будущие купоны часто `null` (не только у флоатеров) — купон на дату
//    амортизации оценивается по НКД биржи или масштабированием последнего известного;
//  · амортизация встречается и у бумаг с BONDTYPE «плавающий купон» (ГлДорога 7), поэтому
//    фильтровать по BONDTYPE «Амортизируемая облигация» нельзя — проверяется сам график;
//  · НКД берётся линейно по дням периода, как считает биржа: ACCRUEDINT в ISS — это НКД на дату
//    расчётов SETTLEDATE (T+1), сверка сошлась до 0,004 ₽ на 12 бумагах;
//  · цена берётся из последней РЕАЛЬНОЙ сделки, а не из «легального» закрывающего расчёта:
//    у ТрансФин-М 1P-01 (RU000A0JWWM8) PREVPRICE=88,01% стояла месяц при NUMTRADES=0, что давало
//    «12,75% за 12 дней» на ровном месте. Бумаги без сделок за --stale-days отсеиваются;
//  · структурные ноты отсеиваются по умолчанию: у ВТБС1-1600 (RU000A10CEM1) bondization обещает
//    погашение 1000 ₽ 16.10.2026, а рынок платит 0,2% (2 ₽) — «номинал» в графике не равен выплате.
// Налоги, комиссии и проскальзывание не учитываются; цена покупки и продажи — одна и та же.

import { iss, sleep, colIndex } from './iss-lib.mjs';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { spawn } from 'node:child_process';
import {
  todayMsk, d2, addDays, daysBetween, issBondization, emitterRatings, parseRating, MSK_OFFSET_MS,
} from './bondmath.mjs';

// ---------- аргументы ----------
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const flag = (name) => argv.includes('--' + name);

const MIN_RATING = arg('rating', 'A-');
const NO_RATING_FILTER = flag('no-rating-filter');
const MAX_PRICE = parseFloat(arg('max-price', '95'));
const DAYS = parseInt(arg('days', '30'), 10);
const BUY_DAYS = parseInt(arg('buy-days', '7'), 10);
const SELL_DAYS = parseInt(arg('sell-days', '1'), 10);
const MIN_AMORT = parseFloat(arg('min-amort', '5'));
const BASIS = arg('basis', 'current');
const MATURITY = arg('maturity', 'include'); // include | exclude | only
const COUPON_RULE = arg('coupon', 'required'); // required | any
const MIN_VALUE = parseFloat(arg('min-value', '0'));
const MIN_TURNOVER = parseFloat(arg('min-turnover', '0'));
const STALE_DAYS = parseInt(arg('stale-days', '30'), 10);
const KEEP_STRUCTURED = flag('keep-structured');
const CURRENCY = arg('currency', 'SUR');
const BOARDS = arg('boards', 'TQCB,TQOB,TQOD,TQOY,TQRD').split(',').map((s) => s.trim().toUpperCase());
const KEEP_DEFAULTS = flag('keep-defaults');
const PRICE_SOURCE = arg('price-source', 'trade'); // trade | last | yieldprice | prev | wap
const SECIDS_ARG = arg('secids', '').split(',').map((s) => s.trim()).filter(Boolean);
const RATING_TTL_DAYS = parseInt(arg('rating-ttl', '3'), 10);
const MANUAL_RATINGS = arg('manual', 'data/ratings-manual.json');
const SLEEP = parseInt(arg('sleep', '120'), 10);
const POOL = parseInt(arg('pool', '4'), 10);
const LIMIT = parseInt(arg('limit', '0'), 10);
const QUIET = flag('quiet');
const TODAY = arg('today', todayMsk());
const log = (...a) => { if (!QUIET) console.log(...a); };

const META_CACHE = 'data/iss-emitter-cache.json'; // ОБЩИЙ с bond-screener.mjs и market-map.mjs
const EMIT_LIST = 'data/iss-emitters-cache.json';
const RATING_CACHE = 'data/iss-rating-cache.json';
const STAMP = TODAY;
const CSV_OUT = arg('csv', `data/amort-trade-${STAMP}.csv`);
const JSON_OUT = arg('json', `data/amort-trade-${STAMP}.json`);
const HTML_OUT = arg('html', null);

// ---------- утилиты ----------
const loadJson = (p, def = {}) => { try { return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : def; } catch { return def; } };
const saveJson = (p, o) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(o)); };
const objs = (block) => { const c = colIndex(block); return block.data.map((r) => { const o = {}; for (const [k, i] of Object.entries(c)) o[k] = r[i]; return o; }); };

function csv(rows, path) {
  const esc = (v) => { v = v == null ? '' : String(v); return /[";\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  const head = Object.keys(rows[0] || {});
  const body = [head.join(';'), ...rows.map((r) => head.map((k) => esc(r[k])).join(';'))].join('\r\n');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '\uFEFF' + body + '\r\n');
}

/** Пул параллельности: воркеры по очереди берут задачи; между запросами пауза (ISS рвёт соединения) */
async function pool(items, worker, size) {
  const out = new Array(items.length);
  let i = 0;
  async function run() {
    while (i < items.length) { const k = i++; out[k] = await worker(items[k], k); }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(size, items.length)) }, run));
  return out;
}

/** Следующий рабочий день (сб/вс пропускаем; праздники не учитываем) — для даты расчётов T+1 */
const nextBiz = (date) => {
  let d = addDays(date, 1);
  while ([0, 6].includes(d2(d).getUTCDay())) d = addDays(d, 1);
  return d;
};

const num = (v, n = 2) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(n));
const w = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s.padEnd(n); };

// ---------- 1. вселенная: бумаги на досках с ценой не выше порога ----------
log(`Отбор амортизационных сделок. Сегодня ${TODAY} (МСК), окно ${DAYS} дн., цена ≤ ${MAX_PRICE}%, рейтинг от ${NO_RATING_FILTER ? 'любой' : MIN_RATING}, амортизация ≥ ${MIN_AMORT}% (${BASIS === 'initial' ? 'от первоначального' : 'от текущего'} номинала)`);
const minScore = NO_RATING_FILTER ? null : (parseRating(MIN_RATING)?.score ?? 13);

const listRes = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.only': 'securities,marketdata,marketdata_yields', 'iss.meta': 'off' });
if (!listRes.json?.securities) throw new Error('ISS не отдал список бумаг: ' + (listRes.error || listRes.status));
const secRows = objs(listRes.json.securities);
const mdKey = (secid, board) => secid + '|' + board;
const mdMap = new Map(objs(listRes.json.marketdata).map((r) => [mdKey(r.SECID, r.BOARDID), r]));
const yMap = new Map(objs(listRes.json.marketdata_yields).map((r) => [r.SECID, r]));
log(`  список: ${secRows.length} строк, доходности биржи посчитаны для ${yMap.size} бумаг`);

/** Цена, по которой считаем сделку: LAST → цена из расчёта доходности → цена последней сделки */
function pickPrice(s, md, y) {
  const cands = [
    ['last', md?.LAST],
    ['yieldprice', y?.PRICE],
    ['prev', s.PREVPRICE],
    ['wap', md?.WAPRICE ?? s.PREVWAPRICE],
  ];
  const order = PRICE_SOURCE === 'last' ? ['last', 'yieldprice', 'prev', 'wap']
    : PRICE_SOURCE === 'prev' ? ['prev', 'yieldprice', 'last', 'wap']
      : PRICE_SOURCE === 'wap' ? ['wap', 'last', 'yieldprice', 'prev']
        : ['last', 'yieldprice', 'prev', 'wap'];
  for (const k of order) {
    const v = cands.find((c) => c[0] === k)?.[1];
    if (v != null && v > 0) return { price: Number(v), src: k };
  }
  return { price: null, src: null };
}

const bySec = new Map();
for (const s of secRows) {
  if (!BOARDS.includes(s.BOARDID)) continue;
  const prev = bySec.get(s.SECID);
  if (!prev) bySec.set(s.SECID, s);
  else if (BOARDS.indexOf(s.BOARDID) < BOARDS.indexOf(prev.BOARDID)) bySec.set(s.SECID, s);
}

const metaCache = loadJson(META_CACHE);
/**
 * Структурные и инвестиционные облигации (ИОС) отсекаются по умолчанию: в bondization у них стоит
 * НОМИНАЛ к погашению, а реальная выплата зависит от базового актива. BONDTYPE «Структурная
 * облигация» покрывает «ноты» (ВТБС1-1600: график обещает 1000 ₽ 16.10.2026 при рыночной цене
 * 0,2%), но НЕ покрывает ИОС — у СберИОС/ВТБ Б1 BONDTYPE обычный, а маркер только в названии
 * серии (проверено 2026-09-27: СберИОС763 RU000A10CX78, ВТБ Б1-332 RU000A10EFQ5 — ISS считает им
 * доходность 19,7% и 16,7% «к номиналу»). Полного списка СФП в бесплатном ISS нет — коды сложных
 * продуктов лежат под подпиской (§6.1), поэтому здесь эвристика по имени серии.
 */
const looksLinked = (s) => {
  if (/структурн/i.test(String(s.BONDTYPE ?? ''))) return 'структурная облигация';
  const nm = `${s.SHORTNAME || ''} ${s.SECNAME || ''}`;
  if (/ИОС/.test(nm)) return 'инвестиционная облигация (ИОС)';
  if (/Б-\d+-\d{2,}/.test(nm)) return 'инвестиционная облигация (серия Б-1)';
  return null;
};
const pre = [];
let cutStruct = 0, cutLinked = 0;
for (const s of bySec.values()) {
  if (CURRENCY !== 'all' && s.FACEUNIT !== CURRENCY) continue;
  if (!s.MATDATE || s.MATDATE <= TODAY) continue; // уже погашена
  const linked = looksLinked(s);
  if (!KEEP_STRUCTURED && linked) { if (linked.startsWith('структурн')) cutStruct++; else cutLinked++; continue; }
  const md = mdMap.get(mdKey(s.SECID, s.BOARDID));
  const y = yMap.get(s.SECID);
  const { price, src } = pickPrice(s, md, y);
  if (price == null || price > MAX_PRICE) continue;
  const meta = metaCache[s.SECID];
  if (!KEEP_DEFAULTS && String(meta?.def) === '1') continue;
  const valtoday = Number(md?.VALTODAY_RUR ?? md?.VALTODAY ?? 0) || 0;
  if (MIN_VALUE && valtoday < MIN_VALUE) continue;
  pre.push({ secid: s.SECID, board: s.BOARDID, name: s.SHORTNAME || s.SECNAME, isin: s.ISIN, secname: s.SECNAME, price, priceSrc: src, priceDate: src === 'prev' ? s.PREVDATE : TODAY, matdate: s.MATDATE, faceunit: s.FACEUNIT, bondtype: s.BONDTYPE || '', subtype: s.BONDSUBTYPE || '', listlevel: s.LISTLEVEL, valtoday, accint: s.ACCRUEDINT, settledate: s.SETTLEDATE, meta: meta || null, warn: /-К\d{3}/.test(String(s.SECNAME)) ? 'серия «-К»: проверьте условия погашения (возможна инвестиционная облигация)' : null });
}
log(`  под предварительные фильтры (валюта ${CURRENCY}, погашение впереди, цена ≤ ${MAX_PRICE}%): ${pre.length} бумаг` + (cutStruct ? `; отсеяно структурных ${cutStruct}` : '') + (cutLinked ? `, ИОС ${cutLinked} (--keep-structured — оставить)` : ''));

let bonds = pre;
if (SECIDS_ARG.length) {
  bonds = pre.filter((b) => SECIDS_ARG.includes(b.secid));
  const missing = SECIDS_ARG.filter((x) => !pre.some((b) => b.secid === x));
  if (missing.length) log(`  ⚠ вне выборки (нет в списке/цена выше порога/валюта): ${missing.join(', ')}`);
}

// ---------- 2. эмитент по каждому выпуску (общий кэш описаний) ----------
const needMeta = bonds.filter((b) => !b.meta?.id);
if (needMeta.length) {
  log(`  запрашиваю описание ${needMeta.length} выпусков (EMITTER_ID, дефолт)${LIMIT ? `, лимит ${LIMIT}` : ''}…`);
  let done = 0;
  await pool(LIMIT ? needMeta.slice(0, LIMIT) : needMeta, async (b) => {
    const r = await iss(`/iss/securities/${b.secid}.json`, { 'iss.only': 'description', 'iss.meta': 'off' });
    const dm = {};
    for (const row of r.json?.description?.data || []) dm[row[0]] = row[2]; // columns: name, title, value
    const o = { ...(typeof metaCache[b.secid] === 'object' ? metaCache[b.secid] : {}) };
    if (/^\d+$/.test(String(dm.EMITTER_ID ?? ''))) o.id = String(dm.EMITTER_ID);
    if (dm.ISQUALIFIEDINVESTORS !== undefined) o.kval = dm.ISQUALIFIEDINVESTORS;
    if (dm.QUALINVESTORGROUP !== undefined) o.qgroup = dm.QUALINVESTORGROUP;
    if (dm.HASDEFAULT !== undefined) o.def = dm.HASDEFAULT;
    if (dm.HASTECHNICALDEFAULT !== undefined) o.tdef = dm.HASTECHNICALDEFAULT;
    if (dm.TYPENAME !== undefined) o.tn = dm.TYPENAME;
    if (dm.BOND_TYPE !== undefined) o.bt = dm.BOND_TYPE;
    metaCache[b.secid] = o;
    b.meta = o;
    if (++done % 100 === 0) log(`    …${done}/${needMeta.length}`);
    await sleep(SLEEP);
  }, POOL);
  saveJson(META_CACHE, metaCache);
}

// справочник эмитентов (название, ИНН) — одна пагинированная выгрузка с limit=unlimited
const emitInfo = loadJson(EMIT_LIST);
const knownIds = new Set(bonds.map((b) => b.meta?.id).filter(Boolean));
if ([...knownIds].some((id) => !(id in emitInfo))) {
  const r = await iss('/iss/emitters.json', { 'iss.only': 'emitters', 'iss.meta': 'off', limit: 'unlimited' });
  const blk = r.json?.emitters;
  if (blk) {
    const ci = colIndex(blk);
    for (const row of blk.data) {
      const id = String(row[ci.EMITTER_ID]);
      if (knownIds.has(id)) emitInfo[id] = { TITLE: row[ci.TITLE], SHORT: row[ci.SHORT_TITLE], INN: row[ci.INN] };
    }
    saveJson(EMIT_LIST, emitInfo);
  }
}
for (const b of bonds) {
  b.emitter = b.meta?.id || '';
  const e = emitInfo[b.emitter] || {};
  b.issuer = e.TITLE || e.SHORT || '';
  b.inn = e.INN || '';
  b.kval = b.meta?.kval ?? '';
}

// ---------- 3. кредитные рейтинги (ISS + ручной справочник) ----------
const ratingCache = loadJson(RATING_CACHE);
const manual = loadJson(MANUAL_RATINGS);
const emitterIds = [...new Set(bonds.map((b) => b.emitter).filter(Boolean))];
const stale = NO_RATING_FILTER ? [] : emitterIds.filter((id) => {
  const c = ratingCache[id];
  return !c || !c.fetched || (Date.now() - new Date(c.fetched).getTime()) / 864e5 > RATING_TTL_DAYS;
});
if (stale.length) {
  log(`  рейтинги: ${emitterIds.length - stale.length} из ${emitterIds.length} эмитентов из кэша, запрашиваю ${stale.length}…`);
  await pool(stale, async (id) => {
    const r = await emitterRatings(id);
    ratingCache[id] = { fetched: new Date().toISOString().slice(0, 10), items: r.items, best: r.best, error: r.error || null };
    await sleep(SLEEP);
  }, POOL);
  saveJson(RATING_CACHE, ratingCache);
}

function manualRating(b) {
  const pick = (v) => (v && v.rating ? v : null);
  const direct = pick(manual[b.emitter]);
  if (direct) return direct;
  for (const [k, v] of Object.entries(manual)) {
    if (k.startsWith('_')) continue;
    if (new RegExp(k, 'i').test(String(b.secname) + ' ' + String(b.name))) { const m = pick(v); if (m) return m; }
  }
  return null;
}

let cutRating = 0, cutNoRating = 0;
const rated = [];
for (const b of bonds) {
  const c = b.emitter ? ratingCache[b.emitter] : null;
  const items = (c?.items || []).filter((i) => i.score != null).sort((a, z) => z.score - a.score);
  b.ratings = items;
  b.rating = items[0]?.code || null;
  b.ratingScore = items[0]?.score ?? null;
  const man = manualRating(b);
  if (!b.rating && man) {
    const p = parseRating(man.rating);
    b.rating = p?.code || man.rating || null;
    b.ratingScore = p?.score ?? null;
    b.ratings = [{ agency: man.agency || 'вручную', value: man.rating, date: man.date || '', code: b.rating, score: b.ratingScore }];
    b.ratingSource = 'manual';
  } else b.ratingSource = items.length ? 'iss' : null;
  if (NO_RATING_FILTER) { rated.push(b); continue; }
  if (b.ratingScore == null) { cutNoRating++; continue; }
  if (b.ratingScore < minScore) { cutRating++; continue; }
  rated.push(b);
}
log(`  рейтинг ≥ ${MIN_RATING}: ${rated.length} бумаг` + (cutRating ? `, отсеяно по рейтингу ${cutRating}` : '') + (cutNoRating ? `, без рейтинга в ISS ${cutNoRating}` : ''));
if (!rated.length) { console.log('Ничего не найдено.'); process.exit(0); }

// ---------- 4. график выпуска: ищем амортизацию в окне ----------
const horizon = addDays(TODAY, DAYS);
const buyFloor = addDays(TODAY, BUY_DAYS); // амортизация не может быть ближе — иначе «за неделю до» уже прошло

/**
 * НКД ₽ на дату: купон периода × доля прошедших дней. Купон периода берётся из ISS, а если он не
 * объявлен — оценивается по НКД биржи (для текущего периода) или масштабированием последнего
 * известного купона. Сверено с ACCRUEDINT ISS на дату расчётов: расхождение ≤0,004 ₽ (§9.38).
 */
function aciAt(bz, date, couponFor) {
  const cps = bz.coupons;
  let row = null;
  for (const c of cps) if (c.date > date && (!row || c.date < row.date)) row = c;
  if (!row) return { aci: 0, est: false };
  const start = bz.startOf(row);
  if (!start || start > date) return { aci: 0, est: false };
  const days = daysBetween(row.date, start);
  const { v, src } = couponFor(row);
  if (v == null || !(days > 0)) return { aci: 0, est: false };
  return { aci: v * daysBetween(date, start) / days, est: src !== 'iss' };
}

/** Оценка купона периода по НКД биржи: ACCRUEDINT относится к текущему периоду, значит купон = НКД × период / прошедшие дни */
function couponFromAci(bz, accint, settle, row) {
  if (!(accint > 0) || !settle || !row) return null;
  const start = bz.startOf(row);
  if (!start || start > settle) return null; // НКД биржи — про ДРУГОЙ (текущий) период
  const elapsed = daysBetween(settle, start), full = daysBetween(row.date, start);
  if (!(elapsed > 0) || !(full > 0)) return null;
  return accint * (full / elapsed);
}

log(`  запрашиваю графики (bondization) по ${rated.length} выпускам, дальше у прошедших — историю сделок за ${STALE_DAYS} дн.…`);
let done = 0;
const analyzed = await pool(rated, async (b) => {
  let bz;
  try { bz = await issBondization(b.secid, { sleepMs: SLEEP }); }
  catch (e) { b.err = e.message; await sleep(SLEEP); return b; }
  await sleep(SLEEP);
  if (++done % 25 === 0) log(`    …${done}/${rated.length}`);

  const f0 = bz.initialFace;
  const events = bz.amortizations.filter((a) => (a.value || 0) > 0 && a.date > TODAY && a.date <= horizon
    && (MATURITY === 'include' || (MATURITY === 'only' ? a.source === 'maturity' : a.source !== 'maturity')));
  b.eventsAll = bz.amortizations.filter((a) => (a.value || 0) > 0).length;
  if (!events.length) { b.skip = 'в окне нет амортизации'; return b; }
  const ev = events.find((a) => a.date >= buyFloor);
  if (!ev) { b.skip = `амортизация ближе ${BUY_DAYS} дн. (купить «за неделю» уже нельзя)`; return b; }
  if (events.some((a) => a.date < buyFloor)) { b.skip = 'перед окном есть более ранняя амортизация'; return b; }

  const dAm = ev.date;
  const faceBefore = bz.faceAt(addDays(dAm, -1));
  const faceAfter = bz.faceAt(dAm);
  const A = Number(ev.value) || 0;
  const shareCur = faceBefore > 0 ? A / faceBefore * 100 : null;
  const shareInit = f0 > 0 ? A / f0 * 100 : null;
  const share = BASIS === 'initial' ? shareInit : shareCur;
  if (share == null || share < MIN_AMORT) {
    b.skip = `амортизация ${num(share)}% < ${MIN_AMORT}% (${BASIS === 'initial' ? 'от первонач.' : 'от текущего'} номинала)`;
    return b;
  }
  if (!(faceBefore > 0)) { b.skip = 'остаток номинала нулевой'; return b; }

  // ---- цена: по умолчанию — цена последней реальной сделки, а не «легальный» закрывающий расчёт ----
  if (STALE_DAYS > 0) {
    const h = await iss(`/iss/history/engines/stock/markets/bonds/securities/${b.secid}.json`, { from: addDays(TODAY, -STALE_DAYS), till: TODAY, 'iss.meta': 'off' });
    await sleep(SLEEP);
    const rows = objs(h.json?.history || { columns: [], data: [] });
    const traded = rows.filter((r) => Number(r.NUMTRADES) > 0 && (r.CLOSE != null || r.LEGALCLOSEPRICE != null));
    b.turnover = rows.reduce((s, r) => s + (Number(r.VALUE) || 0), 0);
    b.tradeDays = traded.length;
    if (!traded.length) { b.skip = `нет сделок за ${STALE_DAYS} дн. — цена ${num(b.price, 2)}% устарела`; return b; }
    const last = traded[traded.length - 1];
    b.tradeDate = last.TRADEDATE;
    b.tradePrice = Number(last.CLOSE ?? last.LEGALCLOSEPRICE);
    if (MIN_TURNOVER && b.turnover < MIN_TURNOVER) { b.skip = `оборот за ${STALE_DAYS} дн. ${Math.round(b.turnover)} ₽ < ${MIN_TURNOVER} ₽`; return b; }
    if (PRICE_SOURCE === 'trade') { b.price = b.tradePrice; b.priceSrc = 'trade'; b.priceDate = b.tradeDate; }
    if (b.price > MAX_PRICE) { b.skip = `цена последней сделки ${num(b.price, 2)}% > ${MAX_PRICE}%`; return b; }
  }

  // ---- купон в дату амортизации ----
  const cRow = bz.couponAt(dAm);
  if (COUPON_RULE === 'required' && !cRow) { b.skip = 'в дату амортизации нет купона'; return b; }
  /** Значение купона периода: объявленное → по НКД биржи (текущий период) → масштабирование последнего известного */
  const couponFor = (row) => {
    if (!row) return { v: null, src: null };
    if (row.value != null) return { v: row.value, src: 'iss' };
    const fromAci = couponFromAci(bz, b.accint, b.settledate, row);
    if (fromAci != null) return { v: fromAci, src: 'НКД' };
    const est = bz.estCoupon(row);
    if (est != null) return { v: est, src: 'ставка' };
    return { v: null, src: null };
  };
  const cRes = couponFor(cRow);
  if (cRes.v == null) {
    if (COUPON_RULE === 'required') { b.skip = 'купон на дату амортизации неизвестен'; return b; }
    cRes.v = 0; cRes.src = 'нет';
  }

  const dBuy = addDays(dAm, -BUY_DAYS);
  const dSell = addDays(dAm, SELL_DAYS);
  const buySettle = nextBiz(dBuy); // T+1: расчёты по покупке
  // Купон достаётся тому, кто владеет бумагой на дату фиксации реестра (recorddate, обычно 1–5 дн.
  // до выплаты). Если покупка рассчитывается позже recorddate, купон получает ПРЕДЫДУЩИЙ держатель,
  // и сделка теряет купонную часть — это можно увидеть в колонке «КУПОН_НАШ».
  const couponOk = cRow?.record ? cRow.record >= buySettle : null;
  const P = b.price;
  const buyAci = aciAt(bz, buySettle, couponFor);
  const sellAci = aciAt(bz, nextBiz(dSell), couponFor);
  const profitAmort = A * (1 - P / 100);
  const profit = profitAmort + cRes.v + (sellAci.aci - buyAci.aci);
  const invested = (P / 100) * faceBefore + buyAci.aci;
  const ret = invested > 0 ? profit / invested : null;
  const hold = daysBetween(dSell, dBuy);
  const annual = ret != null && hold > 0 ? Math.pow(1 + ret, 365 / hold) - 1 : null;
  const breakeven = A > 0 ? 100 * (A + cRes.v + (sellAci.aci - buyAci.aci)) / A : null;

  Object.assign(b, {
    skip: null, dAm, dBuy, dSell, hold, dToAm: daysBetween(dAm, TODAY),
    faceBefore, faceAfter, amortRub: A, amortPrcInit: shareInit, amortPrcCur: shareCur,
    amortSource: ev.source, coupon: cRes.v, couponSrc: cRes.src, couponOk, recordDate: cRow?.record || null, buySettle,
    couponEst: cRes.src !== 'iss' || buyAci.est || sellAci.est,
    price: P, aciBuy: buyAci.aci, aciSell: sellAci.aci, profitAmort, profit, invested, ret, annual, breakeven,
    yieldOnlyAmort: invested > 0 ? profitAmort / invested : null,
    faceMismatch: Math.abs(bz.currentFace - bz.faceAt(TODAY)) > 0.5 ? bz.currentFace - bz.faceAt(TODAY) : 0,
    bondtype: b.bondtype || b.meta?.bt || '',
    nullCoupons: bz.raw.nullCoupons,
  });
  return b;
}, POOL);

const hits = analyzed.filter((b) => b.ret != null).sort((a, b) => (b.annual ?? -9) - (a.annual ?? -9) || b.ret - a.ret);
const skipped = analyzed.filter((b) => !b.ret && b.skip);
if (!hits.length) {
  console.log('\nНи одна бумага не прошла все фильтры.');
  const why = new Map();
  for (const b of skipped) why.set(b.skip.replace(/\d+([.,]\d+)?/g, 'N'), (why.get(b.skip.replace(/\d+([.,]\d+)?/g, 'N')) || 0) + 1);
  for (const [k, n] of [...why].sort((a, b) => b[1] - a[1])) console.log(`  — ${k}: ${n}`);
  process.exit(0);
}

// ---------- 5. вывод ----------
const annPct = (b) => (b.annual == null ? null : b.annual * 100);
const cols = hits.map((b) => ({
  SECID: b.secid, ISIN: b.isin, ВЫПУСК: b.name, ЭМИТЕНТ: b.issuer, ИНН: b.inn, РЕЙТИНГ: b.rating || '',
  АГЕНТСТВО: b.ratings.map((r) => `${r.agency}:${r.value}`).join(' | '),
  BONDTYPE: b.bondtype, ПРИВЛЕКАТЕЛЬНА_ДЛЯ_КВАЛОВ: String(b.kval) === '1' ? 'да' : 'нет',
  ЦЕНА: +b.price.toFixed(3), ИСТОЧНИК_ЦЕНЫ: b.priceSrc, ДАТА_ЦЕНЫ: b.priceDate,
  СДЕЛОК_ЗА_ОКНО: b.tradeDays ?? '', ОБОРОТ_ЗА_ОКНО_РУБ: b.turnover != null ? Math.round(b.turnover) : '',
  ДАТА_АМОРТИЗАЦИИ: b.dAm, ДНЕЙ_ДО_АМОРТИЗАЦИИ: b.dToAm, ТИП_ПЛАТЕЖА: b.amortSource || '',
  АМОРТ_РУБ: +b.amortRub.toFixed(2), АМОРТ_ПРЦ_ОТ_ТЕКУЩЕГО: +b.amortPrcCur.toFixed(3), АМОРТ_ПРЦ_ОТ_ПЕРВОНАЧ: +b.amortPrcInit.toFixed(3),
  НОМИНАЛ_ДО: +b.faceBefore.toFixed(2), НОМИНАЛ_ПОСЛЕ: +b.faceAfter.toFixed(2),
  КУПОН_РУБ: +b.coupon.toFixed(2), КУПОН_ИСТОЧНИК: b.couponSrc === 'iss' ? 'ISS' : b.couponSrc === 'НКД' ? 'оценка по НКД' : b.couponSrc === 'ставка' ? 'оценка по ставке' : 'неизвестен',
  КУПОН_НАШ: b.couponOk === true ? 'да' : b.couponOk === false ? 'НЕТ (реестр раньше расчётов)' : 'неизвестно',
  ДАТА_РЕЕСТРА: b.recordDate || '', РАСЧЁТЫ_ПОКУПКИ: b.buySettle,
  ДАТА_ПОКУПКИ: b.dBuy, ДАТА_ПРОДАЖИ: b.dSell, ДНЕЙ_В_СДЕЛКЕ: b.hold,
  НКД_ПОКУПКИ: +b.aciBuy.toFixed(2), НКД_ПРОДАЖИ: +b.aciSell.toFixed(2),
  ВЛОЖЕНО_РУБ: +b.invested.toFixed(2), ПРИБЫЛЬ_РУБ: +b.profit.toFixed(2),
  ПРИБЫЛЬ_ОТ_АМОРТ_РУБ: +b.profitAmort.toFixed(2),
  ДОХОДНОСТЬ_СДЕЛКИ_ПРЦ: +(b.ret * 100).toFixed(3),
  ДОХОДНОСТЬ_ГОДОВЫХ_ПРЦ: annPct(b) == null ? '' : +Math.min(annPct(b), 99999).toFixed(1),
  БЕЗУБЫТОЧНАЯ_ЦЕНА: +b.breakeven.toFixed(2), ПОГАШЕНИЕ: b.matdate, ОБОРОТ_СЕССИЯ_РУБ: Math.round(b.valtoday),
  ЗАМЕЧАНИЕ: b.warn || '',
}));

console.log(`\nАмортизационные сделки: рейтинг ≥ ${MIN_RATING}, цена ≤ ${MAX_PRICE}%, амортизация ≥ ${MIN_AMORT}% ${BASIS === 'initial' ? 'от первоначального' : 'от текущего'} номинала в течение ${DAYS} дн. — ${hits.length} шт.\n`);
console.log(w('КОД', 14) + w('ВЫПУСК', 15) + w('РЕЙТ', 6) + w('ЦЕНА', 7) + w('ДАТА', 11) + w('АМОРТ', 11) + w('ДН', 4) + w('АМ₽', 6) + w('АМ%', 6) + w('КУПОН₽', 7) + w('ВЛОЖ₽', 8) + w('ПРИБЫЛЬ₽', 9) + w('СДЕЛКА%', 8) + 'ГОД%');
console.log('─'.repeat(124));
for (const b of hits) {
  console.log(
    w(b.secid, 14) + w(b.name, 15) + w(b.rating, 6) + w(num(b.price, 2), 7) + w(b.priceDate || '', 11) + w(b.dAm, 11)
    + w(b.dToAm, 4) + w(num(b.amortRub, 0), 6) + w(num(b.amortPrcCur, 1), 6) + w(num(b.coupon), 7)
    + w(num(b.invested, 0), 8) + w(num(b.profit), 9) + w(num(b.ret * 100, 2), 8) + (annPct(b) == null ? '—' : num(Math.min(annPct(b), 99999), 1)),
  );
}
console.log(`\n«ЦЕНА» — процент от текущего остатка номинала (${hits[0] ? num(hits[0].faceBefore, 0) : ''} ₽ у первой строки), «ДАТА» — дата последней реальной сделки, «АМ%» — амортизация в % от текущего остатка, «СДЕЛКА%» — доходность за ${hits[0].hold} дн. удержания.`);
const estimated = hits.filter((b) => b.couponSrc !== 'iss');
if (estimated.length) console.log(`Купон не объявлен и оценён: ${estimated.map((b) => `${b.secid} (${b.couponSrc === 'НКД' ? 'по НКД биржи' : 'масштабированием последнего известного'})`).join('; ')}`);
const mature = hits.filter((b) => b.amortSource === 'maturity');
if (mature.length) console.log(`Полное погашение в окне (не частичная амортизация): ${mature.map((b) => b.secid).join(', ')}`);
const mismatch = hits.filter((b) => b.faceMismatch);
if (mismatch.length) console.log(`⚠ у ${mismatch.length} выпусков остаток номинала в bondization расходится с графиком — проверить вручную: ${mismatch.map((b) => b.secid).join(', ')}`);
const warned = hits.filter((b) => b.warn);
if (warned.length) console.log(`⚠ проверить условия погашения: ${warned.map((b) => `${b.secid} ${b.name} (${b.warn})`).join('; ')}`);
const lostCoupon = hits.filter((b) => b.couponOk === false);
if (lostCoupon.length) console.log(`⚠ купон НЕ достанется покупателю (реестр зафиксирован до расчётов по покупке — покупайте раньше, чем за ${BUY_DAYS} дн.): ${lostCoupon.map((b) => b.secid).join(', ')}`);
const unknownCoupon = hits.filter((b) => b.couponOk == null);
if (unknownCoupon.length) console.log(`Купон в дату амортизации отсутствует (реестр не к чему привязать): ${unknownCoupon.map((b) => b.secid).join(', ')}`);
console.log(`\nКак считается (на 1 облигацию, ₽): вложено = цена% × номинал + НКД; прибыль = амортизация × (1 − цена%) + купон + (НКД продажи − НКД покупки).`);
console.log(`Налоги, комиссии и проскальзывание не учтены; цена покупки и продажи принята одинаковой.`);
if (skipped.length) {
  const why = new Map();
  for (const b of skipped) { const k = b.skip.replace(/\d+([.,]\d+)?/g, 'N'); why.set(k, (why.get(k) || 0) + 1); }
  console.log(`\nОтсеяно: ${skipped.length}` + [...why].sort((a, b) => b[1] - a[1]).map(([k, n]) => `\n  — ${k}: ${n}`).join(''));
}
console.log(`\nСредняя доходность сделки ${num(hits.reduce((s, b) => s + b.ret * 100, 0) / hits.length)}% за ${hits[0].hold} дн.`);

csv(cols, CSV_OUT);
saveJson(JSON_OUT, {
  сгенерировано: new Date(Date.now() + MSK_OFFSET_MS).toISOString().replace('T', ' ').slice(0, 16) + ' МСК',
  параметры: { сегодня: TODAY, рейтинг_от: MIN_RATING, цена_до: MAX_PRICE, окно_дней: DAYS, покупка_за_дней: BUY_DAYS, продажа_через_дней: SELL_DAYS, минимум_амортизации_прц: MIN_AMORT, база: BASIS, тип_платежа: MATURITY, купон: COUPON_RULE, доски: BOARDS, валюта: CURRENCY, без_структурных: !KEEP_STRUCTURED, окно_свежести_дней: STALE_DAYS },
  отсеяно: skipped.map((b) => ({ secid: b.secid, name: b.name, rating: b.rating, price: b.price, причина: b.skip })),
  сделки: cols,
  подробно: hits,
});
log(`CSV:  ${CSV_OUT}`);
log(`JSON: ${JSON_OUT}`);

// ---------- 6. HTML ----------
if (HTML_OUT) {
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const rowsHtml = hits.map((b) => `<tr>
<td class="l"><a href="https://www.moex.com/ru/issue.aspx?code=${esc(b.secid)}" target="_blank">${esc(b.secid)}</a></td>
<td class="l">${esc(b.name)}${String(b.kval) === '1' ? ' <span class="q" title="только для квалифицированных инвесторов">квал</span>' : ''}</td>
<td class="l">${esc(b.issuer)}</td>
<td>${esc(b.rating || '—')}</td>
<td>${num(b.price, 2)}</td>
<td class="l">${esc(b.priceDate || '')}</td>
<td>${b.turnover != null ? Math.round(b.turnover).toLocaleString('ru-RU') : ''}</td>
<td class="l">${esc(b.dAm)}${b.amortSource === 'maturity' ? ' <span class="q">погашение</span>' : ''}${b.warn ? ` <span class="q" title="${esc(b.warn)}">?</span>` : ''}</td>
<td>${b.dToAm}</td>
<td>${num(b.amortRub, 0)}</td>
<td>${num(b.amortPrcCur, 2)}</td>
<td>${num(b.amortPrcInit, 2)}</td>
<td>${num(b.coupon)}${b.couponEst ? `<sup title="купон не объявлен, оценка: ${esc(b.couponSrc === 'НКД' ? 'по НКД биржи' : 'масштабированием последнего известного')}">≈</sup>` : ''}${b.couponOk === false ? ' <span class="q" title="реестр зафиксирован до расчётов по покупке — купон получит предыдущий держатель">купон не наш</span>' : ''}</td>
<td>${num(b.invested, 0)}</td>
<td>${num(b.profit)}</td>
<td class="hi">${num(b.ret * 100, 2)}</td>
<td class="hi">${annPct(b) == null ? '—' : num(Math.min(annPct(b), 99999), 1)}</td>
<td>${num(b.breakeven, 2)}</td>
<td>${esc(b.matdate)}</td>
<td>${Math.round(b.valtoday).toLocaleString('ru-RU')}</td></tr>`).join('');
  const skipHtml = skipped.map((b) => `<tr><td class="l">${esc(b.secid)}</td><td class="l">${esc(b.name)}</td><td>${esc(b.rating || '—')}</td><td>${num(b.price, 2)}</td><td class="l">${esc(b.skip)}</td></tr>`).join('');
  const html = `<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8"><title>Амортизационные сделки — ${esc(TODAY)}</title>
<style>
 body{font-family:'Segoe UI',Arial,sans-serif;margin:0;background:#fafafa;color:#222}
 header{padding:12px 18px;background:#fff;border-bottom:1px solid #ddd}
 h1{font-size:17px;margin:0 0 5px} h2{font-size:14px;margin:18px 18px 6px}
 .meta{font-size:12px;color:#666;line-height:1.6;max-width:1100px}
 .wrap{padding:0 18px 28px}
 table{border-collapse:collapse;background:#fff;font-size:12px;margin-bottom:10px}
 th,td{border:1px solid #e3e3e3;padding:3px 7px;text-align:right;white-space:nowrap}
 th{background:#f2f2f2;font-weight:600;cursor:pointer;position:sticky;top:0}
 td.l,th.l{text-align:left}
 td.hi{font-weight:600;background:#eef7ee}
 tr:hover td{background:#f6faff}
 .q{background:#fdecea;color:#a33;font-size:10px;padding:0 4px;border-radius:7px}
 .note{max-width:1100px;color:#555;font-size:12px;line-height:1.6}
 code{background:#f2f2f2;padding:0 3px;border-radius:3px}
</style></head><body>
<header><h1>Амортизационные сделки: рейтинг ≥ ${esc(MIN_RATING)}, цена ≤ ${MAX_PRICE}%, амортизация ≥ ${MIN_AMORT}% ${BASIS === 'initial' ? 'от первоначального' : 'от текущего'} номинала в течение ${DAYS} дн.</h1>
<div class="meta">Сделка: покупка за ${BUY_DAYS} дн. до амортизации, продажа через ${SELL_DAYS} дн. после получения купона и амортизации по той же цене в процентах. Сгенерировано ${esc(new Date(Date.now() + MSK_OFFSET_MS).toISOString().replace('T', ' ').slice(0, 16))} МСК, данные ISS на ${esc(TODAY)}. «цена» — процент от текущего остатка номинала, «дата» — последняя реальная сделка (структурные ноты и бумаги без сделок за ${STALE_DAYS} дн. отсеяны), «ам% тек.» — амортизация в % от текущего остатка номинала, «ам% перв.» — от первоначального (как в решении о выпуске). Клик по заголовку — сортировка.</div></header>
<div class="wrap">
<table id="t"><thead><tr>
<th class="l">код</th><th class="l">выпуск</th><th class="l">эмитент</th><th>рейтинг</th><th>цена</th><th class="l">дата цены</th><th>оборот за ${STALE_DAYS} дн., ₽</th><th class="l">дата аморт.</th><th>дней</th><th>аморт ₽</th><th>ам% тек.</th><th>ам% перв.</th><th>купон ₽</th><th>вложено ₽</th><th>прибыль ₽</th><th>сделка %</th><th>годовых %</th><th>безубыт. цена</th><th>погашение</th><th>оборот сессии ₽</th></tr></thead>
<tbody>${rowsHtml}</tbody></table>
<div class="note"><b>Формула.</b> вложено = цена% × номинал + НКД; прибыль = амортизация × (1 − цена%) + купон периода + (НКД продажи − НКД покупки); «годовых» — эффективная ставка за ${hits[0].hold} дн. удержания. Дисконт отыгрывается на погашаемой части: номинал гасится по 100%, а куплен по цене ниже. Налоги, комиссии и проскальзывание не учтены, цена покупки и продажи принята одинаковой. ${esc('≈')} у купона — значение не объявлено биржей и оценено (по НКД или масштабированием последнего известного купона).</div>
${skipped.length ? `<h2>Отсеяно на графике (${skipped.length})</h2><table><thead><tr><th class="l">код</th><th class="l">выпуск</th><th>рейтинг</th><th>цена</th><th class="l">причина</th></tr></thead><tbody>${skipHtml}</tbody></table>` : ''}
</div>
<script>
document.querySelectorAll('#t th').forEach((th,i)=>th.addEventListener('click',()=>{
 const tb=th.closest('table').tBodies[0],rows=[...tb.rows],dir=th.dataset.d==='1'?-1:1;
 const val=(tr)=>{const t=tr.cells[i].textContent.replace(/[\\s\\u00A0]/g,'').replace(',','.');const n=parseFloat(t);return isNaN(n)?t:n;};
 rows.sort((a,b)=>{const x=val(a),y=val(b);return (x>y?1:x<y?-1:0)*dir;});
 th.dataset.d=dir===1?'1':'0'; rows.forEach(r=>tb.appendChild(r));
}));
</script></body></html>`;
  mkdirSync(dirname(HTML_OUT), { recursive: true });
  writeFileSync(HTML_OUT, html);
  log(`HTML: ${HTML_OUT}`);
  if (flag('open')) spawn(process.platform === 'win32' ? 'cmd' : 'open', process.platform === 'win32' ? ['/c', 'start', '', HTML_OUT] : [HTML_OUT], { detached: true, stdio: 'ignore' }).unref();
}
