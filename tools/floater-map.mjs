// floater-map.mjs — карта рынка ФЛОАТЕРОВ: отдельный график, где флоатеры сравниваются
// между собой и с базовой ставкой, а НЕ с фикс-купонными выпусками.
//
// Зачем отдельный инструмент. У флоатера нет «доходности к погашению» как характеристики
// выпуска: YTM целиком определяется тем, какой будет базовая ставка. Поэтому:
//   • Z-спред НЕ помогает — он смещается ровно вместе с допущением о базе
//     (ПКТ 002P-03, ΣКС+3,20%, 4 года, цена 100%: база 11% → Z −18 б.п., база 14% → 332 б.п.,
//      база 17% → 691 б.п.); это та же сценарная величина, что и YTM, только в других единицах;
//   • уровне-независимая мера одна — СПРЕД К БАЗЕ (ставка объявленного купона минус база).
//     Именно она сопоставима между выпусками и не зависит от того, куда пойдёт ставка;
//   • вторая мера, которую видит инвестор, — ТЕКУЩАЯ ДОХОДНОСТЬ (годовой купон / цена)
//     минус ОФЗ аналогичного сРОКА. Она отвечает на другой вопрос и при инвертированной
//     кривой отличается от спреда к базе ровно на (ОФЗ − база).
//
// Ось X — СРОК до погашения, а не дюрация: у флоатера процентный риск обнуляется на каждой
// переустановке купона, поэтому DURATION ISS (и тем более дюрация Маколея) смысла не несёт,
// а на карте нужно видеть кредитный риск — он растёт со сроком.
//
// Ставка объявленного купона берётся из bondization (value / остаток номинала × 365/дней периода):
// COUPONPERCENT в списке бумаг заполнен лишь у четверти флоатеров, суммы купонов — у всех.
// База (COUPON_DETAILS) и спред к ней считаются «на конец периода»; у большинства бумаг
// период начинается после последнего изменения ставки, но для точности база берётся
// на дату начала текущего периода — с фолбэком на текущее значение.
//
// Запуск:
//   node tools/floater-map.mjs --spec data/terms/pkt-002p-03.json --html data/floater-map.html --open
//   node tools/floater-map.mjs --metric cur --base all --dur-lo 1 --dur-hi 5 --csv data/fl.csv
//   node tools/floater-map.mjs --metric base --base ks --top 40
//
// Ключи:
//   --metric base|cur|both  что на оси Y: base — спред к базовой ставке, п.п. (по умолчанию);
//                           cur — текущая доходность (купон/цена) минус ОФЗ того же срока, п.п.;
//                           both — два графика рядом
//   --base ks|ruonia|all    какую базу брать (по умолчанию ks — «Ключевая ставка»;
//                           ruonia и all не смешивать с ks: базы несопоставимы)
//   --spec ФАЙЛ             условия оцениваемого выпуска (data/terms/<выпуск>.json) — маркер на карте
//   --spread 3.2            спред к базе оцениваемого выпуска, п.п. (если нет --spec)
//   --label "ПКТ 002P-03"   подпись оцениваемого выпуска
//   --dur-lo 0.5 --dur-hi 6 окно СРОКА в годах (имя ключа историческое, ось — срок)
//   --min-valtoday 0        порог оборота за день, ₽
//   --top N                 ограничить число выпусков (сортировка по обороту); 0 — без ограничения
//   --rating-min A          нижняя граница группы рейтинга (например AA)
//   --no-bonds              не тянуть bondization (быстро, но спред к базе — по COUPONPERCENT,
//                           он заполнен у ~25% флоатеров → выборка будет куцей)
//   --keep-structured       не выбрасывать структурные ноты и ИОС
//   --ofz-curve pd|pk|all   кривая ОФЗ для метрики cur, --ofz-date ГГГГ-ММ-ДД
//   --html data/x.html --open   самодостаточный файл с графиком (echarts встроен)
//   --csv data/x.csv --json data/x.json
//
// Кэши: data/iss-floater-coupon-cache.json (ставка объявленного купона из bondization),
// data/iss-rating-cache.json (общий с market-map.mjs), data/ratings-manual.json (ручные рейтинги).

import { iss, sleep, colIndex } from './iss-lib.mjs';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import {
  todayMsk, daysBetween, addDays, ofzCurve, interp, noteExtrapolated, issBondization,
  emitterRatings, parseRating, ratingGroup, ratingColor, RATING_ORDER, MSK_OFFSET_MS,
} from './bondmath.mjs';
import { parseDescription, applyDescription } from './iss-desc.mjs';
const argv = process.argv.slice(2);
function arg(name, def) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
}
function flag(name) { return argv.includes('--' + name); }
const log = (...a) => console.log(...a);
const loadJson = (p) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {});
const saveJson = (p, v) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 1), 'utf8'); };

const METRIC = arg('metric', 'base');           // base | cur | both
const BASE_FILTER = arg('base', 'ks');          // ks | ruonia | all
const SPEC = arg('spec', null);
const SPREAD_OPT = arg('spread', null);
const LABEL = arg('label', null);
const DUR_LO = parseFloat(arg('dur-lo', '0.5'));
const DUR_HI = parseFloat(arg('dur-hi', '6'));
const MIN_VALTODAY = parseFloat(arg('min-valtoday', '0'));
const PRICE_LO = parseFloat(arg('price-lo', '50'));   // границы «разумной» цены для метрики текущей доходности
const PRICE_HI = parseFloat(arg('price-hi', '150'));
const TOP = parseInt(arg('top', '0'), 10);      // 0 = без ограничения
const RATING_MIN = arg('rating-min', null);
const NO_BONDS = flag('no-bonds');
const KEEP_STRUCTURED = flag('keep-structured');
const CURVE_KIND = arg('ofz-curve', 'pd');
const OFZ_DATE = arg('ofz-date', null);
const MANUAL_RATINGS = arg('manual', 'data/ratings-manual.json');
const COUPON_CACHE = arg('coupon-cache', 'data/iss-floater-coupon-cache.json');
const RATING_CACHE = arg('rating-cache', 'data/iss-rating-cache.json');
const META_CACHE = arg('emitter-cache', 'data/iss-emitter-cache.json');

// ---------- условия оцениваемого выпуска ----------
let issue = null;
if (SPEC) {
  const sp = JSON.parse(readFileSync(SPEC, 'utf8'));
  const per = String(sp.periods || '30x48');
  const n = parseInt(per.split('x')[1], 10);
  const step = parseInt(per.split('x')[0], 10) || 30;
  const years = n * step / 365;
  const rt = parseRating(sp.rating);
  issue = {
    name: sp.name || SPEC, spread: sp.floaterSpread ?? null, years,
    base: sp.floaterBase || null, start: sp.start || null, price: sp.price ?? 100,
    periods: per, label: LABEL || sp.name || SPEC, group: rt?.code || null,
  };
} else if (SPREAD_OPT != null) {
  const years = parseFloat(arg('dur', '4'));
  issue = { name: LABEL || 'оцениваемый выпуск', spread: parseFloat(SPREAD_OPT), years, base: arg('base-label', null), start: null, price: 100, periods: null, label: LABEL || 'оцениваемый выпуск' };
}

// ---------- рейтинги: тот же формат кэша, что у market-map.mjs (data/iss-rating-cache.json) ----------
const ratingCache = loadJson(RATING_CACHE);
const manual = loadJson(MANUAL_RATINGS); // { EMITTER_ID: {rating, agency, date, source} }
const RATING_TTL_DAYS = parseInt(arg('rating-ttl', '30'), 10);

/** Ручное дополнение по EMITTER_ID или по подстроке-регекспу названия выпуска */
function manualRating(b) {
  const pick = (v) => (v && v.rating ? v : null);
  const direct = pick(manual[String(b.emitterId)]);
  if (direct) return direct;
  for (const [k, v] of Object.entries(manual)) {
    if (k.startsWith('_')) continue;
    if (new RegExp(k, 'i').test(String(b.secname) + ' ' + String(b.name))) { const m = pick(v); if (m) return m; }
  }
  return null;
}

/** Освежить рейтинги всех эмитентов выборки (из кэша, если не просрочены) */
async function refreshRatings(ids) {
  const stale = [...new Set(ids)].filter((id) => {
    const c = ratingCache[String(id)];
    return !c || !c.fetched || (Date.now() - new Date(c.fetched).getTime()) / 864e5 > RATING_TTL_DAYS;
  });
  if (stale.length) log(`  рейтинги: ${[...new Set(ids)].length - stale.length} эмитентов из кэша, обновляю ${stale.length}…`);
  for (const id of stale) {
    const r = await emitterRatings(id);
    ratingCache[String(id)] = { fetched: new Date().toISOString().slice(0, 10), items: r.items, best: r.best, error: r.error || null };
    await sleep(120);
  }
  if (stale.length) saveJson(RATING_CACHE, ratingCache);
}

// ---------- кэш ставки объявленного купона ----------
const couponCache = existsSync(COUPON_CACHE) ? JSON.parse(readFileSync(COUPON_CACHE, 'utf8')) : { _схема: 'secid → {rate, fixDate, days, periodEnd, at} — ставка последнего объявленного купона из bondization' };

// ---------- данные ISS ----------
log(`Карта флоатеров. Метрика Y: ${METRIC}. База: ${BASE_FILTER}. Окно срока ${DUR_LO}–${DUR_HI} лет.`);
const today = todayMsk();

const curve = await ofzCurve({ kind: CURVE_KIND, date: OFZ_DATE || undefined });
log(`Кривая ОФЗ-${CURVE_KIND.toUpperCase()} на ${curve.moment}, точек ${curve.nodes.length}`);

const list = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.only': 'securities,marketdata', 'iss.meta': 'off' });
const sB = list.json.securities, mS = colIndex(sB);
const mB = list.json.marketdata, mM = colIndex(mB);
const mMap = new Map(mB.data.map((r) => [r[mM.SECID], r]));
log(`В списке рынка облигаций ${sB.data.length} бумаг`);

const candidates = [];
for (const r of sB.data) {
  if (String(r[mS.SECTYPE]) !== '8') continue;                       // корпораты
  const bt = String(r[mS.BONDTYPE] || '');
  if (!/плавающ/i.test(bt)) continue;                                 // только флоатеры
  if (!KEEP_STRUCTURED && (/структурн/i.test(bt) || /ИОС/i.test(String(r[mS.SHORTNAME] || '')))) continue;
  const base = String(r[mS.COUPON_DETAILS] || '');
  const isKs = base === 'Ключевая ставка';
  const isRuonia = /RUONIA/i.test(base);
  if (!isKs && !isRuonia) continue;                                   // база неизвестна — сравнивать не с чем
  if (BASE_FILTER === 'ks' && !isKs) continue;
  if (BASE_FILTER === 'ruonia' && !isRuonia) continue;
  const mat = String(r[mS.MATDATE] || '').slice(0, 10);
  if (!mat) continue;
  const matY = daysBetween(mat, today) / 365;
  if (matY < DUR_LO || matY > DUR_HI) continue;
  const m = mMap.get(r[mS.SECID]);
  const price = m?.[mM.LAST] ?? null;
  if (price == null || !(Number(price) > 0)) continue;
  const val = Number(m?.[mM.VALTODAY] || 0);
  if (val < MIN_VALTODAY) continue;
  candidates.push({
    secid: r[mS.SECID], name: r[mS.SHORTNAME], secname: r[mS.SECNAME], base, isKs,
    price: Number(price), face: Number(r[mS.FACEVALUE]) || 1000, mat, matY, val,
    per: r[mS.COUPONPERIOD], cp: r[mS.COUPONPERCENT], emitterId: r[mS.EMITTER_ID],
  });
}
log(`Флоатеров-корпоратов в окне (база ${BASE_FILTER}): ${candidates.length}`);

// ---------- эмитент: EMITTER_ID есть только в справочнике бумаги — берём общий кэш описаний ----------
// (data/iss-emitter-cache.json — тот же файл и та же схема {id, kval, qgroup, def, tdef, tn, bt},
//  что у market-map.mjs и bond-screener.mjs; поля только дополнять!)
const metaCache = loadJson(META_CACHE);
const needMeta = candidates.filter((b) => {
  const e = metaCache[b.secid];
  if (!e || typeof e !== 'object') return true;
  if (/^\d+$/.test(String(e))) { metaCache[b.secid] = { id: String(e) }; return false; } // старый строковый формат
  return !e.id;
});
if (needMeta.length) log(`  EMITTER_ID: ${candidates.length - needMeta.length} из ${candidates.length} из кэша, запрашиваю ${needMeta.length}…`);
for (const b of needMeta) {
  const r = await iss(`/iss/securities/${b.secid}.json`, { 'iss.only': 'description', 'iss.meta': 'off' });
  metaCache[b.secid] = applyDescription(metaCache[b.secid], parseDescription(r.json));
  await sleep(120);
}
if (needMeta.length) saveJson(META_CACHE, metaCache);
for (const b of candidates) b.emitterId = b.emitterId || metaCache[b.secid]?.id || null;

// ---------- ставка объявленного купона ----------
let needBonds = 0;
for (const b of candidates) if (!couponCache[b.secid]) needBonds++;
log(NO_BONDS ? 'Ставка купона: только COUPONPERCENT (--no-bonds)' : `Ставка купона: из bondization, запросов ${needBonds} (остальное из кэша)`);

/** Поставить в очередь на разбор, если нет в кэше */
async function enrich(b) {
  if (NO_BONDS) {
    return b.cp != null ? { rate: Number(b.cp), fixDate: null, days: b.per, periodEnd: null } : null;
  }
  if (couponCache[b.secid]) return couponCache[b.secid];
  let out = null;
  try {
    const bz = await issBondization(b.secid);
    const last = [...bz.coupons].reverse().find((c) => c.value != null && c.date <= today)
      || [...bz.coupons].reverse().find((c) => c.value != null);
    if (last) {
      const startDate = bz.startOf(last);
      const days = startDate ? daysBetween(last.date, startDate) : null;
      const faceBefore = startDate ? bz.faceAt(addDays(startDate, -1)) : null;
      if (days > 0 && faceBefore > 0) {
        out = {
          rate: (Number(last.value) / faceBefore) * 365 / days * 100,
          fixDate: addDays(startDate, -1), days, periodEnd: last.date,
        };
      }
    }
  } catch { /* bondization недоступен */ }
  couponCache[b.secid] = out;
  return out;
}

const rows = [];
const toProcess = (TOP > 0 ? [...candidates].sort((a, b) => b.val - a.val).slice(0, TOP) : candidates);
let fetchedBonds = 0;
let excludedPrice = 0;
for (const b of toProcess) {
  const info = await enrich(b);
  if (!info) continue;
  if (!NO_BONDS && !couponCache[b.secid]) fetchedBonds++; // enrich уже записал в кэш
  const pricePct = b.price / 100;
  // «Цена» вне 50–150% — это не цена: дефолт, техническая сделка или последняя сделка годовой давности
  // (РоялКапБ1 1,62% → «текущая доходность» 1399%, Агродом01 1,92% → 1119%). Метрику cur на таких не считаем.
  const priceOk = b.price >= PRICE_LO && b.price <= PRICE_HI;
  if (!priceOk) excludedPrice++;
  const curYield = priceOk ? info.rate / pricePct : null;
  const ofzY = interp(curve.nodes, b.matY * 365).y;
  rows.push({
    ...b, rate: info.rate, fixDate: info.fixDate, periodDays: info.days, periodEnd: info.periodEnd,
    curYield, ofzY, curSpread: curYield == null ? null : (curYield - ofzY) * 100, spreadBase: null, baseRate: null,
  });
}
log(`Разобрано выпусков: ${rows.length}${excludedPrice ? ` (у ${excludedPrice} цена вне ${PRICE_LO}–${PRICE_HI}% — метрика «тек.дох − ОФЗ» для них не считается)` : ''}`);

// ---------- база и спред к ней ----------
// База — ключевая ставка. История индекса KEYRATE на ISS короче месяца (см. §9.72), поэтому
// берём текущее значение; на дату фиксации подставляем его же, если фиксация вне окна истории.
const kr = await iss('/iss/engines/stock/markets/index/securities/KEYRATE.json', { 'iss.meta': 'off' });
const KS_NOW = Number(kr.json.marketdata.data[0][colIndex(kr.json.marketdata).CURRENTVALUE]);
const ru = await iss('/iss/engines/stock/markets/index/securities/RUSFAR.json', { 'iss.meta': 'off' });
const RUSFAR_NOW = Number(ru.json.marketdata.data[0][colIndex(ru.json.marketdata).CURRENTVALUE]);
log(`Ключевая ставка (KEYRATE) ${KS_NOW}% · RUSFAR ${RUSFAR_NOW}%`);

for (const r of rows) {
  const baseNow = r.isKs ? KS_NOW : RUSFAR_NOW;
  r.baseRate = baseNow;
  r.spreadBase = r.rate - baseNow;
}

// ---------- рейтинги ----------
await refreshRatings(rows.map((r) => r.emitterId).filter(Boolean));
for (const r of rows) {
  const c = r.emitterId ? ratingCache[String(r.emitterId)] : null;
  const items = (c?.items || []).filter((i) => i.score != null).sort((a, z) => z.score - a.score);
  const best = items[0] || null;
  r.ratings = items;
  r.rating = best?.code || null;
  const man = manualRating(r);
  r.ratingSource = items.length ? 'iss' : man ? 'manual' : null;
  if (!r.rating && man) {
    const parsed = parseRating(man.rating);
    r.rating = parsed?.code || man.rating || null;
    r.ratings = man.rating ? [{ agency: man.agency || 'вручную', value: man.rating, date: man.date || '', code: parsed?.code || null, score: parsed?.score ?? null, source: man.source || null }] : [];
  }
  r.group = ratingGroup(r.rating);
}
if (RATING_MIN) {
  const min = RATING_ORDER.indexOf(RATING_MIN);
  const before = rows.length;
  for (let i = rows.length - 1; i >= 0; i--) {
    const idx = RATING_ORDER.indexOf(rows[i].group);
    if (idx < 0 || idx < (min < 0 ? 0 : min)) rows.splice(i, 1);
  }
  log(`Фильтр --rating-min ${RATING_MIN}: ${before} → ${rows.length}`);
}

// ---------- вывод ----------
const noRating = rows.filter((r) => !r.rating);
const groups = [...new Set(rows.map((r) => r.group))].sort((a, b) => RATING_ORDER.indexOf(b) - RATING_ORDER.indexOf(a));

const fmt = (v, w = 7, d = 2) => (v == null ? '—'.padStart(w) : Number(v).toFixed(d).padStart(w));
rows.sort((a, b) => (a.spreadBase ?? 0) - (b.spreadBase ?? 0) || a.matY - b.matY);

function median(a) { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; }
function groupStats(key) {
  return groups.map((g) => {
    const arr = rows.filter((r) => r.group === g && r[key] != null);
    return { group: g, n: arr.length, median: median(arr.map((r) => r[key])), min: arr.length ? Math.min(...arr.map((r) => r[key])) : null, max: arr.length ? Math.max(...arr.map((r) => r[key])) : null };
  }).filter((g) => g.n > 0);
}

log(`\n=== Флоатеры: ${rows.length} выпусков с базой «${BASE_FILTER === 'ks' ? 'Ключевая ставка' : BASE_FILTER === 'ruonia' ? 'RUONIA' : 'все'}» в окне ${DUR_LO}–${DUR_HI} лет ===`);
if (METRIC !== 'cur') {
  log(`метрика: СПРЕД К БАЗЕ (ставка купона − ${BASE_FILTER === 'ruonia' ? 'RUONIA' : 'ключевая ставка'}), п.п.`);
  log('группа   вып.  медиана   мин…макс');
  for (const g of groupStats('spreadBase')) log(`  ${g.group.padEnd(6)} ${String(g.n).padStart(4)} ${fmt(g.median, 8)}   ${fmt(g.min, 6)}…${fmt(g.max, 6)}`);
} else {
  log('метрика: ТЕКУЩАЯ ДОХОДНОСТЬ − ОФЗ того же срока, б.п.');
  log('группа   вып.  медиана   мин…макс');
  for (const g of groupStats('curSpread')) log(`  ${g.group.padEnd(6)} ${String(g.n).padStart(4)} ${fmt(g.median, 8, 0)}   ${fmt(g.min, 6, 0)}…${fmt(g.max, 6, 0)}`);
}

log(`\nвыпуск            рейтинг  срок.г  цена   ставка%  спред_к_базе  тек.дох%  ОФЗ%   тек−ОФЗ(б.п.)  фикс        оборот,₽`);
for (const r of rows) {
  log(`  ${String(r.name).padEnd(15)} ${String(r.group).padEnd(7)} ${fmt(r.matY, 6)} ${fmt(r.price, 6)} ${fmt(r.rate, 8)} ${fmt(r.spreadBase, 11)} ${fmt(r.curYield, 9)} ${fmt(r.ofzY, 5)} ${fmt(r.curSpread, 12, 0)}  ${String(r.fixDate || '—').padEnd(10)} ${String(Math.round(r.val)).padStart(11)}`);
}
log(`\nбез рейтинга в ISS и в ручном файле: ${noRating.length}${noRating.length ? ' (' + noRating.slice(0, 8).map((r) => r.name).join(', ') + (noRating.length > 8 ? '…' : '') + ')' : ''}`);

if (rows.length) {
  const sb = rows.map((r) => r.spreadBase).filter(Number.isFinite);
  const cs = rows.map((r) => r.curSpread).filter(Number.isFinite);
  log(`\nсводно: спред к базе — медиана ${median(sb).toFixed(2)} п.п., ${Math.min(...sb).toFixed(2)}…${Math.max(...sb).toFixed(2)}`);
  log(`        тек.дох − ОФЗ — медиана ${Math.round(median(cs))} б.п., ${Math.round(Math.min(...cs))}…${Math.round(Math.max(...cs))} (выпусков ${cs.length})`);
  const ofzAvg = median(rows.map((r) => r.ofzY));
  log(`        ОФЗ по срокам выборки — медиана ${ofzAvg.toFixed(2)}% против базы ${KS_NOW}%: разница ${(ofzAvg - KS_NOW).toFixed(2)} п.п.`);
  log('        → из-за неё «тек.дох − ОФЗ» систематически НИЖЕ спреда к базе на эту величину;');
  log('          метрики отвечают на разные вопросы: спред к базе — премия эмитента, тек−ОФЗ — сравнение с безрисковой альтернативой.');
}

if (issue) {
  log(`\nОцениваемый выпуск: ${issue.label}`);
  if (issue.spread != null) {
    log(`  спред к базе ${issue.spread.toFixed(2)} п.п. при сроке ${issue.years.toFixed(2)} г.`);
    const ofzAt = noteExtrapolated(interp(curve.nodes, issue.years * 365), `оцениваемый выпуск ${issue.label}`).y;
    const couponNow = KS_NOW + issue.spread;
    log(`  при текущей КС ${KS_NOW}% купон = ${couponNow.toFixed(2)}% → текущая доходность ${(couponNow / (issue.price / 100)).toFixed(2)}%`);
    log(`  ОФЗ той же длины ${ofzAt.toFixed(2)}% → «тек.дох − ОФЗ» = ${Math.round((couponNow / (issue.price / 100) - ofzAt) * 100)} б.п.`);
    const peers = rows.filter((r) => Math.abs(r.matY - issue.years) <= 1 && r.curSpread != null);
    if (peers.length) {
      log(`  сопоставимых по сроку (±1 год): ${peers.length}, медиана спреда к базе ${median(peers.map((p) => p.spreadBase)).toFixed(2)} п.п., их тек−ОФЗ ${Math.round(median(peers.map((p) => p.curSpread)))} б.п.`);
      if (issue.group) {
        const same = peers.filter((p) => p.group === issue.group);
        log(same.length
          ? `  из них группы ${issue.group}: ${same.length}, медиана спреда к базе ${median(same.map((p) => p.spreadBase)).toFixed(2)} п.п.`
          : `  группы ${issue.group} в этом окне нет — сравнивать со всей выборкой`);
      }
    }
  } else log('  (в условиях выпуска нет floaterSpread — только позиция по сроку)');
}

// ---------- кэши ----------
if (!NO_BONDS) { writeFileSync(COUPON_CACHE, JSON.stringify(couponCache, null, 1), 'utf8'); }
writeFileSync(RATING_CACHE, JSON.stringify(ratingCache, null, 1), 'utf8');

// ---------- выгрузки ----------
function buildSeries(metricKey, metricLabel, unit) {
  const series = [];
  for (const g of groups) {
    const arr = rows.filter((r) => r.group === g && r[metricKey] != null);
    if (!arr.length) continue;
    series.push({
      name: `${g} (${arr.length})`, type: 'scatter', symbolSize: 13, z: 3,
      itemStyle: { color: ratingColor(g), borderColor: '#fff', borderWidth: 0.6, opacity: 0.92 },
      data: arr.map((r) => ({
        value: [+r.matY.toFixed(3), +Number(r[metricKey]).toFixed(3)],
        symbol: r.isKs ? 'circle' : 'triangle',
        meta: {
          secid: r.secid, name: r.name, issuer: r.secname, base: r.base, rating: r.group,
          ratings: r.ratings.map((x) => `${x.agency} ${x.value}${x.date ? ' (' + x.date + ')' : ''}`).join('<br>') || 'рейтинг в ISS не присвоен',
          ratingSource: r.ratingSource, mat: r.mat, years: r.matY, price: r.price,
          rate: r.rate, spreadBase: r.spreadBase, curYield: r.curYield, ofzY: r.ofzY, curSpread: r.curSpread,
          fixDate: r.fixDate, periodDays: r.periodDays, val: r.val,
        },
      })),
    });
  }
  return { series, metricLabel, unit };
}

const charts = [];
if (METRIC === 'base' || METRIC === 'both') charts.push({ key: 'spreadBase', title: 'Спред к базовой ставке', axis: 'Спред к базе, п.п.', unit: 'п.п.', digits: 2 });
if (METRIC === 'cur' || METRIC === 'both') charts.push({ key: 'curSpread', title: 'Текущая доходность минус ОФЗ того же срока', axis: 'Текущая доходность − ОФЗ, б.п.', unit: 'б.п.', digits: 0 });

const payload = {
  moment: curve.moment, metric: METRIC, baseFilter: BASE_FILTER, window: [DUR_LO, DUR_HI],
  ks: KS_NOW, rusfar: RUSFAR_NOW, ofzCurve: CURVE_KIND,
  charts: charts.map((c) => ({ ...buildSeries(c.key, c.title, c.unit), key: c.key, title: c.title, axis: c.axis, digits: c.digits })),
  groupStatsBase: groupStats('spreadBase'), groupStatsCur: groupStats('curSpread'),
  issue: issue && { ...issue, couponNow: issue.spread != null ? KS_NOW + issue.spread : null, ofzAt: interp(curve.nodes, issue.years * 365).y },
  rows: rows.map((r) => ({
    secid: r.secid, name: r.name, issuer: r.secname, base: r.base, rating: r.rating, group: r.group, ratingSource: r.ratingSource,
    mat: r.mat, years: +r.matY.toFixed(3), price: r.price, rate: +r.rate.toFixed(3),
    spreadBase: r.spreadBase == null ? null : +r.spreadBase.toFixed(3),
    curYield: r.curYield == null ? null : +r.curYield.toFixed(3), ofzY: +r.ofzY.toFixed(3), curSpread: r.curSpread == null ? null : Math.round(r.curSpread),
    fixDate: r.fixDate, periodDays: r.periodDays, valtoday: r.val,
  })),
  generated: new Date(Date.now() + MSK_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ') + ' МСК',
};

if (arg('csv')) {
  const head = 'SECID;выпуск;эмитент;база;рейтинг;группа;погашение;срок_лет;цена;ставка_купона;спред_к_базе_пп;тек_доходность;ОФЗ_того_же_срока;тек_минус_ОФЗ_бп;дата_фиксации;дней_периода;оборот_сегодня';
  const lines = payload.rows.map((r) => [r.secid, r.name, r.issuer, r.base, r.rating, r.group, r.mat, r.years, r.price, r.rate, r.spreadBase, r.curYield, r.ofzY, r.curSpread, r.fixDate, r.periodDays, r.valtoday].join(';'));
  mkdirSync(dirname(arg('csv')), { recursive: true });
  writeFileSync(arg('csv'), '\uFEFF' + [head, ...lines].join('\r\n'), 'utf8');
  log(`\nCSV: ${arg('csv')}`);
}
if (arg('json')) {
  mkdirSync(dirname(arg('json')), { recursive: true });
  writeFileSync(arg('json'), JSON.stringify(payload, null, 1), 'utf8');
  log(`JSON: ${arg('json')}`);
}

if (arg('html')) {
  const echartsPath = 'tools/vendor/echarts.min.js';
  const echartsSrc = existsSync(echartsPath) ? readFileSync(echartsPath, 'utf8') : null;
  const libTag = echartsSrc ? `<script>${echartsSrc}</script>` : '<script src="https://cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js"></script>';
  const baseName = BASE_FILTER === 'ks' ? 'ключевая ставка' : BASE_FILTER === 'ruonia' ? 'RUONIA' : 'все базы';
  // Таблица сбоку — только выпуски, сопоставимые с оцениваемым по сроку (±1 год): полная выборка
  // в 250+ строк в aside нечитаема, а её место — CSV и подсказки на графике.
  const near = issue ? payload.rows.filter((r) => Math.abs(r.years - issue.years) <= 1).sort((a, b) => a.years - b.years) : [];
  const rowsHtml = near.map((r) => `<tr><td>${r.name}</td><td>${r.group}</td><td>${r.years.toFixed(2)}</td><td>${r.rate.toFixed(2)}</td><td>${r.spreadBase == null ? '—' : r.spreadBase.toFixed(2)}</td><td>${r.curSpread == null ? '—' : r.curSpread}</td></tr>`).join('');
  const statHtml = (st, digits) => st.map((g) => `<tr><td><span class="dot" style="background:${ratingColor(g.group)}"></span>${g.group}</td><td>${g.n}</td><td>${g.median == null ? '—' : g.median.toFixed(digits)}</td><td>${g.min == null ? '—' : g.min.toFixed(digits)}…${g.max == null ? '—' : g.max.toFixed(digits)}</td></tr>`).join('');

  const html = `<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8">
<title>Карта флоатеров: срок — спред к базе (${baseName})</title>
${libTag}
<style>
 body{font-family:'Segoe UI',Arial,sans-serif;margin:0;background:#fafafa;color:#222}
 header{padding:10px 18px;background:#fff;border-bottom:1px solid #ddd}
 h1{font-size:17px;margin:0 0 4px}.meta{font-size:12px;color:#666;line-height:1.6}
 .panes{display:flex;gap:18px;align-items:flex-start;padding:8px 18px 0}
 .charts{flex:1 1 auto;display:flex;flex-direction:column;gap:10px;min-width:520px}
 .ch{width:100%;height:${charts.length > 1 ? '46vh' : '82vh'};min-height:320px}
 aside{flex:0 0 auto;font-size:12px}
 table{border-collapse:collapse;margin-bottom:12px;background:#fff}
 th,td{border:1px solid #e3e3e3;padding:3px 7px;text-align:right}
 th{background:#f2f2f2;font-weight:600}
 td:first-child,th:first-child{text-align:left}
 .dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:5px}
 .note{max-width:430px;color:#666;font-size:11.5px;line-height:1.55}
 .warn{max-width:430px;background:#fff6e5;border:1px solid #f0d9a8;padding:7px 9px;border-radius:4px;color:#6a5320;font-size:11.5px;line-height:1.5;margin-bottom:12px}
</style></head><body>
<header><h1>Карта флоатеров: срок — спред к базовой ставке</h1>
<div class="meta">Только флоатеры (фикс-купонные выпуски не показаны — у них другая природа доходности) · база: <b>${baseName}</b> · база сейчас ${KS_NOW.toFixed(2)}% (ключевая ставка${BASE_FILTER !== 'ks' ? `, RUSFAR ${RUSFAR_NOW.toFixed(2)}%` : ''}) · ось X — <b>срок до погашения</b>, а не дюрация: у флоатера процентный риск обнуляется на каждой переустановке купона · цвет — группа рейтинга, форма: <b>круг</b> — база «Ключевая ставка», <b>треугольник</b> — RUONIA · ОФЗ-${CURVE_KIND.toUpperCase()} на ${payload.moment} · сгенерировано ${payload.generated}</div>
</header>
<div class="panes">
 <div class="charts">${charts.map((c) => `<div class="ch" id="ch-${c.key}"></div>`).join('')}</div>
 <aside>
  <table><thead><tr><th>группа</th><th>вып.</th><th>медиана</th><th>мин…макс</th></tr></thead><tbody>${statHtml(payload.groupStatsBase, 2)}</tbody></table>
  ${near.length ? `<table><thead><tr><th>±1 год от нашего</th><th>гр.</th><th>срок</th><th>купон</th><th>к базе</th><th>тек−ОФЗ</th></tr></thead><tbody>${rowsHtml}</tbody></table>` : ''}
  <div class="warn"><b>Почему не YTM и не Z-спред.</b> У флоатера YTM целиком зависит от будущей ставки, поэтому «доходность» — не свойство выпуска. Z-спред не спасает: при допущении «купон держится» он смещается вместе с допущением (11% → −18 б.п., 14% → 332 б.п., 17% → 691 б.п. для ΣКС+3,20% на 4 года). Уровне-независимая мера — спред к базе.</div>
  <div class="note">Две метрики отвечают на разные вопросы. <b>Спред к базе</b> (ставка объявленного купона минус база) — премия эмитента сверх безрисковой ставки; сравнима между выпусками. <b>Текущая доходность минус ОФЗ того же срока</b> — сравнение с безрисковой альтернативой; при кривой выше базы она систематически ниже спреда к базе ровно на (ОФЗ − база). Ставка купона берётся из bondization, потому что <code>COUPONPERCENT</code> заполнен лишь у четверти флоатеров. Медианы — по выпускам в текущем окне срока.</div>
 </aside>
</div>
<script>
const D=${JSON.stringify({ ...payload, charts: undefined })};
const CH=${JSON.stringify(charts.map((c) => ({ key: c.key, series: buildSeries(c.key, c.title, c.unit).series, axis: c.axis, title: c.title, digits: c.digits })))};
function tip(p){
 const m=p.data&&p.data.meta; if(!m) return p.seriesName;
 if(m.our) return '<b>'+D.issue.label+'</b> (оцениваемый выпуск)<br>спред к базе <b>'+D.issue.spread.toFixed(2)+' п.п.</b><br>срок '+D.issue.years.toFixed(2)+' г.<br>при КС '+D.ks.toFixed(2)+'% купон '+D.issue.couponNow.toFixed(2)+'%<br>ОФЗ той же длины '+D.issue.ofzAt.toFixed(2)+'%';
 return '<b>'+m.name+'</b> ('+m.base+')<br>'+m.issuer+'<br>ISIN '+m.secid+'<br>рейтинг: '+m.ratings+(m.ratingSource==='manual'?' <i>(вручную)</i>':'')+
  '<br>срок '+m.years.toFixed(2)+' г., погашение '+m.mat+
  '<br>цена '+m.price.toFixed(2)+'% · ставка купона <b>'+m.rate.toFixed(2)+'%</b>'+(m.periodDays?', период '+m.periodDays+' дн.':'')+
  '<br>спред к базе: <b>'+m.spreadBase.toFixed(2)+' п.п.</b>'+
  (m.curSpread==null ? '<br><i>цена вне разумных границ — текущая доходность не считается</i>'
    : '<br>текущая доходность '+m.curYield.toFixed(2)+'% · ОФЗ '+m.ofzY.toFixed(2)+'% → <b>'+m.curSpread+' б.п.</b>')+
  (m.fixDate?'<br>ставка зафиксирована '+m.fixDate:'')+
  '<br>оборот сегодня '+(m.val?Math.round(m.val).toLocaleString('ru-RU')+' \\u20BD':'—');
}
for (const c of CH){
 const el=document.getElementById('ch-'+c.key); const ch=echarts.init(el);
 const all=[].concat(...c.series.map(s=>s.data.map(d=>d.value[1])));
 const series=c.series.slice();
 if (D.issue && D.issue.spread!=null){
  const yv = c.key==='spreadBase' ? D.issue.spread : (D.issue.couponNow - D.issue.ofzAt)*100;
  series.push({name:'Оцениваемый выпуск',type:'scatter',z:6,symbol:'diamond',symbolSize:20,
   itemStyle:{color:'#c22037',borderColor:'#fff',borderWidth:1.5},
   label:{show:true,position:'right',formatter:D.issue.label+' — '+ (c.key==='spreadBase'?D.issue.spread.toFixed(2)+' п.п.':Math.round(yv)+' б.п.'),color:'#c22037',fontWeight:'bold',fontSize:11},
   data:[{value:[+D.issue.years.toFixed(3),+Number(yv).toFixed(3)],meta:{our:true}}]});
  all.push(yv);
 }
 const lo=Math.min(...all), hi=Math.max(...all);
 ch.setOption({
  backgroundColor:'#fafafa',
  title:{text:c.title,left:'center',top:2,textStyle:{fontSize:13,fontWeight:600}},
  grid:{left:75,right:150,top:38,bottom:60},
  tooltip:{trigger:'item',formatter:tip,backgroundColor:'rgba(255,255,255,.97)',borderColor:'#ccc',textStyle:{fontSize:12,color:'#222'},extraCssText:'max-width:350px;white-space:normal'},
  legend:{top:22,type:'scroll',itemGap:10,textStyle:{fontSize:11}},
  xAxis:{type:'value',name:'Срок до погашения, лет',nameLocation:'middle',nameGap:30,min:D.window[0],max:D.window[1],splitLine:{lineStyle:{color:'#eee'}}},
  yAxis:{type:'value',name:c.axis,nameLocation:'middle',nameGap:52,scale:true,min:Math.floor(lo),max:Math.ceil(hi),splitLine:{lineStyle:{color:'#eee'}}},
  dataZoom:[{type:'inside',xAxisIndex:0},{type:'inside',yAxisIndex:0},{type:'slider',xAxisIndex:0,bottom:8,height:16}],
  series
 });
 window.addEventListener('resize',()=>ch.resize());
}
</script></body></html>`;
  mkdirSync(dirname(arg('html')), { recursive: true });
  writeFileSync(arg('html'), html, 'utf8');
  log(`HTML: ${arg('html')}${echartsSrc ? ' (echarts встроен)' : ' (echarts с CDN)'}`);
  if (flag('open')) {
    try { spawn('cmd.exe', ['/c', 'start', '', resolve(arg('html'))], { stdio: 'inherit', detached: true }).unref(); log('Открыто в браузере'); }
    catch { log(`Откройте вручную: ${resolve(arg('html'))}`); }
  }
}
