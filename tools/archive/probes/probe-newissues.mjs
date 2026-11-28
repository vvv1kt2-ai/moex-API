// Разведка: где взять список выпусков, размещённых после даты (ISSUEDATE) одним-двумя запросами.
import { iss, colIndex } from '../../iss-lib.mjs';

const show = (t, r) => {
  if (!r.json) return console.log(`\n### ${t}: ОШИБКА ${r.error || r.status} ${r.url}`);
  console.log(`\n### ${t}  ${r.url}`);
  for (const [n, b] of Object.entries(r.json)) {
    if (!b?.columns) { console.log(`  [${n}] не блок`); continue; }
    console.log(`  [${n}] rows=${b.data.length} cols=${b.columns.join(',')}`);
    if (n === 'securities' || n === 'description') console.log('   row0=' + JSON.stringify(b.data[0]));
  }
};

// 1. глобальный поисковый список бумаг — есть ли ISSUEDATE?
await show('/iss/securities.json (все бумаги)', await iss('/iss/securities.json', { 'iss.only': 'securities', 'iss.meta': 'off' }));

// 2. список рынка облигаций по доскам
const bonds = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.only': 'securities', 'iss.meta': 'off' });
if (bonds.json?.securities) {
  const b = bonds.json.securities, c = colIndex(b);
  const byBoard = {};
  for (const r of b.data) byBoard[r[c.BOARDID]] = (byBoard[r[c.BOARDID]] || 0) + 1;
  const byMarket = {};
  for (const r of b.data) byMarket[r[c.MARKETCODE]] = (byMarket[r[c.MARKETCODE]] || 0) + 1;
  console.log('\n### рынок bonds: доски', JSON.stringify(byBoard));
  console.log('### рынок bonds: MARKETCODE', JSON.stringify(byMarket));
}

// 3. доски размещения (NDM)
for (const [mode, board] of [['stock', 'PSAU'], ['stock', 'PSOB'], ['stock', 'PTOB'], ['stock', 'PSOB'], ['otc', 'OCBR']]) {
  const r = await iss(`/iss/engines/${mode}/markets/ndm/boards/${board}/securities.json`, { 'iss.only': 'securities', 'iss.meta': 'off' });
  if (!r.json?.securities) { console.log(`\n### ndm ${mode}/${board}: нет (${r.error || r.status})`); continue; }
  const b = r.json.securities, c = colIndex(b);
  console.log(`\n### ndm ${mode}/${board}: rows=${b.data.length} cols=${b.columns.join(',')}`);
  const withIssue = b.data.filter((x) => x[c.ISSUEDATE]).slice(0, 12);
  console.log('   примеры с ISSUEDATE: ' + JSON.stringify(withIssue.map((x) => [x[c.SECID], x[c.SHORTNAME], x[c.ISSUEDATE]])));
}

// 4. history рынка облигаций за дату — можно ли вычесть «новые» SECID
const h = await iss('/iss/history/engines/stock/markets/bonds/securities.json', { date: '2026-09-01', 'iss.meta': 'off', limit: 3 });
if (h.json) {
  for (const [n, b] of Object.entries(h.json)) {
    if (!b?.columns) continue;
    console.log(`\n### history bonds 2026-09-01 [${n}] rows(стр.1)=${b.data.length} cols=${b.columns.join(',')}`);
    console.log('   row0=' + JSON.stringify(b.data[0]));
  }
} else console.log('\n### history bonds: ошибка ' + (h.error || h.status));

// 5. есть ли у ISS «первичный рынок» / календарь размещений
for (const p of ['/iss/primary/securities.json', '/iss/engines/stock/markets/bonds/boards/PSAU/securities.json?iss.only=securities&iss.meta=off']) {
  const r = await iss(p.split('?')[0], Object.fromEntries(new URLSearchParams(p.split('?')[1] || '')));
  console.log(`\n### ${p} → status=${r.status} ${r.error || ''} ${r.json ? Object.keys(r.json).join(',') : ''}`);
}
