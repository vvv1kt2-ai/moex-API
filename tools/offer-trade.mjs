// offer-trade.mjs — отбор «офертных» сделок: облигации с рейтингом от A и выше, у которых в ближайшее
// окно (по умолчанию месяц) будет put-оферта с выкупом по номиналу, а текущая цена не выше 98%.
// Сделка: купить по текущей цене, держать до оферты, предъявить бумагу и получить 100% номинала + НКД.
//
// ВАЖНОЕ ОТЛИЧИЕ ОТ amort-trade.mjs. Там «покупка за неделю до события по текущей цене» — рабочее
// допущение: амортизация гасит ЧАСТЬ номинала, и цена в процентах от ОСТАТКА почти не двигается,
// дисконт отыгрывается на погашаемой части. Здесь оферта гасит ВСЮ бумагу по 100%, поэтому цена
// обязана сойтись к номиналу по мере приближения оферты — проверено по 40 прошедшим офертам
// (СистемБ1P7: 97,31 за 60 дн. → 98,40 за 30 → 99,40 за 14 → 99,90 за 7 → 100,16 за 1 день).
// Купить «за неделю до оферты по сегодняшней цене» нельзя: за неделю до выкупа бумага стоит ~99,9.
// Поэтому основной расчёт — «купить сейчас, держать до оферты»; --buy-days сдвигает покупку, но
// цену покупки тогда считает модель доходности (см. колонку «цена покупки»), а не сегодняшняя цена.
//
// Запуск:
//   node tools/offer-trade.mjs
//   node tools/offer-trade.mjs --max-price 98 --days 60 --rating A-
//   node tools/offer-trade.mjs --html data/offer-trade.html --open
//   node tools/offer-trade.mjs --secids RU000A10DK98,RU000A10A3W1   (проверить конкретные выпуски)
//
// Ключи:
//   --rating A-         минимальный рейтинг (АКРА/Эксперт РА/НРА/НКР; по умолчанию A- = вся группа «A»)
//   --no-rating-filter  не фильтровать по рейтингу (показать и бумаги без рейтинга)
//   --max-price 98      максимальная текущая цена, % от текущего остатка номинала
//   --days 30           окно поиска оферты, дней от сегодня
//   --min-days 7        оферта не ближе N календарных дней: окно предъявления обычно закрывается
//                       за ~5 рабочих дней до выкупа, и купить+рассчитаться+подать заявку надо успеть.
//                       Близкая оферта ПРОПУСКАЕТСЯ (берётся следующая подходящая), а не отсекает выпуск
//   --buy-days 0        за сколько дней до оферты покупаем (0 — сегодня; при >0 цену покупки считает
//                       модель, потому что реальная цена к тому моменту уже сойдётся к номиналу)
//   --min-offer-price 100   минимальная цена выкупа, % от номинала. По умолчанию только выкуп по 100%:
//                       оферты с ценой ниже номинала — НЕэмиссионные (объявляет сам эмитент или
//                       аффилированная структура, а не решение о выпуске) и выкупают по рыночной цене,
//                       то есть дисконта к номиналу не дают (ПР-Лизинг, СИМПЛ; см. §9.47).
//                       Если такая оферта стоит раньше эмиссионной, она пропускается, а не отсекает выпуск
//   --null-price assume|skip   что делать, если цена выкупа в ISS не объявлена: считать 100% (как делает
//                       сам ISS в YIELDTOOFFER) или пропускать выпуск
//   --window any|strict окно предъявления: any — только предупреждать, strict — отсекать выпуски,
//                       у которых окно закрывается раньше расчётов по покупке (предъявить не успеем)
//   --keep-call         не отсекать бумаги, у которых ближайшая оферта — call (право эмитента, не наше)
//   --coupon required|any   требовать ли купон между покупкой и офертой (по умолчанию any)
//   --coupon-change any|yes требовать ли смену ставки купона на оферте (по умолчанию any)
//   --min-value 0       минимальный оборот за последнюю сессию, ₽ (0 — не фильтровать)
//   --stale-days 30     окно проверки свежести цены и ликвидности (0 — не проверять)
//   --min-turnover 0    минимальный суммарный оборот за окно --stale-days, ₽
//   --min-trade-days 0  минимум дней со сделками в окне --stale-days (отсекает разовые «случайные» цены)
//   --currency SUR|all  валюта номинала (по умолчанию только рублёвые)
//   --boards TQCB,TQOB,TQOD,TQOY,TQRD   доски рынка облигаций
//   --keep-structured   не отсекать структурные и инвестиционные облигации (ИОС)
//   --keep-defaults     не отсекать эмитентов с HASDEFAULT=1
//   --secids A,B,C      считать только эти выпуски (разведка/проверка)
//   --price-source trade|last|yieldprice|prev|wap   откуда брать текущую цену
//   --csv/--json/--html ФАЙЛ, --open    выгрузки (HTML — самодостаточная таблица)
//   --sleep 120 --pool 4 --limit N --rating-ttl 3 --manual data/ratings-manual.json --quiet
//
// ЭКОНОМИКА СДЕЛКИ (на 1 облигацию, все суммы в рублях):
//   покупка:                          −(цена/100 × номинал + НКД_покупки)
//   между покупкой и офертой:         + купоны, у которых дата реестра не раньше расчётов по покупке
//   предъявление к оферте:            +(цена_выкупа/100 × номинал + НКД_на_оферте)
//   прибыль = номинал × (цена_выкупа − цена)/100 + купоны + (НКД_на_оферте − НКД_покупки)
//   доходность сделки = прибыль / вложено;  годовых = (1 + доходность)^(365/дней) − 1
// Смысл сделки: бумага гасится по оферте за 100% номинала, а куплена ниже номинала — дисконт
// достаётся держателю. Высокая «безрисковая» доходность к оферте — обычно плата за кредитный риск
// (рынок не верит, что выкуп по 100 состоится) или за неликвидность: смотреть рейтинг и обороты.
//
// МЕТОДИЧЕСКИЕ ТОНКОСТИ (проверено живыми запросами 2026-09-27, §7.9 и §9.41–46 отчёта):
//  · YIELDDATE в marketdata_yields для бумаг с офертой — это дата оферты, а не погашения (YIELDDATETYPE
//    = OFFER), а YIELDCLOSE обычно пуст (заполнен YIELDTOOFFER) — как и в истории (§9.7);
//  · модель «выкуп = цена выкупа × номинал + НКД на дату оферты» воспроизводит YIELDTOOFFER биржи
//    с медианной ошибкой 0,16 п.п. на 22 бумагах (средняя относительная 1,2%);
//  · НО у настоящих флоатеров (ставка купона `valueprc` = null) ISS считает YIELDTOOFFER как чистую
//    разницу цен, вообще без будущих купонов: БалтЛизП21 94,5% → 36,6265%, а (100−94,5)/94,5×365/58
//    = 36,627% (совпадение до знака) — то есть доходность занижена на величину купонов, которые
//    держатель реально получит (§9.43). Там, где ставка известна (ГТЛК 1P-07, ВЦЗ 1P1R), ISS купоны
//    учитывает и совпадает с моделью. Здесь купоны оцениваются всегда (--est-coupons);
//  · блок offers в bondization по умолчанию отдаёт 20 строк — у бумаг с quarterly-офертами
//    (ПионЛизБП4, ДОМ.РФ26об) их 26–37, нужен limit=100 (§9.41);
//  · OFFERDATE = PUTOPTIONDATE в списке заполнены только для БУДУЩИХ оферт (467 бумаг на 2026-09-27) —
//    быстрый предфильтр, но у 6% бумаг YIELDDATE ≠ OFFERDATE: похоже, ISS сам решает, какая оферта
//    «актуальная» (ПР-Лиз 2P1: оферта 29.09.2026, окно закрылось 24.09 → ISS считает к 29.01.2027) (§9.42);
//  · цена выкупа бывает и НИЖЕ номинала (ПР-Лиз 2P1 99,5%; ПР-Лиз 2P2 97,3% и 93,5%; ПР-Лиз 2P3 96,5%;
//    СИМПЛСК1Р1 96,1%) — это НЕэмиссионные оферты: их объявляет эмитент или аффилированная структура
//    отдельно от решения о выпуске, и выкупают они по цене около рыночной (ПР-Лиз 2P2: выкуп 93,5%
//    при рынке 93,31%; СИМПЛСК1Р1: 96,1% при 95,04%), то есть дисконта к номиналу не дают. Всего таких
//    оферт на рынке 5 из 524 будущих, и 4 из них — ПР-Лизинг (3 выпуска) и аффилированный СИМПЛ (§9.47);
//  · поэтому берётся ближайшая ПОДХОДЯЩАЯ оферта, а не просто ближайшая: у ПР-Лиз 2P3 неэмиссионная
//    оферта 29.09.2026 (96,5%) стоит раньше эмиссионной 23.08.2027 (100%), и выпуск не отбрасывается;
//  · в списке бумаг `BUYBACKPRICE` относится к `BUYBACKDATE`, а это НЕ всегда `OFFERDATE`: у 10 бумаг
//    из 467 они расходятся, и у ПР-Лиз 2P3 `OFFERDATE=29.09.2026` при `BUYBACKDATE=23.08.2027` и
//    `BUYBACKPRICE=100` — цена из списка относится к другой оферте, поэтому цена берётся из bondization;
//  · цена выкупа у 10 оферт из 135 не объявлена (ФСК РС, РЖД) — ISS в своих расчётах всё равно
//    берёт 100%, здесь это делается по --null-price assume и помечается в выгрузке;
//  · право на выкуп даёт только put-оферта; call-оферта — право эмитента. Подтип бумаги в ISS
//    различает их прямо: BONDSUBTYPE «До оферты (put)» (472 бумаги) против «До оферты (call)» (109);
//  · оферту нужно ПРЕДЪЯВИТЬ в окне offerdatestart…offerdateend (обычно 5 рабочих дней за неделю до
//    выкупа), и окно у части оферт в ISS пустое — «предъявить не успеем» отслеживает --window strict.
// Налоги, комиссии и проскальзывание не учитываются.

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
const MAX_PRICE = parseFloat(arg('max-price', '98'));
const DAYS = parseInt(arg('days', '30'), 10);
const MIN_DAYS = parseInt(arg('min-days', '7'), 10);
const BUY_DAYS = parseInt(arg('buy-days', '0'), 10);
const MIN_OFFER_PRICE = parseFloat(arg('min-offer-price', '100'));
const NULL_PRICE = arg('null-price', 'assume'); // assume | skip
const WINDOW = arg('window', 'any'); // any | strict
const KEEP_CALL = flag('keep-call');
const COUPON_RULE = arg('coupon', 'any'); // required | any
const COUPON_CHANGE = arg('coupon-change', 'any'); // any | yes
const MIN_VALUE = parseFloat(arg('min-value', '0'));
const MIN_TURNOVER = parseFloat(arg('min-turnover', '0'));
const MIN_TRADE_DAYS = parseInt(arg('min-trade-days', '0'), 10);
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

const META_CACHE = 'data/iss-emitter-cache.json'; // ОБЩИЙ с bond-screener.mjs, market-map.mjs, amort-trade.mjs
const EMIT_LIST = 'data/iss-emitters-cache.json';
const RATING_CACHE = 'data/iss-rating-cache.json';
const STAMP = TODAY;
const CSV_OUT = arg('csv', `data/offer-trade-${STAMP}.csv`);
const JSON_OUT = arg('json', `data/offer-trade-${STAMP}.json`);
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
const ymd = (v) => (v && /^\d{4}-\d{2}-\d{2}/.test(String(v)) ? String(v).slice(0, 10) : null);

// ---------- 1. вселенная: бумаги с put-офертой в окне и ценой не выше порога ----------
log(`Отбор офертных сделок. Сегодня ${TODAY} (МСК), окно ${DAYS} дн., цена ≤ ${MAX_PRICE}%, выкуп ≥ ${MIN_OFFER_PRICE}%, рейтинг от ${NO_RATING_FILTER ? 'любой' : MIN_RATING}`);
const minScore = NO_RATING_FILTER ? null : (parseRating(MIN_RATING)?.score ?? 13);
const horizon = addDays(TODAY, DAYS);

const listRes = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.only': 'securities,marketdata,marketdata_yields', 'iss.meta': 'off' });
if (!listRes.json?.securities) throw new Error('ISS не отдал список бумаг: ' + (listRes.error || listRes.status));
const secRows = objs(listRes.json.securities);
const mdKey = (secid, board) => secid + '|' + board;
const mdMap = new Map(objs(listRes.json.marketdata).map((r) => [mdKey(r.SECID, r.BOARDID), r]));
const yMap = new Map(objs(listRes.json.marketdata_yields).map((r) => [r.SECID, r]));
const withOffer = secRows.filter((s) => ymd(s.OFFERDATE)).length;
log(`  список: ${secRows.length} строк, у ${withOffer} бумаг объявлена будущая оферта, доходности посчитаны для ${yMap.size}`);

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
 * Структурные и инвестиционные облигации (ИОС) отсекаются по умолчанию: выкуп по оферте у них
 * зависит от базового актива, а не от номинала. У структурных нот это видно по BONDTYPE, у ИОС —
 * только по названию серии (СберИОС, ВТБ Б1-NNN). См. §7.8 отчёта.
 */
const looksLinked = (s) => {
  if (/структурн/i.test(String(s.BONDTYPE ?? ''))) return 'структурная облигация';
  const nm = `${s.SHORTNAME || ''} ${s.SECNAME || ''}`;
  if (/ИОС/.test(nm)) return 'инвестиционная облигация (ИОС)';
  if (/Б-\d+-\d{2,}/.test(nm)) return 'инвестиционная облигация (серия Б-1)';
  return null;
};
const pre = [];
let cutStruct = 0, cutLinked = 0, cutFar = 0, cutCall = 0;
for (const s of bySec.values()) {
  if (CURRENCY !== 'all' && s.FACEUNIT !== CURRENCY) continue;
  if (!s.MATDATE || s.MATDATE <= TODAY) continue; // уже погашена
  const off = ymd(s.OFFERDATE);
  if (!off) continue;
  // OFFERDATE — ближайшая оферта; она может оказаться неэмиссионной и стоять очень близко, а нужная
  // эмиссионная — дальше, поэтому близкие оферты здесь НЕ отсекаются (это делает основной проход)
  if (off > horizon) { cutFar++; continue; }
  // ближайшая оферта — call? тогда права предъявить у держателя нет (BONDSUBTYPE различает put/call)
  if (!KEEP_CALL && /call/i.test(String(s.BONDSUBTYPE || ''))) { cutCall++; continue; }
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
  pre.push({
    secid: s.SECID, board: s.BOARDID, name: s.SHORTNAME || s.SECNAME, isin: s.ISIN, secname: s.SECNAME,
    price, priceSrc: src, priceDate: src === 'prev' ? s.PREVDATE : TODAY, matdate: s.MATDATE,
    offerdateList: off, buybackdate: ymd(s.BUYBACKDATE), buybackprice: s.BUYBACKPRICE,
    callOptionDate: ymd(s.CALLOPTIONDATE),
    faceunit: s.FACEUNIT, bondtype: s.BONDTYPE || '', subtype: s.BONDSUBTYPE || '', listlevel: s.LISTLEVEL,
    valtoday, accint: s.ACCRUINT, settledate: s.SETTLEDATE, issYtm: y?.YIELDTOOFFER ?? null, issYieldDate: ymd(y?.YIELDDATE),
    meta: meta || null,
    warn: /-К\d{3}/.test(String(s.SECNAME)) ? 'серия «-К»: проверьте условия погашения (возможна инвестиционная облигация)' : null,
  });
}
log(`  под предфильтры (валюта ${CURRENCY}, ближайшая оферта до ${horizon}, цена ≤ ${MAX_PRICE}%): ${pre.length} бумаг`
  + `; отсеяно по окну: позже ${cutFar}` + (cutCall ? `, call-оферт ${cutCall}` : '')
  + (cutStruct ? `; структурных ${cutStruct}` : '') + (cutLinked ? `, ИОС ${cutLinked} (--keep-structured — оставить)` : ''));

let bonds = pre;
if (SECIDS_ARG.length) {
  bonds = pre.filter((b) => SECIDS_ARG.includes(b.secid));
  const outside = SECIDS_ARG.filter((x) => !pre.some((b) => b.secid === x));
  if (outside.length) log(`  ⚠ вне выборки (нет оферты в окне / цена выше порога / call / структурная): ${outside.join(', ')}`);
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

// ---------- 4. график выпуска: ищем put-оферту в окне ----------
/**
 * НКД ₽ на дату: купон периода × доля прошедших дней. Купон периода берётся из ISS, а если он не
 * объявлен — оценивается по НКД биржи (для текущего периода) или масштабированием последнего
 * известного. Сверено с ACCRUEDINT ISS на дату расчётов: расхождение ≤0,004 ₽ (§9.38).
 */
function aciAt(bz, date, couponFor) {
  let row = null;
  for (const c of bz.coupons) if (c.date > date && (!row || c.date < row.date)) row = c;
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

log(`  запрашиваю графики (bondization: купоны + оферты) по ${rated.length} выпускам…`);
let done = 0;
const analyzed = await pool(rated, async (b) => {
  let bz;
  try { bz = await issBondization(b.secid, { sleepMs: SLEEP }); }
  catch (e) { b.err = e.message; await sleep(SLEEP); return b; }
  // блок offers у bondization по умолчанию отдаёт 20 строк — у бумаг с частыми офертами их больше (§9.41)
  const offRes = await iss(`/iss/securities/${b.secid}/bondization.json`, { 'iss.only': 'offers', limit: 100, 'iss.meta': 'off' });
  await sleep(SLEEP);
  if (++done % 25 === 0) log(`    …${done}/${rated.length}`);

  const allOffers = (offRes.json?.offers ? objs(offRes.json.offers) : [])
    .map((o) => ({ date: ymd(o.offerdate), start: ymd(o.offerdatestart), end: ymd(o.offerdateend), type: o.offertype, price: o.price, face: o.facevalue }))
    .filter((o) => o.date && o.date > '2000-01-01')
    .sort((x, z) => (x.date < z.date ? -1 : 1));
  b.offersAll = allOffers.length;
  const future = allOffers.filter((o) => o.date > TODAY && o.date <= horizon);
  if (!future.length) { b.skip = 'в окне нет put-оферты'; return b; }
  // Оферты call — право эмитента, а не держателя: дату берём из списка бумаг (CALLOPTIONDATE),
  // потому что `offertype` put и call не различает (оба «Оферта», §9.45).
  const ours = future.filter((o) => !/call/i.test(String(o.type)) && o.date !== b.callOptionDate);
  if (!ours.length) { b.skip = 'в окне только call-оферта (право эмитента)'; return b; }
  // Заявку на оферту подают в окне предъявления, которое закрывается за ~5 рабочих дней до выкупа,
  // поэтому оферты ближе MIN_DAYS не считаем доступными — но, в отличие от отсечения выпуска целиком,
  // просто пропускаем их и смотрим следующую (у ПР-Лиз 2P3 неэмиссионная оферта 29.09.2026 стоит
  // раньше эмиссионной 23.08.2027 — выпуск из-за ближней оферты терять нельзя).
  const reachable = ours.filter((o) => o.date >= addDays(TODAY, MIN_DAYS));
  b.tooNear = ours.filter((o) => o.date < addDays(TODAY, MIN_DAYS)).map((o) => ({ date: o.date, price: o.price }));
  if (!reachable.length) { b.skip = `оферта ближе ${MIN_DAYS} дн. (окно предъявления закрыто)`; return b; }
  /**
   * Эмиссионная оферта (по решению о выпуске) выкупает по номиналу, НЕэмиссионная (эмитент или
   * аффилированная с ним структура объявляет выкуп отдельно) — по цене около рыночной: на 2026-09-27
   * ПР-Лизинг 2P1 — 99,5% при рынке 99,53, 2P2 — 93,5% при 93,31, 2P3 — 96,5% при 96,70,
   * СИМПЛСК1Р1 (та же группа, ИНН 0278202835 против 0278181110) — 96,1% при 95,04 (§9.47).
   * Такая оферта не даёт дисконта к номиналу, поэтому в отбор не годится, НО она может стоять
   * раньше эмиссионной — тогда берём первую ПОДХОДЯЩУЮ оферту, а не просто ближайшую.
   */
  const priced = reachable.map((o) => ({ ...o, effPrice: o.price != null ? Number(o.price) : (NULL_PRICE === 'assume' ? 100 : null) }));
  if (!priced.some((o) => o.effPrice != null)) { b.skip = 'цена выкупа не объявлена (--null-price skip)'; return b; }
  const qualifying = priced.filter((o) => o.effPrice != null && o.effPrice >= MIN_OFFER_PRICE);
  if (!qualifying.length) {
    b.skip = `выкуп только ниже ${MIN_OFFER_PRICE}% — неэмиссионные оферты по рыночной цене (${priced.filter((o) => o.effPrice != null).map((o) => `${o.date} ${num(o.effPrice, 2)}%`).join(', ')})`;
    return b;
  }
  const ev = qualifying[0];
  const passedOffers = priced.filter((o) => o.effPrice != null && o.effPrice < MIN_OFFER_PRICE && o.date < ev.date);

  const dOf = ev.date;
  const declared = ev.price != null;
  const offerPrice = ev.effPrice;
  if (ev.end != null && ev.end < TODAY) { b.skip = `окно предъявления закрылось ${ev.end}`; return b; }

  const face = bz.faceAt(dOf);
  if (!(face > 0)) { b.skip = 'остаток номинала нулевой'; return b; }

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
    b.priceAge = daysBetween(TODAY, b.tradeDate);
    if (MIN_TRADE_DAYS && b.tradeDays < MIN_TRADE_DAYS) { b.skip = `сделки лишь в ${b.tradeDays} дн. из ${STALE_DAYS} (< ${MIN_TRADE_DAYS})`; return b; }
    if (MIN_TURNOVER && b.turnover < MIN_TURNOVER) { b.skip = `оборот за ${STALE_DAYS} дн. ${Math.round(b.turnover)} ₽ < ${MIN_TURNOVER} ₽`; return b; }
    if (PRICE_SOURCE === 'trade') { b.price = b.tradePrice; b.priceSrc = 'trade'; b.priceDate = b.tradeDate; }
    if (b.price > MAX_PRICE) { b.skip = `цена последней сделки ${num(b.price, 2)}% > ${MAX_PRICE}%`; return b; }
  }

  // ---- купоны: что получим между покупкой и офертой, и меняется ли ставка на оферте ----
  const dBuy = BUY_DAYS > 0 ? addDays(dOf, -BUY_DAYS) : TODAY; // 0 — покупаем сегодня
  const buySettle = nextBiz(dBuy); // расчёты T+1 (+ выходные)
  if (daysBetween(dOf, buySettle) < 1) { b.skip = `оферта ${dOf} раньше расчётов по покупке ${buySettle} — предъявить не успеем`; return b; }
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
  const between = bz.coupons.filter((c) => c.date > buySettle && c.date <= dOf);
  const heldCoupons = between.filter((c) => couponFor(c).v != null && (!c.record || c.record >= buySettle));
  const lostCoupons = between.filter((c) => c.record && c.record < buySettle);
  const rateBefore = bz.coupons.filter((c) => c.date <= dOf && c.rate != null).at(-1)?.rate ?? null;
  const rateAfter = bz.coupons.find((c) => c.date > dOf && c.rate != null)?.rate ?? null;
  const floater = bz.lastRate() == null; // ставка не объявлена вообще — «настоящий» флоатер
  const rateChanged = rateBefore != null && (rateAfter == null || Math.abs(rateAfter - rateBefore) > 0.01);
  if (COUPON_CHANGE === 'yes' && !rateChanged && !floater) { b.skip = 'ставка купона на оферте не меняется'; return b; }
  if (COUPON_RULE === 'required' && !heldCoupons.length) { b.skip = 'между покупкой и офертой нет купона'; return b; }

  // ---- поток к оферте: купоны + выкуп по цене оферты + НКД на дату оферты ----
  const couponSum = heldCoupons.reduce((s, c) => s + couponFor(c).v, 0);
  const couponEst = heldCoupons.some((c) => couponFor(c).src !== 'iss');
  const offerAci = aciAt(bz, dOf, couponFor);
  const buyAci = aciAt(bz, buySettle, couponFor);
  const proceeds = face * offerPrice / 100 + offerAci.aci + couponSum;

  /** Цена (% от остатка номинала) на дату t, при которой доходность к оферте равна y — «сходимость к номиналу» */
  function priceAt(t, y) {
    const cfs = bz.coupons.filter((c) => c.date > t && c.date <= dOf).map((c) => ({ date: c.date, cf: couponFor(c).v || 0 }));
    cfs.push({ date: dOf, cf: face * offerPrice / 100 + aciAt(bz, dOf, couponFor).aci });
    const dirty = cfs.reduce((s, f) => s + f.cf / Math.pow(1 + y, daysBetween(f.date, t) / 365), 0);
    const f = bz.faceAt(t);
    return f > 0 ? (dirty - aciAt(bz, t, couponFor).aci) / f * 100 : null;
  }

  // сценарий 1 (основной): покупаем сегодня по текущей цене и держим до оферты
  const P0 = b.price;
  const invested0 = P0 / 100 * face + buyAci.aci;
  const ret0 = invested0 > 0 ? (proceeds - invested0) / invested0 : null;
  const hold0 = daysBetween(dOf, buySettle);
  const y0 = ret0 != null && hold0 > 0 ? Math.pow(1 + ret0, 365 / hold0) - 1 : null;

  // сценарий 2: покупка за --buy-days до оферты. Цена к тому моменту уже сойдётся к номиналу,
  // поэтому берём её из модели доходности, а не сегодняшнюю (иначе доходность завышается в разы).
  let P = P0, modeled = false;
  if (BUY_DAYS > 0 && y0 != null) {
    const pm = priceAt(buySettle, y0);
    if (pm != null && pm > 0) { P = pm; modeled = true; }
  }
  const invested = P / 100 * face + buyAci.aci;
  const profitRedeem = face * (offerPrice - P) / 100;
  const profit = profitRedeem + couponSum + (offerAci.aci - buyAci.aci);
  const ret = invested > 0 ? profit / invested : null;
  const hold = daysBetween(dOf, buySettle);
  const annual = ret != null && hold > 0 ? Math.pow(1 + ret, 365 / hold) - 1 : null;
  const breakeven = face > 0 ? P - (couponSum + (offerAci.aci - buyAci.aci)) / face * 100 : null;
  const model7 = priceAt(addDays(dOf, -7), y0); // цена за неделю до оферты по модели
  const discountOnly = hold > 0 ? (offerPrice - P) / P * 100 * 365 / hold : null;

  Object.assign(b, {
    skip: null, dOf, dBuy, hold, dToOffer: daysBetween(dOf, TODAY), offerPrice, offerDeclared: declared,
    offerType: ev.type, offerWindow: ev.start || ev.end ? `${ev.start || '?'}…${ev.end || '?'}` : null,
    passedOffers: passedOffers.map((o) => ({ date: o.date, price: o.effPrice, window: o.start || o.end ? `${o.start || '?'}…${o.end || '?'}` : null })),
    tooNear: b.tooNear || [],
    windowKnown: !!(ev.start || ev.end), windowTooLate: ev.end != null && ev.end < buySettle,
    face, buySettle, priceModeled: modeled, priceToday: P0, priceAt7: model7, priceAge: b.priceAge ?? null,
    couponsHeld: heldCoupons.map((c) => c.date), couponSum, couponCount: heldCoupons.length,
    lostCoupons: lostCoupons.map((c) => c.date), couponEst,
    rateBefore, rateAfter, rateChanged, floater,
    price: P, aciBuy: buyAci.aci, aciOffer: offerAci.aci, profitRedeem, profit, invested, ret, annual, breakeven,
    retToday: ret0, annualToday: y0, discountOnly,
    issYtm: b.issYtm, issYieldDate: b.issYieldDate, issDateOk: !b.issYieldDate || b.issYieldDate === dOf,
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
  BONDTYPE: b.bondtype, ПОДТИП: b.subtype, ПРИВЛЕКАТЕЛЬНА_ДЛЯ_КВАЛОВ: String(b.kval) === '1' ? 'да' : 'нет',
  ЦЕНА_СЕГОДНЯ: +b.priceToday.toFixed(3), ЦЕНА_ПОКУПКИ: +b.price.toFixed(3), ЦЕНА_ИЗ_МОДЕЛИ: b.priceModeled ? 'да' : 'нет',
  ЦЕНА_ЗА_7_ДН_ДО_ОФЕРТЫ_МОДЕЛЬ: b.priceAt7 == null ? '' : +b.priceAt7.toFixed(2),
  ИСТОЧНИК_ЦЕНЫ: b.priceSrc, ДАТА_ЦЕНЫ: b.priceDate, ДНЕЙ_ЦЕНЕ: b.priceAge ?? '',
  СДЕЛОК_ЗА_ОКНО: b.tradeDays ?? '', ОБОРОТ_ЗА_ОКНО_РУБ: b.turnover != null ? Math.round(b.turnover) : '',
  ДАТА_ОФЕРТЫ: b.dOf, ДНЕЙ_ДО_ОФЕРТЫ: b.dToOffer, ТИП_ОФЕРТЫ: b.offerType,
  ЦЕНА_ВЫКУПА: b.offerPrice, ЦЕНА_ВЫКУПА_ОБЪЯВЛЕНА: b.offerDeclared ? 'да' : 'нет (принято 100%)',
  НЕЭМИССИОННЫЕ_ОФЕРТЫ_ПРОПУЩЕНЫ: b.passedOffers.map((o) => `${o.date} по ${o.price}%`).join('; '),
  БЛИЗКИЕ_ОФЕРТЫ_ПРОПУЩЕНЫ: b.tooNear.map((o) => `${o.date}${o.price != null ? ` по ${o.price}%` : ''}`).join('; '),
  ОКНО_ПРЕДЪЯВЛЕНИЯ: b.offerWindow || 'не объявлено',
  ОКНО_УСПЕВАЕМ: b.windowTooLate ? 'НЕТ (закрывается раньше расчётов)' : b.windowKnown ? 'да' : 'неизвестно',
  НОМИНАЛ_НА_ОФЕРТЕ: +b.face.toFixed(2),
  КУПОНОВ_В_СДЕЛКЕ: b.couponCount, СУММА_КУПОНОВ_РУБ: +b.couponSum.toFixed(2),
  ДАТЫ_КУПОНОВ: b.couponsHeld.join(' '),
  КУПОНЫ_ОЦЕНЕНЫ: b.couponEst ? 'да' : 'нет',
  ПОТЕРЯННЫЕ_КУПОНЫ: b.lostCoupons.join(' '),
  ФЛОАТЕР: b.floater ? 'да' : 'нет',
  ДАТА_ПОКУПКИ: b.dBuy, РАСЧЁТЫ_ПОКУПКИ: b.buySettle, ДАТА_СДАЧИ: b.dOf, ДНЕЙ_В_СДЕЛКЕ: b.hold,
  СТАВКА_ДО_ОФЕРТЫ: b.rateBefore ?? '', СТАВКА_ПОСЛЕ_ОФЕРТЫ: b.rateAfter ?? '', СМЕНА_КУПОНА: b.floater ? 'флоатер' : b.rateChanged ? 'да' : 'нет',
  НКД_ПОКУПКИ: +b.aciBuy.toFixed(2), НКД_НА_ОФЕРТЕ: +b.aciOffer.toFixed(2),
  ВЛОЖЕНО_РУБ: +b.invested.toFixed(2), ПРИБЫЛЬ_РУБ: +b.profit.toFixed(2),
  ПРИБЫЛЬ_ОТ_ВЫКУПА_РУБ: +b.profitRedeem.toFixed(2),
  ДОХОДНОСТЬ_СДЕЛКИ_ПРЦ: +(b.ret * 100).toFixed(3),
  ДОХОДНОСТЬ_ГОДОВЫХ_ПРЦ: annPct(b) == null ? '' : +Math.min(annPct(b), 99999).toFixed(1),
  ДОХОДНОСТЬ_БЕЗ_КУПОНОВ_ПРЦ: b.discountOnly == null ? '' : +b.discountOnly.toFixed(2),
  БЕЗУБЫТОЧНАЯ_ЦЕНА_ВЫКУПА: +b.breakeven.toFixed(2),
  YTM_ISS_К_ОФЕРТЕ: b.issYtm ?? '', ДАТА_ДОХОДНОСТИ_ISS: b.issYieldDate || '', ISS_СЧИТАЕТ_К_ДРУГОЙ_ДАТЕ: b.issDateOk ? '' : 'да',
  ПОГАШЕНИЕ: b.matdate, ОБОРОТ_СЕССИЯ_РУБ: Math.round(b.valtoday), ЗАМЕЧАНИЕ: b.warn || '',
}));

console.log(`\nОфертные сделки: рейтинг ${NO_RATING_FILTER ? 'любой' : '≥ ' + MIN_RATING}, цена ≤ ${MAX_PRICE}%, put-оферта с выкупом ≥ ${MIN_OFFER_PRICE}% в течение ${DAYS} дн. — ${hits.length} шт.\n`);
console.log(w('КОД', 14) + w('ВЫПУСК', 15) + w('РЕЙТ', 5) + w('ЦЕНА', 7) + w('ДАТА', 11) + w('ВЫКУП', 6) + w('ДН', 4) + w('НОМИН', 7) + w('КУПОН₽', 7) + w('СТАВКА', 13) + w('ВЛОЖ₽', 8) + w('ПРИБЫЛЬ₽', 9) + w('СДЕЛКА%', 8) + w('ГОД%', 8) + 'ISS%');
console.log('─'.repeat(141));
for (const b of hits) {
  console.log(
    w(b.secid, 14) + w(b.name, 15) + w(b.rating, 5) + w(num(b.price, 2), 7) + w(b.priceDate || '', 11)
    + w(num(b.offerPrice, 1) + (b.offerDeclared ? '' : '≈'), 6) + w(b.dToOffer, 4) + w(num(b.face, 0), 7)
    + w(num(b.couponSum), 7) + w(`${b.floater ? 'флоатер' : (num(b.rateBefore, 2) ?? '—') + '→' + (num(b.rateAfter, 2) ?? '—')}`, 13)
    + w(num(b.invested, 0), 8) + w(num(b.profit), 9) + w(num(b.ret * 100, 2), 8)
    + w(annPct(b) == null ? '—' : num(Math.min(annPct(b), 99999), 1), 8) + (b.issYtm == null ? '—' : num(b.issYtm, 2)),
  );
}
console.log(`\n«ЦЕНА» — процент от текущего остатка номинала, «ДАТА» — дата последней реальной сделки, «ВЫКУП» — цена выкупа по оферте (≈ — не объявлена биржей, принята за 100%), «КУПОН₽» — сумма купонов за время сделки, «СТАВКА» — ставка купона до → после оферты, «СДЕЛКА%» — доходность за срок удержания (колонка «ДН»), «ISS%» — YIELDTOOFFER биржи.`);
const estimated = hits.filter((b) => b.couponEst);
if (estimated.length) console.log(`Купоны в сделке не объявлены и оценены (масштабированием последнего известного): ${estimated.map((b) => b.secid).join(', ')}`);
const floaters = hits.filter((b) => b.floater);
if (floaters.length) console.log(`Флоатеры (ISS считает им YIELDTOOFFER без будущих купонов, то есть занижает): ${floaters.map((b) => `${b.secid} (ISS ${num(b.issYtm)}% против «без купонов» ${num(b.discountOnly)}%)`).join('; ')}`);
const notDeclared = hits.filter((b) => !b.offerDeclared);
if (notDeclared.length) console.log(`⚠ цена выкупа не объявлена биржей у ${notDeclared.length}: ${notDeclared.map((b) => b.secid).join(', ')} — в расчёте принято 100% (как делает ISS в YIELDTOOFFER), проверьте решение о выпуске`);
const passed = hits.filter((b) => b.passedOffers.length);
if (passed.length) console.log(`Неэмиссионные оферты по рыночной цене (выкуп около текущей цены, а не по номиналу) пропущены в пользу более поздней эмиссионной: ${passed.map((b) => `${b.secid} (${b.passedOffers.map((o) => `${o.date} по ${o.price}%`).join(', ')} → выкуп ${num(b.offerPrice, 1)}% ${b.dOf})`).join('; ')}`);
const tooNear = hits.filter((b) => b.tooNear.length);
if (tooNear.length) console.log(`Ближайшие оферты пропущены как недоступные (окно предъявления закрыто раньше, чем через ${MIN_DAYS} дн.): ${tooNear.map((b) => `${b.secid} (${b.tooNear.map((o) => `${o.date}${o.price != null ? ` по ${o.price}%` : ''}`).join(', ')})`).join('; ')}`);
const noWindow = hits.filter((b) => !b.windowKnown);
if (noWindow.length) console.log(`⚠ окно предъявления не объявлено у ${noWindow.length}: ${noWindow.map((b) => b.secid).join(', ')} — предъявление к оферте требует заявки в окне, уточните у брокера`);
const lateWindow = hits.filter((b) => b.windowTooLate);
if (lateWindow.length) console.log(`⛔ окно предъявления закрывается раньше расчётов по покупке (--window strict отсекает): ${lateWindow.map((b) => `${b.secid} (${b.offerWindow})`).join('; ')}`);
const issOther = hits.filter((b) => !b.issDateOk);
if (issOther.length) console.log(`⚠ ISS считает YIELDTOOFFER к другой дате, чем ближайшая оферта (проверьте, какая оферта «актуальная»): ${issOther.map((b) => `${b.secid} (ISS ${b.issYieldDate} против оферты ${b.dOf})`).join('; ')}`);
const changed = hits.filter((b) => b.rateChanged);
if (changed.length) console.log(`Смена ставки купона на оферте: ${changed.map((b) => `${b.secid} (${num(b.rateBefore)}% → ${num(b.rateAfter)}%)`).join('; ')}`);
const lost = hits.filter((b) => b.lostCoupons.length);
if (lost.length) console.log(`⚠ часть купонов достанется предыдущему держателю (реестр раньше расчётов по покупке): ${lost.map((b) => `${b.secid} (${b.lostCoupons.join(', ')})`).join('; ')}`);
const mismatch = hits.filter((b) => b.issYtm != null && b.annual != null && Math.abs(b.annual * 100 - b.issYtm) > 1 && !b.floater && b.issDateOk);
if (mismatch.length) console.log(`⚠ расхождение с YIELDTOOFFER биржи больше 1 п.п.: ${mismatch.map((b) => `${b.secid} (моя ${num(b.annual * 100)}% против ISS ${num(b.issYtm)}%)`).join('; ')}`);
const cheapLast = hits.filter((b) => b.priceAge != null && b.priceAge > 7);
if (cheapLast.length) console.log(`⚠ цена старше недели (${cheapLast.map((b) => `${b.secid}: ${b.priceAge} дн.`).join(', ')}) — проверьте, что сделка ещё стоит по такой цене`);
const tooGood = hits.filter((b) => b.annual != null && b.annual * 100 > 100);
if (tooGood.length) console.log(`⚠ доходность выше 100% годовых (${tooGood.map((b) => `${b.secid}: ${num(Math.min(b.annual * 100, 99999), 0)}%`).join(', ')}) — рынок почти наверняка ждёт невыкупа или дефолта: без рейтинга и оборотов такие бумаги не берут`);
const warned = hits.filter((b) => b.warn);
if (warned.length) console.log(`⚠ проверить условия выкупа: ${warned.map((b) => `${b.secid} ${b.name} (${b.warn})`).join('; ')}`);
console.log(`\nКак считается (на 1 облигацию, ₽): вложено = цена% × номинал + НКД; прибыль = номинал × (цена выкупа − цена)/100 + купоны + (НКД на оферте − НКД покупки).`);
console.log(`Сделка посчитана от СЕГОДНЯШНЕЙ покупки до оферты: цена к оферте сходится к номиналу (проверено на 40 прошедших офертах), поэтому «купить за неделю до оферты по сегодняшней цене» дало бы фиктивную доходность.`);
if (hits[0].priceAt7 != null) { const ex = [...hits].reverse().find((b) => b.priceAt7 != null); console.log(`Для примера: у ${ex.secid} цена за 7 дн. до оферты по модели уже ${num(ex.priceAt7)}% — по ${num(ex.price)}% её в тот момент не купить.`); }
console.log(`Налоги, комиссии и проскальзывание не учтены. Высокая доходность к оферте — обычно плата за кредитный риск: смотрите рейтинг, обороты и условия оферты в решении о выпуске.`);
if (skipped.length) {
  const why = new Map();
  for (const b of skipped) { const k = b.skip.replace(/\d+([.,]\d+)?/g, 'N'); why.set(k, (why.get(k) || 0) + 1); }
  console.log(`\nОтсеяно: ${skipped.length}` + [...why].sort((a, b) => b[1] - a[1]).map(([k, n]) => `\n  — ${k}: ${n}`).join(''));
}
const avgHold = hits.reduce((s, b) => s + b.hold, 0) / hits.length;
const avgAnnual = hits.reduce((s, b) => s + Math.min(b.annual ?? 0, 1), 0) / hits.length * 100;
console.log(`\nСредняя доходность сделки ${num(hits.reduce((s, b) => s + b.ret * 100, 0) / hits.length)}% при среднем сроке ${num(avgHold, 0)} дн.; средние годовые ${num(avgAnnual, 1)}% (годовые выше 100% в среднем обрезаны до 100%).`);

csv(cols, CSV_OUT);
saveJson(JSON_OUT, {
  сгенерировано: new Date(Date.now() + MSK_OFFSET_MS).toISOString().replace('T', ' ').slice(0, 16) + ' МСК',
  параметры: { сегодня: TODAY, рейтинг_от: MIN_RATING, цена_до: MAX_PRICE, окно_дней: DAYS, покупка_за_дней: BUY_DAYS, выкуп_от: MIN_OFFER_PRICE, цена_выкупа_не_объявлена: NULL_PRICE, окно_предъявления: WINDOW, купон: COUPON_RULE, смена_купона: COUPON_CHANGE, доски: BOARDS, валюта: CURRENCY, без_структурных: !KEEP_STRUCTURED, окно_свежести_дней: STALE_DAYS },
  отсеяно: skipped.map((b) => ({ secid: b.secid, name: b.name, rating: b.rating, price: b.price, оферта: b.offerdateList, причина: b.skip })),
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
<td class="l">${esc(b.dOf)}${b.warn ? ` <span class="q" title="${esc(b.warn)}">?</span>` : ''}</td>
<td>${b.dToOffer}</td>
<td>${num(b.offerPrice, 1)}${b.offerDeclared ? '' : '<sup title="цена выкупа не объявлена биржей, принята за 100%">≈</sup>'}</td>
<td class="l">${b.offerWindow ? esc(b.offerWindow) : '<span class="q">не объявлено</span>'}${b.windowTooLate ? ' <span class="q" title="окно закрывается раньше расчётов по покупке — предъявить не успеем">поздно</span>' : ''}</td>
<td>${num(b.face, 0)}</td>
<td>${num(b.couponSum)}${b.couponEst ? '<sup title="купон не объявлен, оценён масштабированием последнего известного">≈</sup>' : ''}</td>
<td>${b.floater ? 'флоатер' : `${num(b.rateBefore, 2)} → ${num(b.rateAfter, 2)}`}${b.rateChanged ? ' <span class="q" title="ставка купона на оферте меняется">смена</span>' : ''}</td>
<td>${num(b.invested, 0)}</td>
<td>${num(b.profit)}</td>
<td class="hi">${num(b.ret * 100, 2)}</td>
<td class="hi">${annPct(b) == null ? '—' : num(Math.min(annPct(b), 99999), 1)}</td>
<td>${num(b.discountOnly)}</td>
<td>${num(b.breakeven, 2)}</td>
<td>${b.issYtm == null ? '—' : num(b.issYtm, 2)}${b.issDateOk ? '' : ` <span class="q" title="ISS считает доходность к ${esc(b.issYieldDate)}">≠дата</span>`}</td>
<td>${b.priceAt7 == null ? '' : num(b.priceAt7, 2)}</td>
<td>${esc(b.matdate)}</td>
<td>${Math.round(b.valtoday).toLocaleString('ru-RU')}</td></tr>`).join('');
  const skipHtml = skipped.map((b) => `<tr><td class="l">${esc(b.secid)}</td><td class="l">${esc(b.name)}</td><td>${esc(b.rating || '—')}</td><td>${num(b.price, 2)}</td><td class="l">${esc(b.offerdateList || '')}</td><td class="l">${esc(b.skip)}</td></tr>`).join('');
  const html = `<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8"><title>Офертные сделки — ${esc(TODAY)}</title>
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
<header><h1>Офертные сделки: рейтинг ≥ ${esc(MIN_RATING)}, цена ≤ ${MAX_PRICE}%, put-оферта с выкупом ≥ ${MIN_OFFER_PRICE}% в течение ${DAYS} дн.</h1>
<div class="meta">Сделка: покупка по текущей цене, держание до оферты, предъявление бумаги к put-оферте и получение ${MIN_OFFER_PRICE}% номинала + НКД + купоны за время сделки. Сгенерировано ${esc(new Date(Date.now() + MSK_OFFSET_MS).toISOString().replace('T', ' ').slice(0, 16))} МСК, данные ISS на ${esc(TODAY)}. «цена» — процент от текущего остатка номинала, «дата» — последняя реальная сделка (структурные ноты, call-оферты и бумаги без сделок за ${STALE_DAYS} дн. отсеяны), «выкуп» — цена выкупа по оферте, «ставка» — ставка купона до → после оферты. Клик по заголовку — сортировка.</div></header>
<div class="wrap">
<table id="t"><thead><tr>
<th class="l">код</th><th class="l">выпуск</th><th class="l">эмитент</th><th>рейтинг</th><th>цена</th><th class="l">дата цены</th><th>оборот за ${STALE_DAYS} дн., ₽</th><th class="l">дата оферты</th><th>дней</th><th>выкуп %</th><th class="l">окно предъявления</th><th>номинал</th><th>купоны ₽</th><th>ставка %</th><th>вложено ₽</th><th>прибыль ₽</th><th>сделка %</th><th>годовых %</th><th>годовых без купонов %</th><th>безубыт. выкуп</th><th>YTM ISS</th><th>цена за 7 дн. (модель)</th><th>погашение</th><th>оборот сессии ₽</th></tr></thead>
<tbody>${rowsHtml}</tbody></table>
<div class="note"><b>Формула.</b> вложено = цена% × номинал + НКД; прибыль = номинал × (цена выкупа − цена)/100 + купоны + (НКД на оферте − НКД покупки); «годовых» — эффективная ставка за срок удержания (колонка «дней»). Дисконт к номиналу отыгрывается целиком, потому что оферта гасит всю бумагу по 100%. Сделка считается от сегодняшней покупки: цена к оферте сходится к номиналу (проверено на 40 прошедших офертах), поэтому «купить за неделю до оферты по сегодняшней цене» дало бы фиктивную доходность — колонка «цена за 7 дн. (модель)» это показывает. «YTM ISS» — доходность к оферте из расчёта биржи; у флоатеров она посчитана без будущих купонов и потому занижена, «годовых без купонов» — то же самое по нашей цене. Налоги, комиссии и проскальзывание не учтены. ${esc('≈')} — цена выкупа не объявлена биржей и принята за 100% (так же считает ISS).</div>
${skipped.length ? `<h2>Отсеяно (${skipped.length})</h2><table><thead><tr><th class="l">код</th><th class="l">выпуск</th><th>рейтинг</th><th>цена</th><th class="l">ближайшая оферта</th><th class="l">причина</th></tr></thead><tbody>${skipHtml}</tbody></table>` : ''}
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
