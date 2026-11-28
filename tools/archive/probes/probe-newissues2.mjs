// Разведка-2: чем набрать кандидатов «размещённых с даты» и насколько велик prefilter.
import { iss, colIndex } from '../../iss-lib.mjs';

const rowsOf = async (path, params) => {
  const out = [];
  let page = 0;
  for (;;) {
    const r = await iss(path, { ...params, limit: 100, start: page * 100 });
    const b = r.json?.history || r.json?.securities;
    if (!b) { console.log(`  ошибка ${r.error || r.status}`); break; }
    out.push(...b.data);
    const cur = r.json['history.cursor'] || r.json['securities.cursor'];
    const idx = cur ? colIndex(cur) : null;
    const total = idx ? cur.data[0][idx.TOTAL] : out.length;
    page++;
    if (out.length >= total) break;
    if (page > 60) break;
  }
  return out;
};

// 1. облигации, торговавшиеся 2026-08-31 (рынок bonds, все доски)
const old = await rowsOf('/iss/history/engines/stock/markets/bonds/securities.json', { date: '2026-08-31', 'iss.meta': 'off' });
console.log(`history bonds 2026-08-31: ${old.length} строк, уникальных SECID ${new Set(old.map((r) => r[3])).size}`);

// 2. текущий список рынка облигаций
const bonds = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.only': 'securities', 'iss.meta': 'off' });
const c = colIndex(bonds.json.securities);
const nowSecids = new Set(bonds.json.securities.data.map((r) => r[c.SECID]));
console.log(`список рынка bonds сейчас: ${nowSecids.size}`);
const oldSet = new Set(old.map((r) => r[3]));
const fresh = [...nowSecids].filter((s) => !oldSet.has(s));
console.log(`«нет в истории 31.08» (кандидаты): ${fresh.length}`);
console.log('  ' + fresh.slice(0, 40).join(', '));

// 3. размещения на досках NDM за период
for (const [mode, board] of [['stock', 'PSAU'], ['stock', 'PSOB'], ['stock', 'PTOB'], ['otc', 'OCBR']]) {
  const p = `/iss/history/engines/${mode}/markets/ndm/boards/${board}/securities.json`;
  const r = await iss(p, { from: '2026-09-01', till: '2026-10-05', 'iss.meta': 'off', limit: 5 });
  const b = r.json?.history;
  if (!b) { console.log(`ndm ${mode}/${board} history: нет (${r.error || r.status})`); continue; }
  const cur = r.json['history.cursor'] ? colIndex(r.json['history.cursor']).TOTAL : null;
  const total = cur != null ? r.json['history.cursor'].data[0][cur] : '?';
  console.log(`ndm ${mode}/${board} history 01.09–05.10: TOTAL=${total}; cols=${b.columns.join(',')}`);
  if (b.data[0]) console.log('   row0=' + JSON.stringify(b.data[0]));
}

// 4. сегодня по ISS
const s = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.only': 'securities', 'iss.meta': 'off' });
console.log('\nSYSTIME ISS: ' + (s.json?.securities?.metadata ? JSON.stringify(s.json.securities.metadata.SECID) : '?'));
