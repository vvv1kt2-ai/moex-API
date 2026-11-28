// Сводка по CSV скринера bond-screener: node tools/csv-stats.mjs <файл.csv>
import { readFileSync } from 'node:fs';
const p = process.argv[2] || 'data/bonds-yield20-2026-09-09.csv';
const t = readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
const lines = t.split(/\r?\n/).filter(Boolean);
const head = lines[0].split(';');
function parse(l) {
  const o = []; let cur = '', q = false;
  for (const ch of l) {
    if (ch === '"') { q = !q; continue; }
    if (ch === ';' && !q) { o.push(cur); cur = ''; continue; }
    cur += ch;
  }
  o.push(cur); return o;
}
const rows = lines.slice(1).map((l) => { const a = parse(l); const r = {}; head.forEach((h, i) => (r[h] = a[i])); return r; });
const src = {}, bd = {}; let hi = 0;
for (const r of rows) {
  src[r.YIELD_SRC] = (src[r.YIELD_SRC] || 0) + 1;
  const b = r.BOARD.split('/')[0]; bd[b] = (bd[b] || 0) + 1;
  if (+r.YIELD > 100) hi++;
}
console.log(`файл: ${p}`);
console.log(`бумаг: ${rows.length},  с Y>100%: ${hi}`);
console.log('источники:', JSON.stringify(src));
console.log('доски:', JSON.stringify(bd));
const y = rows.map((r) => +r.YIELD).sort((a, b) => a - b);
console.log(`медиана Y: ${y[y.length >> 1]}  мин: ${y[0]}  макс: ${y[y.length - 1]}`);
