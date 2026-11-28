// Раунд 4: YIELDTOOFFER у облигации с ближней офертой, история RUCBICP, колонки поиска /iss/securities.json?q=.
import { iss, colIndex, pick, sleep } from '../../iss-lib.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';

mkdirSync('probe-out', { recursive: true });
const out = [];
const L = (...a) => out.push(a.join(' '));
const S = (t) => out.push('\n======== ' + t + ' ========');

// 1. RU000A102LF6: оферта 2026-09-11 (близко) — YIELDTOOFFER в истории и marketdata
S('NEAR OFFER: RU000A102LF6 (offerdate=2026-09-11)');
let r = await iss('/iss/history/engines/stock/markets/bonds/securities/RU000A102LF6.json', { from: '2026-08-20', till: '2026-09-08', 'iss.meta': 'off', 'iss.only': 'history' });
if (r.json) {
  const hb = r.json.history;
  const hm = colIndex(hb);
  const withY = hb.data.filter((x) => x[hm.YIELDTOOFFER] != null);
  L('history rows:', hb.data.length, '| с YIELDTOOFFER!=null:', withY.length);
  if (withY.length) L('   sample:', JSON.stringify(pick(hb, withY[withY.length - 1], ['TRADEDATE', 'CLOSE', 'YIELDCLOSE', 'YIELDTOOFFER', 'DURATION', 'ACCINT', 'OFFERDATE'])));
  if (hb.data.length) L('   last:', JSON.stringify(pick(hb, hb.data[hb.data.length - 1], ['TRADEDATE', 'CLOSE', 'YIELDCLOSE', 'YIELDTOOFFER', 'OFFERDATE'])));
}
await sleep(150);
r = await iss('/iss/engines/stock/markets/bonds/securities/RU000A102LF6.json', { 'iss.only': 'marketdata', 'iss.meta': 'off' });
if (r.json) L('marketdata YIELDTOOFFER:', JSON.stringify(r.json.marketdata.data[0][r.json.marketdata.columns.indexOf('YIELDTOOFFER')]), '| YIELD:', JSON.stringify(r.json.marketdata.data[0][r.json.marketdata.columns.indexOf('YIELD')]));

// 2. RUCBICP история: 2024 год
S('RUCBICP HISTORY 2024');
r = await iss('/iss/history/engines/stock/markets/index/boards/SNDX/securities/RUCBICP.json', { from: '2024-01-01', till: '2024-12-31', 'iss.meta': 'off', 'iss.only': 'history' });
L('rows:', r.json ? r.json.history.data.length : `FAIL ${r.status}`);
if (r.json && r.json.history.data.length) L('   row0:', JSON.stringify(r.json.history.data[0].slice(0, 6)), ' last:', JSON.stringify(r.json.history.data[r.json.history.data.length - 1].slice(0, 6)));
await sleep(150);
// текущее значение RUCBICP
r = await iss('/iss/engines/stock/markets/index/boards/SNDX/securities/RUCBICP.json', { 'iss.only': 'securities,marketdata', 'iss.meta': 'off' });
if (r.json) {
  const md = r.json.marketdata;
  L('RUCBICP CURRENTVALUE:', JSON.stringify(md.data[0][md.columns.indexOf('CURRENTVALUE')]), '| LASTVALUE:', JSON.stringify(md.data[0][md.columns.indexOf('LASTVALUE')]), '| TRADEDATE:', JSON.stringify(md.data[0][md.columns.indexOf('TRADEDATE')]));
}

// 3. Поиск: полные колонки и строки
S('SEARCH columns');
r = await iss('/iss/securities.json', { q: 'Лукойл', 'iss.meta': 'off', 'iss.only': 'securities' });
if (r.json) {
  L('columns:', r.json.securities.columns.join(', '));
  L('rows:', r.json.securities.data.length);
  for (const row of r.json.securities.data.slice(0, 2)) L('   ', JSON.stringify(row));
}
await sleep(150);
// поиск по secid
r = await iss('/iss/securities.json', { 'iss.meta': 'off', 'iss.only': 'securities,boards', limit: '3' });
if (r.json) {
  L('\nбез q= -> blocks:', Object.keys(r.json).join(', '), '| securities rows:', r.json.securities.data.length, '(первая страница общего справочника?)');
  const sm = colIndex(r.json.securities);
  for (const row of r.json.securities.data.slice(0, 2)) L('   ', JSON.stringify(pick(r.json.securities, row, ['SECID', 'BOARDID', 'SHORTNAME'])));
}

// 4. RUGBI* на RTSI — история примера (RUGBITR5Y)
S('HISTORY RTSI RUGBITR5Y');
r = await iss('/iss/history/engines/stock/markets/index/boards/RTSI/securities/RUGBITR5Y.json', { from: '2026-08-25', till: '2026-09-08', 'iss.meta': 'off', 'iss.only': 'history' });
L('rows:', r.json ? r.json.history.data.length : `FAIL ${r.status}`, r.json && r.json.history.data.length ? '| row0: ' + JSON.stringify(r.json.history.data[0].slice(0, 6)) : '');

writeFileSync('probe-out/probe-round4.log', out.join('\n'), 'utf8');
console.log('DONE probe-out/probe-round4.log');
