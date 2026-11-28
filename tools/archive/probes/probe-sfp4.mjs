// Ищем поле кода СФП в ISS: перебираем блоки ответа по бумаге и ищем колонку/значение из справочника
// (4,8 = структурные; -100 = без ограничений). Проверяем несколько известных бумаг.
import { iss } from '../../iss-lib.mjs';

const tests = {
  SIB_note8: 'RU000A10CXK5',
  VTB_note: 'RU000A0NX2N4',
  plain_corp: 'RU000A10FZQ0',
  OFZ: 'SU26238RMFS4',
};

// 1) полный ответ рынка по одной бумаге — все блоки/колонки
for (const [lbl, sid] of Object.entries(tests)) {
  const r = await iss('/iss/engines/stock/markets/bonds/securities/' + sid + '.json', { 'iss.meta': 'off' });
  console.log('\n===', lbl, sid, 'blocks:', Object.keys(r.json || {}).join(','));
  for (const [bn, b] of Object.entries(r.json || {})) {
    if (!Array.isArray(b?.columns)) continue;
    const sfcols = b.columns.filter((c) => /SF|SFP|COMPLEX|STRUCT|QUAL|TEST|LIMIT/i.test(c));
    if (sfcols.length) {
      const idx = sfcols.map((c) => [c, b.columns.indexOf(c)]);
      const row = b.data[0];
      console.log(`  [${bn}] col(${b.columns.length}) СФП-like:`, idx.map(([c]) => c).join(','), '=>', idx.map(([c, i]) => c + '=' + row?.[i]).join(' '));
    }
  }
}
