// Доходность к погашению размещаемой облигации и спред к ОФЗ на сопоставимой дюрации.
//
// Периодическая задача: перед размещением (бук-билдинг) дана структура выпуска —
// длины купонных периодов, график амортизации, срок, ориентир купона. Нужна таблица
// «купон → YTM → спред к ОФЗ» по сетке купонов с шагом вниз, чтобы видеть, где бумага
// встаёт относительно гособлигаций.
//
// Запуск (сетка купонов для размещаемого выпуска):
//   node tools/newbond-ytm.mjs --periods 30x35,45 --amort 13:30,25:30,36:40 \
//        --start 2026-09-24 --coupon-from 15.35 --coupon-step 0.25 --coupon-count 13
//   (то же через файл условий: --spec data/terms/hmao-34003.json)
//
// Запуск (уже размещённый выпуск — факт из ISS, сверка с расчётом биржи):
//   node tools/newbond-ytm.mjs --secid RU000A10XXXX
//
// Самопроверка методики (сравнение своих YTM/дюрации с EFFECTIVEYIELD/DURATION биржи):
//   node tools/newbond-ytm.mjs --verify SU26238RMFS4 RU000A0JR4U9
//
// Ключи:
//   --face 1000            номинал (по умолчанию 1000)
//   --periods 30x35,45     длины купонных периодов в днях: «дней x количество» через запятую
//   --amort 13:30,25:30,36:40   амортизация: «номер купонного периода : % ОТ ПЕРВОНАЧАЛЬНОГО НОМИНАЛА»
//   --start 2026-09-24     дата начала (размещение/расчёт), по умолчанию — сегодня (МСК)
//   --price 100            цена размещения, % от номинала (по умолчанию 100 = по номиналу)
//   --coupon-from 15.35 --coupon-step 0.25 --coupon-count 13   сетка ставок купона, % годовых
//   --ofz-curve pd|pk|all  база спреда: только ОФЗ-ПД (по умолчанию), ПК, либо обе
//   --ofz-date 2026-09-22  кривая ОФЗ на дату (history_yields), по умолчанию — последняя доступная
//   --ofz-nodes            показать точки кривой ОФЗ, по которым считался спред
//   --with-simple          добавить справочную таблицу простой доходности (простое дисконтирование)
//   --peers                спреды к ОФЗ у сопоставимых торгуемых выпусков (по умолчанию субъекты РФ, SECTYPE=4)
//   --peer-dur 493:821     диапазон дюрации для сопоставимых, --peer-month — только 30-дневные купоны
//   --csv data/x.csv       выгрузка таблицы, --json data/x.json — машинный результат
//   --secid SECID          режим «факт из ISS»: график берётся из bondization выпуска
//   --verify SECID...      самопроверка методики на выпусках ISS
//
// Общая математика и кривая ОФЗ — в tools/bondmath.mjs. Методика сверена с биржей
// (docs/research/moex-api-bonds.md §7.6, §9.79, §9.83): YTM — эффективная годовая ACT/365,
// дюрация — Маколея в днях. Поток считается ОТ ДАТЫ РАСЧЁТОВ (T+1, следующий рабочий день):
// НКД в ISS отдан на неё, а не на дату сделки — на дате сделки расхождение доходит до 11 б.п.,
// на дате расчётов совпадает с EFFECTIVEYIELD/DURATION до 0,0 б.п. и 1 дня.

import { iss, colIndex } from './iss-lib.mjs';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import {
  todayMsk, daysBetween, parsePeriods, parseAmort, buildSchedule, scheduleFlows,
  irr, irrSimple, duration, ofzCurve, interp, noteExtrapolated, flowsFromDate, accruedAt, issSchedule,
} from './bondmath.mjs';
import { nextBusinessDay } from './ru-cal.mjs';

// ---------- аргументы ----------
const argv = process.argv.slice(2);
function arg(name, def) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
}
function flag(name) { return argv.includes('--' + name); }
function argList(name) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--' + name) for (let j = i + 1; j < argv.length && !argv[j].startsWith('--'); j++) out.push(argv[j]);
  }
  return out;
}
const log = (...a) => console.log(...a);

// ---------- таблица ----------
const COLS_EFF = [
  { h: 'Купон, % год.', get: (r) => r.coupon.toFixed(2) },
  { h: 'YTM (эфф.), %', get: (r) => r.ytm.toFixed(2) },
  { h: 'Спред к ОФЗ, б.п.', get: (r) => Math.round(r.spreadBp) },
  { h: 'Дюрация, лет', get: (r) => (r.durDays / 365).toFixed(2) },
];
const COLS_SIMPLE = [
  { h: 'Купон, % год.', get: (r) => r.coupon.toFixed(2) },
  { h: 'YTM (простая), %', get: (r) => r.ytmSimple.toFixed(2) },
  { h: 'Спред к ОФЗ, б.п.', get: (r) => Math.round(r.spreadSimpleBp) },
];

function renderTable(rows, { title, base, cols = COLS_EFF }) {
  const head = cols.map((c) => c.h);
  const body = rows.map((r) => cols.map((c) => String(c.get(r))));
  const w = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const line = (cells) => cells.map((v, i) => v.padEnd(w[i])).join(' │ ');
  if (title) log(title);
  log(line(head));
  log(w.map((n) => '─'.repeat(n)).join('─┼─'));
  for (const b of body) log(line(b));
  if (base) log(base);
}

function csvOut(rows, path) {
  const num = (v, n) => (Number.isFinite(v) ? v.toFixed(n) : '');
  const head = ['купон_pct', 'ytm_эфф_pct', 'спред_к_офз_бп', 'ytm_простая_pct', 'спред_простая_бп', 'дюрация_лет', 'дюрация_дней', 'офз_база_pct', 'цена_pct', 'дата_расчёта', 'офз_за_концом_кривой'];
  const body = rows.map((r) => [num(r.coupon, 4), num(r.ytm, 4), num(r.spreadBp, 1), num(r.ytmSimple, 4), num(r.spreadSimpleBp, 1), num(r.durDays / 365, 4), num(r.durDays, 0), num(r.ofzY, 4), r.price, r.start, r.extrapolated || ''].join(';'));
  mkdirSync('data', { recursive: true });
  writeFileSync(path, '\uFEFF' + [head.join(';'), ...body].join('\r\n') + '\r\n');
  return path;
}

// ---------- режим «сверка методики» ----------
async function verify(secids) {
  log('Сверка методики с расчётом биржи (EFFECTIVEYIELD / DURATION из ISS):\n');
  for (const secid of secids) {
    const b = await issSchedule(secid);
    const d = await iss('/iss/engines/stock/markets/bonds/securities/' + secid + '.json', { 'iss.only': 'securities,marketdata,marketdata_yields' });
    const ms = colIndex(d.json.securities), srow = d.json.securities.data[0];
    const my = d.json.marketdata_yields, mmy = colIndex(my), yrow = my.data[0];
    if (!srow || !yrow) { log(`${secid}: в ISS нет котировок/доходности — пропуск`); continue; }
    // §9.63: без сделок EFFECTIVEYIELD посчитана по несвежей цене — сверять нечего.
    const md = d.json.marketdata, mmd = md ? colIndex(md) : null;
    const mrow = md?.data?.[0];
    const trades = mrow && mmd ? Number(mrow[mmd.NUMTRADES] || 0) : null;
    if (trades === 0) { log(`${secid.padEnd(14)} ${String(srow[ms.SHORTNAME] || '').padEnd(16)} сделок нет (NUMTRADES=0) — сверка с биржей невозможна, §9.63`); continue; }
    const tradeDate = String(yrow[mmy.TRADEMOMENT] || yrow[mmy.ZCYCMOMENT]).slice(0, 10);
    // НКД в ISS отдан на дату РАСЧЁТОВ (T+1), а не сделки: поток считаем от неё, иначе −11 б.п. на дне сделки
    const d0 = nextBusinessDay(tradeDate);
    const accr = srow[ms.ACCRUEDINT];
    const aciCalc = accruedAt(b.bondization.coupons, d0);
    const price = (yrow[mmy.PRICE] * srow[ms.FACEVALUE]) / 100 + accr; // цена в % от номинала → валюта
    // §9.79: у ex-coupon бумаги ближайший купон в поток не входит — иначе +106 б.п. к бирже
    const { flows, dropped } = flowsFromDate(b.flows, d0, { accrued: accr });
    const ytm = irr(flows, d0, price);
    const { macDays } = duration(flows, d0, ytm, price);
    const note = dropped ? `   [ex-coupon: купон ${dropped.date} исключён, §9.79]` : '';
    const aciNote = aciCalc == null ? '' : Math.abs(aciCalc - Number(accr)) > 0.5 ? ` ⚠ НКД по графику ${aciCalc.toFixed(2)} — поток и цена не согласованы` : ' ✓';
    log(`${secid.padEnd(14)} ${String(srow[ms.SHORTNAME] || '').padEnd(16)} YTM: биржа ${yrow[mmy.EFFECTIVEYIELD].toFixed(4)} / мой ${(ytm * 100).toFixed(4)} (Δ ${((ytm * 100 - yrow[mmy.EFFECTIVEYIELD]) * 100).toFixed(1)} б.п.)   дюрация: биржа ${yrow[mmy.DURATION]} / мой ${Math.round(macDays)} (Δ ${Math.round(macDays - yrow[mmy.DURATION])} дн.)   сделка ${tradeDate} → расчёт ${d0}, НКД ${accr}${aciNote}${note}`);
  }
}

// ---------- режим «сопоставимые выпуски» ----------
/** Спреды к ОФЗ у торгуемых выпусков сопоставимого класса (по EFFECTIVEYIELD биржи) */
async function peers({ durLo, durHi, sectypes, onlyMonth }, nodes) {
  const l = await iss('/iss/engines/stock/markets/bonds/boards/TQCB/securities.json', { 'iss.only': 'securities,marketdata_yields' });
  const s = l.json.securities, ms = colIndex(s);
  const y = l.json.marketdata_yields, my = colIndex(y);
  const yMap = new Map(y.data.map((r) => [r[my.SECID], r]));
  const rows = [];
  for (const r of s.data) {
    if (!sectypes.includes(r[ms.SECTYPE]) || r[ms.FACEUNIT] !== 'SUR') continue;
    const yy = yMap.get(r[ms.SECID]);
    if (!yy) continue;
    const dur = yy[my.DURATION], eff = yy[my.EFFECTIVEYIELD];
    if (!(dur >= durLo && dur <= durHi) || !(eff > 2) || !(eff < 40)) continue;
    if (onlyMonth && r[ms.COUPONPERIOD] !== 30) continue;
    const base = noteExtrapolated(interp(nodes, dur), 'сопоставимые выпуски');
    if (!Number.isFinite(base.y)) continue;
    rows.push({ secid: r[ms.SECID], name: r[ms.SHORTNAME], dur, eff, base: base.y, spread: (eff - base.y) * 100, mat: r[ms.MATDATE], pct: r[ms.COUPONPERCENT], period: r[ms.COUPONPERIOD] });
  }
  rows.sort((a, b) => a.spread - b.spread);
  return rows;
}

function renderPeers(rows, { durLo, durHi, base }) {
  if (!rows.length) { log(`Сопоставимых выпусков с дюрацией ${durLo}–${durHi} дн. не нашлось.`); return; }
  const cols = [
    { h: 'Купон, %', get: (r) => (r.pct == null ? '—' : r.pct.toFixed(2)) },
    { h: 'Период, дн.', get: (r) => r.period },
    { h: 'YTM, %', get: (r) => r.eff.toFixed(2) },
    { h: 'Дюрация, дн.', get: (r) => r.dur },
    { h: 'Спред к ОФЗ, б.п.', get: (r) => Math.round(r.spread) },
    { h: 'Выпуск', get: (r) => r.secid },
    { h: 'Эмитент/серия', get: (r) => r.name },
    { h: 'Погашение', get: (r) => r.mat },
  ];
  log(`\nСопоставимые выпуски: дюрация ${durLo}–${durHi} дн. (${rows.length} шт., спред к ОФЗ-ПД на своей дюрации; база на середине диапазона ${base.toFixed(2)}%)`);
  renderTable(rows, { title: null, base: null, cols });
  const sp = rows.map((r) => r.spread).sort((a, b) => a - b);
  const med = sp.length % 2 ? sp[(sp.length - 1) / 2] : (sp[sp.length / 2 - 1] + sp[sp.length / 2]) / 2;
  log(`  медиана ${Math.round(med)} б.п., квартили ${Math.round(sp[Math.floor(sp.length * 0.25)])} / ${Math.round(sp[Math.floor(sp.length * 0.75)])} б.п., диапазон ${Math.round(sp[0])}…${Math.round(sp[sp.length - 1])} б.п.`);
}

// ---------- главный поток ----------
async function main() {
  if (flag('help') || argv.length === 0) { log(readFileSync(new URL(import.meta.url)).toString().split('\n').slice(0, 34).join('\n')); return; }

  const CURVE = arg('ofz-curve', 'pd');
  const OFZ_DATE = arg('ofz-date', null);
  const { nodes, moment } = await ofzCurve({ kind: CURVE, date: OFZ_DATE });
  const curveLabel = `${CURVE === 'pd' ? 'ОФЗ-ПД' : CURVE === 'pk' ? 'ОФЗ-ПК' : 'ОФЗ-ПД+ПК'} (рублёвые), кривая на ${moment}, точек ${nodes.length}`;
  if (flag('ofz-nodes')) {
    log(`Точки кривой ${curveLabel}:`);
    for (const n of nodes) log(`  ${String(n.dur).padStart(5)} дн.  ${n.y.toFixed(4)}%  ${n.secid}`);
    log('');
  }

  if (flag('verify')) { await verify(argList('verify')); return; }

  // --- режим «сопоставимые выпуски» ---
  if (flag('peers')) {
    const spec0 = arg('spec', null) && existsSync(arg('spec')) ? JSON.parse(readFileSync(arg('spec'), 'utf8')) : {};
    const periods0 = parsePeriods(arg('periods', spec0.periods ?? '30x35,45'));
    const amort0 = parseAmort(arg('amort', spec0.amort ?? ''));
    const face0 = parseFloat(arg('face', spec0.face ?? 1000));
    const start0 = arg('start', spec0.start ?? todayMsk());
    const rate0 = parseFloat(arg('coupon-from', spec0.couponFrom ?? '15.35'));
    const flows0 = scheduleFlows(buildSchedule({ start: start0, periods: periods0, amort: amort0, face: face0, rate: rate0 }));
    const y0 = irr(flows0, start0, face0);
    const dur0 = duration(flows0, start0, y0, face0).macDays;
    const dr = arg('peer-dur', null);
    const [durLo, durHi] = dr ? dr.split(':').map(Number) : [Math.round(dur0 * 0.75), Math.round(dur0 * 1.25)];
    const rowsP = await peers({ durLo, durHi, sectypes: arg('peer-sectype', '4').split(',').map((s) => s.trim()), onlyMonth: flag('peer-month') }, nodes);
    renderPeers(rowsP, { durLo, durHi, base: interp(nodes, (durLo + durHi) / 2).y });
    log(`  (наш выпуск: дюрация ${Math.round(dur0)} дн., ориентир купона ${rate0.toFixed(2)}% при цене 100)`);
    return;
  }

  // --- режим «факт из ISS» ---
  const SECID = arg('secid', null);
  if (SECID) {
    const b = await issSchedule(SECID);
    if (!b.flows.length) throw new Error(`${SECID}: в ISS нет ни одного купона (проверьте код выпуска — несуществующий SECID тоже отдаёт HTTP 200 с пустыми блоками, §9.3)`);
    const d = await iss('/iss/engines/stock/markets/bonds/securities/' + SECID + '.json', { 'iss.only': 'securities,marketdata,marketdata_yields' });
    const ms = colIndex(d.json.securities), srow = d.json.securities.data[0];
    const my = d.json.marketdata_yields, mmy = colIndex(my), yrow = my.data[0];
    const md = d.json.marketdata, mmd = md ? colIndex(md) : null, mrow = md?.data?.[0];
    const trades = mrow && mmd ? Number(mrow[mmd.NUMTRADES] || 0) : null;
    let name = SECID, matdate = '', btype = '';
    const desc = await iss('/iss/securities/' + SECID + '.json');
    for (const r of desc.json.description.data) {
      if (r[0] === 'NAME') name = r[2];
      if (r[0] === 'MATDATE') matdate = r[2];
      if (r[0] === 'BOND_TYPE') btype = r[2];
    }
    const tradeDate = String(yrow?.[mmy.TRADEMOMENT] || yrow?.[mmy.ZCYCMOMENT] || todayMsk()).slice(0, 10);
    // НКД в ISS отдан на дату РАСЧЁТОВ (T+1): по умолчанию считаем от неё (--start переопределяет)
    const d0 = arg('start', nextBusinessDay(tradeDate));
    const face = srow?.[ms.FACEVALUE] ?? 1000;
    const clean = yrow ? yrow[mmy.PRICE] : parseFloat(arg('price', '100'));
    const accr = srow?.[ms.ACCRUEDINT] ?? 0;
    const price = (clean * face) / 100 + accr;
    // §9.79: у ex-coupon бумаги ближайший купон из потока исключается — иначе доходность завышается
    const { flows, dropped } = flowsFromDate(b.flows, d0, { accrued: accr });
    const ytm = irr(flows, d0, price);
    if (!Number.isFinite(ytm)) throw new Error(`${SECID}: доходность не сошлась (у флоатеров будущие купоны приходят с value=null, §9.26)`);
    const dur = duration(flows, d0, ytm, price);
    const base = noteExtrapolated(interp(nodes, dur.macDays), `выпуск ${SECID}`);
    const spread = (ytm * 100 - base.y) * 100;
    log(`Выпуск ${SECID} — ${name}`);
    log(`  погашение ${matdate}, дата расчёта ${d0}${d0 !== tradeDate ? ` (${trades > 0 ? 'сделка' : 'расчёт биржи на'} ${tradeDate} + T+1: НКД биржи отдан на расчёт)` : ''}, цена ${clean}% + НКД ${accr} = ${price.toFixed(2)} на ${face} номинала`);
    if (trades === 0 && arg('price', null) == null) log('  ! сделок за день нет (NUMTRADES=0): цена взята из расчёта биржи и может быть несвежей — задайте --price (§9.63)');
    if (dropped) log(`  ! бумага ex-coupon: НКД = 0, ближайший купон ${dropped.date} (через ${daysBetween(dropped.date, d0)} дн.) в поток не включён — реестр закрыт, биржа его тоже не считает (§9.79)`);
    const aciCalc = accruedAt(b.bondization.coupons, d0);
    if (aciCalc != null && Math.abs(aciCalc - Number(accr)) > 0.5) log(`  ! НКД биржи ${accr} ≠ НКД по графику на ${d0} (${aciCalc.toFixed(2)}): цена и поток не согласованы — бумага давно не торговалась либо в графике сменился купон`);
    log(`  YTM (моя) ${(ytm * 100).toFixed(4)}%` + (yrow ? `, биржа ${yrow[mmy.EFFECTIVEYIELD]}% (Δ ${((ytm * 100 - yrow[mmy.EFFECTIVEYIELD]) * 100).toFixed(1)} б.п.)` : ' (котировок в ISS нет, цена взята из --price)'));
    log(`  дюрация ${(dur.macDays / 365).toFixed(2)} г. (${Math.round(dur.macDays)} дн.)` + (yrow ? `, биржа ${yrow[mmy.DURATION]} дн.` : '') + `, модифицированная ${dur.mod.toFixed(2)}`);
    log(`  ОФЗ на ${Math.round(dur.macDays)} дн.: ${base.y.toFixed(4)}% (${base.bracket.map((n) => n.secid + '@' + n.dur + 'дн').join(', ')})`);
    const floater = b.raw.nullCoupons > 0 || /плавающ|флоат/i.test(btype);
    if (floater) {
      log(`  ! ВНИМАНИЕ: у выпуска плавающий/неизвестный купон (${btype || 'BOND_TYPE пуст'}, ${b.raw.nullCoupons} будущих купонов с value=null) —`);
      log('    расчёт по графику bondization недостоверен (биржа считает флоатер от текущей ставки). Спред ниже не использовать.');
    }
    log(`  СПРЕД К ОФЗ: ${Math.round(spread)} б.п.` + (floater ? ' — НЕДОСТОВЕРНО' : '') + (yrow?.[mmy.GSPREADBP] != null ? `   (G-спред биржи ${yrow[mmy.GSPREADBP]} б.п.${floater ? ' — биржевая мера, ей и верить' : ''})` : ''));
    if (flag('csv')) csvOut([{ coupon: NaN, ytm: ytm * 100, spreadBp: spread, durDays: dur.macDays, ofzY: base.y, price: clean, start: d0, extrapolated: base.extrapolated || '' }], arg('csv'));
    return;
  }

  // --- режим «график размещаемого выпуска» ---
  const spec = arg('spec', null) && existsSync(arg('spec')) ? JSON.parse(readFileSync(arg('spec'), 'utf8')) : {};
  const face = parseFloat(arg('face', spec.face ?? 1000));
  const start = arg('start', spec.start ?? todayMsk());
  const pricePct = parseFloat(arg('price', spec.price ?? 100));
  const periods = parsePeriods(arg('periods', spec.periods ?? '30x35,45'));
  const amort = parseAmort(arg('amort', spec.amort ?? ''));
  const rate = parseFloat(arg('coupon', spec.coupon ?? '0')) || 0;
  const from = parseFloat(arg('coupon-from', spec.couponFrom ?? '15.35'));
  const step = parseFloat(arg('coupon-step', spec.couponStep ?? '0.25'));
  const count = parseInt(arg('coupon-count', spec.couponCount ?? '13'), 10);

  const totalDays = periods.reduce((a, b) => a + b, 0);
  const amortSum = [...amort.values()].reduce((a, b) => a + b, 0);
  log(`Выпуск: ${spec.name || 'без названия'} — номинал ${face}, периодов ${periods.length} (${totalDays} дней = ${(totalDays / 365).toFixed(2)} г.), амортизация ${amortSum}% номинала, расчёт ${start}, цена ${pricePct}%`);
  log(`Кривая: ${curveLabel}`);
  if (Math.abs(amortSum - 100) > 0.01) log(`  ! сумма амортизации ${amortSum}% ≠ 100% — проверьте график погашения`);
  log('');

  const price = (pricePct / 100) * face;
  const rows = [];
  for (let i = 0; i < count; i++) {
    const coupon = from - i * step;
    const flows = scheduleFlows(buildSchedule({ start, periods, amort, face, rate: coupon }));
    const ytm = irr(flows, start, price);
    const dur = duration(flows, start, ytm, price);
    const base = noteExtrapolated(interp(nodes, dur.macDays), `купон ${coupon.toFixed(2)}%`);
    const ytmSimple = irrSimple(flows, start, price);
    rows.push({
      coupon, ytm: ytm * 100, spreadBp: (ytm * 100 - base.y) * 100,
      ytmSimple: ytmSimple * 100, spreadSimpleBp: (ytmSimple * 100 - base.y) * 100,
      durDays: dur.macDays, mod: dur.mod, ofzY: base.y, price: pricePct, start, extrapolated: base.extrapolated || '',
    });
  }

  const first = rows[0];
  const baseRow = noteExtrapolated(interp(nodes, first.durDays), 'верхняя точка сетки');
  renderTable(rows, {
    title: `Купон ${from.toFixed(2)}% → ${rows[rows.length - 1].coupon.toFixed(2)}%, шаг ${step.toFixed(2)} п.п.`,
    base: `Дюрация ≈ ${(first.durDays / 365).toFixed(2)} г. (${Math.round(first.durDays)} дн.), база спреда: ОФЗ ${baseRow.y.toFixed(2)}% (${baseRow.bracket.map((n) => n.secid + ' ' + n.y.toFixed(2) + '% @ ' + n.dur + ' дн.').join('  +  ')})`,
  });
  if (rows.some((r) => r.extrapolated)) {
    const which = [...new Set(rows.filter((r) => r.extrapolated).map((r) => r.extrapolated))].join(' и ');
    log(`\n! Часть сетки выходит за ${which} конец кривой ОФЗ: там база спреда — крайняя точка кривой,`);
    log('  а не интерполяция, поэтому спред условен (в CSV — колонка «офз_за_концом_кривой»).');
  }
  if (flag('with-simple')) {
    log('');
    renderTable(rows, { title: 'Справочно: простая доходность (без реинвестирования купонов)', cols: COLS_SIMPLE });
  }
  if (arg('csv', null)) { csvOut(rows, arg('csv')); log(`\nCSV: ${arg('csv')}`); }
  if (arg('json', null)) {
    mkdirSync('data', { recursive: true });
    writeFileSync(arg('json'), JSON.stringify({
      spec: { name: spec.name || null, face, start, pricePct, periods, totalDays, amort: Object.fromEntries(amort) },
      curve: { kind: CURVE, moment, nodes },
      rows,
    }, null, 2));
    log(`JSON: ${arg('json')}`);
  }
  if (Number.isFinite(rate) && rate > 0) {
    for (const f of buildSchedule({ start, periods, amort, face, rate }).filter((x) => x.amort > 0 || x.k === 1 || x.k === periods.length)) {
      log(`  К${String(f.k).padStart(2)} ${f.date}  дней ${String(f.days).padStart(3)}  номинал ${f.faceBefore}  купон ${f.coupon.toFixed(2)}  аморт. ${f.amort.toFixed(2)}`);
    }
  }
}

main().catch((e) => { console.error('ОШИБКА:', e.message); process.exit(1); });
