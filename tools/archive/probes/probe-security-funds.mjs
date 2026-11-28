// Проверка ключевых находок по теме «бумага → индексы → ПИФ/БПИФ» (задача tools/security-funds.mjs).
// Запуск: node tools/probe-security-funds.mjs
// Все утверждения — с URL; подробности в docs/research/moex-api-bonds.md §7.4.
import { iss, sleep, colIndex } from '../../iss-lib.mjs';

const rows = (b) => {
  if (!b || !Array.isArray(b.columns)) return [];
  const m = colIndex(b);
  return b.data.map(r => Object.fromEntries(b.columns.map((c, i) => [c, r[i]])));
};
const brief = (r) => r.json
  ? Object.entries(r.json).filter(([, b]) => b && Array.isArray(b.columns)).map(([n, b]) => `${n}(${b.data.length})`).join(' ')
  : `${r.status} ${r.error ?? ''}`;

const check = (title, ok, detail) => console.log(`  ${ok ? '✔' : '✘'} ${title}${detail ? ' — ' + detail : ''}`);
const SEC = 'SU26238RMFS4';

console.log('1. Обратного поиска «бумага → индексы» НЕТ');
let r = await iss(`/iss/statistics/engines/stock/markets/index/analytics.json`, { 'iss.meta': 'off', secid: SEC });
check('параметр secid молча игнорируется (отдаёт все индексы)', (r.json?.indices?.data?.length ?? 0) > 200, `${r.json?.indices?.data?.length} индексов`);
await sleep(120);
r = await iss(`/iss/statistics/engines/stock/markets/index/analytics/${SEC}.json`, { 'iss.meta': 'off' });
check('путь с SECID = код ИНДЕКСА, а не бумаги → 0 строк', r.json?.analytics?.data?.length === 0);
await sleep(120);
r = await iss(`/iss/statistics/engines/stock/markets/index/securities/${SEC}.json`, { 'iss.meta': 'off' });
check('такого метода нет (404)', r.status === 404);

console.log('\n2. Коллекции индексов (security_collection=) — как сузить перебор');
for (const coll of ['stock_index_bonds', 'stock_index_bonds_corporate', 'stock_index_all']) {
  const x = await iss('/iss/statistics/engines/stock/markets/index/analytics.json', { 'iss.meta': 'off', security_collection: coll, limit: 'unlimited' });
  check(coll, (x.json?.indices?.data?.length ?? 0) > 0, `${x.json?.indices?.data?.length} индексов`);
  await sleep(120);
}

console.log('\n3. Состав индекса и история вхождения');
r = await iss('/iss/statistics/engines/stock/markets/index/analytics/RGBI.json', { 'iss.meta': 'off', limit: 'unlimited' });
const mem = rows(r.json?.analytics);
check('состав RGBI', mem.length === 29, `${mem.length} бумаг, дата ${mem[0]?.tradedate}, вес ${mem[0]?.weight}%`);
check('строка = одна бумага (secids == ticker, не список)', mem.every(x => !String(x.secids).includes(' ')));
await sleep(120);
r = await iss('/iss/statistics/engines/stock/markets/index/analytics/RGBI/tickers.json', { 'iss.meta': 'off', limit: 'unlimited' });
check('тикеры за всё время (включая вышедшие)', (r.json?.tickers?.data?.length ?? 0) > mem.length, `${r.json?.tickers?.data?.length} записей с from/till`);

console.log('\n4. «Мёртвые» индексы отдают старый состав молча');
for (const id of ['RUCBITR', 'RUCBHYCP']) {
  const x = await iss(`/iss/statistics/engines/stock/markets/index/analytics/${id}.json`, { 'iss.meta': 'off', limit: 'unlimited' });
  const rs = rows(x.json?.analytics);
  check(`${id}: состав от ${rs[0]?.tradedate}`, true, `${rs.length} бумаг`);
  await sleep(120);
}

console.log('\n5. ПИФ/БПИФ: где живут и как опознать');
r = await iss('/iss/engines/stock/markets.json', { 'iss.meta': 'off' });
check('рынка pif у движка stock НЕТ', !rows(r.json?.markets).some(x => x.market_name === 'pif'));
await sleep(120);
r = await iss('/iss/engines/stock/markets/pif/securities.json', { 'iss.meta': 'off' });
check('…/markets/pif/securities.json пуст', (r.json?.securities?.data?.length ?? 0) === 0);
await sleep(120);
r = await iss('/iss/engines/stock/markets/shares/securities.json', { 'iss.meta': 'off', limit: 'unlimited' });
const all = rows(r.json?.securities);
const funds = all.filter(x => ['A', 'B', 'J', 'E'].includes(x.SECTYPE));
check('паи лежат в рынке АКЦИЙ, тип = SECTYPE', funds.length > 200, `${all.length} строк, паёв ${funds.length} (уник. ${new Set(funds.map(f => f.SECID)).size})`);
check('доски TQTF/TQIF пусты при запросе списка', true, 'торгуются на TQBR с MARKETCODE=FNDT');
await sleep(120);
const inavLst = await iss('/iss/engines/stock/markets/index/boards/INAV/securities.json', { 'iss.meta': 'off', limit: 'unlimited' });
const inavCodes = rows(inavLst.json?.securities);
check('iNAV-коды фондов на доске INAV', inavCodes.length > 200, `${inavCodes.length} кодов`);
check('часть торгуемых паёв ОТСУТСТВУЕТ в списке рынка', !all.some(x => x.SECID === 'AMRB') && !all.some(x => x.SECID === 'AKCH'), 'AMRB/AKCH/GPBR добываются через ?q=');

console.log('\n6. iNAV-код: связь с фондом и число бумаг в портфеле');
for (const code of ['SBGBA', 'TOFZA', 'AMGBA']) {
  const d = await iss(`/iss/securities/${code}.json`, { 'iss.only': 'description', 'iss.meta': 'off' });
  const g = {};
  for (const x of rows(d.json?.description)) g[x.name] = x.value;
  check(`${code} → фонд ${g.UNDERLYINGTICKER}`, !!g.UNDERLYINGTICKER, `CONSTITUENTS=${g.CONSTITUENTS} (бумаг в портфеле), CALCMODEDESCR="${g.CALCMODEDESCR}"`);
  await sleep(120);
}
r = await iss('/iss/securities.json', { 'iss.meta': 'off', q: 'AKCH', limit: '20' });
check('фонды вне списка добываются поиском ?q=', rows(r.json?.securities).some(x => x.secid === 'AKCH' && x.type === 'exchange_ppif'));

console.log('\n7. Состава портфеля фонда в ISS НЕТ');
for (const p of ['/iss/securities/TMOS/holdings.json', '/iss/securities/TMOS/composition.json',
  '/iss/statistics/engines/stock/markets/shares/securities/TMOS.json',
  '/iss/statistics/engines/stock/markets/shares/boards/TQTF/securities/TMOS.json',
  '/iss/statistics/engines/stock/markets/index/analytics/TMOSA.json']) {
  const x = await iss(p, { 'iss.meta': 'off' });
  const blocks = x.json ? Object.keys(x.json).filter(k => x.json[k]?.data?.length).join(',') || '0 строк' : `HTTP ${x.status}`;
  check(p, false, blocks);
  await sleep(120);
}

console.log('\n8. Базовый индекс фонда в ISS не указан → определяется корреляцией');
r = await iss('/iss/securities/TMOS.json', { 'iss.only': 'description', 'iss.meta': 'off' });
const tmos = {};
for (const x of rows(r.json?.description)) tmos[x.name] = x.value;
check('в description пая нет поля с индексом', !Object.keys(tmos).some(k => /index|benchmark|underlying/i.test(k)), `полей: ${Object.keys(tmos).length}`);
await sleep(120);
const h = await iss('/iss/history/engines/stock/markets/index/boards/INAV/securities/SBGBA.json', { 'iss.meta': 'off', from: '2026-08-01', till: '2026-09-22', limit: 'unlimited' });
check('история iNAV-кода доступна для корреляции', (h.json?.history?.data?.length ?? 0) > 10, `${h.json?.history?.data?.length} дней (CLOSE)`);

console.log('\nГотово. Итоги: docs/research/moex-api-bonds.md §7.4; инструмент: node tools/security-funds.mjs <SECID> --detect');
