// Проверка результата new-issues: (а) другие рынки/доски с облигациями, (б) поля описания по найденным ISIN,
// (в) бывает ли вообще непустой рейтинг ВЫПУСКА в ISS.
import { iss, colIndex } from '../../iss-lib.mjs';

const b = await iss('/iss/engines/stock/markets.json', { 'iss.meta': 'off' });
if (b.json?.markets) {
  const c = colIndex(b.json.markets);
  console.log('рынки stock:', b.json.markets.data.map((r) => `${r[c.marketid]}=${r[c.marketname]}`).join(' | '));
}
for (const m of ['selt', 'gbi', 'ndm', 'bonds']) {
  const r = await iss(`/iss/engines/stock/markets/${m}/securities.json`, { 'iss.only': 'securities', 'iss.meta': 'off' });
  console.log(`stock/${m}: ${r.json?.securities ? r.json.securities.data.length + ' строк, cols=' + r.json.securities.columns.slice(0, 6).join(',') : 'нет ' + (r.error || r.status)}`);
}

// (б) описания 10 найденных выпусков
const found = [
  ['АСВ 1Р06', 'RU000A10G7Z9'], ['РСГ-Фин1Р4', 'RU000A10G700'], ['Бустер Б04', 'RU000A10G6B2'],
  ['ДрктЛиз2Р7', 'RU000A10G5G3'], ['Вернём1Р4', 'RU000A10G2Y3'], ['ЗО-001P-01', 'RU000A10G080'],
  ['ТатнхимP03', 'RU000A10G072'], ['ИНТРФУД-02', 'RU000A10G023'], ['АйДиКол1P9', 'RU000A10FZS6'],
  ['СЗА БО-08', 'RU000A10FZQ0'],
];
console.log('\n--- описания найденных выпусков (ISSUEDATE / SECNAME / EMITTER_ID / MATDATE) ---');
for (const [short, isin] of found) {
  const r = await iss(`/iss/securities/${isin}.json`, { 'iss.only': 'description', 'iss.meta': 'off' });
  const dm = {};
  for (const row of r.json?.description?.data || []) dm[row[0]] = row[2];
  console.log(`${short.padEnd(14)} ${isin} isd=${dm.ISSUEDATE} startmoex=${dm.STARTDATEMOEX} emittersec=${dm.EMITTER_ID} type=${dm.TYPE} sectype=${dm.SECTYPE} name=${dm.NAME} listlevel=${dm.LISTLEVEL} mat=${dm.MATDATE}`);
}

// (в) рейтинг выпуска: есть ли вообще непустые ответы (проверяем 12 разных ISIN)
console.log('\n--- рейтинг выпуска (cci_rating_securities) по выборке ---');
const sample = [
  [11477, 'RU000A10G7Z9'], [9303, 'RU000A10G478'], [1259, 'RU000A10F9D3'], [17321, 'RU000A100Q50'],
  [1, 'RU000A0JX0J2'], [4257, 'RU000A10F7J4'], [15254, 'RU000A10B9Y3'], [846, 'RU000A10B1S7'],
];
for (const [em, isin] of sample) {
  const r = await iss(`/iss/cci/rating/companies/ecbd_${em}/securities/isin_${isin}.json`);
  const blk = r.json?.cci_rating_securities;
  console.log(`${isin} em=${em} → status=${r.status} rows=${blk ? blk.data.length : '—'} ${blk?.data?.[0] ? JSON.stringify(blk.data[0][6]) : ''}`);
}
