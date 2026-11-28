// bondmath.mjs — общая «начинка» задач по облигациям: график выпуска, доходность, дюрация,
// кривая ОФЗ и кредитные рейтинги. Используется инструментами newbond-ytm.mjs (сетка
// «купон → YTM → спред») и market-map.mjs (карта рынка дюрация/доходность с рейтингами).
//
// Методика (сверена с расчётом биржи, см. docs/research/moex-api-bonds.md §7.6):
//  - купон за период = остаток номинала × ставка% × дней_периода / 365 (ACT/365);
//  - доходность к погашению — эффективная годовая: цена = Σ CF / (1+y)^(t/365), t — дни от даты расчёта;
//  - дюрация — Маколея; ISS отдаёт её же в колонке DURATION (в днях).

import { iss, sleep, colIndex } from './iss-lib.mjs';

export const DAY = 86400000;
export const MSK_OFFSET_MS = 3 * 3600 * 1000;

/** Сегодняшняя дата по Москве (в среде без TZ-базы UTC+3 приходится добавлять вручную) */
export const todayMsk = () => new Date(Date.now() + MSK_OFFSET_MS).toISOString().slice(0, 10);

/** «ГГГГ-ММ-ДД» → Date (UTC-полночь), чтобы разности дат не зависели от часового пояса */
export const d2 = (s) => new Date(String(s).slice(0, 10) + 'T00:00:00Z');
export const daysBetween = (a, b) => Math.round((d2(a) - d2(b)) / DAY);
export const addDays = (s, n) => new Date(d2(s).getTime() + n * DAY).toISOString().slice(0, 10);

// ---------- описание выпуска ----------
/** «30x35,45» → [30 ×35, 45] — длины купонных периодов в днях */
export function parsePeriods(spec) {
  const out = [];
  for (const part of String(spec).split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = part.match(/^(\d+)(?:\s*[x*]\s*(\d+))?$/i);
    if (!m) throw new Error(`не разобрал длину периода: «${part}» (ожидается «30» или «30x35»)`);
    const days = parseInt(m[1], 10);
    const n = m[2] ? parseInt(m[2], 10) : 1;
    for (let i = 0; i < n; i++) out.push(days);
  }
  return out;
}

/** «13:30,25:30,36:40» → Map(13 → 30, 25 → 30, 36 → 40): % от ПЕРВОНАЧАЛЬНОГО номинала */
export function parseAmort(spec) {
  const m = new Map();
  for (const part of String(spec || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const g = part.match(/^(\d+)\s*:\s*([\d.]+)$/);
    if (!g) throw new Error(`не разобрал амортизацию: «${part}» (ожидается «13:30»)`);
    m.set(parseInt(g[1], 10), parseFloat(g[2]));
  }
  return m;
}

/**
 * График выпуска по структуре: даты купонов, остаток номинала, купоны, амортизация.
 * Амортизация привязана к номеру купонного периода (дата окончания) и считается от
 * первоначального номинала — так её задают в решениях о выпуске.
 */
export function buildSchedule({ start, periods, amort, face = 1000, rate }) {
  const rows = [];
  let outstanding = face;
  let date = start;
  for (let i = 0; i < periods.length; i++) {
    const k = i + 1;
    const days = periods[i];
    date = addDays(date, days);
    const coupon = ((outstanding * rate) / 100) * (days / 365);
    const amortPct = amort.get(k) || 0;
    const amortSum = (face * amortPct) / 100;
    rows.push({ k, date, days, faceBefore: outstanding, coupon, amort: amortSum, amortPct, faceAfter: outstanding - amortSum });
    outstanding -= amortSum;
  }
  return rows;
}

/** Денежные потоки графика: {date, cf} */
export const scheduleFlows = (rows) => rows.map((f) => ({ date: f.date, cf: f.coupon + f.amort }));

// ---------- доходность и дюрация ----------
/** Приведённая стоимость потока при ставке r (эффективная годовая, ACT/365) */
export const pv = (flows, d0, r) => flows.reduce((s, f) => s + f.cf / Math.pow(1 + r, daysBetween(f.date, d0) / 365), 0);

/** IRR потока = эффективная доходность к погашению. NaN, если поток не окупает цену. */
export function irr(flows, d0, price) {
  let lo = -0.95, hi = 10;
  if (pv(flows, d0, lo) < price) return NaN;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (pv(flows, d0, mid) > price) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/** «Простая» доходность: то же уравнение без капитализации — цена = Σ CF / (1 + r·t/365) */
export function irrSimple(flows, d0, price) {
  const f = (r) => flows.reduce((s, x) => s + x.cf / (1 + (r * daysBetween(x.date, d0)) / 365), 0);
  const tMax = Math.max(...flows.map((x) => daysBetween(x.date, d0)));
  let lo = -365 / tMax + 1e-9; // при r·t/365 = −1 дисконт-фактор вырождается
  let hi = 5;
  if (f(lo) < price) return NaN;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) > price) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Дюрация Маколея (в годах) и модифицированная при ставке r */
export function duration(flows, d0, r, price) {
  let mac = 0;
  for (const f of flows) {
    const t = daysBetween(f.date, d0) / 365;
    mac += t * (f.cf / Math.pow(1 + r, t));
  }
  mac /= price;
  return { mac, mod: mac / (1 + r), macDays: mac * 365 };
}

// ---------- кривая ОФЗ ----------
/**
 * Точки кривой ОФЗ (рублёвые). kind: pd — только ОФЗ-ПД (фикс. купон, основной бенчмарк),
 * pk — только ОФЗ-ПК, all — обе. Юаневые ОФЗ, линкеры (ОФЗ-ИН) и амортизационные (ОФЗ-АД)
 * исключаются всегда: их доходность несопоставима (§9.27).
 * date — дата истории (history_yields), по умолчанию — текущий срез marketdata_yields.
 */
export async function ofzCurve({ kind = 'pd', date = null } = {}) {
  const list = await iss('/iss/engines/stock/markets/bonds/boards/TQOB/securities.json', { 'iss.only': 'securities' });
  const s = list.json.securities, ms = colIndex(s);
  const meta = new Map();
  for (const r of s.data) {
    if (r[ms.SECTYPE] !== '3' || r[ms.FACEUNIT] !== 'SUR') continue; // только рублёвые госбумаги
    const name = String(r[ms.SECNAME] || '');
    let k = null;
    if (/^ОФЗ-ПД/.test(name)) k = 'pd';
    else if (/^ОФЗ-ПК/.test(name)) k = 'pk';
    if (!k) continue;
    if (kind !== 'all' && kind !== k) continue;
    meta.set(r[ms.SECID], k);
  }
  let block, moment = date;
  if (date) {
    const h = await iss('/iss/history/engines/stock/markets/bonds/boards/TQOB/yields.json', { date });
    block = h.json.history_yields;
  } else {
    const m = await iss('/iss/engines/stock/markets/bonds/boards/TQOB/securities.json', { 'iss.only': 'marketdata_yields' });
    block = m.json.marketdata_yields;
  }
  const c = colIndex(block);
  const nodes = [];
  for (const r of block.data) {
    const k = meta.get(r[c.SECID]);
    if (!k) continue;
    const y = r[c.EFFECTIVEYIELD], dur = r[c.DURATION];
    if (y == null || dur == null || !(y > 0.1) || !(y < 40) || dur <= 0) continue;
    if (!moment) moment = String(r[c.TRADEMOMENT] || r[c.ZCYCMOMENT] || '').slice(0, 10);
    nodes.push({ secid: r[c.SECID], kind: k, dur, y, price: r[c.PRICE] });
  }
  nodes.sort((a, b) => a.dur - b.dur);
  return { nodes, moment, kind };
}

/**
 * Линейная интерполяция кривой по дюрации (в днях).
 * За концами кривой не экстраполирует, а берёт крайнюю точку и помечает результат полем
 * `extrapolated: 'слева'|'справа'` — такой «спред на равной дюрации» условен, и вызывающий
 * обязан это показать (см. `noteExtrapolated`).
 */
export function interp(nodes, durDays) {
  if (!nodes.length) return { y: NaN, bracket: [] };
  const before = nodes.filter((n) => n.dur <= durDays);
  const after = nodes.filter((n) => n.dur > durDays);
  const a = before[before.length - 1], b = after[0];
  if (!a) return { y: after[0].y, bracket: [after[0]], extrapolated: 'слева' };
  if (!b) return { y: a.y, bracket: [a], extrapolated: 'справа' };
  const w = (durDays - a.dur) / (b.dur - a.dur);
  return { y: a.y + w * (b.y - a.y), bracket: [a, b] };
}

/**
 * Предупреждение о выходе за конец кривой ОФЗ — один раз на контекст, чтобы не залить вывод.
 *
 * Кривая ОФЗ покрывает не весь рынок: у длинных и у самых коротких выпусков дюрация лежит
 * за её крайними точками, и `interp` там возвращает крайнюю точку, а не интерполяцию.
 * Молча выданный спред читается как «спред на равной дюрации», хотя это не он.
 *
 * Использование: `const base = noteExtrapolated(interp(nodes, dur), 'купон 15,35%')`.
 */
const _extrapSeen = new Set();
export function noteExtrapolated(base, ctx) {
  if (!base?.extrapolated) return base;
  const key = `${ctx}|${base.extrapolated}`;
  if (!_extrapSeen.has(key)) {
    _extrapSeen.add(key);
    console.warn(`  ⚠ кривая ОФЗ не покрывает дюрацию (${ctx}): за ${base.extrapolated === 'справа' ? 'правым' : 'левым'} концом кривой взята крайняя точка ${base.y.toFixed(2)}% — это не интерполяция, спред к ОФЗ здесь условный`);
  }
  return base;
}

/** Спред к ОФЗ в базисных пунктах: YTM (%) минус доходность ОФЗ той же дюрации */
export function spreadBp(ytmPct, ofzNodes, durDays) {
  const base = interp(ofzNodes, durDays);
  return { baseY: base.y, bracket: base.bracket, bp: (ytmPct - base.y) * 100, extrapolated: base.extrapolated };
}

/**
 * Признак структурной ноты / ИОС по имени серии (§9.39, §9.66).
 *
 * `BONDTYPE` ловит не всё: у ИОС он обычный («Облигация с фиксированным (известным) купоном»),
 * `SECTYPE` тоже не помогает (8 и у ГазпромБ19, и у ИОС), коды СФП в бесплатном ISS нет.
 * Рабочий признак — имя серии. Проверено на списке bonds 2026-11-28:
 *   215 имён с «ИОС» (СберИОС…), 75 «ВТБ Б1-###», 8 «ВЭБ2Р-К###» — и ни у одного из них
 *   нет пометки в `BONDTYPE` (526 помеченных «Структурная облигация» — отдельный пласт).
 * Регулярные серии ВТБ вида «Б-1-001P-…» под шаблон не попадают: с «P» в списке нет ни одной,
 * все 75 — чистые «Б1-###».
 */
export function isStructuredName(name) {
  const s = String(name ?? '');
  return /ИОС/i.test(s) || /Б-?1-\d{3}$/i.test(s) || /-К\d{3}$/i.test(s) || /ОС\s*№\s*\d+$/i.test(s);
}

/**
 * Поток от даты расчёта с учётом ловушки ex-coupon (§9.79).
 *
 * `bondization` перечисляет ближайший купон как обычный будущий, но если реестр на него уже
 * закрыт, покупатель купон не получит — и биржа (`EFFECTIVEYIELD`) его в поток не включает.
 * Признак: `ACCRUEDINT = 0` при том, что до купона день-два (у АФБАНК1Р15 разница 106 б.п.).
 * Ровно ноль накопленного дохода бывает и сразу после выплаты, поэтому условие включает
 * проверку, что ближайший купон попадает в окно T+1…T+3.
 *
 * @returns {{flows: Array, dropped: object|null}} поток без исключённого купона и сам купон
 */
export function flowsFromDate(flows, d0, { accrued = null, exCouponDays = 3 } = {}) {
  const fut = flows.filter((f) => daysBetween(f.date, d0) > 0);
  if (accrued == null || Number(accrued) !== 0 || !fut.length) return { flows: fut, dropped: null };
  const gap = daysBetween(fut[0].date, d0);
  return gap >= 1 && gap <= exCouponDays ? { flows: fut.slice(1), dropped: fut[0] } : { flows: fut, dropped: null };
}

/**
 * Накопленный купонный доход на дату по графику купонов (доля периода от `start` купона).
 *
 * Зачем: `securities.ACCRUEDINT` в ISS — это НКД **на дату расчётов (T+1)**, а не на дату сделки.
 * У АФБАНК1Р15 (`RU000A10C6P6`) 27.11.2026 НКД = 5,97 ₽ при купоне 13,77 ₽ за 30 дней —
 * это ровно 13 дней от 17.11, то есть 30.11, следующий рабочий день. Поэтому и поток для сверки
 * с `EFFECTIVEYIELD` надо начинать с даты расчётов: на дате сделки та же модель даёт −11 б.п.,
 * на дате расчётов — 0,0 б.п. (проверено на `SU26238RMFS4`: 16,4654 против 16,4874 биржи на
 * дате сделки и ровно 16,4874 на 30.11).
 */
export function accruedAt(coupons, date) {
  const d = d2(date);
  for (const c of coupons) {
    if (c.value == null || !c.start) continue;
    const s = d2(c.start), e = d2(c.date);
    if (d >= s && d <= e) {
      const span = (e - s) / DAY;
      return span > 0 ? (c.value * ((d - s) / DAY)) / span : null;
    }
  }
  return null;
}

// ---------- купоны и амортизация выпуска из ISS ----------
/**
 * Полный график выпуска из ISS (bondization) — купоны и амортизации с пагинацией ОБОИХ блоков.
 *
 * Тонкости, проверенные живыми запросами (2026-09-27, см. §9.34–38 отчёта):
 *  - `start`/`limit` режут ОБА блока сразу: у ипотечных агентов амортизаций больше сотни, и
 *    чтение только первой страницы молча обрывает график (старая версия так и делала);
 *  - `facevalue` в обоих блоках — ТЕКУЩИЙ остаток номинала (одно и то же число во всех строках
 *    выпуска), `initialfacevalue` — номинал при размещении. Это НЕ «номинал до/после платежа»,
 *    как можно прочитать в описаниях колонок;
 *  - `valueprc`/`value` амортизации — проценты и рубли от ПЕРВОНАЧАЛЬНОГО номинала, а не от остатка;
 *  - `value` купона — рубли на облигацию за период; у будущих периодов бывает `null` не только
 *    у флоатеров, но и у амортизируемых с необъявленной ставкой (СЗКК 04, ДОМ.РФ и др.);
 *  - `data_source` = `amortization` — частичное погашение, `maturity` — погашение в конце срока.
 *
 * Цена в ISS — процент от ТЕКУЩЕГО остатка номинала, поэтому в рублях облигация стоит
 * `PRICE/100 × faceAt(дата)`. Это проверено сверкой IRR потока с EFFECTIVEYIELD биржи
 * (ГлДорога 3: 8,96% против 9,18%; Оренб35004: 11,85% против 11,20%).
 */
export async function issBondization(secid, { sleepMs = 120 } = {}) {
  const rawCoupons = [], rawAmort = [];
  for (let start = 0; ; start += 100) {
    const r = await iss(`/iss/securities/${secid}/bondization.json`, { limit: 100, start });
    if (r.status !== 200 || !r.json?.coupons) throw new Error(`${secid}: bondization недоступен (${r.error || r.status})`);
    const c = r.json.coupons, a = r.json.amortizations || { columns: [], data: [] };
    rawCoupons.push(...c.data);
    rawAmort.push(...a.data);
    if (c.data.length < 100 && a.data.length < 100) break; // страница короткая по обоим блокам — конец
    await sleep(sleepMs);
  }
  const mc = colIndex({ columns: ['isin', 'name', 'issuevalue', 'coupondate', 'recorddate', 'startdate', 'initialfacevalue', 'facevalue', 'faceunit', 'value', 'valueprc', 'value_rub', 'secid', 'primary_boardid'] });
  const ma = colIndex({ columns: ['isin', 'name', 'issuevalue', 'amortdate', 'facevalue', 'initialfacevalue', 'faceunit', 'valueprc', 'value', 'value_rub', 'data_source', 'secid', 'primary_boardid'] });

  const coupons = rawCoupons
    .map((r) => ({
      date: String(r[mc.coupondate] || '').slice(0, 10), start: String(r[mc.startdate] || '').slice(0, 10),
      record: r[mc.recorddate] ? String(r[mc.recorddate]).slice(0, 10) : null,
      value: r[mc.value], rate: r[mc.valueprc],
    }))
    .filter((c) => c.date)
    .sort((a, b) => d2(a.date) - d2(b.date));
  const amortizations = rawAmort
    .map((r) => ({
      date: String(r[ma.amortdate] || '').slice(0, 10), value: r[ma.value], prc: r[ma.valueprc],
      source: r[ma.data_source] || null,
    }))
    .filter((a) => a.date)
    .sort((a, b) => d2(a.date) - d2(b.date));

  const initialFace = rawCoupons.find((r) => r[mc.initialfacevalue] != null)?.[mc.initialfacevalue]
    ?? rawAmort.find((r) => r[ma.initialfacevalue] != null)?.[ma.initialfacevalue] ?? 1000;
  const currentFace = rawCoupons.find((r) => r[mc.facevalue] != null)?.[mc.facevalue]
    ?? rawAmort.find((r) => r[ma.facevalue] != null)?.[ma.facevalue] ?? initialFace;

  /** Остаток номинала ПОСЛЕ всех выплат с датой ≤ date (амортизация гасит номинал в рублях) */
  const faceAt = (date) => initialFace - amortizations.filter((a) => a.date <= date).reduce((s, a) => s + (Number(a.value) || 0), 0);
  /** Последний купон с объявленной суммой — опора для оценки необъявленных периодов */
  const lastKnownCoupon = () => [...coupons].reverse().find((c) => c.value != null) || null;
  /** Последняя известная ставка купона (%, годовых), если биржа её отдала */
  const lastRate = () => [...coupons].reverse().find((c) => c.value != null && c.rate != null)?.rate ?? null;
  const startOf = (row) => row?.start || coupons.filter((c) => c.date < row.date).at(-1)?.date || null;
  /**
   * Оценка купона ₽ для периода с необъявленной суммой: масштабируем последний ИЗВЕСТНЫЙ купон
   * на отношение остатков номинала и длин периодов. Работает и для флоатеров, у которых
   * `value` известен, а `valueprc` — нет (БалтЛизП10: ставки нет, суммы есть).
   */
  const estCoupon = (row) => {
    const ref = lastKnownCoupon();
    if (!ref || !row) return null;
    const rowStart = startOf(row), refStart = startOf(ref);
    if (!rowStart || !refStart) return null;
    const dRow = daysBetween(row.date, rowStart), dRef = daysBetween(ref.date, refStart);
    if (!(dRow > 0) || !(dRef > 0)) return null;
    const fRow = faceAt(addDays(rowStart, -1)), fRef = faceAt(addDays(refStart, -1));
    if (!(fRef > 0)) return null;
    return ref.value * (fRow / fRef) * (dRow / dRef);
  };
  /** Купон ₽ на дату выплаты (null, если периода нет или значение не объявлено) */
  const couponAt = (date) => coupons.find((c) => c.date === date) || null;

  const rowsMap = new Map();
  for (const c of coupons) rowsMap.set(c.date, { date: c.date, coupon: c.value, amort: 0 });
  for (const a of amortizations) {
    const f = rowsMap.get(a.date);
    if (f) f.amort += Number(a.value) || 0;
    else rowsMap.set(a.date, { date: a.date, coupon: 0, amort: Number(a.value) || 0 });
  }
  const rows = [...rowsMap.values()].sort((a, b) => d2(a.date) - d2(b.date));

  return {
    secid, initialFace, currentFace, coupons, amortizations, faceAt, couponAt, estCoupon, lastRate, lastKnownCoupon, startOf,
    rows,
    flows: rows.map((r) => ({ date: r.date, cf: (r.coupon || 0) + (r.amort || 0) })),
    raw: { coupons: rawCoupons.length, amort: rawAmort.length, nullCoupons: coupons.filter((c) => c.value == null).length },
  };
}

/** График выпуска в форме, привычной для доходности: {flows, raw} + полный разбор в .bondization */
export async function issSchedule(secid, opts = {}) {
  const bz = await issBondization(secid, opts);
  return { flows: bz.flows, raw: bz.raw, bondization: bz };
}

// ---------- кредитные рейтинги ----------
// ISS отдаёт рейтинги вне официального справочника: /iss/cci/rating/companies/ecbd_<EMITTER_ID>.json
// (тот же источник, что и блок «Кредитный рейтинг эмитента» на странице бумаги moex.com).
// Агентства: АКРА («AAA(RU)»), Эксперт РА («ruAAA»), встречается «Отозван» — рейтинг отозван.
const LETTERS = { AAA: 20, AA: 17, A: 14, BBB: 11, BB: 8, B: 5, CCC: 2, CC: 1, C: 0, D: 0 };

/** «ruAA-» / «AA-(RU)» / «AAA(RU)» → { code: 'AA-', score: 16, scale: 'ru' } */
export function parseRating(value) {
  const raw = String(value || '').trim();
  if (!raw || /отозван/i.test(raw)) return null;
  const code = raw
    .replace(/\(RU\)/gi, '')
    .replace(/\bru\b/gi, '')
    .replace(/ru(?=[A-D])/gi, '')
    .replace(/[|.\s]/g, '')
    .toUpperCase()
    .match(/^(AAA|AA|A|BBB|BB|B|CCC|CC|C|D)([+-])?/);
  if (!code) return null;
  const base = LETTERS[code[1]];
  if (base == null) return null;
  const mod = code[2] === '+' ? 1 : code[2] === '-' ? -1 : 0;
  return { code: code[1] + (code[2] || ''), score: base + mod, source: raw };
}

/**
 * Рейтинги эмитента из ISS. Возвращает { items, best } — все записи агентств и лучшую
 * (максимальную по международной шкале сопоставления) для раскраски.
 */
export async function emitterRatings(emitterId, { sleepMs = 120 } = {}) {
  const r = await iss(`/iss/cci/rating/companies/ecbd_${emitterId}.json`);
  if (r.status !== 200 || !r.json) return { items: [], best: null, error: r.error || `HTTP ${r.status}` };
  const b = r.json.cci_rating_companies;
  if (!b) return { items: [], best: null };
  const c = colIndex(b);
  const items = b.data.map((row) => {
    const parsed = parseRating(row[c.rating_level_name_short_ru]);
    return {
      agency: row[c.agency_name_short_ru],
      book: row[c.rating_book_id],
      value: row[c.rating_level_name_short_ru],
      date: String(row[c.rating_date] || '').slice(0, 10),
      code: parsed?.code ?? null,
      score: parsed?.score ?? null,
    };
  });
  const rated = items.filter((i) => i.score != null).sort((a, b) => b.score - a.score);
  const best = rated[0] || null;
  return { items, best };
}

/** Группа для раскраски — сам код рейтинга («AA-» и «AA» — разные группы) */
export const ratingGroup = (code) => code || 'н/д';

/** Порядок групп от сильного к слабому (для легенды и сортировки) */
export const RATING_ORDER = ['AAA', 'AA+', 'AA', 'AA-', 'A+', 'A', 'A-', 'BBB+', 'BBB', 'BBB-', 'BB+', 'BB', 'BB-', 'B+', 'B', 'B-', 'CCC', 'н/д'];

/** Цвет группы: от зелёного (AAA) к красному (CCC), серый — рейтинг не присвоен/не найден */
export function ratingColor(group) {
  const palette = { AAA: '#1a7f37', 'AA+': '#3f9c46', AA: '#6cb254', 'AA-': '#97c26a', 'A+': '#c3cf7a', A: '#ded08b', 'A-': '#e8c07d', 'BBB+': '#e5a866', BBB: '#e09055', 'BBB-': '#d97b4c', 'BB+': '#cd6244', BB: '#c04c3e', 'BB-': '#b03a3a', 'B+': '#a02b34', B: '#8f1f2e', 'B-': '#7d1628', CCC: '#6a0f22' };
  return palette[group] || '#9aa0a6';
}

/** Пауза-обёртка для массовых обходов ISS */
export const pause = (ms = 120) => sleep(ms);
