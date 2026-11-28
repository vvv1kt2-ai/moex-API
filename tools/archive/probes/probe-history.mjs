// История торгов и рыночные данные по облигациям.
import { iss, describe, colIndex, pick } from '../../iss-lib.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { sleep } from '../../iss-lib.mjs';

mkdirSync('probe-out', { recursive: true });
const out = [];
const L = (...a) => out.push(a.join(' '));
const S = (t) => out.push('\n======== ' + t + ' ========');
const UA = 'Mozilla/5.0 (ISS-API research probe; personal use)';
const get = (u) => fetch(u, { headers: { 'User-Agent': UA } }).then(async (r) => ({ url: u, status: r.status, text: await r.text() }));

// ---------- 1. История по одной ОФЗ ----------
S('HISTORY SECURITY: /iss/history/engines/stock/markets/bonds/securities/SU26238RMFS4.json');
let r = await iss('/iss/history/engines/stock/markets/bonds/securities/SU26238RMFS4.json', {
  from: '2025-12-01', till: '2025-12-31', 'iss.meta': 'off', 'iss.only': 'history',
});
if (r.json) {
  L('URL:', r.url);
  const b = r.json.history;
  L('history columns(', b.columns.length, '):', b.columns.join(', '));
  L('rows:', b.data.length);
  for (const row of b.data) L('   ', JSON.stringify(pick(b, row, ['BOARDID', 'TRADEDATE', 'SECID', 'CLOSE', 'YIELD', 'YIELDTOOFFER', 'DURATION', 'ACCURLAST', 'VOLUME', 'NUMTRADES', 'FACEVALUE', 'LEGALCLOSEPRICE'])));
} else L('FAIL', r.status, r.error, r.body || '');
await sleep(150);

// ---------- 2. История по всей доске TQCB за один день ----------
S('HISTORY BOARD DAY: /iss/history/engines/stock/markets/bonds/boards/TQCB/securities.json?date=');
r = await iss('/iss/history/engines/stock/markets/bonds/boards/TQCB/securities.json', {
  date: '2025-12-19', 'iss.meta': 'off', 'iss.only': 'history',
});
if (r.json) {
  L('URL:', r.url);
  const b = r.json.history;
  L('columns:', b.columns.join(', '));
  L('rows (page 1):', b.data.length);
  const m = colIndex(b);
  if (b.data.length) L('first row:', JSON.stringify(pick(b, b.data[0], ['BOARDID', 'TRADEDATE', 'SECID', 'SHORTNAME', 'CLOSE', 'YIELD', 'VOLUME'])));
} else L('FAIL', r.status, r.error, r.body || '');
await sleep(150);

// ---------- 3. Пагинация history: start, PAGE/INDEX ----------
S('HISTORY PAGINATION: start=100, start=1000');
for (const st of [100, 1000]) {
  r = await iss('/iss/history/engines/stock/markets/bonds/boards/TQCB/securities.json', {
    date: '2025-12-19', 'iss.meta': 'off', 'iss.only': 'history', start: String(st),
  });
  const b = r.json?.history;
  const m = b ? colIndex(b) : null;
  L(`start=${st}: rows=${b ? b.data.length : 'FAIL'}, first SECID=${b && b.data.length ? b.data[0][m.SECID] : '-'}`);
  await sleep(150);
}
S('HISTORY CURSOR: сырой JSON с INDEX');
const cur = await get('https://iss.moex.com/iss/history/engines/stock/markets/bonds/boards/TQCB/securities.json?date=2025-12-19&iss.meta=off&start=100');
const cjson = JSON.parse(cur.text);
L('URL:', cur.url);
L('blocks:', Object.keys(cjson).join(', '));
if (cjson.historycursor) L('historycursor:', JSON.stringify(cjson.historycursor));

// ---------- 4. История по security без истории погашенных (проверка 404 vs пустой) ----------
S('HISTORY WRONG/EMPTY: SU26238RMFS4 c till < from, и несуществующая бумага');
r = await iss('/iss/history/engines/stock/markets/bonds/securities/SU26238RMFS4.json', { from: '2025-12-31', till: '2025-12-01', 'iss.meta': 'off' });
L('from>till ->', r.status, r.json ? 'history rows=' + r.json.history.data.length : (r.body || r.error));
r = await iss('/iss/history/engines/stock/markets/bonds/securities/NOEXIST999.json', { from: '2025-12-01', till: '2025-12-10', 'iss.meta': 'off' });
L('несуществующая бумага ->', r.status, r.json ? 'blocks=' + Object.keys(r.json).join(',') + ' history rows=' + (r.json.history?.data.length ?? '?') : (r.body || r.error));

// ---------- 5. Marketdata: по доске и по бумаге ----------
S('MARKETDATA BOARD: /iss/engines/stock/markets/bonds/boards/TQOB/securities.json');
r = await iss('/iss/engines/stock/markets/bonds/boards/TQOB/securities.json', { 'iss.only': 'securities,marketdata', 'iss.meta': 'off' });
if (r.json) {
  L('URL:', r.url);
  L('securities rows:', r.json.securities.data.length, '| marketdata rows:', r.json.marketdata.data.length);
  L('marketdata columns(', r.json.marketdata.columns.length, '):', r.json.marketdata.columns.join(', '));
  const md = r.json.marketdata;
  const sm = colIndex(r.json.securities);
  const idx = r.json.securities.data.findIndex((x) => x[sm.SECID] === 'SU26238RMFS4');
  if (idx >= 0) L('OFZ26238 marketdata row:', JSON.stringify(pick(md, md.data[idx], ['SECID', 'BID', 'OFFER', 'SPREAD', 'YIELD', 'LAST', 'LASTCHANGE', 'LASTCHANGETOOPENPRC', 'VALTODAY', 'VALTODAY_USD', 'TRADINGSTATUS', 'UPDATETIME', 'SYSTIME'])));
} else L('FAIL', r.status, r.error, r.body || '');
await sleep(150);

S('MARKETDATA SECURITY: /iss/engines/stock/markets/bonds/securities/SU26238RMFS4.json');
r = await iss('/iss/engines/stock/markets/bonds/securities/SU26238RMFS4.json');
if (r.json) {
  L('URL:', r.url);
  L('BLOCKS:', Object.keys(r.json).join(', '));
  const md = r.json.marketdata;
  L('marketdata columns(', md.columns.length, '):', md.columns.join(', '));
  L('OFZ row:', JSON.stringify(pick(md, md.data[0], ['SECID', 'BOARDID', 'BID', 'OFFER', 'SPREAD', 'YIELD', 'YIELDTOOFFER', 'LAST', 'LASTCHANGEPRCNT', 'VALTODAY', 'MARKETPRICE', 'MARKETPRICETODAY', 'TRADINGSTATUS', 'SYSTIME', 'ISSUECAPITALIZATION', 'ISSUECAPITALIZATION_UPDATETIME'])));
  const sec = r.json.securities;
  L('securities columns count:', sec.columns.length);
  L('OFZ securities row:', JSON.stringify(pick(sec, sec.data[0], ['SECID', 'BOARDID', 'PREVPRICE', 'FACEVALUE', 'ACCRUEDINT', 'COUPONVALUE', 'MATDATE', 'NEXTCOUPON', 'COUPONPERIOD', 'DURATION', 'YTM'])));
} else L('FAIL', r.status, r.error, r.body || '');

writeFileSync('probe-out/probe-history.log', out.join('\n'), 'utf8');
console.log('DONE probe-out/probe-history.log, lines:', out.length);
