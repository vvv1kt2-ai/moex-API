// Проверка: есть ли «ноты» по имени, которых НЕ видно по BONDTYPE=Структурная облигация
// (BONDTYPE — публичный прокси кодов СФП 4/8, т.к. сам справочник СФП в ISS под подпиской).
import { iss } from '../../iss-lib.mjs';

const r = await iss('/iss/engines/stock/markets/bonds/securities.json', { 'iss.only': 'securities', 'iss.meta': 'off' });
const b = r.json.securities;
const ci = {}; b.columns.forEach((c, i) => (ci[c] = i));
const seen = new Set();
let n = 0, missed = 0;
for (const row of b.data) {
  const nm = (String(row[ci.SHORTNAME]) + ' ' + String(row[ci.SECNAME] || ''));
  if (/[«"'\s(]Нот[аыые][\s»"')]|^Нот/i.test(nm) || /note/i.test(nm)) {
    const sid = row[ci.SECID];
    if (seen.has(sid)) continue;
    seen.add(sid); n++;
    const bt = String(row[ci.BONDTYPE]);
    if (!/структурн/i.test(bt)) {
      missed++;
      console.log('МИМО BONDTYPE:', sid, '|', row[ci.SHORTNAME], '| bt=', bt, '| st=', row[ci.SECTYPE], '|', row[ci.BOARDID]);
    }
  }
}
console.log(`всего «нот» по имени: ${n}, из них не структурных по BONDTYPE: ${missed}`);
