#!/usr/bin/env node
// Отчёт по эмитенту облигаций: все выпуски, цены/обороты, членство в индексах и выпадения,
// фонды на этих индексах, рыночный фон. Для периодических прогонов с сохранением и сравнением.
//
// Запуск:
//   node tools/issuer-report.mjs --issuer 7826705374 --from 2026-06-01 --till 2026-09-22 \
//        --csv data/issuer-baltic.csv --json data/issuer-baltic.json
//   повторный прогон со сравнением:  ... --diff data/issuer-baltic.json
//
// Членство в индексах берётся из кэша составов data/iss-index-members-<дата>.json
// (его строит tools/security-funds.mjs --refresh). Всё остальное скрипт запрашивает сам.

import { iss, sleep, colIndex } from './iss-lib.mjs';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';

const rows = (b) => (!b || !Array.isArray(b.columns)) ? [] : b.data.map(r => Object.fromEntries(b.columns.map((c, i) => [c, r[i]])));
const pad = (s, n) => { s = String(s ?? ''); return s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length); };
const padl = (s, n) => { s = String(s ?? ''); return s.length >= n ? s : ' '.repeat(n - s.length) + s; };
const mln = (v) => (Number(v) || 0) / 1e6;
const msk = (d = new Date()) => new Date(d.getTime() + 3 * 3600e3).toISOString().slice(0, 10);
const log = (s) => { if (!opts.quiet) console.log(s); };

const argv = process.argv.slice(2);
const opts = {
  issuer: null, secids: [], from: '2026-06-01', till: msk(), csv: null, jsonOut: null, diff: null,
  sleepMs: 110, quiet: false, topFunds: 15, context: true, trendDays: 0, allExits: false,
};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--issuer') opts.issuer = argv[++i];
  else if (a === '--from') opts.from = argv[++i];
  else if (a === '--till') opts.till = argv[++i];
  else if (a === '--csv') opts.csv = argv[++i];
  else if (a === '--json') opts.jsonOut = argv[++i];
  else if (a === '--diff') opts.diff = argv[++i];
  else if (a === '--sleep') opts.sleepMs = Number(argv[++i]);
  else if (a === '--top-funds') opts.topFunds = Number(argv[++i]);
  else if (a === '--no-context') opts.context = false;
  else if (a === '--all-exits') opts.allExits = true;
  else if (a === '--weight-trend') opts.trendDays = Number(argv[++i]) || 90;
  else if (a === '--quiet') opts.quiet = true;
  else if (a.startsWith('--')) { console.error('неизвестный флаг: ' + a); process.exit(1); }
  else opts.secids.push(a.toUpperCase());
}

if (!opts.issuer && !opts.secids.length) {
  console.log(`usage: node tools/issuer-report.mjs --issuer <ИНН|часть названия> [опции]
  --from/--till ГГГГ-ММ-ДД  окно анализа цен и оборотов (по умолчанию с 2026-06-01)
  --csv <файл>             выгрузка таблицы выпусков
  --json <файл>            полный результат (для последующего --diff)
  --diff <ранее.json>      показать изменения с прошлым прогоном
  --no-context             без блока рыночного фона
  --quiet                  только итог`);
  process.exit(0);
}

// ── 1. выпуски эмитента ────────────────────────────────────────────────────────────────────
async function findIssues() {
  if (opts.secids.length) {
    const list = [];
    for (const s of opts.secids) {
      const r = await iss(`/iss/securities/${s}.json`, { 'iss.meta': 'off', 'iss.only': 'description' });
      const g = {}; for (const x of rows(r.json?.description)) g[x.name] = x.value;
      list.push({ secid: s, isin: g.ISIN ?? s, short: g.SHORTNAME ?? s, title: g.NAME ?? s, emitent: g.EMITENTTITLE ?? null, inn: g.EMITENTINN ?? null, type: g.TYPE ?? null });
      await sleep(opts.sleepMs);
    }
    return list;
  }
  const q = String(opts.issuer).trim();
  const r = await iss('/iss/securities.json', { 'iss.meta': 'off', q, limit: '100' });
  const rs = rows(r.json?.securities);
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const mine = rs.filter(x => x.emitent_inn === q || re.test(`${x.emitent_title ?? ''} ${x.shortname ?? ''}`));
  return [...new Map(mine.map(x => [x.secid, x])).values()].map(x => ({
    secid: x.secid, isin: x.isin ?? x.secid, short: x.shortname, title: x.name, emitent: x.emitent_title, inn: x.emitent_inn, type: x.type,
  }));
}

log('· поиск выпусков…');
const issues = await findIssues();
if (!issues.length) { console.error('выпусков не найдено'); process.exit(1); }
log(`  выпусков: ${issues.length} (эмитент: ${issues[0].emitent ?? '—'}, ИНН ${issues[0].inn ?? '—'})`);

// ── 2. карточка выпуска + история цен ─────────────────────────────────────────────────────
/**
 * История по бумаге без доски в пути.
 *
 * Путь `boards/TQCB/securities/<SECID>.json` молча отдаёт пусто для выпусков, которые торгуются
 * только на TQIF/TQOD/TQRD или сменили доску, — в отчёте появлялось «нет торгов» при живых
 * сделках. Путь без доски возвращает строки всех досок, доска видна в колонке `BOARDID`.
 * Это дневной агрегат, а не сделки (§9.21), поэтому строки разных досок склеиваем по дате:
 * NUMTRADES/VALUE суммируем, цену и доходность берём со строки наибольшего оборота.
 * Глубина ограничена пагинацией по 100 строк — дочитываем до `cursor.TOTAL` и предупреждаем,
 * если упёрлись в предел.
 */
async function historyAll(secid) {
  const out = [];
  const MAX_ROWS = 5000;
  for (let start = 0; ; start += 100) {
    const h = await iss(`/iss/history/engines/stock/markets/bonds/securities/${secid}.json`,
      { 'iss.meta': 'off', from: opts.from, till: opts.till, limit: '100', start });
    const rs = rows(h.json?.history);
    if (!rs.length) break;
    out.push(...rs);
    const cur = rows(h.json?.['history.cursor'])[0]; // блок называется «history.cursor», а не history.cursor
    if (rs.length < 100 || (cur && out.length >= Number(cur.TOTAL))) break;
    if (out.length >= MAX_ROWS) { console.warn(`  ⚠ ${secid}: история обрезана на ${out.length} строках — увеличьте окно или сузьте --from`); break; }
    await sleep(opts.sleepMs);
  }
  const byDate = new Map();
  for (const x of out) {
    const v = Number(x.VALUE) || 0;
    const n = Number(x.NUMTRADES) || 0;
    const prev = byDate.get(x.TRADEDATE);
    if (!prev) {
      byDate.set(x.TRADEDATE, { ...x, VALUE: v, NUMTRADES: n, BOARDS: [x.BOARDID], _top: v, _topN: n });
      continue;
    }
    if (!prev.BOARDS.includes(x.BOARDID)) prev.BOARDS.push(x.BOARDID);
    // Одна и та же сделка приходит строкой на каждой доске (у TQOD дубля TQCB агрегаты пустые,
    // но бывает и полный дубль) — одинаковые VALUE+NUMTRADES не суммируем, иначе оборот удвоится.
    const dup = v > 0 && v === prev._top && n === prev._topN;
    if (!dup) { prev.VALUE += v; prev.NUMTRADES += n; }
    if (v > prev._top) { // цена/доходность дня — с самой оборотной доски
      prev._top = v; prev._topN = n;
      prev.CLOSE = x.CLOSE; prev.YIELDCLOSE = x.YIELDCLOSE; prev.WAPRICE = x.WAPRICE; prev.LEGALCLOSEPRICE = x.LEGALCLOSEPRICE;
    }
  }
  return [...byDate.values()].map(({ _top, _topN, BOARDS, ...x }) => ({ ...x, BOARDID: BOARDS.join('/') }));
}

const INN = issues[0].inn;
const detail = [];
for (const it of issues) {
  const d = await iss(`/iss/securities/${it.secid}.json`, { 'iss.meta': 'off' });
  const g = {}; for (const x of rows(d.json?.description)) g[x.name] = x.value;
  const hr = (await historyAll(it.secid)).filter(x => Number(x.CLOSE) > 0);
  const first = hr[0] ?? null, last = hr[hr.length - 1] ?? null;
  const vals = hr.map(x => Number(x.VALUE) || 0);
  const nLast = Math.min(10, vals.length);
  const avgLast = vals.slice(-nLast).reduce((a, b) => a + b, 0) / (nLast || 1);
  const prev = vals.slice(0, -nLast);
  const avgPrev = prev.length ? prev.reduce((a, b) => a + b, 0) / prev.length : 0;
  detail.push({
    ...it,
    traded: g.MATDATE ? true : null,
    matdate: g.MATDATE ?? null, offerdate: g.OFFERDATE ?? null, listlevel: g.LISTLEVEL ?? null,
    facevalue: g.FACEVALUE ?? null, issuesize: g.ISSUESIZE ?? null, couponpercent: g.COUPPERCENT ?? g.COUPONPERCENT ?? null,
    hasdefault: g.HASDEFAULT ?? null, techdefault: g.TECHDEFAULT ?? null, bondtype: g.BONDTYPE ?? null,
    days: hr.length, daysWithTrades: hr.filter(x => (Number(x.NUMTRADES) || 0) > 0).length,
    dateFirst: first?.TRADEDATE ?? null, dateLast: last?.TRADEDATE ?? null,
    priceFirst: first ? Number(first.CLOSE) : null, priceLast: last ? Number(last.CLOSE) : null,
    priceChgPct: first && last ? (Number(last.CLOSE) / Number(first.CLOSE) - 1) * 100 : null,
    yieldFirst: first ? Number(first.YIELDCLOSE) || null : null, yieldLast: last ? Number(last.YIELDCLOSE) || null : null,
    turnoverRub: vals.reduce((a, b) => a + b, 0), avgDailyRub: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0,
    accelPct: avgPrev > 0 ? (avgLast / avgPrev - 1) * 100 : null,
    maxTrades: Math.max(0, ...hr.map(x => Number(x.NUMTRADES) || 0)),
  });
  await sleep(opts.sleepMs);
}

// ── 3. индексы: текущее членство и выпадения ──────────────────────────────────────────────
const membersFiles = existsSync('data') ? readdirSync('data').filter(f => /^iss-index-members-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort() : [];
let membership = { lastComposition: null, byIssue: {}, exits: [] };
if (membersFiles.length) {
  const file = `data/${membersFiles[membersFiles.length - 1]}`;
  const cache = JSON.parse(readFileSync(file, 'utf8'));
  // формат: { date, members: { INDEXID: { shortname, date, count, weights: { SECID: вес } } } }
  const byIndex = cache.members ?? cache;
  const secids = new Set(detail.map(d => d.secid));
  const hit = [];
  for (const [id, info] of Object.entries(byIndex)) {
    const weights = info?.weights ?? {};
    for (const [sid, w] of Object.entries(weights)) {
      if (secids.has(sid)) hit.push({ indexid: id, secid: sid, weight: Number(w) || null, count: info.count ?? null, date: info.date ?? cache.date ?? null, title: info.shortname ?? null });
    }
  }
  membership.lastComposition = cache.date ?? null;
  for (const h of hit) (membership.byIssue[h.secid] ??= []).push(h);
  log(`· членство в индексах: кэш ${file}, найдено связок ${hit.length}`);

  // выпадения: история членства по индексам, где бумага есть или была.
  // ВАЖНО: у каждого индекса своя дата последнего состава, и till == этой дате означает
  // «член по сей день» (а не выпадение). Сравнивать с датой сборки кэша нельзя — она на день позже.
  const idxDate = {};
  for (const [id, info] of Object.entries(byIndex)) if (info?.date) idxDate[id] = String(info.date);
  const idxToCheck = [...new Set(hit.map(h => h.indexid))];
  for (const id of idxToCheck) {
    const r = await iss(`/iss/statistics/engines/stock/markets/index/analytics/${id}/tickers.json`, { 'iss.meta': 'off', limit: 'unlimited' });
    const cur = idxDate[id];
    for (const x of rows(r.json?.tickers)) {
      const sid = String(x.ticker ?? '').toUpperCase();
      if (!secids.has(sid)) continue;
      const till = x.till ? String(x.till) : null;
      if (till && cur && till < cur) membership.exits.push({ indexid: id, secid: sid, from: x.from, till });
    }
    await sleep(opts.sleepMs);
  }
  membership.exits.sort((a, b) => String(a.till).localeCompare(String(b.till)));
} else {
  log('! кэш составов не найден — блок индексов пропущен (постройте: node tools/security-funds.mjs <SECID> --refresh)');
}

// ── 4. фонды на индексы бумаги ────────────────────────────────────────────────────────────
let fundMap = {};
try { fundMap = JSON.parse(readFileSync('data/fund-index-map.json', 'utf8')).funds ?? {}; } catch { /* нет карты */ }
const fundByIndex = {};
for (const [fund, v] of Object.entries(fundMap)) if (v?.indexid) (fundByIndex[v.indexid] ??= []).push({ fund, ...v });

// ── 4b. тренд весов: как менялся вес бумаги в индексе за --trend-days ─────────────────────
let trend = [];
if (opts.trendDays) {
  const back = new Date(Date.parse(opts.till) - opts.trendDays * 86400e3).toISOString().slice(0, 10);
  const pairs = [];
  for (const [secid, list] of Object.entries(membership.byIssue))
    for (const h of list) pairs.push({ secid, indexid: h.indexid, now: h.weight });
  log(`· тренд весов: ${pairs.length} связок, база ${back}…${opts.till}`);
  for (const p of pairs) {
    const r = await iss(`/iss/statistics/engines/stock/markets/index/analytics/${p.indexid}.json`, { 'iss.meta': 'off', limit: 'unlimited', date: back });
    const rs = rows(r.json?.analytics);
    const row = rs.find(x => String(x.secids || x.ticker).toUpperCase() === p.secid);
    if (!row) continue;
    const then = Number(row.weight);
    trend.push({ ...p, then, thenDate: rs[0]?.tradedate ?? back, delta: p.now - then });
    await sleep(opts.sleepMs);
  }
}

// ── 5. рыночный фон ───────────────────────────────────────────────────────────────────────
let context = { indexes: [], peers: null };
if (opts.context) {
  for (const id of ['RUCBTRNS', 'RGBITR']) {
    const all = [];
    for (let start = 0; ; start += 100) {
      const r = await iss(`/iss/history/engines/stock/markets/index/securities/${id}.json`, { 'iss.meta': 'off', from: opts.from, till: opts.till, limit: '100', start: String(start) });
      const chunk = rows(r.json?.history); all.push(...chunk);
      if (chunk.length < 100) break; await sleep(opts.sleepMs);
    }
    const cl = all.map(x => Number(x.CLOSE)).filter(v => v > 0);
    if (cl.length) context.indexes.push({
      id, from: all[0].TRADEDATE, till: all[all.length - 1].TRADEDATE, points: all.length,
      levelFirst: cl[0], levelLast: cl[cl.length - 1], chgPct: (cl[cl.length - 1] / cl[0] - 1) * 100,
      yieldFirst: Number(all[0].YIELD) || null, yieldLast: Number(all[all.length - 1].YIELD) || null,
    });
    await sleep(opts.sleepMs);
  }
  // медиана по выборке ликвидных корпоративных бумаг (каждая 4-я из индекса BPSI)
  const mf = membersFiles.length ? JSON.parse(readFileSync(`data/${membersFiles[membersFiles.length - 1]}`, 'utf8')) : null;
  const bpsiW = (mf?.members ?? mf)?.BPSI?.weights;
  if (bpsiW) {
    const sample = Object.keys(bpsiW).filter((_, i) => i % 4 === 0);
    const chgs = [];
    for (const s of sample) {
      const r = await iss(`/iss/history/engines/stock/markets/bonds/boards/TQCB/securities/${s}.json`, { 'iss.meta': 'off', from: opts.from, till: opts.till, limit: '100' });
      const hr = rows(r.json?.history).filter(x => Number(x.CLOSE) > 0);
      if (hr.length > 1) chgs.push({ secid: s, chg: (Number(hr[hr.length - 1].CLOSE) / Number(hr[0].CLOSE) - 1) * 100 });
      await sleep(opts.sleepMs);
    }
    if (chgs.length) {
      const sorted = chgs.map(x => x.chg).sort((a, b) => a - b);
      context.peers = {
        n: chgs.length, median: sorted[Math.floor(sorted.length / 2)], min: sorted[0], max: sorted[sorted.length - 1],
        worst: chgs.sort((a, b) => a.chg - b.chg).slice(0, 5),
      };
    }
  }
}

// ── 6. вывод ──────────────────────────────────────────────────────────────────────────────
const NAME = Object.fromEntries(detail.map(d => [d.secid, d.short]));
const exitSet = new Set(membership.exits.map(x => `${x.secid}|${x.indexid}`));

console.log(`\n${'═'.repeat(100)}`);
console.log(`ЭМИТЕНТ: ${issues[0].emitent ?? '—'}   ИНН ${INN ?? '—'}`);
console.log(`Выпусков всего ${detail.length}; с торгами в окне ${detail.filter(d => d.daysWithTrades > 0).length}; окно ${opts.from}…${opts.till}`);
console.log('═'.repeat(100));

console.log('\nВЫПУСКИ (цена и доходность за окно, оборот):');
console.log(`  ${pad('SECID', 13)}${pad('краткое', 13)}${pad('погашение', 12)}${padl('цена', 8)}${padl('Δ,%', 8)}${padl('YTM,%', 8)}${padl('YTM', 8)} ${padl('оборот,млн', 10)} ${padl('дней', 7)}  индекс`);
for (const d of detail.slice().sort((a, b) => (a.priceChgPct ?? 999) - (b.priceChgPct ?? 999))) {
  const inIdx = (membership.byIssue[d.secid] ?? []).length;
  const exited = membership.exits.filter(x => x.secid === d.secid).length;
  const tag = d.daysWithTrades === 0 ? 'нет торгов' : `${inIdx} инд.${exited ? ` (−${exited})` : ''}`;
  console.log(`  ${pad(d.secid, 13)}${pad(d.short, 13)}${pad(d.matdate ?? '—', 12)}${padl(d.priceLast?.toFixed(2) ?? '—', 8)}${padl(d.priceChgPct == null ? '—' : (d.priceChgPct >= 0 ? '+' : '') + d.priceChgPct.toFixed(1), 8)}${padl(d.yieldFirst?.toFixed(1) ?? '—', 8)}${padl(d.yieldLast?.toFixed(1) ?? '—', 8)} ${padl(mln(d.turnoverRub).toFixed(0), 10)} ${padl(`${d.daysWithTrades}/${d.days}`, 7)}  ${tag}`);
}

const flagged = detail.filter(d => d.hasdefault === '1' || d.techdefault === '1');
console.log(`\nФЛАГИ: дефолт ${flagged.length ? flagged.map(d => d.secid).join(', ') : 'не отмечен ни у одного выпуска'}`);

console.log(`\nЧЛЕНСТВО В ИНДЕКСАХ (состав на ${membership.lastComposition ?? '—'}):`);
for (const d of detail) {
  const list = membership.byIssue[d.secid] ?? [];
  if (!list.length) continue;
  const funds = [...new Set(list.flatMap(h => (fundByIndex[h.indexid] ?? []).map(f => f.fund)))];
  console.log(`  ${pad(d.secid, 13)}${pad(d.short, 13)} ${padl(list.length, 3)} инд.; фонды: ${funds.join(', ') || '—'}`);
}

if (membership.exits.length) {
  // по умолчанию показываем только свежие выпадения (за год), полный список — в JSON
  const cutoff = new Date(Date.parse(opts.till) - 365 * 86400e3).toISOString().slice(0, 10);
  const shown = opts.allExits ? membership.exits : membership.exits.filter(x => String(x.till) >= cutoff);
  console.log(`\nВЫПАДЕНИЯ ИЗ ИНДЕКСОВ (${shown.length}${opts.allExits ? '' : ` из ${membership.exits.length}`}; сравнение с датой состава каждого индекса):`);
  const byDate = {};
  for (const x of shown) (byDate[x.till] ??= []).push(x);
  for (const t of Object.keys(byDate).sort()) {
    const list = byDate[t];
    const bySec = {};
    for (const x of list) (bySec[x.secid] ??= []).push(x.indexid);
    for (const [s, idxs] of Object.entries(bySec)) {
      const forced = [...new Set(idxs.flatMap(i => (fundByIndex[i] ?? []).map(f => f.fund)))];
      console.log(`  ${t}  ${pad(s, 13)}${pad(NAME[s], 13)}выпал из ${padl(idxs.length, 3)} инд.${forced.length ? `  → обязаны продать фонды: ${forced.join(', ')}` : ''}`);
    }
  }
  console.log('  (даты 2026-02-27/05-29/08-31 — плановые квартальные пересборы: в те же даты индекс покидают 20–25 бумаг)');
}

if (trend.length) {
  console.log(`\nТРЕНД ВЕСА В ИНДЕКСАХ (${opts.trendDays} дн. назад → сейчас, % индекса):`);
  for (const t of trend.sort((a, b) => a.delta - b.delta)) {
    const arrow = Math.abs(t.delta) < 0.005 ? '=' : t.delta > 0 ? '▲' : '▼';
    console.log(`  ${pad(t.secid, 13)}${pad(NAME[t.secid], 13)}${pad(t.indexid, 15)}${padl(t.then.toFixed(3), 8)} → ${padl(t.now.toFixed(3), 8)}  ${arrow} ${t.delta >= 0 ? '+' : ''}${t.delta.toFixed(3)}`);
  }
  console.log('  (вес в индексе пропорционален капитализации выпуска: падение веса может быть амортизацией и ценой, а не продажами фондов)');
}

if (context.indexes.length) {
  console.log('\nРЫНОЧНЫЙ ФОН:');
  for (const c of context.indexes)
    console.log(`  ${pad(c.id, 12)}${c.from}…${c.till}  ${c.levelFirst.toFixed(2)} → ${c.levelLast.toFixed(2)} = ${c.chgPct >= 0 ? '+' : ''}${c.chgPct.toFixed(2)}%   доходность индекса ${c.yieldFirst?.toFixed(2) ?? '—'}% → ${c.yieldLast?.toFixed(2) ?? '—'}%`);
  if (context.peers) {
    const p = context.peers;
    console.log(`  выборка ${p.n} бумаг индекса BPSI: медиана ${p.median >= 0 ? '+' : ''}${p.median.toFixed(2)}%, мин ${p.min.toFixed(2)}%, макс ${p.max.toFixed(2)}%`);
    console.log(`  худшие в выборке: ${p.worst.map(x => `${NAME[x.secid] ?? x.secid}(${x.chg.toFixed(1)}%)`).join(', ')}`);
  }
}

// ── 7. сравнение с прошлым прогоном ───────────────────────────────────────────────────────
if (opts.diff && existsSync(opts.diff)) {
  const prev = JSON.parse(readFileSync(opts.diff, 'utf8'));
  const prevBy = Object.fromEntries((prev.detail ?? []).map(d => [d.secid, d]));
  const prevExits = new Set((prev.membership?.exits ?? []).map(x => `${x.secid}|${x.indexid}|${x.till}`));
  const prevIssues = new Set((prev.detail ?? []).map(d => d.secid));
  console.log(`\nИЗМЕНЕНИЯ С ${prev.builtAt?.slice(0, 10) ?? opts.diff}:`);
  const newIssues = detail.filter(d => !prevBy[d.secid]);
  if (newIssues.length) console.log(`  новые выпуски: ${newIssues.map(d => `${d.secid}(${d.short})`).join(', ')}`);
  for (const d of detail) {
    const p = prevBy[d.secid];
    if (!p) continue;
    const dp = (d.priceLast ?? 0) - (p.priceLast ?? 0);
    const dy = (d.yieldLast ?? 0) - (p.yieldLast ?? 0);
    if (Math.abs(dp) >= 0.5 || Math.abs(dy) >= 1)
      console.log(`  ${d.secid} ${pad(d.short, 12)} цена ${p.priceLast?.toFixed(2)} → ${d.priceLast?.toFixed(2)} (${dp >= 0 ? '+' : ''}${dp.toFixed(2)}); YTM ${p.yieldLast?.toFixed(1)} → ${d.yieldLast?.toFixed(1)}`);
  }
  for (const x of membership.exits) {
    const key = `${x.secid}|${x.indexid}|${x.till}`;
    if (!prevExits.has(key)) console.log(`  новое выпадение: ${x.secid} из ${x.indexid} (till ${x.till})`);
  }
  if (!newIssues.length && !membership.exits.some(x => !prevExits.has(`${x.secid}|${x.indexid}|${x.till}`)))
    console.log('  новых выпадений и выпусков нет');
}

// ── 8. экспорт ────────────────────────────────────────────────────────────────────────────
const result = { builtAt: new Date().toISOString(), issuer: { title: issues[0].emitent, inn: INN }, window: { from: opts.from, till: opts.till }, detail, membership, context, fundsByIndex: Object.fromEntries(Object.entries(fundByIndex).map(([k, v]) => [k, v.map(f => f.fund)])) };
if (opts.csv) {
  const head = ['SECID', 'SHORTNAME', 'ISIN', 'MATDATE', 'OFFERDATE', 'FACEVALUE', 'PRICE_FIRST', 'PRICE_LAST', 'CHG_PCT', 'YTM_FIRST', 'YTM_LAST', 'TURNOVER_RUB', 'DAYS', 'TRADED_DAYS', 'INDICES', 'EXITS', 'HASDEFAULT'];
  const lines = [head.join(';')];
  for (const d of detail) lines.push([d.secid, d.short, d.isin, d.matdate, d.offerdate, d.facevalue, d.priceFirst, d.priceLast, d.priceChgPct?.toFixed(4), d.yieldFirst, d.yieldLast, Math.round(d.turnoverRub), d.days, d.daysWithTrades, (membership.byIssue[d.secid] ?? []).length, membership.exits.filter(x => x.secid === d.secid).length, d.hasdefault].join(';'));
  writeFileSync(opts.csv, '\uFEFF' + lines.join('\n'), 'utf8');
  console.log(`\nCSV: ${opts.csv} (${detail.length} строк)`);
}
if (opts.jsonOut) { writeFileSync(opts.jsonOut, JSON.stringify(result, null, 1), 'utf8'); console.log(`JSON: ${opts.jsonOut}`); }
