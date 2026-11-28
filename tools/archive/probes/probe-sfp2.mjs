import { iss } from '../../iss-lib.mjs';

// Гипотеза: sfptype — рабочий фильтр (в описании методов ./11/./95 есть маркировка СФП).
// Тестируем и на поиске /iss/securities.json, и на рынке /iss/engines/stock/markets/bonds/securities.json.
async function count(url, params) {
  const r = await iss(url, { 'iss.meta': 'off', ...params });
  const b = r.json?.securities;
  if (!b) return console.log(JSON.stringify(params), 'ERR', r.status, r.error?.slice(0, 60));
  const ids = b.data.map((row) => row[b.columns.indexOf('SECID')]);
  console.log(JSON.stringify(params).padEnd(46), 'rows:', String(b.data.length).padEnd(6), 'пример:', ids.slice(0, 3).join(' '));
}

console.log('--- поиск ?q= ---');
await count('/iss/securities.json', { q: 'RU000A10CXK5', sfptype: '8' });
await count('/iss/securities.json', { q: 'RU000A10CXK5', sfptype: '0' });
await count('/iss/securities.json', { q: 'SU26238RMFS4', sfptype: '8' }); // ОФЗ не должен попасть под 8

console.log('--- рынок bonds securities.json ---');
await count('/iss/engines/stock/markets/bonds/securities.json', { board: 'TQCB' });
await count('/iss/engines/stock/markets/bonds/securities.json', { board: 'TQCB', sfptype: '8' });
await count('/iss/engines/stock/markets/bonds/securities.json', { board: 'TQCB', sfptype: '4' });
await count('/iss/engines/stock/markets/bonds/securities.json', { board: 'TQCB', sfptype: '-100' });
