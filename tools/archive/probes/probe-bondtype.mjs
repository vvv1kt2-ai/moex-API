// Проверка «вида облигации» (как в терминале QUIK): колонки BONDTYPE/BONDSUBTYPE
// в списке рынка bonds и в истории. Запуск: node tools/probe-bondtype.mjs
import { iss, colIndex, sleep } from '../../iss-lib.mjs';

function count(block, cols) {
  const m = colIndex(block);
  const out = {};
  for (const c of cols) out[c] = {};
  for (const r of block.data) {
    for (const c of cols) {
      const v = r[m[c]] ?? 'null';
      out[c][v] = (out[c][v] || 0) + 1;
    }
  }
  return out;
}

function show(title, dist) {
  console.log(`\n=== ${title} ===`);
  for (const [col, counts] of Object.entries(dist)) {
    console.log(`-- ${col} (${Object.keys(counts).length} значений) --`);
    const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    for (const [v, n] of sorted) console.log(`  ${n}\t${v}`);
  }
}

// 1) Текущий список всего рынка bonds
const list = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.meta': 'off' });
console.log('URL:', list.url, 'STATUS:', list.status);
const sec = list.json.securities;
console.log('Всего бумаг в списке:', sec.data.length);
show('Список stock/markets/bonds (текущий)', count(sec, ['BONDTYPE', 'BONDSUBTYPE', 'SECTYPE']));

await sleep(120);

// 2) История за прошлый торговый день: есть ли там BONDTYPE и какие значения
const hist = await iss('/iss/history/engines/stock/markets/bonds/boards/TQCB/securities.json', {
  'iss.meta': 'off', date: '2026-09-07', start: 0,
});
console.log('\nURL:', hist.url, 'STATUS:', hist.status);
const h = hist.json.history;
show('История TQCB, первая страница (строки 0-99)', count(h, ['BONDTYPE', 'BONDSUBTYPE']));

await sleep(120);

// 3) Примеры строк по каждому значению BONDTYPE из текущего списка
const m = colIndex(sec);
const examples = {};
for (const r of sec.data) {
  const bt = r[m.BONDTYPE] ?? 'null';
  if (!examples[bt]) examples[bt] = [];
  if (examples[bt].length < 5) {
    examples[bt].push(`${r[m.SECID]} (${r[m.SHORTNAME]}) [${r[m.BOARDID]}] subtype=${r[m.BONDSUBTYPE]}`);
  }
}
console.log('\n=== Примеры по BONDTYPE (до 5 шт.) ===');
for (const [bt, ex] of Object.entries(examples)) {
  console.log(`${bt}:`);
  for (const e of ex) console.log('   ' + e);
}
