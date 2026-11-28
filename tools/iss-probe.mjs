// CLI для одиночного запроса к ISS с разбором блоков/колонок.
// Примеры:
//   node tools/iss-probe.mjs /iss/securities/SU26238RMFS4.json
//   node tools/iss-probe.mjs /iss/engines/stock/markets/bonds/securities.json iss.only=securities --table --rows 10
//   node tools/iss-probe.mjs /iss/securities/X/bondization.json limit=100 --table --rows 0   (0 = все строки)
import { iss, describe } from './iss-lib.mjs';

const [, , pathArg, ...rest] = process.argv;
if (!pathArg) {
  console.log('usage: node tools/iss-probe.mjs <path> [key=value ...] [--rows N] [--table]');
  process.exit(1);
}
let rows = 2;
let table = false;
const params = {};
for (let i = 0; i < rest.length; i++) {
  if (rest[i] === '--rows') rows = Number(rest[++i]);
  else if (rest[i] === '--table') table = true;
  else if (rest[i].includes('=')) {
    const idx = rest[i].indexOf('=');
    params[rest[i].slice(0, idx)] = rest[i].slice(idx + 1);
  }
}

const w = s => [...String(s)].length;
const pad = (s, n) => { s = String(s); return s + ' '.repeat(Math.max(0, n - w(s))); };

function renderTable(json, maxRows) {
  for (const [name, b] of Object.entries(json)) {
    if (!b || !Array.isArray(b.columns)) continue;
    const data = maxRows === 0 ? b.data : b.data.slice(0, maxRows);
    if (!data.length) { console.log(`[${name}] 0 строк`); continue; }
    const widths = b.columns.map((c, i) => Math.max(w(c), ...data.map(r => w(r[i] ?? ''))));
    console.log(`\n[${name}] ${b.data.length} строк, показано ${data.length}`);
    console.log(b.columns.map((c, i) => pad(c, widths[i])).join(' | '));
    console.log(widths.map(n => '─'.repeat(n)).join('─┼─'));
    for (const r of data) console.log(r.map((v, i) => pad(v ?? '', widths[i])).join(' | '));
  }
}

const r = await iss(pathArg, params);
console.log('URL: ' + r.url);
console.log('STATUS: ' + r.status);
if (r.error) console.log('ERROR: ' + r.error + (r.body ? '\nBODY: ' + r.body : ''));
else if (table) renderTable(r.json, rows);
else console.log(describe(r.json, { rowsPerBlock: rows }));
