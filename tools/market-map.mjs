// market-map.mjs — карта рынка облигаций: X — дюрация, Y — доходность к погашению.
//
// Задача: увидеть, где оцениваемый выпуск (например, размещаемый субъект РФ) стоит
// относительно уже торгуемых аналогов — и относительно ОФЗ. Точки — выпуски сопоставимого
// класса (по умолчанию субъекты РФ и муниципалы), цвет — группа кредитного рейтинга,
// форма — регион (круг) или муниципалитет (треугольник). Оцениваемый выпуск рисуется
// сеткой купонов при цене 100% («что даёт какой купон») и маркером «рынок: медиана
// сопоставимых», то есть где бумага встала бы по текущим спредам.
//
// Запуск:
//   node tools/market-map.mjs --spec data/terms/hmao-34003.json --html data/market-map.html --open
//   node tools/market-map.mjs --class muni --dur-lo 0.3 --dur-hi 5 --html data/muni.html
//   node tools/market-map.mjs --secids RU000A10F7J4 --html data/map.html     (подсветить выпуски)
//
// Ключи:
//   --spec ФАЙЛ            условия оцениваемого выпуска (data/terms/<выпуск>.json), рисуется сетка купонов
//   --periods/--amort/--start/--price/--coupon-from/--coupon-step/--coupon-count
//                          то же без файла (см. newbond-ytm.mjs)
//   --class corp|all|subfed|muni   что брать в аналоги: corp — корпораты (SECTYPE=8, все доски рынка
//                          облигаций), all/subfed/muni — субъекты РФ и муниципалитеты (SECTYPE=4, TQCB)
//   --group pko            взять сопоставимых из группы эмитентов (data/issuer-groups.json) —
//                          например «pko» = все профессиональные коллекторские организации;
//                          в этом режиме --class игнорируется, все доски рынка облигаций
//   --issuer-groups ФАЙЛ   свой файл групп (по умолчанию data/issuer-groups.json)
//   --keep-structured      НЕ выбрасывать структурные ноты и ИОС (по умолчанию выброшены: их «доходность»
//                          считается от базового актива и утягивает медиану рынка, как в bond-screener.mjs)
//   --keep-defaults        НЕ выбрасывать эмитентов с дефолтом (HASDEFAULT=1)
//   --dur-lo 0.2 --dur-hi 7  окно дюрации в годах
//   --min-valtoday 0       порог оборота за день, ₽ (отсечь неликвид; 0 — не фильтровать)
//   --floaters include|exclude|only   флоатеры (по умолчанию include — они видны на карте
//                          отдельной формой; медиана «рынка» считается только по фикс-купонам)
//   --peer-band 0.25       полоса вокруг дюрации оцениваемого выпуска для медианы (доля от дюрации)
//   --chart-coupons 4|all  сколько точек сетки купонов рисовать на карте (по умолчанию 4 — иначе
//                          ромбы сливаются; полная сетка всегда есть в консоли, CSV и таблице сбоку)
//   --issuer-id 4257       EMITTER_ID оцениваемого эмитента: рейтинг берётся из ISS, и рынок
//                          сравнивается с выпусками ТОГО ЖЕ рейтинга (иначе — со всеми)
//   --rating "AAA(RU)"     то же, но рейтинг задан вручную (код АКРА или Эксперт РА)
//   --secids SECID,...     подсветить конкретные выпуски (несколько через запятую)
//   --issuer ИНН|подстрока подсветить все торгуемые выпуски эмитента
//   --manual data/ratings-manual.json  ручные рейтинги для эмитентов, которых нет в ISS
//   --ofz-curve pd|pk|all  кривая-бенчмарк (по умолчанию ОФЗ-ПД), --ofz-date ГГГГ-ММ-ДД
//   --ofz-ticks            вывести таблицу точек кривой ОФЗ в консоль
//   --html data/x.html     самодостаточный файл с графиком (echarts встроен), --open — открыть
//   --csv data/x.csv       выгрузка точек карты, --json data/x.json — машинный результат
//
// Кредитные рейтинги: ISS отдаёт их вне официального справочника —
// /iss/cci/rating/companies/ecbd_<EMITTER_ID>.json (АКРА, Эксперт РА; см. §7.7 отчёта).
// Части эмитентов в этой базе нет вовсе (проверено: Ростовская обл., Ставропольский край,
// Амурская обл., ДФЮгр) — для них рейтинг можно вписать руками в data/ratings-manual.json.
// Кэши: data/iss-emitter-cache.json — описания выпусков, ОБЩИЙ с bond-screener.mjs (схема там же);
// data/iss-rating-cache.json — рейтинги эмитентов.

import { iss, sleep, colIndex } from './iss-lib.mjs';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import {
  todayMsk, d2, parsePeriods, parseAmort, buildSchedule, scheduleFlows, irr, duration,
  ofzCurve, interp, noteExtrapolated, isStructuredName,
  emitterRatings, parseRating, ratingGroup, ratingColor, RATING_ORDER, MSK_OFFSET_MS,
} from './bondmath.mjs';
import { DESC_CACHE, parseDescription, applyDescription } from './iss-desc.mjs';

// ---------- аргументы ----------
const argv = process.argv.slice(2);
function arg(name, def) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
}
function flag(name) { return argv.includes('--' + name); }
const log = (...a) => console.log(...a);

const CLASS = arg('class', 'all');
const GROUP_NAME = arg('group', null); // ключ в data/issuer-groups.json
const GROUP_FILE = arg('issuer-groups', 'data/issuer-groups.json');
const DUR_LO = parseFloat(arg('dur-lo', '0.15'));
const DUR_HI = parseFloat(arg('dur-hi', '7'));
const MIN_VALTODAY = parseFloat(arg('min-valtoday', '0'));
// §9.63: EFFECTIVEYIELD в marketdata_yields есть и у бумаги без сделок — расчёт по несвежей цене.
// На карте такие точки видны, но в медианы-ориентиры не идут (--min-trades 0 вернёт их в ориентир).
const MIN_TRADES = parseInt(arg('min-trades', '1'), 10);
const FLOATERS = arg('floaters', 'include'); // include | exclude | only
const PEER_BAND = parseFloat(arg('peer-band', '0.25'));
const CHART_COUPONS = arg('chart-coupons', '4') === 'all' ? Infinity : parseInt(arg('chart-coupons', '4'), 10);
const KEEP_STRUCTURED = flag('keep-structured'); // по умолчанию структурные ноты и ИОС выброшены
const KEEP_DEFAULTS = flag('keep-defaults');     // по умолчанию эмитенты с дефолтом выброшены
const CURVE_KIND = arg('ofz-curve', 'pd');
const OFZ_DATE = arg('ofz-date', null);
const HIGHLIGHT = arg('secids', '').split(',').map((s) => s.trim()).filter(Boolean);
const ISSUER_FILTER = arg('issuer', null);
const RATING_TTL_DAYS = parseInt(arg('rating-ttl', '3'), 10);
const SLEEP = parseInt(arg('sleep', '120'), 10);
const META_CACHE = DESC_CACHE; // ОБЩИЙ с bond-screener.mjs и floater-map.mjs, схема — в iss-desc.mjs
const RATING_CACHE = 'data/iss-rating-cache.json';
const MANUAL_RATINGS = arg('manual', 'data/ratings-manual.json');

const loadJson = (p, def = {}) => { try { return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : def; } catch { return def; } };
const saveJson = (p, o) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(o)); };

// ---------- 1. торгуемые выпуски сопоставимого класса ----------
// Режим группы: все доски рынка облигаций, отбор по списку эмитентов группы.
// Обычный режим: доска TQCB, отбор по SECTYPE=4 (субъекты РФ и муниципалитеты).
const groupDef = GROUP_NAME ? (loadJson(GROUP_FILE)[GROUP_NAME] || null) : null;
if (GROUP_NAME && !groupDef) throw new Error(`в ${GROUP_FILE} нет группы «${GROUP_NAME}»`);
if (groupDef) log(`Карта рынка: группа «${groupDef.название || GROUP_NAME}» (${groupDef.emitters?.length || 0} эмитентов), дюрация ${DUR_LO}–${DUR_HI} г., кривая ОФЗ-${CURVE_KIND.toUpperCase()}${OFZ_DATE ? ' на ' + OFZ_DATE : ''}`);
else log(`Карта рынка: класс «${CLASS}», дюрация ${DUR_LO}–${DUR_HI} г., кривая ОФЗ-${CURVE_KIND.toUpperCase()}${OFZ_DATE ? ' на ' + OFZ_DATE : ''}`);

const listUrl = groupDef || CLASS === 'corp'
  ? '/iss/engines/stock/markets/bonds/securities.json' // корпораты сидят на разных досках — берём весь рынок
  : '/iss/engines/stock/markets/bonds/boards/TQCB/securities.json';
const list = await iss(listUrl, { 'iss.only': 'securities,marketdata,marketdata_yields' });
if (!list.json?.securities) throw new Error('ISS не отдал список бумаг: ' + (list.error || list.status));
const sB = list.json.securities, mS = colIndex(sB);
const mdB = list.json.marketdata, mM = colIndex(mdB);
const yB = list.json.marketdata_yields, mY = colIndex(yB);
const mdMap = new Map(mdB.data.map((r) => [r[mM.SECID], r]));
const yMap = new Map(yB.data.map((r) => [r[mY.SECID], r]));

// карта «SECID → EMITTER_ID» для группы: бумаги берём из карточки эмитента (по запросу на эмитента)
const groupSecids = new Map(); // SECID -> EMITTER_ID
if (groupDef) {
  for (const id of groupDef.emitters || []) {
    const s = await iss(`/iss/emitters/${id}/securities.json`, { 'iss.meta': 'off' });
    const blk = s.json?.securities;
    if (!blk) { log(`  ⚠ эмитент ${id}: карточка бумаг не отдалась`); continue; }
    const c = colIndex(blk);
    for (const row of blk.data) groupSecids.set(row[c.SECID], String(id));
    await sleep(SLEEP);
  }
  if (!groupSecids.size) throw new Error('у эмитентов группы не нашлось ни одной бумаги');
}

const raw = [];
let floatersSeen = 0;
for (const r of sB.data) {
  const secid = r[mS.SECID];
  const groupEmitter = groupDef ? groupSecids.get(secid) : null;
  if (groupDef && !groupEmitter) continue; // не из группы
  // SECTYPE: 8 — корпораты, 4 — субъекты РФ и муниципалитеты (3 — ОФЗ/гос, 6 — иностранные, C — 3 бумаги)
  if (!groupDef && r[mS.SECTYPE] !== (CLASS === 'corp' ? '8' : '4')) continue;
  if (r[mS.FACEUNIT] !== 'SUR') continue;
  const yy = yMap.get(secid);
  if (!yy) continue; // нет расчёта доходности биржи
  const ytm = yy[mY.EFFECTIVEYIELD], durDays = yy[mY.DURATION];
  if (!(ytm > 1) || !(ytm < 60) || !(durDays > 0)) continue;
  const years = durDays / 365;
  if (years < DUR_LO || years > DUR_HI) continue;
  const isFloater = /плавающ|флоат/i.test(String(r[mS.BONDTYPE] || ''));
  if (isFloater) floatersSeen++;
  if (FLOATERS === 'exclude' && isFloater) continue;
  if (FLOATERS === 'only' && !isFloater) continue;
  const md = mdMap.get(secid);
  const valtoday = md ? Number(md[mM.VALTODAY] || 0) : 0;
  const trades = md ? Number(md[mM.NUMTRADES] || 0) : 0;
  if (MIN_VALTODAY && valtoday < MIN_VALTODAY) continue;
  raw.push({
    secid, name: r[mS.SHORTNAME], secname: r[mS.SECNAME], isin: r[mS.ISIN],
    ytm, durDays, years, matdate: r[mS.MATDATE], couponPct: r[mS.COUPONPERCENT],
    couponPeriod: r[mS.COUPONPERIOD], valtoday, trades, price: md ? md[mM.LAST] : null, floater: isFloater,
    emitter: groupEmitter || undefined,
  });
}
log(`  выпусков в окне: ${raw.length} (флоатеров среди них ${raw.filter((b) => b.floater).length}; режим «${FLOATERS}»)${floatersSeen !== raw.filter((b) => b.floater).length ? `, всего флоатеров в окне ${floatersSeen}` : ''}`);
const offWindow = groupDef ? groupSecids.size - raw.length : 0;
if (offWindow > 0) {
  log(`  не в окне/без расчёта доходности: ${offWindow}`);
  const inRaw = new Set(raw.map((b) => b.secid));
  const sMap = new Map(sB.data.map((r) => [r[mS.SECID], r]));
  for (const secid of groupSecids.keys()) {
    if (inRaw.has(secid)) continue;
    const r = sMap.get(secid);
    const yy = yMap.get(secid);
    const nm = r ? `${r[mS.SHORTNAME]} (${r[mS.NAME] || ''})` : secid;
    let why = 'нет бумаги на рынке/другая валюта';
    if (yy) {
      const y = yy[mY.EFFECTIVEYIELD], d = yy[mY.DURATION];
      if (!(y > 1)) why = `доходность биржи ${y == null ? '—' : Number(y).toFixed(2)}% (неликвид/нет расчёта)`;
      else if (d / 365 > DUR_HI) why = `дюрация ${(d / 365).toFixed(2)} г. вне окна`;
      else if (d / 365 < DUR_LO) why = `дюрация ${(d / 365).toFixed(2)} г. вне окна`;
      else why = 'не прошёл фильтр';
    }
    log(`    ${secid} ${nm} — ${why}`);
  }
}

// ---------- 2. эмитент и тип выпуска (общий кэш описаний, схема — как в bond-screener.mjs) ----------
const metaCache = loadJson(META_CACHE);
// в режиме группы эмитент уже известен, описание выпуска не нужно
const needMeta = groupDef ? [] : raw.filter((b) => {
  const e = metaCache[b.secid];
  if (!e || typeof e !== 'object') return true;
  if (/^\d+$/.test(String(e))) { metaCache[b.secid] = { id: String(e) }; return true; } // старый строковый формат
  return !e.id || e.tn === undefined || e.bt === undefined; // tn (TYPENAME) и bt (BOND_TYPE) нужны для класса и отсева структурных нот
});
if (needMeta.length) log(`  запрашиваю описание ${needMeta.length} выпусков (эмитент, тип) — дальше возьмётся из кэша…`);
for (const b of needMeta) {
  const r = await iss(`/iss/securities/${b.secid}.json`, { 'iss.only': 'description', 'iss.meta': 'off' });
  metaCache[b.secid] = applyDescription(metaCache[b.secid], parseDescription(r.json));
  await sleep(SLEEP);
}
if (needMeta.length) saveJson(META_CACHE, metaCache);

const classOf = (typename) => (/муниципал/i.test(String(typename)) ? 'muni' : /регион|субфедерал/i.test(String(typename)) ? 'subfed' : 'other');
for (const b of raw) {
  const m = metaCache[b.secid] || {};
  b.emitter = b.emitter || m.id; // в режиме группы эмитент известен заранее
  b.typename = m.tn;
  b.class = groupDef ? GROUP_NAME : CLASS === 'corp' ? 'corp' : classOf(m.tn);
}
const bondsRaw = raw.filter((b) => CLASS === 'all' || groupDef || b.class === CLASS);
const skipped = raw.length - bondsRaw.length;
if (CLASS !== 'all' && !groupDef) log(`  после фильтра класса: ${bondsRaw.length}${skipped ? ` (отсеяно ${skipped})` : ''}`);
// Структурные ноты и ИОС дают «доходность» от базового актива (в корпоратах это сотни бумаг СберИОС
// со спредами до −1300 б.п.) и утягивают медиану рынка — по умолчанию отсекаем, как в bond-screener.mjs.
// Явно запрошенные бумаги (--secids/--issuer) не выбрасываем никогда: их ищет пользователь.
const wantOf = (b) => HIGHLIGHT.includes(b.secid) || (ISSUER_FILTER && new RegExp(ISSUER_FILTER, 'i').test(String(b.secname) + ' ' + String(b.name)));
const isStructuredOf = (b) => /структурн/i.test(String(metaCache[b.secid]?.bt || ''));
// Признак ИОС общий с bond-screener.mjs (§9.39: BONDTYPE их не помечает — только имя серии:
// «ИОС», «ВТБ Б1-###», «ВЭБ2Р-К###»); плюс тип бумаги из description, если он это называет.
const isIosOf = (b) => isStructuredName(b.name) || /ОС\s*№\s*\d+$/i.test(String(metaCache[b.secid]?.tn || ''));
const isDefaultOf = (b) => String(metaCache[b.secid]?.def ?? '') === '1';
const junkOf = (b) => (KEEP_STRUCTURED ? false : isStructuredOf(b) || isIosOf(b)) || (KEEP_DEFAULTS ? false : isDefaultOf(b));
const bonds = bondsRaw.filter((b) => !junkOf(b) || wantOf(b));
const droppedJunk = bondsRaw.length - bonds.length;
if (droppedJunk) log(`  отсеяно как аналоги: структурных/ИОС ${bondsRaw.filter((b) => isStructuredOf(b) || isIosOf(b)).length}, с дефолтом ${bondsRaw.filter(isDefaultOf).length} → ${bonds.length} сопоставимых (--keep-structured/--keep-defaults вернут)`);
/** Подпись сегмента для подсказки на графике */
const klassLabel = (b) => (groupDef ? groupDef.название || GROUP_NAME : b.class === 'corp' ? 'корпоративный' : b.class === 'muni' ? 'муниципальный' : 'субъект РФ');

/**
 * Разрежённая сетка купонов для карты. На графике 13 ромбов сливаются, поэтому оставляем ровно n
 * значений: верхнее (ориентир купона), ближайшее к рыночному ориентиру и добор равномерно между ними.
 * Полная сетка остаётся в консоли, CSV/JSON и в таблице сбоку.
 */
function pickChartRows(rows, n, refSpread) {
  if (!Number.isFinite(n) || n >= rows.length) return rows;
  if (n < 2) return [rows[0]];
  // ближайшая к рынку точка — обязательна: это ответ «сколько даст справедливый купон»
  let fair = 0;
  if (Number.isFinite(refSpread)) {
    rows.forEach((r, i) => { if (Math.abs(r.spreadBp - refSpread) < Math.abs(rows[fair].spreadBp - refSpread)) fair = i; });
  }
  const chosen = new Set([0, fair]);
  const step = (rows.length - 1) / (n - 1);
  for (let k = 0; k < n; k++) {
    if (chosen.size >= n) break;
    chosen.add(Math.round(k * step));
  }
  // если равномерная сетка не добрала (дубли с 0/fair) — берём ближайшие свободные индексы
  for (let i = 1; chosen.size < n && i < rows.length; i++) chosen.add(i);
  if (chosen.size > n) {
    // лишние — те, что дальше всех от «якорных» точек 0 и fair
    const keep = new Set([0, fair]);
    const rest = [...chosen].filter((i) => i !== 0 && i !== fair).sort((a, b) => Math.abs(a - fair) - Math.abs(b - fair));
    for (const i of rest) { if (keep.size >= n) break; keep.add(i); }
    return [...keep].sort((a, b) => a - b).map((i) => rows[i]);
  }
  return [...chosen].sort((a, b) => a - b).map((i) => rows[i]);
}

// ---------- 3. рейтинги эмитентов (ISS + ручной справочник, кэш со сроком годности) ----------
const ratingCache = loadJson(RATING_CACHE);
const manual = loadJson(MANUAL_RATINGS); // { EMITTER_ID | ИНН | подстрока названия: {rating, agency, date, source} }
const emitters = [...new Set(bonds.map((b) => b.emitter).filter(Boolean))];
const stale = emitters.filter((id) => {
  const c = ratingCache[id];
  return !c || !c.fetched || (Date.now() - new Date(c.fetched).getTime()) / 864e5 > RATING_TTL_DAYS;
});
const fresh = emitters.length - stale.length;
if (stale.length) log(`  рейтинги: ${fresh} из ${emitters.length} эмитентов из кэша, обновляю ${stale.length}…`);
for (const id of stale) {
  const r = await emitterRatings(id);
  ratingCache[id] = { fetched: new Date().toISOString().slice(0, 10), items: r.items, best: r.best, error: r.error || null };
  await sleep(SLEEP);
}
if (stale.length) saveJson(RATING_CACHE, ratingCache);

/** Ручное дополнение: ключ — EMITTER_ID, либо подстрока названия выпуска/эмитента. Пустой rating игнорируется. */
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

for (const b of bonds) {
  const c = b.emitter ? ratingCache[b.emitter] : null;
  const items = (c?.items || []).filter((i) => i.score != null).sort((a, z) => z.score - a.score);
  b.ratings = items;
  b.rating = items[0]?.code || null;
  const man = manualRating(b);
  b.ratingSource = items.length ? 'iss' : man ? 'manual' : null;
  if (!b.rating && man) {
    const parsed = parseRating(man.rating);
    b.rating = parsed?.code || man.rating || null;
    b.ratings = man.rating ? [{ agency: man.agency || 'вручную', value: man.rating, date: man.date || '', code: parsed?.code || null, score: parsed?.score ?? null, source: man.source || null }] : [];
  }
  b.group = b.rating ? ratingGroup(b.rating) : 'н/д';
}
const noRating = [...new Map(bonds.filter((b) => !b.rating).map((b) => [b.emitter, b])).values()];
if (noRating.length) {
  log(`  без рейтинга в ISS (${noRating.length} эмитентов) — можно вписать в ${MANUAL_RATINGS}:`);
  for (const b of noRating) log(`    EMITTER_ID ${String(b.emitter).padEnd(7)} ${b.secname || b.name} (напр. ${b.secid})`);
}

// ---------- 4. кривая ОФЗ ----------
const { nodes, moment } = await ofzCurve({ kind: CURVE_KIND, date: OFZ_DATE });
if (!nodes.length) throw new Error('кривая ОФЗ пуста — проверьте --ofz-curve/--ofz-date');
log(`  кривая ОФЗ-${CURVE_KIND.toUpperCase()}: ${nodes.length} точек, на ${moment}`);

// ---------- 5. спреды, статистика по группам ----------
for (const b of bonds) {
  const base = interp(nodes, b.durDays);
  b.ofzY = base.y;
  b.bracket = base.bracket;
  b.spreadBp = (b.ytm - base.y) * 100;
}
const median = (xs) => {
  const a = [...xs].sort((x, y) => x - y);
  return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
};
const byGroup = new Map();
for (const b of bonds) {
  if (!byGroup.has(b.group)) byGroup.set(b.group, []);
  byGroup.get(b.group).push(b);
}
const groupStats = [...byGroup.entries()]
  .map(([group, arr]) => ({
    group, n: arr.length,
    medianSpread: median(arr.map((b) => b.spreadBp)),
    minSpread: Math.min(...arr.map((b) => b.spreadBp)),
    maxSpread: Math.max(...arr.map((b) => b.spreadBp)),
    medianDur: median(arr.map((b) => b.durDays)),
    medianYtm: median(arr.map((b) => b.ytm)),
  }))
  .sort((a, b) => {
    const ia = RATING_ORDER.indexOf(a.group), ib = RATING_ORDER.indexOf(b.group);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
  });

log('\nПо группам рейтинга (спред к ОФЗ на своей дюрации):');
log('  группа │ выпусков │ медиана, б.п. │ мин…макс, б.п. │ медиана дюр., дн.');
for (const g of groupStats) {
  log(`  ${g.group.padEnd(6)} │ ${String(g.n).padStart(8)} │ ${String(Math.round(g.medianSpread)).padStart(13)} │ ${String(Math.round(g.minSpread) + '…' + Math.round(g.maxSpread)).padStart(14)} │ ${String(Math.round(g.medianDur)).padStart(17)}`);
}

// ---------- 6. оцениваемый выпуск ----------
// Рейтинг оцениваемого эмитента: из ISS по --issuer-id (например, ХМАО = 4257) или из --rating.
let ourRating = arg('rating', null);
let ourRatingInfo = null;
const OUR_EMITTER = arg('issuer-id', null);
if (!ourRating && OUR_EMITTER) {
  const cache = ratingCache[String(OUR_EMITTER)];
  const r = cache?.items ? { items: cache.items } : await emitterRatings(String(OUR_EMITTER));
  const best = (r.items || []).filter((i) => i.score != null).sort((a, z) => z.score - a.score)[0];
  // У части эмитентов рейтинга в ISS нет вовсе, но он есть у ВЫПУСКА (ПКТ) или вписан руками.
  const man = manual[String(OUR_EMITTER)];
  if (best) { ourRating = best.code; ourRatingInfo = best; log(`\nРейтинг оцениваемого эмитента (ISS, EMITTER_ID ${OUR_EMITTER}): ${best.agency} ${best.value} (${best.date})`); }
  else if (man?.rating) {
    const parsed = parseRating(man.rating);
    ourRating = parsed?.code || man.rating;
    ourRatingInfo = { agency: man.agency || 'вручную', value: man.rating, date: man.date || '', code: ourRating, source: man.source || null };
    log(`\nРейтинг оцениваемого эмитента (${MANUAL_RATINGS}, EMITTER_ID ${OUR_EMITTER}): ${ourRatingInfo.agency} ${man.rating} (${man.date || '—'})`);
  } else log(`\nУ эмитента ${OUR_EMITTER} рейтинга в ISS нет — сравнение будет со всем рынком (можно задать --rating или вписать в ${MANUAL_RATINGS})`);
} else if (ourRating) {
  const parsed = parseRating(ourRating);
  ourRating = parsed?.code || ourRating;
  log(`\nРейтинг оцениваемого выпуска задан вручную: ${ourRating}`);
}
const ourGroup = ourRating ? ratingGroup(ourRating) : null;

const spec = arg('spec', null) && existsSync(arg('spec')) ? JSON.parse(readFileSync(arg('spec'), 'utf8')) : {};
let issue = null;
// сетку купонов рисуем, если задан --spec или явно --periods; иначе только подсветка (--secids/--issuer)
if (arg('spec', null) || flag('periods') || !HIGHLIGHT.length && !ISSUER_FILTER) {
  const periods = parsePeriods(arg('periods', spec.periods ?? '30x35,45'));
  const amort = parseAmort(arg('amort', spec.amort ?? ''));
  const face = parseFloat(arg('face', spec.face ?? 1000));
  const start = arg('start', spec.start ?? todayMsk());
  const pricePct = parseFloat(arg('price', spec.price ?? 100));
  const from = parseFloat(arg('coupon-from', spec.couponFrom ?? '15.35'));
  const step = parseFloat(arg('coupon-step', spec.couponStep ?? '0.25'));
  const count = parseInt(arg('coupon-count', spec.couponCount ?? '13'), 10);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const coupon = from - i * step;
    const flows = scheduleFlows(buildSchedule({ start, periods, amort, face, rate: coupon }));
    const ytm = irr(flows, start, (pricePct / 100) * face) * 100;
    const dur = duration(flows, start, ytm / 100, (pricePct / 100) * face);
    const base = interp(nodes, dur.macDays);
    rows.push({ coupon, ytm, durDays: dur.macDays, years: dur.macDays / 365, ofzY: base.y, spreadBp: (ytm - base.y) * 100 });
  }
  const durMid = rows[0].durDays;
  const baseMid = noteExtrapolated(interp(nodes, durMid), 'ориентир оцениваемого выпуска');
  const band = bonds.filter((b) => Math.abs(b.durDays - durMid) <= Math.max(60, durMid * PEER_BAND));
  // §9.63: бумага без сделок в ориентир не идёт — её EFFECTIVEYIELD посчитана по несвежей цене.
  const traded = (b) => !MIN_TRADES || b.trades >= MIN_TRADES;
  const bandFixed = band.filter((b) => !b.floater && traded(b));
  const noTradeInBand = band.filter((b) => !b.floater && !traded(b)).length;
  if (noTradeInBand) log(`  из полосы дюрации убрано без сделок за день: ${noTradeInBand} (--min-trades ${MIN_TRADES})`);
  const med = (arr) => (arr.length ? median(arr.map((b) => b.spreadBp)) : NaN);
  // Главный ориентир — сопоставимые ТОГО ЖЕ рейтинга (смешивать AAA и BBB в одной медиане нельзя).
  // AAA-бумаг на нужной дюрации мало, поэтому для «своего» рейтинга полоса шире: ±40% (минимум ±120 дн.).
  const near = (b, k) => Math.abs(b.durDays - durMid) <= Math.max(120, durMid * k);
  const sameNear = ourGroup ? bandFixed.filter((b) => b.group === ourGroup && near(b, 0.4)) : [];
  const sameNearWide = ourGroup ? bandFixed.filter((b) => {
    const i = RATING_ORDER.indexOf(b.group), j = RATING_ORDER.indexOf(ourGroup);
    return near(b, 0.4) && i >= 0 && j >= 0 && Math.abs(i - j) <= 1;
  }) : [];
  let refPool, refLabel;
  if (sameNear.length >= 1) { refPool = sameNear; refLabel = `медиана ${ourGroup}`; }
  else if (sameNearWide.length >= 1) { refPool = sameNearWide; refLabel = `медиана ${ourGroup}±1 ступень`; }
  else { refPool = bandFixed; refLabel = 'медиана рынка'; }
  // §9.68: медиана по одной-двум бумагам — не ориентир, а вилка (два соседних выпуска одного
  // эмитента расходятся на 87 б.п.). При n < 3 точку не выдаём: показываем диапазон спредов.
  const refSpreads = refPool.map((b) => b.spreadBp).sort((a, z) => a - z);
  const refLo = refSpreads[0] ?? NaN, refHi = refSpreads[refSpreads.length - 1] ?? NaN;
  const refWeak = refPool.length > 0 && refPool.length < 3;
  for (const b of bonds) b.picked = false;
  for (const b of refPool) b.picked = true;
  issue = {
    name: spec.name || 'оцениваемый выпуск', rows, durDays: durMid, face, start, pricePct,
    totalDays: periods.reduce((a, b) => a + b, 0), amort: Object.fromEntries(amort),
    ourRating, ourGroup,
    ofzY: baseMid.y,
    peerBand: bandFixed.length, peerFloaters: band.length - bandFixed.length,
    peerMedianSpread: med(bandFixed), peerMedianAll: med(band),
    sameN: sameNear.length, sameMedianSpread: med(sameNear),
    sameWideN: sameNearWide.length, sameWideMedian: med(sameNearWide),
    refN: refPool.length, refSpread: med(refPool), refLabel, refWeak, refLo, refHi,
  };
  issue.fairYtm = baseMid.y + issue.refSpread / 100;
  // при слабой выборке «справедливый» купон — тоже интервал, а не точка
  if (refWeak) { issue.fairYtmLo = baseMid.y + refLo / 100; issue.fairYtmHi = baseMid.y + refHi / 100; }
}

// ---------- 7. вывод в консоль ----------
if (issue) {
  log(`\nОцениваемый выпуск: ${issue.name}`);
  log(`  периодов ${issue.rows.length} шт., срок ${issue.totalDays} дн. (${(issue.totalDays / 365).toFixed(2)} г.), дюрация ≈ ${(issue.durDays / 365).toFixed(2)} г., цена ${issue.pricePct}%`);
  log('  купон │ YTM, % │ спред к ОФЗ, б.п.');
  for (const r of issue.rows) log(`  ${r.coupon.toFixed(2).padStart(5)} │ ${r.ytm.toFixed(2).padStart(6)} │ ${String(Math.round(r.spreadBp)).padStart(17)}`);
  if (Number.isFinite(issue.peerMedianSpread)) {
    log(`  рынок в полосе ±${Math.round(PEER_BAND * 100)}%: медиана спреда ${Math.round(issue.peerMedianSpread)} б.п. по фикс-купонам (${issue.peerBand} вып.${issue.peerFloaters ? `, ещё ${issue.peerFloaters} флоатеров` : ''})`);
    if (Number.isFinite(issue.peerMedianAll) && issue.peerFloaters) log(`  с флоатерами медиана ${Math.round(issue.peerMedianAll)} б.п.`);
    if (issue.sameN) log(`  сопоставимые того же рейтинга (${issue.ourGroup}, ${issue.sameN} вып.): медиана спреда ${Math.round(issue.sameMedianSpread)} б.п.`);
    if (issue.sameWideN) log(`  ±1 ступень от ${issue.ourGroup} (${issue.sameWideN} вып.): медиана ${Math.round(issue.sameWideMedian)} б.п.`);
    if (!issue.refN) {
      log('  ориентира нет: в полосе дюрации не осталось сопоставимых с торгами за день');
    } else if (issue.refWeak) {
      log(`  ⚠ выборка ориентира ${issue.refN} вып. (<3): §9.68 — медиана по одной-двум бумагам ориентиром не является, ниже вилка, а не точка`);
      log(`  ОРИЕНТИР (${issue.refLabel}, ${issue.refN} вып.): ${Math.round(issue.refLo)}…${Math.round(issue.refHi)} б.п. → YTM ${issue.fairYtmLo.toFixed(2)}…${issue.fairYtmHi.toFixed(2)}%`);
    } else {
      log(`  ОРИЕНТИР (${issue.refLabel}, ${issue.refN} вып.): ${Math.round(issue.refSpread)} б.п. → YTM ${issue.fairYtm.toFixed(2)}%`);
    }
    const nearestTo = (s) => issue.rows.reduce((best, r) => (Math.abs(r.spreadBp - s) < Math.abs(best.spreadBp - s) ? r : best));
    if (issue.refN && issue.refWeak) {
      const lo = nearestTo(issue.refLo), hi = nearestTo(issue.refHi);
      log(`  этому соответствует купон ${lo.coupon.toFixed(2)}…${hi.coupon.toFixed(2)}% (спреды ${Math.round(lo.spreadBp)} и ${Math.round(hi.spreadBp)} б.п.)`);
    } else if (issue.refN) {
      const nearest = nearestTo(issue.refSpread);
      log(`  этому соответствует купон ≈ ${nearest.coupon.toFixed(2)}% (YTM ${nearest.ytm.toFixed(2)}%, спред ${Math.round(nearest.spreadBp)} б.п.)`);
    }
    if (issue.refN) {
      log(`  выборка ориентира (${issue.refLabel}):`);
      for (const b of bonds.filter((x) => x.picked)) {
        log(`    ${b.secid} ${String(b.name).padEnd(15)} ${(b.rating || '—').padEnd(7)} дюрация ${b.years.toFixed(2)} г. · YTM ${b.ytm.toFixed(2)}% · спред ${Math.round(b.spreadBp)} б.п.`);
      }
    }
  }
}
const highlighted = bonds.filter((b) => HIGHLIGHT.includes(b.secid) || (ISSUER_FILTER && new RegExp(ISSUER_FILTER, 'i').test(String(b.secname) + ' ' + String(b.name))));
if (highlighted.length) {
  log(`\nПодсвеченные выпуски (${highlighted.length}):`);
  for (const b of highlighted) log(`  ${b.secid} ${String(b.name).padEnd(16)} дюрация ${(b.years).toFixed(2)} г., YTM ${b.ytm.toFixed(2)}%, спред ${Math.round(b.spreadBp)} б.п., рейтинг ${b.rating || '—'}`);
}
if (flag('ofz-ticks')) {
  log('\nТочки кривой ОФЗ:');
  for (const n of nodes) log(`  ${String(n.dur).padStart(5)} дн.  ${n.y.toFixed(4)}%  ${n.secid}`);
}

// ---------- 8. выгрузки ----------
const stamp = todayMsk();
if (arg('csv', null)) {
  const esc = (v) => (/[";\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v));
  const head = ['secid', 'выпуск', 'эмитент_выпуска', 'класс', 'рейтинг', 'группа', 'агентства', 'ytm_pct', 'дюрация_лет', 'дюрация_дней', 'офз_pct', 'спред_бп', 'купон_pct', 'период_дней', 'погашение', 'оборот_руб'];
  const rows = bonds.map((b) => [
    b.secid, b.name, b.secname, b.class, b.rating || '', b.group,
    b.ratings.map((r) => `${r.agency}:${r.value}(${r.date})`).join(' | '),
    b.ytm.toFixed(4), b.years.toFixed(4), b.durDays, b.ofzY.toFixed(4), b.spreadBp.toFixed(1),
    b.couponPct ?? '', b.couponPeriod ?? '', b.matdate, b.valtoday,
  ].map(esc).join(';'));
  mkdirSync(dirname(arg('csv')), { recursive: true });
  writeFileSync(arg('csv'), '\uFEFF' + [head.join(';'), ...rows].join('\r\n') + '\r\n');
  log(`\nCSV: ${arg('csv')}`);
}
if (arg('json', null)) {
  saveJson(arg('json'), {
    generated: new Date(Date.now() + MSK_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' '), moment,
    curve: { kind: CURVE_KIND, nodes }, issue, groupStats,
    bonds: bonds.map(({ _base, ...b }) => b),
  });
  log(`JSON: ${arg('json')}`);
}

// ---------- 9. HTML-карта (echarts встроен) ----------
if (arg('html', null)) {
  const groups = [...new Set(bonds.map((b) => b.group))]
    .sort((a, b) => RATING_ORDER.indexOf(a) - RATING_ORDER.indexOf(b));
  const series = [];
  // кривая ОФЗ — плотная линия по интерполяции в окне
  const curvePts = [];
  for (let y = DUR_LO; y <= DUR_HI + 1e-9; y += (DUR_HI - DUR_LO) / 240) {
    const v = interp(nodes, y * 365);
    if (Number.isFinite(v.y)) curvePts.push([+y.toFixed(3), +v.y.toFixed(4)]);
  }
  series.push({
    name: `ОФЗ-${CURVE_KIND.toUpperCase()} (кривая)`, type: 'line', data: curvePts, symbol: 'none',
    lineStyle: { width: 2, color: '#555', type: 'dashed' }, z: 1, tooltip: { valueFormatter: (v) => v + '%' },
  });
  for (const g of groups) {
    const arr = bonds.filter((b) => b.group === g);
    series.push({
      name: `${g} (${arr.length})`, type: 'scatter', symbolSize: 13, z: 3,
      itemStyle: { color: ratingColor(g), borderColor: '#fff', borderWidth: 0.6, opacity: 0.92 },
      data: arr.map((b) => ({
        value: [+b.years.toFixed(3), +b.ytm.toFixed(3)],
        symbol: b.floater ? 'rect' : b.class === 'muni' ? 'triangle' : 'circle',
        itemStyle: b.picked ? { borderColor: '#1f4e9c', borderWidth: 2.5 } : undefined,
        meta: {
          secid: b.secid, name: b.name, issuer: b.secname, klass: klassLabel(b),
          floater: b.floater, ratingSource: b.ratingSource,
          rating: b.ratings.map((r) => `${r.agency} ${r.value}${r.date ? ' (' + r.date + ')' : ''}`).join('<br>') || 'рейтинг в ISS не присвоен',
          ytm: b.ytm, dur: b.years, durDays: b.durDays, ofz: b.ofzY, spread: b.spreadBp,
          coupon: b.couponPct, period: b.couponPeriod, mat: b.matdate, val: b.valtoday,
        },
      })),
    });
  }
  if (issue) {
    const oriented = issue.rows[0];
    const chartRows = pickChartRows(issue.rows, CHART_COUPONS, issue.refSpread);
    series.push({
      name: `Оцениваемый выпуск (${issue.name})`, type: 'line', z: 5, symbol: 'diamond', symbolSize: 12,
      lineStyle: { width: 1.5, color: '#c22037', type: 'dotted' }, itemStyle: { color: '#c22037' },
      label: { show: true, position: 'top', formatter: (p) => (p.data.isTop ? '' : p.data.coupon.toFixed(2) + '%'), color: '#c22037', fontSize: 11, fontWeight: 'bold' },
      data: chartRows.map((r) => ({
        value: [+r.years.toFixed(3), +r.ytm.toFixed(3)], coupon: r.coupon,
        isTop: r.coupon === oriented.coupon, // верхнюю точку подписывает отдельный маркер «ориентир»
        meta: { our: true, coupon: r.coupon, ytm: r.ytm, dur: r.years, spread: r.spreadBp, ofz: r.ofzY, full: issue.rows.length, shown: chartRows.length },
      })),
    });
    series.push({
      name: 'Ориентир купона', type: 'scatter', z: 6, symbol: 'diamond', symbolSize: 18,
      itemStyle: { color: '#c22037', borderColor: '#fff', borderWidth: 1.5 },
      label: { show: true, position: 'right', formatter: `ориентир ${oriented.coupon.toFixed(2)}%`, color: '#c22037', fontWeight: 'bold' },
      data: [{
        value: [+oriented.years.toFixed(3), +oriented.ytm.toFixed(3)],
        meta: { our: true, coupon: oriented.coupon, ytm: oriented.ytm, dur: oriented.years, spread: oriented.spreadBp, ofz: oriented.ofzY },
      }],
    });
    if (Number.isFinite(issue.refSpread)) {
      const refMeta = { fair: true, ytm: issue.fairYtm, dur: issue.durDays / 365, spread: issue.refSpread, n: issue.refN, label: issue.refLabel };
      if (issue.refWeak && Number.isFinite(issue.fairYtmLo)) {
        // §9.68: при n < 3 ориентир — интервал, поэтому на карте отрезок, а не точка
        series.push({
          name: `Ориентир: вилка (${issue.refLabel})`, type: 'line', z: 6, symbol: 'circle', symbolSize: 9,
          lineStyle: { width: 3, color: '#1f4e9c', type: 'dashed' }, itemStyle: { color: '#1f4e9c' },
          label: { show: true, position: 'bottom', formatter: `вилка ${Math.round(issue.refLo)}…${Math.round(issue.refHi)} б.п. (${issue.refN} вып.)`, color: '#1f4e9c', fontWeight: 'bold' },
          data: [
            { value: [+(issue.durDays / 365).toFixed(3), +issue.fairYtmLo.toFixed(3)], meta: { ...refMeta, spread: issue.refLo } },
            { value: [+(issue.durDays / 365).toFixed(3), +issue.fairYtmHi.toFixed(3)], meta: { ...refMeta, spread: issue.refHi } },
          ],
        });
      } else {
        series.push({
          name: `Ориентир: ${issue.refLabel}`, type: 'scatter', z: 6, symbol: 'pin', symbolSize: 40,
          itemStyle: { color: '#1f4e9c' },
          label: { show: true, position: 'bottom', formatter: `${issue.refLabel} ${Math.round(issue.refSpread)} б.п.`, color: '#1f4e9c', fontWeight: 'bold' },
          data: [{ value: [+(issue.durDays / 365).toFixed(3), +issue.fairYtm.toFixed(3)], meta: refMeta }],
        });
      }
    }
  }

  const headerRows = groupStats.map((g) => `<tr><td><span class="dot" style="background:${ratingColor(g.group)}"></span>${g.group}</td><td>${g.n}</td><td>${Math.round(g.medianSpread)}</td><td>${Math.round(g.minSpread)}…${Math.round(g.maxSpread)}</td><td>${g.medianYtm.toFixed(2)}</td></tr>`).join('');  const issueRows = issue ? issue.rows.map((r) => `<tr><td>${r.coupon.toFixed(2)}</td><td>${r.ytm.toFixed(2)}</td><td>${Math.round(r.spreadBp)}</td><td>${(r.durDays / 365).toFixed(2)}</td></tr>`).join('') : '';
  const chartShown = issue ? pickChartRows(issue.rows, CHART_COUPONS, issue.refSpread).length : 0;
  const echartsPath = 'tools/vendor/echarts.min.js';
  const echartsSrc = existsSync(echartsPath) ? readFileSync(echartsPath, 'utf8') : null;
  const libTag = echartsSrc ? `<script>${echartsSrc}</script>` : '<script src="https://cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js"></script>';
  const segLabel = groupDef
    ? groupDef.название || GROUP_NAME
    : CLASS === 'corp' ? 'корпораты' : CLASS === 'muni' ? 'муниципалитеты' : CLASS === 'subfed' ? 'субъекты РФ' : 'субъекты РФ и муниципалитеты';
  const shapeNote = groupDef
    ? 'форма — <b>круг</b>: выпуск ПКО, <b>квадрат</b>: флоатер'
    : CLASS === 'corp'
      ? 'форма — <b>круг</b>: корпоративный выпуск, <b>квадрат</b>: флоатер (его YTM пересчитывается на следующем купоне)'
      : 'форма — <b>круг</b>: субъект РФ, <b>треугольник</b>: муниципалитет, <b>квадрат</b>: флоатер (его YTM пересчитывается на следующем купоне)';
  const payload = {
    series,
    groups,
    moment,
    curve: CURVE_KIND,
    class: groupDef ? GROUP_NAME : CLASS,
    window: [DUR_LO, DUR_HI],
    issue: issue && { name: issue.name, ourRating: issue.ourRating, refLabel: issue.refLabel, refSpread: issue.refSpread, sameN: issue.sameWideN, peerMedianSpread: issue.peerMedianSpread, peerBand: issue.peerBand, dur: issue.durDays / 365 },
    generated: new Date(Date.now() + MSK_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ') + ' МСК',
  };
  const html = `<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8">
<title>Карта рынка: дюрация — доходность (${segLabel})</title>
${libTag}
<style>
 body{font-family:'Segoe UI',Arial,sans-serif;margin:0;background:#fafafa;color:#222}
 header{padding:10px 18px;background:#fff;border-bottom:1px solid #ddd}
 h1{font-size:17px;margin:0 0 4px}.meta{font-size:12px;color:#666;line-height:1.6}
 .panes{display:flex;gap:18px;align-items:flex-start;padding:8px 18px 0}
 #ch{flex:1 1 auto;height:82vh;min-width:520px}
 aside{flex:0 0 auto;font-size:12px}
 table{border-collapse:collapse;margin-bottom:12px;background:#fff}
 th,td{border:1px solid #e3e3e3;padding:3px 7px;text-align:right}
 th{background:#f2f2f2;font-weight:600}
 td:first-child,th:first-child{text-align:left}
 .dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:5px}
 .note{max-width:420px;color:#666;font-size:11.5px;line-height:1.5}
</style></head><body>
<header><h1>Карта рынка облигаций: дюрация — доходность — ${segLabel}</h1>
<div class="meta">Точки — торгуемые выпуски (YTM = EFFECTIVEYIELD биржи, дюрация = DURATION ISS) · цвет — группа кредитного рейтинга (АКРА/Эксперт РА/НРА/НКР, лучший из присвоенных; серый — в базе ISS рейтинга нет) · ${shapeNote} · штриховая линия — кривая ${payload.curve === 'pk' ? 'ОФЗ-ПК' : payload.curve === 'all' ? 'ОФЗ-ПД+ПК' : 'ОФЗ-ПД'} на ${payload.moment} · сгенерировано ${payload.generated}</div>
</header>
<div class="panes">
 <div id="ch"></div>
 <aside>
  <table><thead><tr><th>группа</th><th>вып.</th><th>медиана, б.п.</th><th>мин…макс</th><th>медиана YTM</th></tr></thead><tbody>${headerRows}</tbody></table>
  ${issue ? `<table><thead><tr><th>купон</th><th>YTM</th><th>спред, б.п.</th><th>дюр., лет</th></tr></thead><tbody>${issueRows}</tbody></table>` : ''}
  <div class="note">Спред считается к ОФЗ той же дюрации (линейная интерполяция кривой). Медианы групп — по выпускам в текущем окне дюрации. Точки <b>с синей обводкой</b> — сопоставимые того же рейтинга, что и оцениваемый выпуск${ourRating ? ` (${ourRating})` : ''}; синий маркер — их медиана. Красные ромбы — ${chartShown === (issue?.rows.length ?? 0) ? 'вся сетка купонов' : `разрежённая сетка купонов (${chartShown} из ${issue?.rows.length} значений — чтобы точки не сливались), полная сетка в таблице ниже и в CSV`}. Рейтинги — из ISS (<code>cci/rating</code>), дата присвоения в подсказке; эмитентам без рейтинга в ISS (${noRating.length} шт.) его можно вписать в <code>${MANUAL_RATINGS}</code>. Клик по легенде — вкл/выкл серию, скролл — зум.</div>
 </aside>
</div>
<script>
const D=${JSON.stringify(payload)};
const ch=echarts.init(document.getElementById('ch'));
function tip(p){
 const m=p.data&&p.data.meta; if(!m) return p.seriesName;
 if(m.our) return '<b>Наш выпуск</b><br>купон <b>'+m.coupon.toFixed(2)+'%</b><br>YTM '+m.ytm.toFixed(2)+'%<br>дюрация '+m.dur.toFixed(2)+' г.<br>ОФЗ '+m.ofz.toFixed(2)+'%<br>спред к ОФЗ <b>'+Math.round(m.spread)+' б.п.</b>'+(m.shown&&m.shown<m.full?'<br><i>на карте '+m.shown+' из '+m.full+' значений купона</i>':'');
 if(m.fair) return '<b>Ориентир: '+m.label+'</b><br>'+Math.round(m.spread)+' б.п. к ОФЗ<br>YTM '+m.ytm.toFixed(2)+'% при дюрации '+m.dur.toFixed(2)+' г.<br>выборка: '+m.n+' выпусков';
 return '<b>'+m.name+'</b> ('+m.klass+(m.floater?', флоатер':'')+')<br>'+m.issuer+'<br>ISIN '+m.secid+'<br>рейтинг: '+m.rating+(m.ratingSource==='manual'?' <i>(вручную)</i>':'')+'<br>YTM <b>'+m.ytm.toFixed(2)+'%</b> · дюрация '+m.dur.toFixed(2)+' г. ('+m.durDays+' дн.)<br>ОФЗ '+m.ofz.toFixed(2)+'% → спред <b>'+Math.round(m.spread)+' б.п.</b><br>купон '+(m.coupon==null?'—':m.coupon.toFixed(2)+'%')+' / '+(m.period||'—')+' дн., погашение '+m.mat+'<br>оборот сегодня '+(m.val?Math.round(m.val).toLocaleString('ru-RU')+' \\u20BD':'—');
}
ch.setOption({
 backgroundColor:'#fafafa',
 grid:{left:70,right:30,top:30,bottom:70},
 tooltip:{trigger:'item',formatter:tip,backgroundColor:'rgba(255,255,255,.97)',borderColor:'#ccc',textStyle:{fontSize:12,color:'#222'},extraCssText:'max-width:340px;white-space:normal'},
 legend:{top:0,type:'scroll',itemGap:12,textStyle:{fontSize:11}},
 xAxis:{type:'value',name:'Дюрация, лет',nameLocation:'middle',nameGap:32,min:D.window[0],max:D.window[1],splitLine:{lineStyle:{color:'#eee'}},axisLabel:{formatter:v=>v}},
 yAxis:{type:'value',name:'Доходность к погашению, % годовых',nameLocation:'middle',nameGap:48,scale:true,splitLine:{lineStyle:{color:'#eee'}}},
 dataZoom:[{type:'inside',xAxisIndex:0},{type:'inside',yAxisIndex:0},{type:'slider',xAxisIndex:0,bottom:10,height:18}],
 series:D.series
});
window.addEventListener('resize',()=>ch.resize());
</script></body></html>`;
  mkdirSync(dirname(arg('html')), { recursive: true });
  writeFileSync(arg('html'), html, 'utf8');
  log(`\nHTML-карта: ${arg('html')}${echartsSrc ? ' (echarts встроен — открывается без интернета)' : ' (echarts с CDN — нужен интернет)'}`);
  if (flag('open')) {
    try { spawn('cmd.exe', ['/c', 'start', '', resolve(arg('html'))], { stdio: 'inherit', detached: true }).unref(); log('Открыто в браузере'); }
    catch { log(`Откройте вручную: ${resolve(arg('html'))}`); }
  }
}
