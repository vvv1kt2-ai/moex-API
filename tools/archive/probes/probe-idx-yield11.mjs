// Флаг has_extra_yields у рынка index + список бумаг SNDX с «доходност» в названии.
import { iss } from '../../iss-lib.mjs';

const idx = await iss('/iss/index.json');
const mk = idx.json.markets;
const iEng = mk.columns.indexOf('trade_engine_name'), iName = mk.columns.indexOf('market_name');
const iHey = mk.columns.indexOf('has_extra_yields'), iTtl = mk.columns.indexOf('market_title');
for (const row of mk.data) {
  if (row[iName] === 'index' || /index/i.test(row[iName])) console.log(`market ${row[iEng]}/${row[iName]} "${row[iTtl]}" has_extra_yields=${row[iHey]}`);
}

const r = await iss('/iss/engines/stock/markets/index/boards/SNDX/securities.json', { iss: 'meta=off' });
const s = r.json.securities;
const c = s.columns;
console.log('SNDX securities: ' + s.data.length);
const iS = c.indexOf('SECID'), iN = c.indexOf('NAME'), iSh = c.indexOf('SHORTNAME');
for (const row of s.data) {
  if (/доходност|yield/i.test(String(row[iN]) + ' ' + String(row[iSh]))) console.log('  ' + row[iS] + ' :: ' + row[iN]);
}
