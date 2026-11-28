#!/usr/bin/env node
/**
 * Проверка дат погашения выпусков из реестров ковенантов по данным MOEX ISS.
 *
 * Зачем: в самих реестрах (`Реестр_ковенантов B/BB/BBB.xlsx`) дат нет — только ISIN.
 * Скрипт добирает по каждому ISIN дату погашения и сопутствующие даты из ISS и помечает
 * выпуски, которые гасятся до заданной даты (по умолчанию — до конца текущего года).
 *
 * Источники:
 *  1) список бумаг биржевого рынка `/iss/engines/stock/markets/bonds/securities.json`
 *     (одним ответом, без пагинации; колонки SECID/ISIN/MATDATE/OFFERDATE/FACEVALUE) — основной;
 *  2) `/iss/securities/<ISIN>.json` — справочник бумаги (работает и по ISIN, и для бумаг,
 *     снятых с торгов; даёт MATDATE/ISSUEDATE/BOND_TYPE/EMITTER_ID и список досок) — для тех,
 *     кого нет в списке рынка (в т.ч. РПС и уже погашенные);
 *  3) `/iss/securities/<SECID>/bondization.json` — график амортизаций (для пометки частичного
 *     погашения до отсечки) и блок `offers` (put-оферты).
 *
 * Использование:
 *   node tools/covenant-maturities.mjs [--isins data/covenants/isins.json]
 *        [--out data/covenants/maturities.json] [--csv data/covenants/maturities.csv]
 *        [--cutoff 2026-12-31] [--limit N] [--refresh] [--no-bondization] [--quiet]
 *
 * Кэши: data/covenants/iss-bondlist-<дата>.json (список рынка), data/covenants/iss-bonds-cache.json
 * (справочник по ISIN — поля только дополнять). Повторный прогон на тёплом кэше — секунды.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { iss, descMap, sleep } from './iss-lib.mjs';
import { issBondization, todayMsk } from './bondmath.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, def = null) => {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
};
const has = (name) => process.argv.includes('--' + name);

const INS = arg('isins', path.join(ROOT, 'data/covenants/isins.json'));
const OUT = arg('out', path.join(ROOT, 'data/covenants/maturities.json'));
const CSV = arg('csv', path.join(ROOT, 'data/covenants/maturities.csv'));
const LIMIT = arg('limit') ? Number(arg('limit')) : null;
const REFRESH = has('refresh');
const NO_BONDIZATION = has('no-bondization');
const QUIET = has('quiet');
const TODAY = todayMsk();
const CUTOFF = arg('cutoff', `${TODAY.slice(0, 4)}-12-31`);

const CACHE_DIR = path.join(ROOT, 'data/covenants');
fs.mkdirSync(CACHE_DIR, { recursive: true });
const PAUSE = 120;
const log = (...a) => { if (!QUIET) console.log(...a); };
const readJson = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return def; } };
const writeJson = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 1), 'utf8');
const day = (s) => (s ? String(s).slice(0, 10) : null);
const daysTo = (date, from = TODAY) => Math.round((Date.parse(date + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000);

// ---------- 1. список бумаг биржевого рынка (одним ответом) ----------
async function bondList() {
  const file = path.join(CACHE_DIR, `iss-bondlist-${TODAY}.json`);
  if (!REFRESH && fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const r = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.meta': 'off' });
  if (r.status !== 200) throw new Error(`список бумаг недоступен: ${r.error || r.status}`);
  const sec = r.json.securities;
  const idx = Object.fromEntries(sec.columns.map((c, i) => [c, i]));
  const rows = sec.data.map((row) => {
    const o = {};
    for (const k of ['SECID', 'BOARDID', 'SHORTNAME', 'SECNAME', 'ISIN', 'MATDATE', 'OFFERDATE',
      'FACEVALUE', 'FACEUNIT', 'COUPONPERCENT', 'SECTYPE', 'STATUS', 'LISTLEVEL', 'BONDTYPE', 'CURRENCYID']) {
      if (k in idx) o[k] = row[idx[k]];
    }
    return o;
  });
  const out = { fetchedAt: TODAY, url: r.url, rows };
  writeJson(file, out);
  return out;
}

// ---------- 2. справочник бумаги по ISIN ----------
const CACHE_FILE = path.join(CACHE_DIR, 'iss-bonds-cache.json');
const cache = readJson(CACHE_FILE, {});

async function byIsin(isin) {
  if (!REFRESH && cache[isin] && cache[isin].checkedAt) return cache[isin];
  const r = await iss(`/iss/securities/${encodeURIComponent(isin)}.json`, { 'iss.meta': 'off' });
  await sleep(PAUSE);
  let desc = null, boards = [];
  if (r.status === 200 && r.json?.description) {
    desc = descMap(r.json.description);
    const b = r.json.boards;
    if (b) {
      const ib = Object.fromEntries(b.columns.map((c, i) => [c, i]));
      boards = b.data.map((row) => ({
        board: row[ib.boardid], engine: row[ib.engine], market: row[ib.market],
        traded: row[ib.is_traded], primary: row[ib.is_primary],
        from: day(row[ib.history_from]), till: day(row[ib.history_till]),
      }));
    }
  }
  const rec = {
    checkedAt: TODAY,
    found: !!desc,
    error: desc ? null : (r.error || `HTTP ${r.status}`),
    secid: desc?.SECID || null,
    shortname: desc?.SHORTNAME || null,
    name: desc?.NAME || null,
    isin: desc?.ISIN || isin,
    matdate: day(desc?.MATDATE),
    issuedate: day(desc?.ISSUEDATE),
    facevalue: desc?.FACEVALUE != null ? Number(desc.FACEVALUE) : null,
    faceunit: desc?.FACEUNIT || null,
    bondtype: desc?.BOND_TYPE || null,
    subtype: desc?.BOND_SUBTYPE || null,
    typename: desc?.TYPENAME || null,
    group: desc?.GROUP || null,
    emitterId: desc?.EMITTER_ID || null,
    hasDefault: desc?.HASDEFAULT === '1',
    listlevel: desc?.LISTLEVEL || null,
    daysToRedemption: desc?.DAYSTOREDEMPTION != null ? Number(desc.DAYSTOREDEMPTION) : null,
    boards,
  };
  cache[isin] = rec;
  writeJson(CACHE_FILE, cache);
  return rec;
}

// ---------- 3. оферты (bondization.offers) ----------
async function offers(secid) {
  const key = 'offers:' + secid;
  if (!REFRESH && cache[key]?.checkedAt) return cache[key].rows;
  const rows = [];
  for (let start = 0; ; start += 100) {
    const r = await iss(`/iss/securities/${secid}/bondization.json`, { 'iss.meta': 'off', limit: 100, start });
    if (r.status !== 200 || !r.json?.offers) break;
    const b = r.json.offers;
    // пустой блок без колонок — у бумаги оферт нет
    if (!b.columns?.length) break;
    const i = Object.fromEntries(b.columns.map((c, j) => [c, j]));
    for (const row of b.data) {
      rows.push({
        date: day(row[i.offerdate]), start: day(row[i.offerdatestart]), end: day(row[i.offerdateend]),
        price: row[i.price], type: row[i.offertype], agent: row[i.agent],
      });
    }
    if (b.data.length < 100) break;
    await sleep(PAUSE);
  }
  cache[key] = { checkedAt: TODAY, rows };
  writeJson(CACHE_FILE, cache);
  await sleep(PAUSE);
  return rows;
}

// ---------- сборка ----------
const isins = JSON.parse(fs.readFileSync(INS, 'utf8'));
const universe = LIMIT ? isins.slice(0, LIMIT) : isins;
log(`ISIN в реестрах: ${isins.length}${LIMIT ? ` (берём первые ${universe.length})` : ''}; отсечка: ${CUTOFF}`);

const list = await bondList();
const byIsinList = new Map();
for (const row of list.rows) if (row.ISIN) {
  const arr = byIsinList.get(row.ISIN) || [];
  arr.push(row);
  byIsinList.set(row.ISIN, arr);
}
log(`список рынка: ${list.rows.length} строк, ${byIsinList.size} ISIN (${list.url})`);

const out = [];
let fromList = 0, fromDesc = 0, unresolved = 0;
for (const item of universe) {
  const isin = item.isin;
  const lst = byIsinList.get(isin) || [];
  let rec = null;
  if (lst.length) {
    fromList++;
    const bonds = [...new Set(lst.map((r) => r.SECID))];
    const first = lst[0];
    const mat = lst.map((r) => day(r.MATDATE)).filter(Boolean).sort()[0] || null;
    rec = {
      secid: bonds[0], bonds, shortname: first.SHORTNAME || first.SECNAME || null,
      name: first.SECNAME || null, matdate: mat,
      offerdate: lst.map((r) => day(r.OFFERDATE)).filter(Boolean).sort()[0] || null,
      issuedate: null, facevalue: first.FACEVALUE ?? null, faceunit: first.FACEUNIT || null,
      bondtype: first.BONDTYPE || null, subtype: null, typename: null, group: null,
      emitterId: null, hasDefault: null, listlevel: first.LISTLEVEL ?? null,
      boards: lst.map((r) => ({ board: r.BOARDID, engine: 'stock', market: 'bonds', traded: 1, primary: null, from: null, till: null })),
      source: 'bondlist',
    };
  }
  const d = await byIsin(isin);
  if (d.found) {
    fromDesc++;
    if (!rec) {
      rec = { ...d, source: 'description' };
    } else {
      // из справочника добираем то, чего нет в списке рынка
      rec.issuedate = d.issuedate; rec.subtype = d.subtype; rec.typename = d.typename;
      rec.group = d.group; rec.emitterId = d.emitterId; rec.hasDefault = d.hasDefault;
      rec.secid = rec.secid || d.secid; rec.shortname = rec.shortname || d.shortname;
      rec.matdate = rec.matdate || d.matdate;
      rec.boards = [...rec.boards, ...d.boards.filter((b) => !rec.boards.some((x) => x.board === b.board))];
      rec.source = 'bondlist+description';
    }
  }
  if (!rec || !rec.matdate) {
    unresolved++;
    out.push({
      isin, names: item.names, files: item.files, rows: item.rows,
      secid: rec?.secid || null, shortname: rec?.shortname || null, matdate: null,
      resolved: false,
      note: rec ? 'бумага есть в ISS, но дата погашения не заполнена' : `нет в ISS (${d.error || 'не найдена'})`,
      source: rec?.source || null,
    });
    continue;
  }

  let amortBefore = null, amortTotal = null, lastAmort = null, amortSoFarPct = null, offersFuture = [];
  if (!NO_BONDIZATION && rec.secid) {
    try {
      const bz = await issBondization(rec.secid, { sleepMs: PAUSE });
      const amorts = bz.amortizations.filter((a) => a.source === 'amortization');
      lastAmort = bz.amortizations.at(-1)?.date || null;
      amortTotal = amorts.reduce((s, a) => s + (Number(a.prc) || 0), 0) || null;
      const before = amorts.filter((a) => a.date <= CUTOFF);
      amortBefore = before.reduce((s, a) => s + (Number(a.prc) || 0), 0) || null;
      amortSoFarPct = amorts.filter((a) => a.date <= TODAY).reduce((s, a) => s + (Number(a.prc) || 0), 0) || null;
    } catch (e) {
      rec.bondizationError = e.message;
    }
    try {
      const offs = await offers(rec.secid);
      offersFuture = offs.filter((o) => o.date && o.date >= TODAY && o.date <= CUTOFF && /оферта/i.test(o.type || ''));
      rec.offersAll = offs.length;
    } catch (e) {
      rec.offersError = e.message;
    }
  }

  out.push({
    isin, names: item.names, files: item.files, rows: item.rows,
    secid: rec.secid, shortname: rec.shortname, name: rec.name, matdate: rec.matdate,
    issuedate: rec.issuedate, offerdate: rec.offerdate || (offersFuture[0]?.date ?? null),
    facevalue: rec.facevalue, faceunit: rec.faceunit, bondtype: rec.bondtype, subtype: rec.subtype,
    typename: rec.typename, group: rec.group, emitterId: rec.emitterId, hasDefault: rec.hasDefault,
    listlevel: rec.listlevel,
    resolved: true,
    daysToMat: daysTo(rec.matdate),
    maturesBeforeCutoff: rec.matdate <= CUTOFF,
    alreadyMatured: rec.matdate < TODAY,
    amortBeforeCutoffPct: amortBefore, amortTotalPct: amortTotal, amortPaidPct: amortSoFarPct,
    lastAmortDate: lastAmort,
    offersBeforeCutoff: offersFuture.map((o) => ({ date: o.date, price: o.price, type: o.type })),
    boards: rec.boards, source: rec.source,
  });
}

// ---------- итоги ----------
const resolved = out.filter((r) => r.resolved);
const before = resolved.filter((r) => r.maturesBeforeCutoff).sort((a, b) => a.matdate.localeCompare(b.matdate));
const withOffer = resolved.filter((r) => r.matdate > CUTOFF && r.offersBeforeCutoff?.length);
const withAmort = resolved.filter((r) => r.matdate > CUTOFF && r.amortBeforeCutoffPct);

writeJson(OUT, {
  generatedAt: new Date().toISOString(), today: TODAY, cutoff: CUTOFF,
  source: { bondlist: list.url, description: 'https://iss.moex.com/iss/securities/<ISIN>.json', bondization: 'https://iss.moex.com/iss/securities/<SECID>/bondization.json' },
  totals: {
    isins: out.length, resolved: resolved.length, unresolved: unresolved,
    fromBondList: fromList, fromDescription: fromDesc,
    maturesBeforeCutoff: before.length, alreadyMatured: before.filter((r) => r.alreadyMatured).length,
    offerBeforeCutoff: withOffer.length, amortBeforeCutoff: withAmort.length,
  },
  beforeCutoff: before.map((r) => ({ isin: r.isin, secid: r.secid, shortname: r.shortname, matdate: r.matdate, daysToMat: r.daysToMat, alreadyMatured: r.alreadyMatured, names: r.names })),
  offerBeforeCutoff: withOffer.map((r) => ({ isin: r.isin, secid: r.secid, shortname: r.shortname, matdate: r.matdate, offers: r.offersBeforeCutoff })),
  amortBeforeCutoff: withAmort.map((r) => ({ isin: r.isin, secid: r.secid, shortname: r.shortname, matdate: r.matdate, amortPct: r.amortBeforeCutoffPct, amortTotalPct: r.amortTotalPct })),
  records: out,
});

const esc = (v) => (v == null ? '' : /[;"\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const csvRows = [['ISIN', 'SECID', 'Выпуск', 'Дата погашения', 'Дней до погашения', 'Гасится до отсечки', 'Уже погашена',
  'Амортизация до отсечки, %', 'Амортизация всего, %', 'Оферта до отсечки', 'Рейтинговый файл', 'Строк в реестрах']];
for (const r of out) {
  csvRows.push([r.isin, r.secid, r.shortname || (r.names || []).join(' / '), r.matdate || '', r.daysToMat ?? '',
    r.resolved ? (r.maturesBeforeCutoff ? 'да' : 'нет') : 'нет данных', r.alreadyMatured ? 'да' : '',
    r.amortBeforeCutoffPct ?? '', r.amortTotalPct ?? '',
    (r.offersBeforeCutoff || []).map((o) => `${o.date}${o.price ? ' (' + o.price + '%)' : ''}`).join('; '),
    (r.files || []).join(' + '), (r.rows || []).length]);
}
fs.writeFileSync(CSV, '\uFEFF' + csvRows.map((r) => r.map(esc).join(';')).join('\r\n'), 'utf8');

log(`\nрешено: ${resolved.length} из ${out.length} (из списка рынка ${fromList}, через справочник ${fromDesc}); без даты — ${unresolved}`);
log(`гасятся до ${CUTOFF}: ${before.length} (из них уже погашены: ${before.filter((r) => r.alreadyMatured).length})`);
log(`с put-офертой до ${CUTOFF} (погашение позже): ${withOffer.length}; с амортизацией до ${CUTOFF}: ${withAmort.length}`);
log(`\nJSON: ${OUT}\nCSV:  ${CSV}`);
