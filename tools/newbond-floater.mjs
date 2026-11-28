// newbond-floater.mjs — доходность размещаемого ФЛОАТЕРА сценариями по ставке-базе.
//
// Для бумаги с переменным купоном сетка «купон → YTM» неприменима: будущие купоны неизвестны.
// Вместо этого считаем сценарии «ставка-база держится на уровне X»: ставка купона = X + спред,
// затем обычная эффективная YTM (ACT/365) и спред к ОФЗ на равной дюрации. Это перевод ФОРМУЛЫ
// купона в привычные YTM/спред при допущении о неизменной базе, а не прогноз доходности.
//
// Использование:
//   node tools/newbond-floater.mjs --spec data/terms/<выпуск>.json [--ks-now 14] [--ks-from 11 --ks-to 17 --ks-step 1]
//                                [--spread 3.2] [--ofz-curve pd|pk|all] [--ofz-date ГГГГ-ММ-ДД]
//                                [--csv файл] [--json файл] [--quiet]
// Условия выпуска — файлом (как newbond-ytm.mjs): periods, amort, start, price, face,
// floaterSpread (спред к базе, п.п.), floaterBase (подпись базы).
//
// Текущую ставку-базу можно не задавать: для ключевой ставки берётся индекс KEYRATE Мосбиржи.
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  buildSchedule, scheduleFlows, parsePeriods, parseAmort,
  irr, irrSimple, duration, ofzCurve, spreadBp,
} from './bondmath.mjs';
import { iss, colIndex } from './iss-lib.mjs';

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const flag = (name) => argv.includes('--' + name);
const log = (...a) => console.log(...a);
const quiet = flag('quiet');

const specPath = arg('spec', null);
if (!specPath || !existsSync(specPath)) {
  console.error('нужен --spec data/terms/<выпуск>.json (условия выпуска с переменным купоном)');
  process.exit(1);
}
const spec = JSON.parse(readFileSync(specPath, 'utf8'));
const periods = parsePeriods(spec.periods);
const amort = parseAmort(spec.amort ?? '');
const face = parseFloat(spec.face ?? 1000);
const start = arg('start', spec.start);
const pricePct = parseFloat(arg('price', spec.price ?? 100));
const spread = parseFloat(arg('spread', spec.floaterSpread));
if (!start) { console.error('в условиях нет даты расчёта (start) — задайте --start'); process.exit(1); }
if (!Number.isFinite(spread)) { console.error('в условиях нет floaterSpread — задайте --spread'); process.exit(1); }

const CURVE_KIND = arg('ofz-curve', 'pd');
const OFZ_DATE = arg('ofz-date', null);
const price = (pricePct / 100) * face;

/** Текущая ключевая ставка (индекс KEYRATE Мосбиржи), % */
async function keyRateNow() {
  const r = await iss('/iss/engines/stock/markets/index/securities/KEYRATE.json', { 'iss.meta': 'off' });
  const b = r.json?.marketdata;
  if (!b?.data?.length) return null;
  const c = colIndex(b);
  return Number(b.data[0][c.CURRENTVALUE]);
}

const ksNow = arg('ks-now', null) != null ? parseFloat(arg('ks-now')) : await keyRateNow();
const ksFrom = parseFloat(arg('ks-from', String(Math.max(0, Math.round((ksNow ?? 14) - 3)))));
const ksTo = parseFloat(arg('ks-to', String((ksNow ?? 14) + 3)));
const ksStep = parseFloat(arg('ks-step', '1'));

const scenarios = [];
for (let ks = ksFrom; ks <= ksTo + 1e-9; ks += ksStep) scenarios.push(Number(ks.toFixed(4)));
if (ksNow != null && !scenarios.some((k) => Math.abs(k - ksNow) < 1e-9)) scenarios.push(ksNow);
scenarios.sort((a, b) => a - b);

const curve = await ofzCurve({ kind: CURVE_KIND, date: OFZ_DATE });
if (!curve.nodes.length) throw new Error('кривая ОФЗ пуста — проверьте --ofz-curve/--ofz-date');

const calc = (rate) => {
  const rows = buildSchedule({ start, periods, amort, face, rate });
  const flows = scheduleFlows(rows);
  const y = irr(flows, start, price) * 100;
  const ys = irrSimple(flows, start, price) * 100;
  const dur = duration(flows, start, y / 100, price);
  const base = spreadBp(y, curve.nodes, dur.macDays);
  return { rate, rows, y, ys, dur, ofzY: base.baseY, spreadBp: base.bp, bracket: base.bracket };
};

const totalDays = periods.reduce((a, b) => a + b, 0);
// rate в сценарии — это СТАВКА-БАЗА, а купон = база + спред (в calc передаётся именно купон)
const res = scenarios.map((ks) => ({ ks, ...calc(ks + spread) }));

if (!quiet) {
  const base = spec.floaterBase || 'ставка-база';
  log(`Выпуск: ${spec.name || specPath} — номинал ${face}, периодов ${periods.length} (${totalDays} дн. = ${(totalDays / 365).toFixed(2)} г.), амортизация ${spec.amort || 'в конце срока'}, расчёт ${start}, цена ${pricePct}%`);
  log(`Купон переменный: ${base} + ${spread.toFixed(2)} п.п. (пересчёт каждый период)`);
  log(`Кривая: ОФЗ-${CURVE_KIND.toUpperCase()}, на ${curve.moment}, точек ${curve.nodes.length}`);
  if (ksNow != null) log(`Текущая ключевая ставка (индекс KEYRATE): ${ksNow.toFixed(2)}%`);
  log('\nСценарии «ставка-база не меняется»:');
  log('  база, % │ купон, % │ YTM (эфф.), % │ простая, % │ Спред к ОФЗ, б.п. │ Дюрация, лет');
  log('──────────┼──────────┼───────────────┼────────────┼───────────────────┼─────────────');
  for (const r of res) {
    const mark = ksNow != null && Math.abs(r.ks - ksNow) < 1e-9 ? '  ← сейчас' : '';
    log(`${r.ks.toFixed(2).padStart(9)} │ ${r.rate.toFixed(2).padStart(8)} │ ${r.y.toFixed(2).padStart(13)} │ ${r.ys.toFixed(2).padStart(10)} │ ${String(Math.round(r.spreadBp)).padStart(17)} │ ${r.dur.mac.toFixed(2).padStart(11)}${mark}`);
  }
  const now = res.find((r) => ksNow != null && Math.abs(r.ks - ksNow) < 1e-9);
  if (now) {
    log(`\nПри текущей базе ${ksNow.toFixed(2)}%: купон ${now.rate.toFixed(2)}%, YTM ${now.y.toFixed(2)}%, спред ${Math.round(now.spreadBp)} б.п., дюрация ${now.dur.mac.toFixed(2)} г.`);
    log(`База, при которой ставка купона падает до уровня X (проверка «где ломается»):`);
    for (const x of [18, 17, 16, 15]) {
      const need = x - spread;
      log(`  купон ${x.toFixed(2)}% ⇔ база ${need.toFixed(2)}% (${need > ksNow ? '+' : ''}${(need - ksNow).toFixed(2)} п.п. к текущей)`);
    }
  }
  log(`\nВАЖНО: купон переменный, поэтому это НЕ прогноз доходности, а перевод формулы купона в YTM/спред`);
  log(`при допущении, что ${base} остаётся на выбранном уровне весь срок. Реальная доходность = средняя база за срок + ${spread.toFixed(2)} п.п.`);
  if (base === 'ставка-база' || /Ключевая/i.test(base)) log('Ключевая ставка сейчас снижается — при её падении купон и доходность уменьшатся пропорционально.');
}

if (arg('csv', null)) {
  const head = ['дата_расчёта', 'выпуск', 'база_название', 'база_пп', 'спред_пп', 'купон_пп', 'ytm_эфф_пп', 'ytm_простая_пп', 'офз_на_дюрации_пп', 'спред_к_офз_бп', 'дюрация_лет', 'дюрация_дней', 'срок_дней', 'цена_пп'];
  const rows = res.map((r) => [start, spec.name || '', spec.floaterBase || '', r.ks, spread, r.rate, r.y.toFixed(4), r.ys.toFixed(4), r.ofzY.toFixed(4), Math.round(r.spreadBp), r.dur.mac.toFixed(3), Math.round(r.dur.macDays), totalDays, pricePct]);
  mkdirSync(dirname(arg('csv')), { recursive: true });
  writeFileSync(arg('csv'), '\uFEFF' + [head.join(';'), ...rows.map((r) => r.join(';'))].join('\r\n') + '\r\n');
  log(`\nCSV: ${arg('csv')}`);
}
if (arg('json', null)) {
  mkdirSync(dirname(arg('json')), { recursive: true });
  writeFileSync(arg('json'), JSON.stringify({
    generated: new Date().toISOString(), issue: spec.name || specPath, spec: { periods: spec.periods, amort: spec.amort, start, price: pricePct, face, floaterBase: spec.floaterBase || null, floaterSpread: spread },
    curve: { kind: CURVE_KIND, moment: curve.moment, nodes: curve.nodes.length }, keyRateNow: ksNow,
    scenarios: res.map((r) => ({ basePct: r.ks, couponPct: r.rate, ytmPct: r.y, ytmSimplePct: r.ys, ofzPct: r.ofzY, spreadBp: r.spreadBp, durYears: r.dur.mac, durDays: r.dur.macDays })),
    note: 'Купон переменный: значения — сценарии при неизменной ставке-базе, а не прогноз доходности.',
  }, null, 2), 'utf8');
  log(`JSON: ${arg('json')}`);
}
