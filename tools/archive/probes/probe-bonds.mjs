// Облигации: доски, списки, параметры iss.*, пагинация, детали бумаги, bondization,
// поиск корпоративной облигации с амортизацией и с офертой.
import { iss, describe, colIndex, pick, sleep } from '../../iss-lib.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';

mkdirSync('probe-out', { recursive: true });
const out = [];
const L = (...a) => out.push(a.join(' '));
const S = (t) => out.push('\n======== ' + t + ' ========');

// ---------- 1. Доски рынка облигаций ----------
S('BOARDS: /iss/engines/stock/markets/bonds/boards.json');
let r = await iss('/iss/engines/stock/markets/bonds/boards.json');
if (r.json) {
  L('URL:', r.url);
  L(describe(r.json, { rowsPerBlock: 50 }));
} else L('FAIL', r.status, r.error, r.body || '');

// ---------- 2. Полный список облигаций ----------
S('FULL LIST: /iss/engines/stock/markets/bonds/securities.json (без параметров)');
r = await iss('/iss/engines/stock/markets/bonds/securities.json');
if (r.json) {
  L('URL:', r.url);
  const b = r.json.securities;
  L('TOP-LEVEL KEYS:', Object.keys(r.json).join(', '));
  L('securities columns(' + b.columns.length + '):', b.columns.join(', '));
  L('securities rows (default):', b.data.length);
  if (r.json.marketdata) {
    L('marketdata columns(' + r.json.marketdata.columns.length + '):', r.json.marketdata.columns.join(', '));
    L('marketdata rows:', r.json.marketdata.data.length);
  }
  const m = colIndex(b);
  const ofz = b.data.find((x) => x[m.SECID] === 'SU26238RMFS4');
  L('OFZ26238 row:', JSON.stringify(pick(b, ofz, ['SECID', 'BOARDID', 'SHORTNAME', 'SECNAME', 'ISIN', 'SECTYPE', 'FACEVALUE', 'FACEUNIT', 'COUPONVALUE', 'COUPONPERIOD', 'ACCRUEDINT', 'MATDATE', 'NEXTCOUPON', 'LISTLEVEL', 'STATUS', 'CURRENCYID', 'SETTLEDATE', 'LOTSIZE'])));
  L('first3 secids:', b.data.slice(0, 3).map((x) => x[m.SECID]).join(', '));
  L('last3 secids:', b.data.slice(-3).map((x) => x[m.SECID]).join(', '));
} else L('FAIL', r.status, r.error, r.body || '');

// ---------- 3. Пагинация/лимиты на списке ----------
S('PAGINATION: start / limit на списке облигаций');
r = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.only': 'securities', start: '100' });
if (r.json) {
  const m = colIndex(r.json.securities);
  L('URL:', r.url);
  L('rows with start=100:', r.json.securities.data.length);
  L('first3 secids:', r.json.securities.data.slice(0, 3).map((x) => x[m.SECID]).join(', '));
  L('cursor block present:', Object.keys(r.json).join(', '));
}
await sleep(150);
r = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.only': 'securities', limit: '500' });
L('\nlimit=500 ->', r.json ? 'rows=' + r.json.securities.data.length : 'FAIL ' + r.status + ' ' + (r.body || r.error));
await sleep(150);
r = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.only': 'securities', limit: 'all' });
L('limit=all ->', r.json ? 'rows=' + r.json.securities.data.length : 'FAIL ' + r.status + ' ' + (r.body || r.error));

// ---------- 4. iss.meta / iss.only / iss.dp ----------
S('PARAMS: iss.meta=off, iss.only, iss.dp=comma');
r = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.meta': 'off' });
L('iss.meta=off -> top keys:', r.json ? Object.keys(r.json).join(', ') : 'FAIL ' + r.status, '| securities keys:', r.json ? Object.keys(r.json.securities).join(', ') : '');
L('  (metadata присутствует в блоке?) -> см. строки выше: нет ключа metadata = off работает');
await sleep(150);
r = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.only': 'securities,marketdata', 'iss.meta': 'off' });
L('iss.only=securities,marketdata -> blocks:', r.json ? Object.keys(r.json).join(', ') : 'FAIL');
await sleep(150);
r = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.only': 'securities,foo' });
L('iss.only=securities,foo (несуществующий блок) ->', r.json ? 'blocks: ' + Object.keys(r.json).join(', ') + ', securities rows: ' + (r.json.securities?.data.length ?? '?') : 'FAIL ' + r.status + ' ' + (r.body || r.error));
await sleep(150);
r = await iss('/iss/engines/stock/markets/bonds/securities/SU26238RMFS4.json', { 'iss.only': 'marketdata', 'iss.dp': 'comma', 'iss.meta': 'off' });
if (r.json) {
  const b = r.json.marketdata;
  L('iss.dp=comma, marketdata OFZ row:', JSON.stringify(b.data[0]));
  const yi = b.columns.indexOf('YIELD');
  L('  YIELD as-is:', JSON.stringify(b.data[0][yi]), '(тип в JSON: ' + (typeof b.data[0][yi]) + ')');
}
await sleep(150);
r = await iss('/iss/engines/stock/markets/bonds/securities/SU26238RMFS4.json', { 'iss.only': 'marketdata', 'iss.meta': 'off' });
if (r.json) {
  const b = r.json.marketdata;
  const yi = b.columns.indexOf('YIELD');
  L('без iss.dp, YIELD:', JSON.stringify(b.data[0][yi]), '(тип: ' + (typeof b.data[0][yi]) + ')');
}

// ---------- 5. Списки по доскам TQOB/TQCB/EQOB ----------
for (const board of ['TQOB', 'TQCB', 'EQOB']) {
  S(`BOARD LIST: /iss/engines/stock/markets/bonds/boards/${board}/securities.json`);
  r = await iss(`/iss/engines/stock/markets/bonds/boards/${board}/securities.json`, { 'iss.only': 'securities', 'iss.meta': 'off' });
  if (r.json) {
    const b = r.json.securities;
    const m = colIndex(b);
    L('URL:', r.url);
    L('rows:', b.data.length);
    for (const row of b.data.slice(0, 3)) {
      L('  sample:', JSON.stringify(pick(b, row, ['SECID', 'SHORTNAME', 'SECNAME', 'SECTYPE', 'FACEVALUE', 'COUPONVALUE', 'COUPONPERIOD', 'MATDATE', 'NEXTCOUPON', 'ACCRUEDINT', 'LISTLEVEL'])));
    }
  } else L('FAIL', r.status, r.error, r.body || '');
  await sleep(150);
}

// ---------- 6. Детали ОФЗ 26238 ----------
S('DETAIL: /iss/securities/SU26238RMFS4.json');
r = await iss('/iss/securities/SU26238RMFS4.json');
if (r.json) {
  L('URL:', r.url);
  L('BLOCKS:', Object.keys(r.json).join(', '));
  for (const [name, b] of Object.entries(r.json)) {
    if (!b || !Array.isArray(b.columns)) continue;
    L(`\n[${name}] columns(${b.columns.length}):`, b.columns.join(', '));
    L(`[${name}] rows:`, b.data.length);
    if (name === 'description') {
      const mm = colIndex(b);
      const wanted = /^(SECID|ISIN|SECNAME|SECFULLNAME|SECTYPE|REGNUMBER|FACEVALUE|FACEUNIT|COUPONVALUE|COUPONPERIOD|COUPONFREQUENCY|MATDATE|NEXTCOUPON|ACCRUEDINT|ISSUER|ISSUERNAME|ISSUERID|EMITTER|LISTLEVEL|CURRENCYID|SETTLEDATE|GROUP|GROUPTYPE|INSTRUMENTTYPE|DURATION|STATUS|EXPDATE|STARTDATE|LATNAME|TYPE)$/i;
      for (const row of b.data) if (wanted.test(row[mm.name])) L('   ', row[mm.name], '=', JSON.stringify(row[mm.value]));
      const issuerRows = b.data.filter((row) => /ISSUER|EMITTER/i.test(String(row[mm.name])));
      L('   [все строки с ISSUER/EMITTER в имени]:', issuerRows.map((row) => row[mm.name] + '=' + JSON.stringify(row[mm.value])).join(' | ') || '(нет)');
    } else if (b.data.length <= 30) {
      for (const row of b.data) L('   ', JSON.stringify(row));
    } else {
      for (const row of b.data.slice(0, 3)) L('   ', JSON.stringify(row));
    }
  }
} else L('FAIL', r.status, r.error, r.body || '');

// ---------- 7. Bondization ОФЗ ----------
S('BONDIZATION OFZ: /iss/securities/SU26238RMFS4/bondization.json');
r = await iss('/iss/securities/SU26238RMFS4/bondization.json');
if (r.json) {
  L('URL:', r.url);
  L('BLOCKS:', Object.keys(r.json).join(', '));
  for (const [name, b] of Object.entries(r.json)) {
    if (!b || !Array.isArray(b.columns)) continue;
    L(`\n[${name}] columns(${b.columns.length}):`, b.columns.join(', '));
    L(`[${name}] rows:`, b.data.length);
    for (const row of b.data.slice(0, 3)) L('   ', JSON.stringify(row));
    if (b.data.length > 3) L('   ... последняя:', JSON.stringify(b.data[b.data.length - 1]));
  }
} else L('FAIL', r.status, r.error, r.body || '');

// ---------- 8. Поиск корпоративной облигации с амортизацией и с офертой ----------
S('CORP SEARCH: bondization по первым TQCB-бумагам (ищем amortization>0 и offers>0)');
r = await iss('/iss/engines/stock/markets/bonds/boards/TQCB/securities.json', { 'iss.only': 'securities', 'iss.meta': 'off' });
const tqcb = r.json.securities;
const tm = colIndex(tqcb);
const candidates = tqcb.data.slice(0, 45).map((x) => x[tm.SECID]);
let foundAmort = null;
let foundOffer = null;
for (const secid of candidates) {
  const bz = await iss(`/iss/securities/${secid}/bondization.json`, { 'iss.only': 'amortization,offers', 'iss.meta': 'off' });
  if (!bz.json) {
    L(`  ${secid}: bondization FAIL ${bz.status}`);
    continue;
  }
  const am = bz.json.amortization?.data.length ?? 0;
  const of = bz.json.offers?.data.length ?? 0;
  if (am > 0 && !foundAmort) {
    foundAmort = secid;
    L(`  ${secid}: AMORTIZATION rows=${am} (выбран)`);
  }
  if (of > 0 && !foundOffer) {
    foundOffer = secid;
    L(`  ${secid}: OFFERS rows=${of} (выбран)`);
  }
  if (foundAmort && foundOffer) break;
  await sleep(120);
}
L('ИТОГ: amortization sample =', foundAmort, '| offers sample =', foundOffer);

for (const [tag, secid] of [['CORP-AMORT', foundAmort], ['CORP-OFFER', foundOffer]]) {
  if (!secid) continue;
  S(`DETAIL+BONDIZATION ${tag}: ${secid}`);
  const d = await iss(`/iss/securities/${secid}.json`);
  if (d.json) {
    const dm = d.json.description ? colIndex(d.json.description) : null;
    if (dm) {
      const wanted = ['SECID', 'SECNAME', 'SECFULLNAME', 'ISIN', 'REGNUMBER', 'SECTYPE', 'FACEVALUE', 'FACEUNIT', 'COUPONVALUE', 'COUPONPERIOD', 'COUPONFREQUENCY', 'MATDATE', 'NEXTCOUPON', 'ACCRUEDINT', 'ISSUERNAME', 'LISTLEVEL', 'CURRENCYID'];
      const map = {};
      for (const row of d.json.description.data) map[row[dm.name]] = row[dm.value];
      L('description (ключевые):', JSON.stringify(Object.fromEntries(wanted.filter((k) => k in map).map((k) => [k, map[k]]))));
      const issuerRows = d.json.description.data.filter((row) => /ISSUER|EMITTER/i.test(String(row[dm.name])));
      L('description строки ISSUER/EMITTER:', issuerRows.map((row) => row[dm.name] + '=' + JSON.stringify(row[dm.value])).join(' | ') || '(нет)');
    }
    L('BLOCKS:', Object.keys(d.json).join(', '));
  } else L('detail FAIL', d.status);
  await sleep(150);
  const bz = await iss(`/iss/securities/${secid}/bondization.json`);
  if (bz.json) {
    L('URL:', bz.url);
    for (const [name, b] of Object.entries(bz.json)) {
      if (!b || !Array.isArray(b.columns)) continue;
      L(`\n[${name}] columns(${b.columns.length}):`, b.columns.join(', '));
      L(`[${name}] rows:`, b.data.length);
      for (const row of b.data.slice(0, 4)) L('   ', JSON.stringify(row));
      if (b.data.length > 4) L('   ... последняя:', JSON.stringify(b.data[b.data.length - 1]));
    }
  } else L('bondization FAIL', bz.status);
  await sleep(150);
}

writeFileSync('probe-out/probe-bonds.log', out.join('\n'), 'utf8');
console.log('DONE probe-out/probe-bonds.log, lines:', out.length);
