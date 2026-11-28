// Рабочие дни РФ — для расчёта реальных дат зачисления выплат.
//   import { prefetchCal, payDate, depositDate, cashDates, calSource } from './ru-cal.mjs'
//
// Зачем: НРД перечисляет деньги эмитента на счета брокеров на СЛЕДУЮЩИЙ рабочий
// день после даты выплаты (по условиям большинства выпусков платёж, попадающий на
// нерабочий день, сдвигается на первый рабочий после него). Поэтому в календаре
// выплат различаем: дату выплаты по эмитенту (график МОЕХ) и дату зачисления.
//
// Источник: сервис isdayoff.ru — точечный эндпоинт /YYYYMMDD (0 рабочий,
// 1 выходной/праздник) и месячный /api/getdata. Месячный быстрее, но на
// переносах 2027 (23.02.2027) расходится с точечным — поэтому в мерже месяца:
//   * праздники ТК РФ ст.112 — всегда нерабочие (переносы их не отменяют);
//   * суббота/воскресенье, помеченные рабочими в месячной строке — сверяем
//     точечно (перенесённые рабочие субботы, напр. 2025-11-01, 2027-02-20);
//   * нестатуторный будничный выходной — сверяем точечно (31.12, 09.01.2026...).
// Месяцы кэшируются в data/ru-cal-cache.json; текущий и будущие обновляем,
// если кэш старше 7 дней; прошлые не трогаем. Нет сети и нет кэша — фолбэк:
// выходные + праздники ст.112 (без правительственных переносов).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const CAL_CACHE_FILE = 'data/ru-cal-cache.json';   // {'YYYY-MM': {s:'0101...', at:epoch, src}}
const CAL_URL = 'https://isdayoff.ru/api/getdata?year=%Y&month=%M';
const DAY_URL = 'https://isdayoff.ru/%ISO%';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36';
// Праздничные нерабочие дни, ТК РФ ст.112 (MM-DD) — неизменны, переносы их не отменяют
const STATUTORY = ['01-01', '01-02', '01-03', '01-04', '01-05', '01-06', '01-07', '01-08',
                   '02-23', '03-08', '05-01', '05-09', '06-12', '11-04'];

const pad = n => String(n).padStart(2, '0');
const monthKey = iso => iso.slice(0, 7);
const monthDays = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const weekday = iso => new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10))).getUTCDay();
const isoOf = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

let cal = null;          // кэш в памяти {'YYYY-MM': {s, at, src}}
let calSource = 'fallback';

function loadCal() {
    if (cal) return cal;
    cal = existsSync(CAL_CACHE_FILE) ? JSON.parse(readFileSync(CAL_CACHE_FILE, 'utf8')) : {};
    return cal;
}
function saveCal() {
    try { writeFileSync(CAL_CACHE_FILE, JSON.stringify(cal)); } catch { /* чтение только */ }
}
// фолбэк без сети: выходные + праздники ст.112
function fallbackDay(iso) {
    const w = weekday(iso);
    return w === 0 || w === 6 || STATUTORY.includes(iso.slice(5)) ? '1' : '0';
}

async function dayApi(iso) {
    try {
        const r = await fetch(DAY_URL.replace('%ISO%', iso.replace(/-/g, '')), { headers: { 'User-Agent': UA } });
        if (!r.ok) return null;
        const t = (await r.text()).trim();
        return /^[01]$/.test(t) ? t : null;
    } catch { return null; }
}
async function fetchMonthRaw(y, m) {
    try {
        const r = await fetch(CAL_URL.replace('%Y', y).replace('%M', m), { headers: { 'User-Agent': UA } });
        if (!r.ok) return null;
        const t = (await r.text()).trim();
        if (!/^[01]+$/.test(t) || t.length !== monthDays(y, m)) return null;
        return t;
    } catch { return null; }
}
// месячная строка + сверка спорных дат с точечным эндпоинтом
async function loadMonth(y, m) {
    const raw = await fetchMonthRaw(y, m);
    if (!raw) return null;
    const chars = raw.split('');
    let checks = [];
    for (let d = 1; d <= monthDays(y, m); d++) {
        const iso = isoOf(y, m, d), w = weekday(iso);
        if (STATUTORY.includes(iso.slice(5))) chars[d - 1] = '1';                       // праздник не отменяется
        else if ((w === 0 || w === 6) && chars[d - 1] === '0') checks.push(d);           // рабочая суббота?
        else if (w > 0 && w < 6 && chars[d - 1] === '1') checks.push(d);                 // доп. выходной?
    }
    for (const d of checks) {                                                             // сверка точечно, не более ~6/мес
        const v = await dayApi(isoOf(y, m, d));
        if (v) chars[d - 1] = v;
    }
    return chars.join('');
}

// гарантия наличия месяца; прошлые — из кэша, текущий/будущие — обновление при >7 дней
async function ensureMonth(ym) {
    const c = loadCal();
    const hit = c[ym];
    const now = Date.now();
    const stale = !hit || (ym >= monthKey(new Date().toISOString().slice(0, 10)) && now - (hit.at || 0) > 7 * 864e5);
    if (stale) {
        const s = await loadMonth(+ym.slice(0, 4), +ym.slice(5, 7));
        if (s) { c[ym] = { s, at: now, src: 'live' }; saveCal(); }
        else if (!hit) c[ym] = null;                                                      // месяц без сети и без кэша
    }
    return c[ym]?.s || null;
}

// прогреть календарь на диапазон дат (перед расчётом календаря выплат)
export async function prefetchCal(fromIso, toIso, say) {
    const months = [];
    let cur = monthKey(fromIso);
    while (cur <= monthKey(toIso)) { months.push(cur); const [y, m] = cur.split('-').map(Number); cur = m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`; }
    let live = 0, cache = 0;
    for (const ym of months) {
        const had = !!loadCal()[ym];
        const s = await ensureMonth(ym);
        if (s) { had ? cache++ : live++; }
    }
    calSource = live ? 'live' : (cache ? 'cache' : 'fallback');
    if (say) say(`  календарь рабочих дней РФ: ${calSource === 'live' ? 'обновлён с isdayoff.ru' : calSource === 'cache' ? 'из кэша' : 'фолбэк (выходные + праздники ст.112 ТК РФ)'} (${months.length} мес.)`);
}
export const calSourceName = () => calSource;

// 0 — рабочий день, 1 — выходной/праздник
export function dayStatus(iso) {
    const s = loadCal()[monthKey(iso)]?.s;
    if (s && iso.slice(8, 10) <= String(s.length)) return s[+iso.slice(8, 10) - 1];
    return fallbackDay(iso);
}
export const isBusinessDay = iso => dayStatus(iso) === '0';
// первый рабочий день СТРОГО после указанной даты (для порязка НРД: выплата -> зачисление)
export function nextBusinessDay(iso) {
    let d = iso;
    for (let i = 0; i < 20; i++) {
        const [y, m, dd] = d.split('-').map(Number);
        const t = new Date(Date.UTC(y, m - 1, dd + 1));
        d = isoOf(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
        if (isBusinessDay(d)) return d;
    }
    return d;
}
// фактическая дата платежа: дата из графика, сдвинутая на первый рабочий день,
// если выпала на нерабочий (по условиям выпусков эмитент платит в первый рабочий после)
export const payDate = iso => (isBusinessDay(iso) ? iso : nextBusinessDay(iso));
// дата зачисления на счёт брокера: следующий рабочий день после фактической выплаты (порядок НРД)
export const depositDate = iso => nextBusinessDay(payDate(iso));
// оба дня сразу: pay — фактический платёж эмитента, dep — деньги на счёте у брокера
export function cashDates(iso) {
    const pay = payDate(iso), dep = nextBusinessDay(pay);
    return { pay, dep, shifted: pay !== iso };
}
