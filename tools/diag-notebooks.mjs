// Диагностика ноутбуков пользователя: проверка всех используемых ими эндпоинтов живьём.
import { iss } from './iss-lib.mjs';

async function probe(label, path, params) {
  try {
    const r = await iss(path, params || {});
    const blocks = r.json ? Object.keys(r.json) : [];
    const rows = r.json ? blocks.map(b => `${b}=${r.json[b].data ? r.json[b].data.length : '?'}`).join(' ') : '';
    console.log(`${label}\n  ${r.url.split('?')[0]}${params ? '?' + new URLSearchParams(params) : ''}\n  status=${r.status} ${r.error || ''} blocks: ${rows || r.body?.slice(0, 120) || ''}`);
    return r.json;
  } catch (e) {
    console.log(`${label}\n  ${path} -> FAILED: ${(e.cause && e.cause.message) || e.message}`);
    return null;
  }
}

console.log('\n########## 1) РПС.ipynb ##########');
// движок stock не имеет рынка ndm? (в ноутбуке load_trades('stock', ...))
const mk = await probe('[1a] рынки движка stock', '/iss/engines/stock/markets.json');
if (mk) console.log('   markets: ' + mk.markets.data.map(r => r[1]).join(', '));
await probe('[1b] stock/markets/ndm/boards (используется в ноутбуке)', '/iss/engines/stock/markets/ndm/boards.json');
await probe('[1c] otc/markets/ndm/boards', '/iss/engines/otc/markets/ndm/boards.json');
// trades по бумаге
const code = 'RU000A10FZQ0';
const d = await probe(`[1d] описание ${code}`, `/iss/securities/${code}.json`);
if (d && d.description) {
  const g = n => { const row = d.description.data.find(r => r[0] === n); return row ? row[2] : null; };
  console.log(`   NAME=${g('NAME')} | TYPENAME=${g('TYPENAME')} | MATDATE=${g('MATDATE')} | EMITTER_ID=${g('EMITTER_ID')}`);
}
await probe(`[1e] trades otc/ndm/${code}`, `/iss/engines/otc/markets/ndm/securities/${code}/trades.json`);
await probe(`[1f] trades stock/ndm/${code}`, `/iss/engines/stock/markets/ndm/securities/${code}/trades.json`);
await probe(`[1g] trades stock/bonds/${code}`, `/iss/engines/stock/markets/bonds/securities/${code}/trades.json`);

console.log('\n########## 2/3) индексы из ноутбуков (RUCBTR*) ##########');
const boards = await probe('[2a] все доски рынка index', '/iss/engines/stock/markets/index/boards.json');
for (const b of ['RUCBTR2A3A', 'RUCBTR2B3B', 'RUCBTRB2B', 'RUCBTRB2B3B', 'RUCBTRA2A', 'RGBITR']) {
  for (const board of ['sndx', 'rtsi', 'SNDX', 'RTSI']) {
    const r = await probe(`[2b] securities/${b} board=${board}`, `/iss/history/engines/stock/markets/index/boards/${board}/securities/${b}.json`, { from: '2026-08-25', till: '2026-09-08', 'iss.only': 'history', 'iss.meta': 'off' });
    if (r && r.history && r.history.data.length) {
      const c = r.history.columns, iD = c.indexOf('TRADEDATE'), iY = c.indexOf('YIELD'), iC = c.indexOf('CLOSE');
      const last = r.history.data[r.history.data.length - 1];
      console.log(`   ✅ ${b} @${board}: ${r.history.data.length} стр., последняя ${last[iD]} CLOSE=${last[iC]} YIELD=${last[iY]}`);
      break;
    }
  }
}

console.log('\n########## 4) доходности индекса по составу.ipynb ##########');
const sec = await probe('[4a] securities одного тикера, iss.only=securities (YIELDATPREVWAPRICE?)', `/iss/engines/stock/markets/bonds/securities/${code}.json`, { 'iss.only': 'securities' });
if (sec && sec.securities) {
  const c = sec.securities.columns;
  console.log('   cols с YIELD*: ' + c.filter(x => /yield/i.test(x)).join(', '));
  const row = sec.securities.data[0];
  for (const f of ['YIELDATPREVWAPRICE', 'YTM', 'YIELD', 'EFFECTIVEYIELD']) {
    const i = c.indexOf(f);
    console.log(`   ${f}: ${i === -1 ? 'НЕТ КОЛОНКИ' : row[i]}`);
  }
}
const my = await probe('[4b] тот же тикер, iss.only=marketdata_yields', `/iss/engines/stock/markets/bonds/securities/${code}.json`, { 'iss.only': 'marketdata_yields' });
if (my && my.marketdata_yields) {
  const b = my.marketdata_yields;
  console.log('   rows=' + b.data.length + ' EFFECTIVEYIELD=' + (b.data[0] ? b.data[0][b.columns.indexOf('EFFECTIVEYIELD')] : 'n/a'));
}
const an = await probe('[4c] analytics состава RUCBTRA2A', '/iss/statistics/engines/stock/markets/index/analytics/RUCBTRA2A.json', { limit: 100, 'iss.meta': 'off' });
if (an && an.analytics) console.log('   rows=' + an.analytics.data.length + ' cursor=' + JSON.stringify(an.analytics.cursor?.data[0] || null));

console.log('\n########## 5) зобла.ipynb (candles Селигдара) ##########');
for (const isin of ['RU000A1062M5', 'RU000A10EXW6']) {
  const r = await probe(`[5a] candles bonds/${isin} interval=24`, `/iss/engines/stock/markets/bonds/securities/${isin}/candles.json`, { interval: 24, from: '2026-08-01', till: '2026-09-08', 'iss.meta': 'off' });
  if (r && r.candles) console.log(`   ${isin}: rows=${r.candles.data.length}`);
  const s = await probe(`[5b] securities/${isin} (есть ли бумага)`, `/iss/securities/${isin}.json`, { 'iss.only': 'description', 'iss.meta': 'off' });
  if (s && s.description) {
    const n = s.description.data.find(x => x[0] === 'NAME');
    const q = s.description.data.find(x => x[0] === 'ISSQUALIFIEDINVESTORS');
    console.log(`   ${isin}: ${n ? n[2] : 'нет NAME'} | квал=${q ? q[2] : '?'}`);
  }
}
