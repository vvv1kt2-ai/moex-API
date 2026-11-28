// new-issues.mjs — таблица выпусков облигаций, РАЗМЕЩЁННЫХ в заданном окне дат, с кредитным рейтингом.
//
// Задача: «какие выпуски размещены с 01.09.2026 и у них рейтинг от B- до BBB+» — то есть
// наименование, ISIN, рейтинг. Рейтинги в ISS лежат вне официального справочника
// (/iss/cci/rating/companies/ecbd_<EMITTER_ID>.json, см. §7.7 отчёта), а списка «бумаги по
// дате размещения» в ISS нет вовсе: ни в списке рынка облигаций, ни в списках досок
// размещения нет колонки ISSUEDATE (проверено — 47 колонок, ISSUEDATE отсутствует).
// Поэтому набор кандидатов собирается дешёвым способом, а ISSUEDATE берётся из описания
// бумаги поштучно (с кэшем):
//   1) «чего не было до окна» — текущие списки бумаг (рынок облигаций, ОТС, доски размещения
//      NDM) минус множество SECID, торговавшихся в последний торговый день ДО начала окна
//      (history рынка облигаций за одну дату, ~35 запросов); плюс всё, что вообще
//      встречается в history досок NDM за окно; плюс текущий список доски PSAU;
//   2) описание каждого кандидата (/iss/securities/<SECID>.json?iss.only=description) →
//      ISSUEDATE, EMITTER_ID, ISIN; фильтр ISSUEDATE в окне;
//   3) рейтинг: сначала рейтинг ВЫПУСКА (/iss/cci/rating/companies/ecbd_<ID>/securities/isin_<ISIN>.json —
//      заполнен примерно у каждого пятого выпуска: 24 из 125 размещений сентября 2026), иначе — лучший
//      рейтинг ЭМИТЕНТА; кэш общий с market-map.mjs/bond-screener.mjs — data/iss-rating-cache.json,
//      ручное дополнение — data/ratings-manual.json; фильтр по полосе рейтинга (по умолчанию B- … BBB+).
//
// Запуск:
//   node tools/new-issues.mjs --from 2026-09-01
//   node tools/new-issues.mjs --from 2026-09-01 --till 2026-10-04 --rating-min B- --rating-max BBB+
//   node tools/new-issues.mjs --from 2026-09-01 --csv data/new-issues.csv --json data/new-issues.json --html data/new-issues.html --open
//
// Ключи:
//   --from ГГГГ-ММ-ДД       начало окна размещения (по умолчанию: --till минус 30 дней)
//   --till ГГГГ-ММ-ДД       конец окна (по умолчанию сегодня по МСК)
//   --rating-min B-         нижняя граница полосы рейтинга (включительно)
//   --rating-max BBB+       верхняя граница полосы рейтинга (включительно)
//   --all-ratings           не фильтровать по рейтингу (показать все размещения окна)
//   --exhaustive            запросить описание у ВСЕХ бумаг текущих списков (~3600 запросов,
//                           ~10 мин), а не только у «не торговавшихся до окна» (~650): режим
//                           гарантии полноты — ловит выпуск, который начал торговаться до --from,
//                           но размещался позже; обычный прогон на сентябрь 2026 дал тот же результат
//   --old-date ГГГГ-ММ-ДД   дата «среза» для отсева старых бумаг (по умолчанию — последний
//                           торговый день до --from, ищется автоматически)
//   --refresh-meta          перезапросить описания бумаг (игнорировать кэш)
//   --refresh-ratings       перезапросить рейтинги (игнорировать срок годности кэша)
//   --rating-ttl ДНИ        срок годности кэша рейтингов (по умолчанию 3)
//   --concurrency N         параллельных запросов описаний (по умолчанию 3)
//   --sleep МС              пауза между запросами ISS (по умолчанию 150)
//   --csv/--json/--html ФАЙЛ, --open
//
// Кэши: data/iss-issuedate-cache.json — {secid: {isd, mat, emitter, isin, ...}, _emitters: {id: название}};
//       data/iss-rating-cache.json — рейтинги эмитентов (общий с market-map.mjs);
//       data/iss-rating-issue-cache.json — рейтинги выпусков (isin_<ISIN>).

import { iss, sleep, colIndex } from './iss-lib.mjs';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { todayMsk, d2, parseRating, emitterRatings } from './bondmath.mjs';

// ---------- аргументы ----------
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const flag = (name) => argv.includes('--' + name);
const log = (...a) => console.log(...a);

const TILL = arg('till', todayMsk());
const FROM = arg('from', new Date(d2(TILL).getTime() - 30 * 864e5).toISOString().slice(0, 10));
const RATING_MIN = arg('rating-min', 'B-');
const RATING_MAX = arg('rating-max', 'BBB+');
const ALL_RATINGS = flag('all-ratings');
const EXHAUSTIVE = flag('exhaustive');
const OLD_DATE = arg('old-date', null);
const CONC = parseInt(arg('concurrency', '3'), 10);
const SLEEP = parseInt(arg('sleep', '150'), 10);
const RATING_TTL_DAYS = parseFloat(arg('rating-ttl', '3'));
const META_CACHE = arg('meta-cache', 'data/iss-issuedate-cache.json');
const RATING_CACHE = arg('rating-cache', 'data/iss-rating-cache.json');
const ISSUE_RATING_CACHE = arg('issue-rating-cache', 'data/iss-rating-issue-cache.json');
const MANUAL_RATINGS = arg('manual', 'data/ratings-manual.json');
const CSV_OUT = arg('csv', null);
const JSON_OUT = arg('json', null);
const HTML_OUT = arg('html', null);
const OPEN = flag('open');

const loadJson = (p, def = {}) => { try { return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : def; } catch { return def; } };
const saveJson = (p, o) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(o)); };

const loScore = parseRating(RATING_MIN)?.score;
const hiScore = parseRating(RATING_MAX)?.score;
if (!ALL_RATINGS && (loScore == null || hiScore == null)) throw new Error(`не разобрал границы рейтинга: ${RATING_MIN} … ${RATING_MAX}`);
log(`Выпуски, размещённые ${FROM} … ${TILL}${ALL_RATINGS ? '' : `, рейтинг ${RATING_MIN} … ${RATING_MAX}`}`);

// ---------- 1. множество «старых» SECID: что торговалось до начала окна ----------
/** history рынка облигаций за одну дату, с пагинацией; возвращает {secids:Set, date, rows} */
async function historySecidsAt(date) {
  const secids = new Set();
  let rows = 0;
  for (let page = 0; page < 80; page++) {
    const r = await iss('/iss/history/engines/stock/markets/bonds/securities.json', { date, 'iss.meta': 'off', limit: 100, start: page * 100 });
    const b = r.json?.history;
    const cur = r.json?.['history.cursor'];
    if (!b) return { secids, rows, date, error: r.error || `HTTP ${r.status}` };
    const c = colIndex(b);
    for (const row of b.data) secids.add(row[c.SECID]);
    rows += b.data.length;
    const total = cur ? cur.data[0][colIndex(cur).TOTAL] : rows;
    if (!b.data.length || rows >= total) break;
    await sleep(SLEEP);
  }
  return { secids, rows, date };
}

let oldSet = new Set();
let oldDateUsed = null;
{
  // ищем последний торговый день до --from (в выходные history пуст, поэтому идём назад)
  const start = OLD_DATE ? [OLD_DATE] : Array.from({ length: 12 }, (_, i) => new Date(d2(FROM).getTime() - (i + 1) * 864e5).toISOString().slice(0, 10));
  for (const date of start) {
    const h = await historySecidsAt(date);
    if (h.rows > 100) { oldSet = h.secids; oldDateUsed = date; break; }
    if (OLD_DATE) log(`  ⚠ history за ${date}: ${h.error || h.rows + ' строк'} — срез «что было до окна» пуст`);
  }
  if (!oldSet.size) log('  ⚠ не нашёл непустой срез до окна — набор кандидатов будет шире (это не ошибка, но медленнее)');
  else log(`  срез до окна: ${oldSet.size} SECID торговались ${oldDateUsed}`);
}

// ---------- 2. текущие списки бумаг и доски размещения ----------
const BOND_BOARDS = ['PSAU', 'PAUS', 'PAEU', 'PAGB', 'PACY', 'PSBB', 'PSBE', 'PSBU', 'PSBY',
  'PSOB', 'PSOV', 'PSNO', 'PSOS', 'PSYO', 'PSUS', 'PTOB', 'PTOV', 'PTNO', 'PTOS', 'PTOY', 'PTUS', 'PTOD', 'PTOE'];
const lists = [
  ['рынок облигаций', '/iss/engines/stock/markets/bonds/securities.json', {}],
  ['ОТС', '/iss/engines/otc/markets/bonds/securities.json', {}],
  ...BOND_BOARDS.map((b) => [`NDM ${b}`, `/iss/engines/stock/markets/ndm/boards/${b}/securities.json`, {}]),
];
const nowMap = new Map(); // SECID -> {board, name, isin, sectype, listlevel, facevalue, couponpercent}
for (const [label, path] of lists) {
  const r = await iss(path, { 'iss.only': 'securities', 'iss.meta': 'off' });
  const b = r.json?.securities;
  if (!b) { log(`  ${label}: нет списка (${r.error || r.status})`); continue; }
  const c = colIndex(b);
  for (const row of b.data) {
    const secid = row[c.SECID];
    if (!secid || nowMap.has(secid)) continue;
    nowMap.set(secid, {
      board: row[c.BOARDID], name: row[c.SHORTNAME], secname: row[c.SECNAME], isin: row[c.ISIN],
      sectype: row[c.SECTYPE], listlevel: row[c.LISTLEVEL], facevalue: row[c.FACEVALUE],
      faceunit: row[c.FACEUNIT], couponpercent: row[c.COUPONPERCENT] ?? null, offerdate: row[c.OFFERDATE],
    });
  }
  await sleep(SLEEP);
}
log(`  бумаг в текущих списках: ${nowMap.size}`);

// ---------- 3. history досок NDM за окно (там идут размещения) ----------
const placedSecids = new Map(); // SECID -> {board, trades, volume, days:Set}
for (const board of BOND_BOARDS) {
  const path = `/iss/history/engines/stock/markets/ndm/boards/${board}/securities.json`;
  for (let page = 0; page < 20; page++) {
    const r = await iss(path, { from: FROM, till: TILL, 'iss.meta': 'off', limit: 100, start: page * 100 });
    const b = r.json?.history;
    const cur = r.json?.['history.cursor'];
    if (!b) break;
    const c = colIndex(b);
    for (const row of b.data) {
      const secid = row[c.SECID];
      if (!secid) continue;
      const e = placedSecids.get(secid) || { board, trades: 0, volume: 0, days: new Set(), value: 0 };
      e.trades += Number(row[c.NUMTRADES] || 0);
      e.volume += Number(row[c.VOLUME] || 0);
      e.value += Number(row[c.VALUE] || 0);
      if (row[c.TRADEDATE]) e.days.add(String(row[c.TRADEDATE]).slice(0, 10));
      placedSecids.set(secid, e);
    }
    const total = cur ? cur.data[0][colIndex(cur).TOTAL] : 0;
    if (!b.data.length || page * 100 + 100 >= total) break;
    await sleep(SLEEP);
  }
}
log(`  доски размещения NDM за окно: ${placedSecids.size} SECID со строками history`);

// ---------- 4. кандидаты ----------
const candidates = new Set();
let skippedKnown = 0;
for (const secid of nowMap.keys()) {
  if (!EXHAUSTIVE && oldSet.has(secid)) { skippedKnown++; continue; } // торговалась до окна → не новинка
  candidates.add(secid);
}
for (const secid of placedSecids.keys()) candidates.add(secid); // размещение в окне — берём независимо от среза
log(`  кандидатов на проверку описания: ${candidates.size} (отсеяно как «торговались до окна»: ${skippedKnown})`);

// ---------- 5. описания кандидатов (ISSUEDATE, EMITTER_ID) с кэшем ----------
const meta = loadJson(META_CACHE);
const REFRESH_META = flag('refresh-meta');
const need = [...candidates].filter((s) => REFRESH_META || !meta[s]?.isd);
if (need.length) log(`  запрашиваю описания ${need.length} бумаг (остальные из кэша)…`);
{
  const queue = [...need];
  let done = 0;
  const worker = async () => {
    for (;;) {
      const secid = queue.shift();
      if (!secid) return;
      const r = await iss(`/iss/securities/${secid}.json`, { 'iss.only': 'description', 'iss.meta': 'off' });
      const dm = {};
      for (const row of r.json?.description?.data || []) dm[row[0]] = row[2];
      meta[secid] = {
        isd: dm.ISSUEDATE ?? null, mat: dm.MATDATE ?? null, emitter: dm.EMITTER_ID != null ? String(dm.EMITTER_ID) : null,
        isin: dm.ISIN ?? null, name: dm.NAME ?? null, shortname: dm.SHORTNAME ?? null,
        type: dm.TYPE ?? null, sectype: dm.SECTYPE ?? null, bondtype: dm.BONDTYPE ?? null,
        bondsubtype: dm.BONDSUBTYPE ?? null, faceunit: dm.FACEUNIT ?? null, currencyid: dm.CURRENCYID ?? null,
        issuesize: dm.ISSUESIZE ?? null, startmoex: dm.STARTDATEMOEX ?? null,
        err: r.json ? null : (r.error || `HTTP ${r.status}`),
      };
      if (++done % 50 === 0) log(`    …${done}/${need.length}`);
      await sleep(SLEEP);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, CONC) }, worker));
  saveJson(META_CACHE, meta);
}

// ---------- 6. размещения окна ----------
const inWindow = [];
for (const secid of candidates) {
  const m = meta[secid];
  if (!m?.isd) continue;
  const isd = String(m.isd).slice(0, 10);
  if (isd < FROM || isd > TILL) continue; // дата начала размещения — главный фильтр
  const lst = nowMap.get(secid) || {};
  inWindow.push({
    secid, isin: m.isin || lst.isin || null, name: m.name || lst.secname || m.shortname || secid,
    shortname: lst.name || m.shortname || null, secname: lst.secname || m.name || null, emitter: m.emitter, issuedate: isd, matdate: m.mat ? String(m.mat).slice(0, 10) : null,
    board: lst.board || placedSecids.get(secid)?.board || null, sectype: lst.sectype || m.sectype || null,
    listlevel: lst.listlevel ?? null, couponpercent: lst.couponpercent ?? null, facevalue: lst.facevalue ?? null,
    bondtype: m.bondtype || null, bondsubtype: m.bondsubtype || null, issuesize: m.issuesize ?? null,
    placementTrades: placedSecids.get(secid)?.trades ?? null, placementDays: placedSecids.get(secid)?.days.size ?? null,
  });
}
inWindow.sort((a, b) => (a.issuedate < b.issuedate ? 1 : a.issuedate > b.issuedate ? -1 : String(a.name).localeCompare(String(b.name), 'ru')));
log(`\nВыпусков с датой начала размещения в окне: ${inWindow.length}`);

// ---------- 7. названия эмитентов ----------
const EMITTER_NAMES = meta._emitters || {}; // { id: {title, short} }
async function emitterName(id) {
  if (id && EMITTER_NAMES[id] && typeof EMITTER_NAMES[id] === 'object') return EMITTER_NAMES[id];
  if (!id) return null;
  const r = await iss(`/iss/emitters/${id}.json`, { 'iss.meta': 'off' });
  const blocks = r.json || {};
  let title = null, short = null;
  for (const key of ['emitter', 'description', 'emitters']) {
    const b = blocks[key];
    if (!b?.columns) continue;
    const c = colIndex(b);
    const row = b.data[0];
    if (!row) continue;
    if (c.NAME != null && String(row[c.NAME]).toLowerCase() === 'title') { title = row[c.VALUE]; break; } // description: name/title/value
    if (c.TITLE != null) { title = row[c.TITLE]; short = c.SHORT_TITLE != null ? row[c.SHORT_TITLE] : null; break; } // emitter: TITLE/SHORT_TITLE
    if (c.title != null) { title = row[c.title]; break; } // emitters: id/title
  }
  meta._emitters = EMITTER_NAMES;
  EMITTER_NAMES[id] = { title: title || null, short: short || null };
  await sleep(SLEEP);
  return EMITTER_NAMES[id];
}
for (const b of inWindow) {
  const e = await emitterName(b.emitter);
  b.emitterName = e?.title || null;
  b.emitterShort = e?.short || e?.title || null;
}
saveJson(META_CACHE, meta);

// ---------- 8. рейтинги: сначала выпуска, иначе эмитента ----------
const ratingCache = loadJson(RATING_CACHE);
const issueRatingCache = loadJson(ISSUE_RATING_CACHE);
const manual = loadJson(MANUAL_RATINGS);
const REFRESH_RATINGS = flag('refresh-ratings');
const stale = [...new Set(inWindow.map((b) => b.emitter).filter(Boolean))].filter((id) => {
  const c = ratingCache[id];
  return REFRESH_RATINGS || !c || !c.fetched || (Date.now() - new Date(c.fetched).getTime()) / 864e5 > RATING_TTL_DAYS;
});
if (stale.length) log(`  рейтинги эмитентов: обновляю ${stale.length} (из кэша ${new Set(inWindow.map((b) => b.emitter)).size - stale.length})…`);
for (const id of stale) {
  const r = await emitterRatings(id);
  ratingCache[id] = { fetched: new Date().toISOString().slice(0, 10), items: r.items, best: r.best, error: r.error || null };
  await sleep(SLEEP);
}
if (stale.length) saveJson(RATING_CACHE, ratingCache);

// рейтинг выпуска (в ISS почти всегда пуст, но проверить дешевле, чем гадать)
const issueStale = inWindow.filter((b) => b.emitter && b.isin && !issueRatingCache[b.isin]);
if (issueStale.length) log(`  рейтинги выпусков: запрашиваю ${issueStale.length}…`);
for (const b of issueStale) {
  const r = await iss(`/iss/cci/rating/companies/ecbd_${b.emitter}/securities/isin_${b.isin}.json`);
  const blk = r.json?.cci_rating_securities;
  const items = [];
  if (blk?.columns) {
    const c = colIndex(blk);
    for (const row of blk.data) {
      const p = parseRating(row[c.rating_level_name_short_ru]);
      items.push({ agency: row[c.agency_name_short_ru], value: row[c.rating_level_name_short_ru], date: String(row[c.rating_date] || '').slice(0, 10), code: p?.code ?? null, score: p?.score ?? null });
    }
  }
  issueRatingCache[b.isin] = { fetched: new Date().toISOString().slice(0, 10), items, error: r.json ? null : (r.error || `HTTP ${r.status}`) };
  await sleep(SLEEP);
}
if (issueStale.length) saveJson(ISSUE_RATING_CACHE, issueRatingCache);

/** ручное дополнение: ключ — EMITTER_ID или подстрока названия выпуска/эмитента */
function manualRating(b) {
  const ok = (v) => (v && v.rating ? v : null);
  const direct = ok(manual[b.emitter]);
  if (direct) return direct;
  for (const [k, v] of Object.entries(manual)) {
    if (k.startsWith('_')) continue;
    if (new RegExp(k, 'i').test(`${b.secname || ''} ${b.name || ''} ${b.emitterName || ''}`)) { const m = ok(v); if (m) return m; }
  }
  return null;
}

for (const b of inWindow) {
  const issueItems = (issueRatingCache[b.isin]?.items || []).filter((i) => i.score != null).sort((x, y) => y.score - x.score);
  const emItems = (ratingCache[b.emitter]?.items || []).filter((i) => i.score != null).sort((x, y) => y.score - x.score);
  const man = manualRating(b);
  // рейтинг выпуска — приоритетный (это рейтинг самой бумаги); рейтинги эмитента от агентств,
  // которых нет среди рейтингов выпуска, добавляем следом, чтобы «+N» и проверка полосы видели оба уровня
  let items = [...issueItems, ...emItems.filter((e) => !issueItems.some((i) => i.agency === e.agency && i.code === e.code))];
  let source = issueItems.length ? 'выпуск' : emItems.length ? 'эмитент' : null;
  if (!items.length && man) {
    const p = parseRating(man.rating);
    items = [{ agency: man.agency || 'вручную', value: man.rating, date: man.date || '', code: p?.code || man.rating, score: p?.score ?? null }];
    source = 'вручную';
  }
  b.ratings = items;
  b.rating = items[0]?.code || null;
  b.ratingValue = items[0]?.value || null;
  b.ratingAgency = items[0]?.agency || null;
  b.ratingDate = items[0]?.date || null;
  b.ratingScore = items[0]?.score ?? null;
  b.ratingSource = source;
  b.otherRatings = items.slice(1).map((i) => `${i.agency} ${i.value}`).join('; ');
}
const issueRatedCount = inWindow.filter((b) => b.ratingSource === 'выпуск').length;

// ---------- 9. фильтр полосы рейтинга ----------
// Полоса — по ЛУЧШЕМУ рейтингу (как в market-map/amort-trade). Отдельно показываем выпуски,
// у которых лучший рейтинг выше полосы, но у другого агентства есть рейтинг внутри полосы:
// это не «ошибка фильтра», а развилка трактовки, и её надо видеть.
const inBand = (b) => b.ratingScore != null && b.ratingScore >= loScore && b.ratingScore <= hiScore;
const rated = ALL_RATINGS ? inWindow : inWindow.filter(inBand);
const outOfBand = ALL_RATINGS ? [] : inWindow.filter((b) => b.ratingScore != null && !inBand(b));
const noRating = ALL_RATINGS ? [] : inWindow.filter((b) => b.ratingScore == null);
const altInBand = ALL_RATINGS ? [] : outOfBand.filter((b) => b.ratings.some((r) => r.score != null && r.score >= loScore && r.score <= hiScore));

// ---------- 10. вывод ----------
const pad = (s, n, right = false) => {
  const t = String(s ?? '—');
  const w = [...t].length;
  return w >= n ? t : right ? ' '.repeat(n - w) + t : t + ' '.repeat(n - w);
};
log(`\n=== Выпуски с рейтингом ${RATING_MIN} … ${RATING_MAX} (${rated.length}) ===`);
log(`${pad('№', 3, true)} ${pad('Наименование', 24)} ${pad('ISIN', 14)} ${pad('Рейтинг', 9)} ${pad('Агентство', 11)} ${pad('Размещение', 11)} ${pad('Эмитент', 22)} ${pad('Погашение', 11)} SECID`);
rated.forEach((b, i) => {
  log(`${pad(i + 1, 3, true)} ${pad(b.name, 24)} ${pad(b.isin, 14)} ${pad(`${b.rating}${b.ratingSource === 'выпуск' ? '' : '*'}`, 9)} ${pad(b.ratingAgency, 11)} ${pad(b.issuedate, 11)} ${pad(b.emitterShort, 22)} ${pad(b.matdate, 11)} ${b.secid}`);
});
log(`* рейтинг ЭМИТЕНТА: рейтинг самой бумаги в ISS заполнен у ${issueRatedCount} из ${inWindow.length} размещений окна — см. §9.59 отчёта`);

if (outOfBand.length) {
  log(`\nВне полосы (${RATING_MIN}…${RATING_MAX}) — ${outOfBand.length} размещений окна (лучший рейтинг):`);
  for (const b of outOfBand) log(`  ${pad(b.issuedate, 11)} ${pad(b.name, 24)} ${pad(b.isin, 14)} ${pad(b.rating, 9)} ${pad(b.ratingAgency, 11)} ${b.emitterShort || b.emitterName || ''}`);
}
if (altInBand.length) {
  log(`\n⚠ лучший рейтинг выше полосы, но у другого агентства рейтинг ВНУТРИ полосы — ${altInBand.length}:`);
  for (const b of altInBand) log(`  ${pad(b.name, 24)} ${pad(b.isin, 14)} лучший ${b.rating} (${b.ratingAgency}), ещё: ${b.otherRatings}`);
}
if (noRating.length) {
  log(`\nРейтинга нет ни у выпуска, ни у эмитента в ISS — ${noRating.length} размещений окна (можно вписать в ${MANUAL_RATINGS}):`);
  for (const b of noRating) log(`  ${pad(b.issuedate, 11)} EMITTER_ID ${pad(b.emitter, 7)} ${pad(b.name, 24)} ${pad(b.isin, 14)} ${b.emitterShort || b.emitterName || ''}`);
}

// ---------- 11. выгрузки ----------
if (CSV_OUT) {
  const esc = (v) => { const s = v == null ? '' : String(v); return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const head = ['issuedate', 'name', 'shortname', 'secname', 'isin', 'secid', 'rating', 'ratingValue', 'ratingAgency', 'ratingDate', 'ratingSource', 'otherRatings', 'emitter', 'emitterShort', 'emitterName', 'matdate', 'board', 'bondtype', 'bondsubtype', 'listlevel', 'couponpercent', 'facevalue', 'issuesize', 'placementTrades', 'placementDays'];
  const rows = rated.map((b) => head.map((h) => esc(b[h])).join(','));
  mkdirSync(dirname(CSV_OUT), { recursive: true });
  writeFileSync(CSV_OUT, '\uFEFF' + [head.join(','), ...rows].join('\n'), 'utf8');
  log(`\nCSV: ${CSV_OUT} (${rated.length} строк)`);
}
if (JSON_OUT) {
  saveJson(JSON_OUT, {
    from: FROM, till: TILL, ratingMin: RATING_MIN, ratingMax: RATING_MAX, oldDate: oldDateUsed,
    rule: 'ISSUEDATE (дата начала размещения) в окне; рейтинг — рейтинг выпуска, если он заполнен в ISS (24 из 125 за сентябрь 2026), иначе лучший рейтинг эмитента; источник /iss/cci/rating/companies/ecbd_<EMITTER_ID>[/securities/isin_<ISIN>].json',
    count: rated.length, bonds: rated, outOfBand, altInBand, noRating,
  });
  log(`JSON: ${JSON_OUT}`);
}
if (HTML_OUT) {
  const color = { AAA: '#1a7f37', 'AA+': '#3f9c46', AA: '#6cb254', 'AA-': '#97c26a', 'A+': '#c3cf7a', A: '#ded08b', 'A-': '#e8c07d', 'BBB+': '#e5a866', BBB: '#e09055', 'BBB-': '#d97b4c', 'BB+': '#cd6244', BB: '#c04c3e', 'BB-': '#b03a3a', 'B+': '#a02b34', B: '#8f1f2e', 'B-': '#7d1628', CCC: '#6a0f22' };
  const h = (s) => String(s ?? '').replace(/[&<>"]/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
  const row = (b, i, cls = '', alt = false) => {
    const emitterLevel = b.rating && b.ratingSource !== 'выпуск';
    return `<tr class="${cls}">${alt ? '<td></td>' : `<td class=n>${i + 1}</td>`}<td>${h(b.name)}${b.shortname && b.shortname !== b.name ? ` <span class=short>(${h(b.shortname)})</span>` : ''}</td><td class=mono>${h(b.isin)}</td><td>${b.rating ? `<span class=chip style="background:${color[b.rating] || '#9aa0a6'}">${h(b.rating)}</span>` : '—'}${b.ratings?.length > 1 ? ` <span class=other title="${h(b.otherRatings)}">+${b.ratings.length - 1}</span>` : ''}</td><td>${h(b.ratingAgency)}${emitterLevel ? ` <span class=star title="в ISS это рейтинг ЭМИТЕНТА: рейтинг самой бумаги не заполнен (заполнен у ${issueRatedCount} из ${inWindow.length} размещений окна)">*</span>` : ''}</td><td class=mono>${h(b.ratingDate)}</td><td class=mono>${h(b.issuedate)}</td><td>${h(b.emitterShort || b.emitterName)}</td><td class=mono>${h(b.secid)}</td><td class=mono>${h(b.matdate)}</td></tr>`;
  };
  const rowsHtml = rated.map((b, i) => row(b, i)).join('\n');
  const outRows = [...outOfBand.map((b) => row(b, 0, 'dim', true)),
    ...(altInBand.length ? [`<tr class=alt><td colspan=10>⚠ сюда же относятся выпуски, у которых лучший рейтинг выше полосы, но у другого агентства рейтинг внутри полосы: ${altInBand.map((b) => `${h(b.name)} (${h(b.otherRatings)})`).join('; ')}</td></tr>`] : []),
    ...noRating.map((b) => `<tr class=dim><td></td><td>${h(b.name)}</td><td class=mono>${h(b.isin)}</td><td>—</td><td>—</td><td></td><td class=mono>${h(b.issuedate)}</td><td>${h(b.emitterShort || b.emitterName)}</td><td class=mono>${h(b.secid)}</td><td class=mono>${h(b.matdate)}</td></tr>`)].join('\n');
  const html = `<!doctype html><html lang=ru><meta charset=utf-8><title>Размещения ${FROM}…${TILL}</title>
<style>
 body{font:14px/1.45 -apple-system,Segoe UI,Roboto,Arial,sans-serif;margin:24px;color:#1c1e21;background:#fff}
 h1{font-size:20px;margin:0 0 4px} .sub{color:#5b6169;margin-bottom:16px}
 table{border-collapse:collapse;width:100%} th,td{padding:6px 9px;border-bottom:1px solid #e6e8eb;text-align:left;vertical-align:top}
 th{background:#f5f6f8;font-weight:600;position:sticky;top:0} tr:hover td{background:#fafbfc}
 .mono{font-family:ui-monospace,Consolas,monospace;white-space:nowrap} .n{color:#8b9199;text-align:right;width:2.5em}
 .chip{display:inline-block;padding:1px 7px;border-radius:9px;color:#fff;font-weight:600;font-size:12.5px}
 .star{color:#b26a00;cursor:help} .other{color:#5b6169;font-size:12px;cursor:help;border-bottom:1px dotted #9aa0a6}
 .short{color:#8b9199;font-size:12px} .dim td{color:#8b9199;background:#fcfcfd}
 .alt td{background:#fff8e6;color:#7a5b00;font-size:12.5px} h2{font-size:16px;margin:26px 0 6px}
 .legend{color:#5b6169;font-size:12.5px;margin:8px 0 0}
</style>
<h1>Выпуски облигаций, размещённые ${h(FROM)} — ${h(TILL)}</h1>
<div class=sub>Рейтинг от ${h(RATING_MIN)} до ${h(RATING_MAX)} включительно · всего ${rated.length} выпусков · всего размещений окна ${inWindow.length} · срез «что было до окна»: ${h(oldDateUsed || '—')} · рейтинги: MOEX ISS, лучший из рейтингов эмитента</div>
<table><thead><tr><th class=n>№</th><th>Наименование</th><th>ISIN</th><th>Рейтинг</th><th>Агентство</th><th>Дата рейтинга</th><th>Размещение</th><th>Эмитент</th><th>SECID</th><th>Погашение</th></tr></thead>
<tbody>${rowsHtml}</tbody></table>
<div class=legend>* — рейтинг ЭМИТЕНТА: рейтинг самой бумаги в ISS заполнен только у ${issueRatedCount} из ${inWindow.length} размещений окна; «+N» — другие рейтинги (выпуска и эмитента) от иных агентств (наведите курсор). В скобках серым — короткое биржевое наименование, если оно отличается от полного.</div>
${outRows ? `<h2>Вне полосы рейтинга / без рейтинга в ISS</h2><table><thead><tr><th class=n></th><th>Наименование</th><th>ISIN</th><th>Рейтинг</th><th>Агентство</th><th>Дата рейтинга</th><th>Размещение</th><th>Эмитент</th><th>SECID</th><th>Погашение</th></tr></thead><tbody>${outRows}</tbody></table><div class=legend>Серые строки — размещения того же окна, не попавшие в полосу ${h(RATING_MIN)}…${h(RATING_MAX)}: рейтинг вне полосы либо отсутствует в ISS.</div>` : ''}
</html>`;
  mkdirSync(dirname(HTML_OUT), { recursive: true });
  writeFileSync(HTML_OUT, html, 'utf8');
  log(`HTML: ${HTML_OUT}`);
  if (OPEN) { try { spawn('cmd', ['/c', 'start', '', HTML_OUT], { detached: true, stdio: 'ignore' }).unref(); } catch {} }
}
