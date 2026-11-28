// Дерево самодокументации ISS вокруг индексного рынка + всё, что содержит yield.
import { iss } from '../../iss-lib.mjs';

const r = await iss('/iss/index.json');
const j = r.json;

// структура: обычно { engines: { data: [...] }, markets: {...} } — посмотрим ключи
console.log('top-level keys: ' + Object.keys(j).join(', '));
for (const [k, v] of Object.entries(j)) {
  if (v && v.columns) console.log(`[${k}] cols=${v.columns.join(',')} rows=${v.data.length}`);
}

// выведем узлы, связанные с index/yield
function walk(node, path) {
  if (Array.isArray(node)) {
    for (const item of node) {
      if (typeof item === 'string' && /yield|index/i.test(item)) console.log(path + ' -> ' + item);
      else if (item && typeof item === 'object') walk(item, path);
    }
    return;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (/yield|index/i.test(k)) console.log(path + '.' + k + (Array.isArray(v) ? ' [' + v.join(',') + ']' : ''));
      walk(v, path + '.' + k);
    }
  }
}
walk(j, 'root');
