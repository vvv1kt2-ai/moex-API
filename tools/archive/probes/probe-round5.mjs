import { iss, colIndex, pick } from '../../iss-lib.mjs';
import { writeFileSync } from 'node:fs';
const out = []; const L=(...a)=>out.push(a.join(' '));
// SECTYPE корпоративной + муниципальные индексы current + search cursor
let r = await iss('/iss/engines/stock/markets/bonds/securities/RU000A0JQAM6.json', { 'iss.only': 'securities', 'iss.meta': 'off' });
const m = colIndex(r.json.securities);
L('RU000A0JQAM6 SECTYPE=', r.json.securities.data[0][m.SECTYPE], '| BOARDID=', r.json.securities.data[0][m.BOARDID]);
r = await iss('/iss/engines/stock/markets/bonds/securities/SU26238RMFS4.json', { 'iss.only': 'securities', 'iss.meta': 'off' });
const m2 = colIndex(r.json.securities);
L('SU26238RMFS4 SECTYPE=', r.json.securities.data[0][m2.SECTYPE]);
r = await iss('/iss/engines/stock/markets/index/boards/SNDX/securities/RUMBICP.json', { 'iss.only': 'marketdata', 'iss.meta': 'off' });
const md = r.json.marketdata;
L('RUMBICP CURRENTVALUE=', JSON.stringify(md.data[0][md.columns.indexOf('CURRENTVALUE')]), 'TRADEDATE=', JSON.stringify(md.data[0][md.columns.indexOf('TRADEDATE')]));
r = await iss('/iss/securities.json', { q: 'Лукойл' });
L('search blocks (без iss.only):', Object.keys(r.json).join(', '));
if (r.json['securities.cursor']) L('search cursor:', JSON.stringify(r.json['securities.cursor'].data[0]));
writeFileSync('probe-out/probe-round5.log', out.join('\n'), 'utf8');
console.log('DONE');
