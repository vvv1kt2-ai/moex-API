// Раунд 3: CSV-заголовок/кодировка, iss.dp на CSV, облигация с будущей офертой (YIELDTOOFFER),
// история RUCBICP, поиск /iss/securities.json?q=, history.cursor, /iss/engines.json, YIELDCLOSE ОФЗ.
import { iss, colIndex, pick, sleep } from '../../iss-lib.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';

mkdirSync('probe-out', { recursive: true });
const out = [];
const L = (...a) => out.push(a.join(' '));
const S = (t) => out.push('\n======== ' + t + ' ========');
const UA = 'Mozilla/5.0 (ISS-API research probe; personal use)';

// ---------- 1. CSV с iss.meta (есть ли строка заголовков?) ----------
S('CSV HEADER: securities.csv БЕЗ iss.meta=off');
{
  const res = await fetch('https://iss.moex.com/iss/engines/stock/markets/bonds/securities.csv?iss.only=securities&limit=2', { headers: { 'User-Agent': UA } });
  const buf = Buffer.from(await res.arrayBuffer());
  L('STATUS:', res.status, 'CONTENT-TYPE:', res.headers.get('content-type'));
  L('bytes:', buf.length);
  const utf8 = buf.toString('utf8');
  L('UTF-8 first 3 lines:');
  for (const line of utf8.split('\n').slice(0, 3)) L('   ', JSON.stringify(line.slice(0, 160)));
  // windows-1251 попытка
  try {
    const cp = new TextDecoder('windows-1251').decode(buf);
    L('CP1251 first 3 lines:');
    for (const line of cp.split('\n').slice(0, 3)) L('   ', JSON.stringify(line.slice(0, 160)));
    L('CP1251 содержит "ОФЗ"?', cp.includes('ОФЗ'), '| UTF-8 содержит "ОФЗ"?', utf8.includes('ОФЗ'));
  } catch (e) { L('CP1251 decoder fail:', e.message); }
}

// ---------- 2. iss.dp=comma на CSV ----------
S('ISS.DP=comma на CSV (TQOB marketdata YIELD)');
{
  const res = await fetch('https://iss.moex.com/iss/engines/stock/markets/bonds/securities.csv?iss.only=securities,marketdata&iss.dp=comma&limit=2', { headers: { 'User-Agent': UA } });
  const buf = Buffer.from(await res.arrayBuffer());
  const cp = new TextDecoder('windows-1251').decode(buf);
  for (const line of cp.split('\n').slice(0, 6)) L('   ', JSON.stringify(line.slice(0, 200)));
}

// ---------- 3. Облигация с будущей офертой ----------
S('FUTURE OFFER: ищем TQCB c OFFERDATE >= 2026-09-08');
let r = await iss('/iss/engines/stock/markets/bonds/boards/TQCB/securities.json', { 'iss.only': 'securities', 'iss.meta': 'off' });
const m = colIndex(r.json.securities);
const fut = r.json.securities.data
  .filter((x) => x[m.OFFERDATE] && String(x[m.OFFERDATE]) >= '2026-09-08')
  .sort((a, b) => String(a[m.OFFERDATE]).localeCompare(String(b[m.OFFERDATE])));
L('всего с будущей офертой (стр.1):', fut.length);
for (const x of fut.slice(0, 5)) L('   ', x[m.SECID], '|', x[m.SHORTNAME], '| offerdate=', x[m.OFFERDATE], '| matdate=', x[m.MATDATE]);
let futSecid = fut.length ? fut[fut.length - 1][m.SECID] : null; // берём самую дальнюю оферту
if (futSecid) {
  const d = await iss(`/iss/securities/${futSecid}.json`, { 'iss.only': 'description' });
  const dm = d.json ? colIndex(d.json.description) : null;
  if (dm) {
    const map = {};
    for (const row of d.json.description.data) map[row[dm.name]] = row[dm.value];
    L('description:', JSON.stringify(Object.fromEntries(['SECID', 'SECNAME', 'ISIN', 'REGNUMBER', 'FACEVALUE', 'COUPONVALUE', 'COUPONFREQUENCY', 'MATDATE', 'EMITTER_ID', 'LISTLEVEL', 'TYPE'].filter((k) => k in map).map((k) => [k, map[k]]))));
  }
  await sleep(150);
  const bz = await iss(`/iss/securities/${futSecid}/bondization.json`, { 'iss.meta': 'off' });
  if (bz.json) {
    L('bondization blocks:', Object.keys(bz.json).join(', '));
    const of = bz.json.offers;
    if (of) {
      L('offers columns:', of.columns.join(', '));
      for (const row of of.data.slice(0, 3)) L('   offer:', JSON.stringify(row));
    }
  }
  await sleep(150);
  const h = await iss(`/iss/history/engines/stock/markets/bonds/securities/${futSecid}.json`, { from: '2026-08-24', till: '2026-09-08', 'iss.meta': 'off', 'iss.only': 'history' });
  if (h.json) {
    const hb = h.json.history;
    const hm = colIndex(hb);
    const withY = hb.data.filter((x) => x[hm.YIELDTOOFFER] != null);
    L('history rows:', hb.data.length, '| с YIELDTOOFFER!=null:', withY.length);
    if (withY.length) L('   sample:', JSON.stringify(pick(hb, withY[withY.length - 1], ['TRADEDATE', 'CLOSE', 'YIELDCLOSE', 'YIELDTOOFFER', 'DURATION', 'ACCINT', 'OFFERDATE'])));
  }
  // returns block?
  const rz = await iss(`/iss/securities/${futSecid}/bondization.json`, { 'iss.only': 'returns', 'iss.meta': 'off' });
  L('bondization iss.only=returns ->', rz.json ? Object.keys(rz.json).join(', ') : `FAIL ${rz.status}`);
}

// ---------- 4. YIELDCLOSE в истории ОФЗ ----------
S('OFZ HISTORY: YIELDCLOSE check');
r = await iss('/iss/history/engines/stock/markets/bonds/securities/SU26238RMFS4.json', { from: '2026-09-01', till: '2026-09-08', 'iss.meta': 'off', 'iss.only': 'history' });
if (r.json) {
  const hb = r.json.history;
  const hm = colIndex(hb);
  for (const row of hb.data.slice(0, 3)) L('   ', JSON.stringify(pick(hb, row, ['TRADEDATE', 'CLOSE', 'YIELDCLOSE', 'YIELDTOOFFER', 'DURATION', 'ACCINT', 'COUPONPERCENT'])));
}

// ---------- 5. История RUCBICP (повтор) ----------
S('RUCBICP HISTORY retry');
r = await iss('/iss/history/engines/stock/markets/index/securities/RUCBICP.json', { from: '2026-08-25', till: '2026-09-08', 'iss.meta': 'off', 'iss.only': 'history' });
L('/iss/history/engines/stock/markets/index/securities/RUCBICP.json ->', r.status, r.json ? 'rows=' + r.json.history.data.length : '');
if (r.json && r.json.history.data.length) L('   row0:', JSON.stringify(r.json.history.data[0]));
await sleep(150);
r = await iss('/iss/history/engines/stock/markets/index/boards/SNDX/securities/RUCBICP.json', { from: '2026-01-02', till: '2026-09-08', 'iss.meta': 'off', 'iss.only': 'history', start: '160' });
L('SNDX RUCBICP from 2026-01-02 start=160 ->', r.status, r.json ? 'rows=' + r.json.history.data.length + (r.json.history.data[0] ? ' first=' + JSON.stringify(r.json.history.data[0].slice(0, 4)) : '') : '');
await sleep(150);
r = await iss('/iss/history/engines/stock/markets/index/boards/SNDX/securities/RUCBICP.json', { reversed: '1', 'iss.meta': 'off', 'iss.only': 'history' });
L('SNDX RUCBICP reversed=1 (без дат) ->', r.status, r.json ? 'rows=' + r.json.history.data.length + (r.json.history.data[0] ? ' row0=' + JSON.stringify(r.json.history.data[0].slice(0, 5)) : '') : '');

// ---------- 6. Поиск бумаг: /iss/securities.json?q= ----------
S('SEARCH: /iss/securities.json?q=');
r = await iss('/iss/securities.json', { q: 'RU000A1038V6', 'iss.meta': 'off', 'iss.only': 'securities,boards' });
if (r.json) {
  L('q=RU000A1038V6 -> blocks:', Object.keys(r.json).join(', '), '| rows:', r.json.securities.data.length);
  const sm = colIndex(r.json.securities);
  for (const row of r.json.securities.data.slice(0, 3)) L('   ', JSON.stringify(pick(r.json.securities, row, ['SECID', 'BOARDID', 'SHORTNAME', 'SECNAME', 'ISIN', 'REGNUMBER'])));
}
await sleep(150);
r = await iss('/iss/securities.json', { q: '%D0%9E%D0%A4%D0%97-26238', 'iss.meta': 'off', 'iss.only': 'securities' });
if (r.json) {
  L('q=ОФЗ-26238 (закодировано) -> rows:', r.json.securities.data.length);
  const sm2 = colIndex(r.json.securities);
  for (const row of r.json.securities.data.slice(0, 3)) L('   ', JSON.stringify(pick(r.json.securities, row, ['SECID', 'SHORTNAME', 'SECNAME'])));
}

// ---------- 7. history.cursor значения ----------
S('HISTORY CURSOR values');
for (const st of [0, 100]) {
  const rr = await fetch(`https://iss.moex.com/iss/history/engines/stock/markets/bonds/boards/TQCB/securities.json?date=2025-12-19&iss.meta=off&start=${st}`, { headers: { 'User-Agent': UA } });
  const j = await rr.json();
  L(`start=${st}: blocks=${Object.keys(j).join(',')} history.rows=${j.history.data.length} cursor=${JSON.stringify(j['history.cursor']?.data?.[0])}`);
  await sleep(120);
}

// ---------- 8. Engines list ----------
S('/iss/engines.json');
r = await iss('/iss/engines.json', { 'iss.meta': 'off', 'iss.only': 'engines' });
if (r.json) L('engines:', r.json.engines.data.map((x) => x[1]).join(', '));

writeFileSync('probe-out/probe-round3.log', out.join('\n'), 'utf8');
console.log('DONE probe-out/probe-round3.log');
