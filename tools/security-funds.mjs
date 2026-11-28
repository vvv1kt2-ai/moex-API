#!/usr/bin/env node
// security-funds.mjs — периодический отчёт «ценная бумага → индексы → ПИФ/БПИФ на эти индексы».
//
//   node tools/security-funds.mjs SU26238RMFS4 RU000A10FZQ0
//   node tools/security-funds.mjs RU000A10FZQ0 --detect --csv data/bond-funds.csv --diff data/prev.json
//
// Что делает:
//   1) находит индексы, в состав которых входит бумага. Обратного эндпоинта «бумага → индексы»
//      в ISS нет, поэтому обходятся составы всех индексов набора:
//      /iss/statistics/engines/stock/markets/index/analytics/<INDEXID>.json
//   2) находит ПИФ/БПИФ, привязанные к этим индексам. Привязка берётся из карты
//      data/fund-index-map.json (курируемая; автозаписи помечены method) и из совпадения
//      кода индекса с названием фонда;
//   3) показывает облигационные фонды без индекса (активные) и число бумаг в портфеле
//      (description iNAV-кода, поле CONSTITUENTS);
//   4) --detect определяет базовый индекс фонда по корреляции дневных доходностей iNAV-кода
//      с индексами (истории кэшируются) и записывает результат в карту;
//   5) --diff сравнивает текущий результат с предыдущей JSON-выгрузкой — для периодических прогонов.
//
// Все находки по API — в docs/research/moex-api-bonds.md (§7 индексы, §7.4 состав индекса, iNAV).

import { iss, sleep, colIndex } from './iss-lib.mjs';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

// ───────────────────────── аргументы ─────────────────────────
const argv = process.argv.slice(2);
const opts = {
  secids: [], scope: 'bonds', refresh: false, detect: false, history: false,
  showFunds: true, csv: null, jsonOut: null, diff: null, minCorr: 0.75,
  sleepMs: 110, top: 25, quiet: false, from: null, till: null, secidsFile: null, allFunds: false, issuer: null,
};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--scope') opts.scope = argv[++i];
  else if (a === '--refresh') opts.refresh = true;
  else if (a === '--detect') opts.detect = true;
  else if (a === '--history') opts.history = true;
  else if (a === '--no-funds') opts.showFunds = false;
  else if (a === '--all-funds') opts.allFunds = true;
  else if (a === '--csv') opts.csv = argv[++i];
  else if (a === '--json') opts.jsonOut = argv[++i];
  else if (a === '--diff') opts.diff = argv[++i];
  else if (a === '--secids-file') opts.secidsFile = argv[++i];
  else if (a === '--issuer') opts.issuer = argv[++i];
  else if (a === '--min-corr') opts.minCorr = Number(argv[++i]);
  else if (a === '--sleep') opts.sleepMs = Number(argv[++i]);
  else if (a === '--top') opts.top = Number(argv[++i]);
  else if (a === '--from') opts.from = argv[++i];
  else if (a === '--till') opts.till = argv[++i];
  else if (a === '--quiet') opts.quiet = true;
  else if (a.startsWith('--')) { console.error('неизвестный флаг: ' + a); process.exit(1); }
  else opts.secids.push(a.toUpperCase());
}
// список бумаг из файла (по одному SECID в строке) — для периодических прогонов по портфелю
if (opts.secidsFile) {
  try {
    const list = readFileSync(opts.secidsFile, 'utf8').split(/\r?\n/)
      .map(s => s.split(/[;,\t]/)[0].trim().toUpperCase())
      .filter(s => s && !s.startsWith('#'));
    opts.secids.push(...list);
  } catch (e) { console.error(`не удалось прочитать ${opts.secidsFile}: ${e.message}`); process.exit(1); }
}
// --issuer: развернуть эмитента (ИНН или часть названия) во все его выпуски.
// Полного справочника бумаг в ISS нет, поэтому источник — поиск /iss/securities.json?q=
// (без q= отдаёт 0 строк), фильтр по emitent_inn / emitent_title.
if (opts.issuer) {
  const q = String(opts.issuer).trim();
  let found = [];
  for (const query of [q, ...(q.length > 6 ? [] : [q.replace(/\s+/g, '')])]) {
    const r = await iss('/iss/securities.json', { 'iss.meta': 'off', q: query, limit: '100' });
    const rs = rows(r.json?.securities).filter(x => /bond|ppif|share/i.test(String(x.type ?? '')));
    const mine = rs.filter(x => x.emitent_inn === q || new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(`${x.emitent_title ?? ''} ${x.shortname ?? ''}`));
    found.push(...mine);
    if (found.length) break;
    await sleep(opts.sleepMs);
  }
  const uniq = [...new Map(found.map(x => [x.secid, x])).values()];
  if (!uniq.length) { console.error(`по эмитенту «${q}» выпусков не найдено`); process.exit(1); }
  const inBonds = uniq.filter(x => /bond/i.test(String(x.type ?? '')));
  opts.issuerInfo = {
    query: q,
    title: uniq[0].emitent_title, inn: uniq[0].emitent_inn ?? null,
    total: uniq.length, traded: inBonds.filter(x => x.is_traded === 1).length,
  };
  opts.secids.push(...uniq.map(x => x.secid));
  console.log(`· эмитент «${opts.issuerInfo.title}» (ИНН ${opts.issuerInfo.inn}): выпусков ${uniq.length}, из них торгуется ${opts.issuerInfo.traded}`);
}

opts.secids = [...new Set(opts.secids)];
if (!opts.secids.length) {
  console.log(`usage: node tools/security-funds.mjs <SECID> [SECID ...] [опции]
  --scope bonds|main|all   набор индексов: облигационные коллекции (по умолчанию) | гос+основные | все
  --secids-file <файл>     список бумаг из файла (по одному SECID в строке; # — комментарий)
  --issuer <ИНН|название>  развернуть эмитента во все его выпуски (поиск /iss/securities.json?q=)
  --detect                 определить базовый индекс фонда по корреляции (пишет data/fund-index-map.json)
  --min-corr N             порог корреляции для уверенной привязки (по умолчанию 0.75)
  --history                показать историю вхождения бумаги в индекс (/analytics/<ID>/tickers)
  --no-funds               не выводить блок «ПИФ без индекса»
  --all-funds              в блоке «ПИФ без индекса» показывать все классы активов, не только облигационные
  --refresh                обновить кэши (составы индексов, список фондов, iNAV, истории)
  --diff <ранее.json>      сравнить с предыдущей выгрузкой (--json) и показать изменения
  --csv <файл>             выгрузка связок бумага-индекс-фонд
  --json <файл>            выгрузка полного результата
  --from/--till ГГГГ-ММ-ДД  окно для --detect (по умолчанию 120 дней)
  --top N                  сколько фондов показывать в блоке «без индекса» (по умолчанию 25)
  --sleep MS               пауза между запросами (по умолчанию 110)`);
  process.exit(0);
}

// ───────────────────────── утилиты ─────────────────────────
const log = (...a) => { if (!opts.quiet) console.log(...a); };
const pad = (s, n) => { s = String(s ?? ''); return s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length); };
const padl = (s, n) => { s = String(s ?? ''); return s.length >= n ? s : ' '.repeat(n - s.length) + s; };
/** обрезка длинного названия с сохранением ХВОСТА: у индексов различающий код стоит в конце
 *  («Индекс МосБиржи Государственных Облигаций RUGBITR10Y» vs …RUGBICP10Y) */
const clip = (s, n) => {
  s = String(s ?? '');
  if (s.length <= n) return pad(s, n);
  const tail = Math.min(16, Math.floor(n / 2));
  return s.slice(0, n - tail - 1) + '…' + s.slice(-tail);
};
const norm = (s) => String(s ?? '').toUpperCase().replace(/Ё/g, 'Е');
const tokens = (s) => norm(s).split(/[^0-9A-ZА-Я]+/).filter(t => t.length >= 3);
const MSK_TODAY = () => new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10); // МСК = UTC+3
const dataDir = 'data';
mkdirSync(dataDir, { recursive: true });

const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const writeJson = (f, o) => writeFileSync(f, JSON.stringify(o, null, 1), 'utf8');

/** блок ISS → массив объектов */
function rows(block) {
  if (!block || !Array.isArray(block.columns)) return [];
  const m = colIndex(block);
  return block.data.map(r => Object.fromEntries(block.columns.map((c, i) => [c, r[i]])));
}
const uniqBy = (arr, key) => [...new Map(arr.map(x => [key(x), x])).values()];

// ───────────────────────── 1. список индексов набора ─────────────────────────
const SCOPES = {
  bonds: ['stock_index_bonds', 'stock_index_bonds_state', 'stock_index_bonds_corporate',
    'stock_index_bonds_municipal', 'stock_index_bonds_retiring', 'stock_index_eurobonds',
    'stock_index_quotationlist_bond'],
  main: ['stock_index_bonds', 'stock_index_bonds_state'],
  all: ['stock_index_all'],
};

async function loadIndexList() {
  const file = `${dataDir}/iss-index-list-${opts.scope}.json`;
  if (!opts.refresh) {
    const c = readJson(file);
    if (c?.indices?.length) return c;
  }
  const byId = new Map();
  for (const coll of SCOPES[opts.scope] ?? SCOPES.bonds) {
    const r = await iss('/iss/statistics/engines/stock/markets/index/analytics.json',
      { 'iss.meta': 'off', security_collection: coll, limit: 'unlimited' });
    for (const it of rows(r.json?.indices)) {
      if (!it.indexid) continue;
      if (!byId.has(it.indexid)) byId.set(it.indexid, { indexid: it.indexid, shortname: it.shortname, from: it.from, till: it.till, collections: [] });
      byId.get(it.indexid).collections.push(coll);
    }
    await sleep(opts.sleepMs);
  }
  const out = { scope: opts.scope, builtAt: new Date().toISOString(), indices: [...byId.values()] };
  writeJson(file, out);
  log(`· индексов в наборе «${opts.scope}»: ${out.indices.length}`);
  return out;
}

/** человекочитаемые названия индексов (в analytics у ряда индексов shortname == indexid) */
async function loadIndexNames() {
  const file = `${dataDir}/iss-index-names.json`;
  if (!opts.refresh) {
    const c = readJson(file);
    // пустой объект — тоже промах кэша (первый прогон мог упасть на сети), не считать его валидным
    if (c?.names && Object.keys(c.names).length) return c.names;
  }
  const names = {};
  for (const board of ['SNDX', 'RTSI', 'MMIX', 'SDII', 'AGRO']) {
    const r = await iss(`/iss/engines/stock/markets/index/boards/${board}/securities.json`, { 'iss.meta': 'off', limit: 'unlimited', 'iss.only': 'securities' });
    for (const x of rows(r.json?.securities)) {
      if (!x.SECID || names[x.SECID]) continue;
      // SHORTNAME у части индексов дублирует код (RUGBICP7Y+) — тогда берём NAME
      const short = x.SHORTNAME && x.SHORTNAME !== x.SECID ? x.SHORTNAME : null;
      names[x.SECID] = short ?? x.NAME ?? null;
    }
    await sleep(opts.sleepMs);
  }
  if (Object.keys(names).length) writeJson(file, { builtAt: new Date().toISOString(), names });
  else log('! названия индексов не получены — оставляю прежний кэш');
  return names;
}

// ───────────────────────── 2. составы индексов (бумага → индексы) ─────────────────────────
const membersFile = () => `${dataDir}/iss-index-members-${MSK_TODAY()}.json`;

async function loadCompositions(indexList) {
  const file = membersFile();
  const cache = (opts.refresh ? null : readJson(file)) ?? { date: MSK_TODAY(), members: {} };
  const todo = indexList.indices.filter(i => !(i.indexid in cache.members));
  if (todo.length) log(`· обход составов: ${todo.length} индексов (${Object.keys(cache.members).length} уже в кэше)…`);
  let n = 0;
  for (const idx of todo) {
    let data = [], date = null;
    for (const params of [{ limit: 'unlimited' }, { limit: 'unlimited', date: idx.till }]) {
      const r = await iss(`/iss/statistics/engines/stock/markets/index/analytics/${idx.indexid}.json`, { 'iss.meta': 'off', ...params });
      const rs = rows(r.json?.analytics);
      if (rs.length) { data = rs; date = rs[0].tradedate ?? null; break; }
      await sleep(opts.sleepMs);
    }
    const weights = {}, names = {};
    for (const x of data) {
      const ids = String(x.secids ?? '').split(/[\s,;|]+/).filter(Boolean);
      const list = ids.length ? ids : (x.ticker ? [x.ticker] : []);
      for (const sid of list) {
        const k = sid.toUpperCase();
        weights[k] = (weights[k] ?? 0) + (Number(x.weight) || 0);
        names[k] = names[k] ?? (x.shortnames || x.ticker || k);
      }
    }
    cache.members[idx.indexid] = { shortname: idx.shortname, date, count: data.length, weights, names };
    n++;
    if (n % 25 === 0) log(`   … ${n}/${todo.length}`);
    await sleep(opts.sleepMs);
  }
  if (todo.length) writeJson(file, cache);
  return cache;
}

// ───────────────────────── 3. фонды ─────────────────────────
const fundsFile = () => `${dataDir}/iss-funds-cache.json`;
const inavFile = () => `${dataDir}/iss-inav-cache.json`;

const KIND = { J: 'БПИФ', A: 'ПИФ', B: 'ЗПИФ', E: 'ETF' };

/** фонды из списка рынка акций (паи: SECTYPE A/B/J/E) */
async function loadFundsMarket() {
  const r = await iss('/iss/engines/stock/markets/shares/securities.json', { 'iss.meta': 'off', limit: 'unlimited' });
  return uniqBy(rows(r.json?.securities)
    .filter(x => KIND[x.SECTYPE])
    .map(x => ({
      secid: x.SECID, name: x.SECNAME, short: x.SHORTNAME, lat: x.LATNAME, isin: x.ISIN,
      kind: KIND[x.SECTYPE], board: x.BOARDID, listed: true,
    })), f => f.secid);
}

/** все iNAV-коды с описанием: связь iNAV↔фонд и число бумаг в портфеле (CONSTITUENTS) */
async function loadInav() {
  const cached = opts.refresh ? null : readJson(inavFile());
  if (cached?.items?.length) return cached.items;
  const lst = await iss('/iss/engines/stock/markets/index/boards/INAV/securities.json', { 'iss.meta': 'off', limit: 'unlimited' });
  const codes = rows(lst.json?.securities).map(x => ({ secid: x.SECID, short: x.SHORTNAME }));
  log(`· iNAV-тикеров: ${codes.length}, опрашиваю описания…`);
  const items = [];
  let i = 0;
  for (const c of codes) {
    const d = await iss(`/iss/securities/${c.secid}.json`, { 'iss.only': 'description', 'iss.meta': 'off' });
    const g = {};
    for (const x of rows(d.json?.description)) g[x.name] = x.value;
    items.push({
      inav: c.secid, short: c.short, name: g.NAME, latname: g.LATNAME,
      underlyingTicker: String(g.UNDERLYINGTICKER ?? '').replace(/^_/, ''),
      underlyingIsin: String(g.UNDERLYINGISIN ?? '').replace(/^_/, ''),
      variantB: String(g.UNDERLYINGTICKER ?? '').startsWith('_'),
      constituents: g.CONSTITUENTS == null ? null : Number(g.CONSTITUENTS),
      assetClass: /облигац/i.test(g.CALCMODEDESCR ?? '') ? 'облигации' : /акци/i.test(g.CALCMODEDESCR ?? '') ? 'акции' : null,
      type: g.TYPE, typename: g.TYPENAME,
    });
    i++;
    if (i % 50 === 0) log(`   … ${i}/${codes.length}`);
    await sleep(opts.sleepMs);
  }
  writeJson(inavFile(), { builtAt: new Date().toISOString(), items });
  return items;
}

/** добор фондов, которые не попали в список рынка акций: iNAV-код без последней буквы = тикер фонда */
async function enrichFunds(funds, inav) {
  const file = `${dataDir}/iss-fund-extra-cache.json`;
  const cache = (opts.refresh ? null : readJson(file)) ?? { extra: {} };
  const known = new Set(funds.map(f => f.secid));
  const candidates = inav
    .filter(x => !known.has(x.underlyingTicker))
    .map(x => ({ inav: x.inav.replace(/^_/, ''), base: x.inav.replace(/^_/, '').slice(0, -1) }))
    .filter(c => c.base && !cache.extra[c.base] && !known.has(c.base));
  if (candidates.length) log(`· добор фондов по iNAV-кодам: ${candidates.length} запросов…`);
  let n = 0;
  for (const c of candidates) {
    const r = await iss('/iss/securities.json', { 'iss.meta': 'off', q: c.base, limit: '20' });
    const hit = rows(r.json?.securities).find(y => y.secid === c.base);
    cache.extra[c.base] = hit
      ? { secid: hit.secid, name: hit.name, short: hit.shortname, isin: hit.isin, type: hit.type, group: hit.group, board: hit.primary_boardid }
      : null;
    n++;
    if (n % 40 === 0) log(`   … ${n}/${candidates.length}`);
    await sleep(opts.sleepMs);
  }
  if (candidates.length) writeJson(file, cache);

  const extra = Object.values(cache.extra).filter(Boolean).map(x => ({
    secid: x.secid, name: x.name, short: x.short, lat: null, isin: x.isin,
    kind: /etf/i.test(x.type ?? '') && !/ppif/i.test(x.type ?? '') ? 'ETF' : 'БПИФ',
    board: x.board, listed: false,
  }));
  return uniqBy([...funds, ...extra], f => f.secid);
}

/** привязка iNAV → фонд: по UNDERLYINGTICKER/ISIN, иначе по правилу «iNAV без последней буквы» */
function attachInav(funds, inav) {
  const bySec = new Map(funds.map(f => [f.secid, f]));
  const byIsin = new Map(funds.filter(f => f.isin).map(f => [f.isin, f]));
  let byTicker = 0, bySuffix = 0, orphan = 0;
  for (const x of inav) {
    const f = bySec.get(x.underlyingTicker) ?? byIsin.get(x.underlyingIsin)
      ?? (!x.underlyingTicker && !x.underlyingIsin ? bySec.get(x.inav.replace(/^_/, '').slice(0, -1)) : null);
    if (!f) { orphan++; continue; }
    const how = bySec.has(x.underlyingTicker) || byIsin.has(x.underlyingIsin) ? 'ticker' : 'suffix';
    how === 'ticker' ? byTicker++ : bySuffix++;
    if (x.variantB) { f.inavB = x.inav; f.iConstituentsB = x.constituents; continue; }
    if (!f.inav || f.iConstituents == null) {
      f.inav = x.inav; f.iConstituents = x.constituents; f.assetClass = x.assetClass;
      f.iUnderlying = x.underlyingTicker || x.underlyingIsin || null; f.iType = x.type; f.inavHow = how;
    }
  }
  log(`· привязка iNAV→фонд: по тикеру/ISIN ${byTicker}, по суффиксу ${bySuffix}, без пары ${orphan}`);
  return funds;
}

// ───────────────────────── 4. карта «фонд → индекс» ─────────────────────────
const MAP_FILE = `${dataDir}/fund-index-map.json`;
const loadMap = () => readJson(MAP_FILE) ?? { note: 'SECID фонда → базовый индекс; manual=true — курируемая запись', funds: {} };

/** привязка по коду индекса в названии фонда (например «TMOS ETF T-CAPITAL IMOEX») */
function nameMatchIndex(fund, indexList) {
  const t = new Set(tokens(`${fund.lat ?? ''} ${fund.name ?? ''} ${fund.short ?? ''} ${fund.secid}`));
  return indexList.indices.filter(i => t.has(norm(i.indexid))).map(i => i.indexid);
}

// ───────────────────────── 5. детекция индекса по корреляции ─────────────────────────
function dailyReturns(map) {
  const ks = [...map.keys()].sort();
  const r = new Map();
  for (let i = 1; i < ks.length; i++) {
    const a = map.get(ks[i - 1]), b = map.get(ks[i]);
    if (a > 0 && b > 0) r.set(ks[i], b / a - 1);
  }
  return r;
}
function corr(x, y) {
  const keys = [...x.keys()].filter(k => y.has(k));
  if (keys.length < 15) return { n: keys.length, r: NaN };
  const xs = keys.map(k => x.get(k)), ys = keys.map(k => y.get(k));
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < xs.length; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return { n: keys.length, r: sxx && syy ? sxy / Math.sqrt(sxx * syy) : NaN };
}

/** история CLOSE инструмента; кэш — объект серии, пишется вызывающим кодом (не на каждый запрос) */
async function closes(secid, boards, cache) {
  if (secid in cache.series) return cache.series[secid] ? new Map(Object.entries(cache.series[secid])) : null;
  let map = null;
  for (const board of boards) {
    const r = await iss(`/iss/history/engines/stock/markets/index/boards/${board}/securities/${secid}.json`,
      { 'iss.meta': 'off', from: opts.from, till: opts.till, limit: 'unlimited' });
    const rs = rows(r.json?.history).filter(x => Number(x.CLOSE) > 0);
    if (rs.length) { map = new Map(rs.map(x => [String(x.TRADEDATE).slice(0, 10), Number(x.CLOSE)])); break; }
    await sleep(opts.sleepMs);
  }
  cache.series[secid] = map ? Object.fromEntries(map) : null;
  return map;
}

async function detectIndexes(funds, indexList, map) {
  if (!opts.from) opts.from = new Date(Date.now() - 120 * 86400e3).toISOString().slice(0, 10);
  if (!opts.till) opts.till = MSK_TODAY();
  const histFile = `${dataDir}/iss-hist-cache-${opts.from}_${opts.till}.json`;
  const cache = (opts.refresh ? null : readJson(histFile)) ?? { series: {} };
  const flush = () => writeJson(histFile, cache);

  const boardMap = new Map();
  for (const b of ['SNDX', 'RTSI', 'MMIX']) {
    const r = await iss(`/iss/engines/stock/markets/index/boards/${b}/securities.json`, { 'iss.meta': 'off', limit: 'unlimited', 'iss.only': 'securities' });
    for (const x of rows(r.json?.securities)) {
      if (!boardMap.has(x.SECID)) boardMap.set(x.SECID, []);
      boardMap.get(x.SECID).push(b);
    }
    await sleep(opts.sleepMs);
  }

  log(`· детекция индексов по корреляции (${opts.from} … ${opts.till})…`);
  const candRet = new Map();
  let i = 0;
  for (const idx of indexList.indices) {
    const h = await closes(idx.indexid, boardMap.get(idx.indexid) ?? ['SNDX', 'RTSI', 'MMIX'], cache);
    if (h) candRet.set(idx.indexid, dailyReturns(h));
    if (++i % 30 === 0) { log(`   индексы: ${i}/${indexList.indices.length}`); flush(); }
  }
  log(`   индексов с историей: ${candRet.size}`);

  const targets = funds.filter(f => f.inav && !map.funds[f.secid]?.manual);
  let done = 0, weak = 0;
  for (const f of targets) {
    const h = await closes(f.inav, ['INAV'], cache);
    if (!h) continue;
    const fr = dailyReturns(h);
    const scored = [...candRet].map(([id, cr]) => ({ id, ...corr(fr, cr) }))
      .filter(x => !Number.isNaN(x.r)).sort((a, b) => Math.abs(b.r) - Math.abs(a.r));
    if (!scored.length) continue;
    const [best, second] = scored;
    const ok = Math.abs(best.r) >= opts.minCorr;
    if (!ok) weak++;
    map.funds[f.secid] = {
      indexid: best.id, method: ok ? 'corr' : 'corr-weak', corr: Number(best.r.toFixed(3)), n: best.n,
      constituents: f.iConstituents ?? null, days: fr.size, checkedAt: MSK_TODAY(),
      runnerUp: second ? { indexid: second.id, corr: Number(second.r.toFixed(3)) } : null,
      fundName: f.name,
    };
    if (++done % 25 === 0) { log(`   фонды: ${done}/${targets.length}`); flush(); }
  }
  flush();
  writeJson(MAP_FILE, map);
  log(`   записей в карте: ${Object.keys(map.funds).length} (слабая корреляция: ${weak})`);
  return map;
}

// ───────────────────────── 6. основная логика ─────────────────────────
const indexList = await loadIndexList();
const indexNames = await loadIndexNames();
const compositions = await loadCompositions(indexList);
const inav = await loadInav();
const funds = attachInav(await enrichFunds(await loadFundsMarket(), inav), inav);
const map = loadMap();
if (opts.detect) await detectIndexes(funds, indexList, map);

for (const i of indexList.indices) i.title = i.shortname && i.shortname !== i.indexid ? i.shortname : (indexNames[i.indexid] ?? i.indexid);

// фонд → привязанные индексы (фонд может опираться на несколько индексов, напр. ценовой и TR)
const fundLinks = new Map();
for (const f of funds) {
  const entry = map.funds[f.secid];
  let ids = [];
  let how = null;
  if (entry?.method === 'corr') { ids = [entry.indexid]; how = 'корреляция'; }
  else {
    ids = nameMatchIndex(f, indexList);
    if (ids.length) how = ids.length > 1 ? `название (${ids.join('/')})` : 'название';
  }
  f._idx = ids[0] ?? null; f._link = how;
  if (ids.length) fundLinks.set(f.secid, { fund: f, ids, how, corr: entry?.method === 'corr' ? entry.corr : null });
}

const results = [];
const csvRows = [['SECID', 'INDEXID', 'INDEX_NAME', 'WEIGHT', 'INDEX_DATE', 'БУМАГ_В_ИНДЕКСЕ', 'FUND', 'FUND_NAME', 'FUND_KIND', 'FUND_INAV', 'БУМАГ_В_ФОНДЕ', 'СВЯЗЬ']];

for (const secid of opts.secids) {
  console.log(`\n${'═'.repeat(100)}\n${secid}\n${'═'.repeat(100)}`);
  const hits = [];
  for (const idx of indexList.indices) {
    const c = compositions.members[idx.indexid];
    if (!c) continue;
    const w = c.weights[secid];
    if (w === undefined) continue;
    hits.push({ indexid: idx.indexid, title: idx.title, weight: w, date: c.date, count: c.count });
  }
  hits.sort((a, b) => b.weight - a.weight);
  const secRow = { secid, indices: [], funds: [], fundsWithoutIndex: [] };

  if (!hits.length) {
    console.log(`  В индексы набора «${opts.scope}» не входит (проверено ${indexList.indices.length} индексов).`);
  } else {
    console.log(`  ИНДЕКСЫ (${hits.length}):`);
    console.log(`  ${pad('код', 16)}${pad('название', 46)}${padl('вес,%', 8)}${padl('бумаг', 7)}  состав на`);
    for (const h of hits) {
      const stale = h.date && (Date.parse(MSK_TODAY()) - Date.parse(h.date)) / 86400e3 > 7;
      console.log(`  ${pad(h.indexid, 16)}${clip(h.title, 46)}${padl(h.weight.toFixed(2), 8)}${padl(h.count, 7)}  ${h.date ?? '—'}${stale ? '  ⚠ мёртвый индекс' : ''}`);
    }
    if (hits.some(h => h.date && (Date.parse(MSK_TODAY()) - Date.parse(h.date)) / 86400e3 > 7))
      console.log('  ⚠ — ISS отдаёт последний доступный состав «мёртвого» индекса (см. §9.12 отчёта): бумага могла быть исключена.');
    secRow.indices = hits;

    if (opts.history) {
      console.log('\n  ИСТОРИЯ ВХОЖДЕНИЯ (/analytics/<ID>/tickers):');
      for (const h of hits) {
        const r = await iss(`/iss/statistics/engines/stock/markets/index/analytics/${h.indexid}/tickers.json`, { 'iss.meta': 'off', limit: 'unlimited' });
        const rs = rows(r.json?.tickers).filter(x => norm(x.ticker) === norm(secid));
        console.log(`   ${pad(h.indexid, 16)}${rs.length ? rs.map(x => `${x.from}…${x.till ?? 'н.в.'}`).join(', ') : 'в списке тикеров нет'}`);
        await sleep(opts.sleepMs);
      }
    }
  }

  // фонды, чьи индексы пересекаются с индексами бумаги
  const hitIds = new Set(hits.map(h => h.indexid));
  for (const link of fundLinks.values()) {
    const matched = link.ids.filter(id => hitIds.has(id));
    if (!matched.length) continue;
    const f = link.fund;
    secRow.funds.push({
      indices: matched, secid: f.secid, name: f.name, kind: f.kind, inav: f.inav,
      constituents: f.iConstituents, how: link.how, corr: link.corr,
    });
    for (const id of matched) {
      const h = hits.find(x => x.indexid === id);
      csvRows.push([secid, id, h?.title ?? '', h ? h.weight.toFixed(4) : '', h?.date ?? '', h?.count ?? '',
        f.secid, f.name ?? '', f.kind, f.inav ?? '', f.iConstituents ?? '', link.how ?? '']);
    }
  }
  secRow.funds.sort((a, b) => b.indices.length - a.indices.length || String(a.secid).localeCompare(String(b.secid)));
  if (secRow.funds.length) {
    console.log(`\n  ПИФ/БПИФ НА ЭТИ ИНДЕКСЫ (${secRow.funds.length}):`);
    for (const x of secRow.funds)
      console.log(`   ${pad(x.secid, 14)}${pad(x.kind, 6)}${pad((x.name ?? '').slice(0, 36), 37)}${pad('индекс ' + x.indices.join(', '), 30)}${pad('iNAV ' + (x.inav ?? '—'), 14)}бумаг в фонде: ${padl(x.constituents ?? '—', 4)} (${x.how}${x.corr != null ? ' ' + x.corr : ''})`);
  } else if (hits.length) {
    console.log('\n  ПИФ/БПИФ на эти индексы: не найдено.');
    console.log('   Запустите с --detect (карта базовых индексов фондов по корреляции) или дополните data/fund-index-map.json.');
  }

  results.push(secRow);
}

// глобальный блок «фонды без индекса» — не зависит от бумаги, печатается один раз
if (opts.showFunds) {
  const bondish = (f) => f.assetClass === 'облигации' || /обл|bond|ofz|офз|флоат|floater|денежн|money/i.test(`${f.name ?? ''} ${f.lat ?? ''}`);
  const noIdx = funds.filter(f => !f._idx && f.inav && (opts.allFunds || bondish(f)));
  const payload = noIdx.map(f => ({
    secid: f.secid, name: f.name, kind: f.kind, inav: f.inav,
    constituents: f.iConstituents, assetClass: f.assetClass,
    guess: map.funds[f.secid]?.method === 'corr-weak'
      ? { indexid: map.funds[f.secid].indexid, corr: map.funds[f.secid].corr } : null,
  }));
  for (const r of results) r.fundsWithoutIndex = payload;
  if (noIdx.length) {
    const weakCnt = payload.filter(x => x.guess).length;
    console.log(`\n${'─'.repeat(100)}`);
    console.log(`ПИФ БЕЗ ИНДЕКСА — ${opts.allFunds ? 'все классы' : 'облигационные/денежные'}, базовый индекс не определён (${noIdx.length}${noIdx.length > opts.top ? `, показаны ${opts.top}` : ''}${weakCnt ? `; у ${weakCnt} есть слабая догадка` : ''}):`);
    for (const f of payload.slice(0, opts.top))
      console.log(`   ${pad(f.secid, 14)}${pad(f.kind, 6)}${pad((f.name ?? '').slice(0, 34), 35)}${pad('iNAV ' + (f.inav ?? '—'), 14)}бумаг: ${padl(f.constituents ?? '—', 4)}${f.guess ? `  ≈ ${f.guess.indexid} (corr ${f.guess.corr})` : ''}`);
    console.log('  (индексных фондов без индекса быть не должно; остальные — активного управления, состав и веса ISS не публикует)');
  }
}

// ───────────────────────── 7. сравнение с предыдущим прогоном ─────────────────────────
if (opts.diff) {
  const prev = readJson(opts.diff);
  if (!prev) console.log(`\n! не удалось прочитать ${opts.diff}`);
  else {
    console.log(`\n${'─'.repeat(100)}\nИЗМЕНЕНИЯ относительно ${opts.diff} (${prev.builtAt ?? '?'})\n${'─'.repeat(100)}`);
    let changes = 0;
    for (const cur of results) {
      const old = (prev.results ?? []).find(x => x.secid === cur.secid);
      if (!old) { console.log(`  ${cur.secid}: новый инструмент в отчёте`); changes++; continue; }
      const key = (x) => new Map(x.indices.map(i => [i.indexid, i]));
      const oi = key(old), ci = key(cur);
      for (const [id, v] of ci) {
        const p = oi.get(id);
        if (!p) { console.log(`  ${cur.secid}: ВОШЛА в индекс ${id} (вес ${v.weight.toFixed(2)}%)`); changes++; }
        else if (Math.abs(p.weight - v.weight) > 1e-6) { console.log(`  ${cur.secid}: вес в ${id} ${p.weight.toFixed(2)}% → ${v.weight.toFixed(2)}%`); changes++; }
      }
      for (const [id] of oi) if (!ci.has(id)) { console.log(`  ${cur.secid}: ВЫШЛА из индекса ${id}`); changes++; }
      const of = new Set((old.funds ?? []).map(f => f.secid)), cf = new Set(cur.funds.map(f => f.secid));
      for (const f of cf) if (!of.has(f)) { console.log(`  ${cur.secid}: новый фонд на индексе — ${f}`); changes++; }
      for (const f of of) if (!cf.has(f)) { console.log(`  ${cur.secid}: фонд больше не связан — ${f}`); changes++; }
    }
    console.log(changes ? `  всего изменений: ${changes}` : '  изменений нет');
  }
}

// ───────────────────────── выгрузки ─────────────────────────
if (opts.csv) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  writeFileSync(opts.csv, '\uFEFF' + csvRows.map(r => r.map(esc).join(';')).join('\n'), 'utf8');
  console.log(`\nCSV: ${opts.csv} (${csvRows.length - 1} строк)`);
}
if (opts.jsonOut) {
  writeJson(opts.jsonOut, { builtAt: new Date().toISOString(), scope: opts.scope, results });
  console.log(`JSON: ${opts.jsonOut}`);
}
log(`\nКэши: ${membersFile()}, ${fundsFile()}, ${inavFile()}, ${MAP_FILE}`);
