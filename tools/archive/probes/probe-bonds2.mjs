// Раунд 2 по облигациям: полное description, форматы (.csv/.xml), iss.dp, лимиты bondization,
// отдельные под-эндпоинты (returns/coupons/amortizations/offers), поиск реальной амортизации и будущей оферты.
import { iss, describe, colIndex, pick, sleep } from '../../iss-lib.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';

mkdirSync('probe-out', { recursive: true });
const out = [];
const L = (...a) => out.push(a.join(' '));
const S = (t) => out.push('\n======== ' + t + ' ========');
const UA = 'Mozilla/5.0 (ISS-API research probe; personal use)';
const raw = (u) => fetch(u, { headers: { 'User-Agent': UA } }).then(async (r) => ({ url: u, status: r.status, text: await r.text() }));

// ---------- 1. Полное description ОФЗ ----------
S('FULL DESCRIPTION SU26238RMFS4');
let r = await iss('/iss/securities/SU26238RMFS4.json');
if (r.json) {
  const m = colIndex(r.json.description);
  for (const row of r.json.description.data) L('   ', row[m.name], '=', JSON.stringify(row[m.value]), `(type=${row[m.type]})`);
}

// ---------- 2. Форматы .csv и .xml ----------
S('FORMATS: .csv и .xml');
const csv = await raw('https://iss.moex.com/iss/engines/stock/markets/bonds/securities.csv?iss.meta=off&iss.only=securities&limit=2');
L('CSV STATUS:', csv.status);
L('CSV first lines:');
for (const line of csv.text.split('\n').slice(0, 4)) L('   ', line.trim().slice(0, 300));
await sleep(150);
const xml = await raw('https://iss.moex.com/iss/engines/stock/markets/bonds/securities.xml?iss.meta=off&iss.only=securities&limit=2');
L('\nXML STATUS:', xml.status);
L('XML first 500 chars:', xml.text.slice(0, 500).replace(/\s+/g, ' '));

// ---------- 3. iss.dp=comma на FACEVALUE (detail) ----------
S('ISS.DP: detail FACEVALUE с iss.dp=comma и без');
r = await iss('/iss/securities/SU26238RMFS4.json', { 'iss.dp': 'comma', 'iss.only': 'description' });
const m1 = colIndex(r.json.description);
const fv1 = r.json.description.data.find((x) => x[m1.name] === 'FACEVALUE');
L('iss.dp=comma FACEVALUE:', JSON.stringify(fv1?.[m1.value]), '(type:', typeof fv1?.[m1.value] + ')');
r = await iss('/iss/securities/SU26238RMFS4.json', { 'iss.only': 'description' });
const m2 = colIndex(r.json.description);
const fv2 = r.json.description.data.find((x) => x[m2.name] === 'FACEVALUE');
L('default FACEVALUE:', JSON.stringify(fv2?.[m2.value]), '(type:', typeof fv2?.[m2.value] + ')');

// ---------- 4. Лимиты bondization: coupons default 20? limit=100? start? ----------
S('BONDIZATION LIMITS: OFZ coupons');
r = await iss('/iss/securities/SU26238RMFS4/bondization.json', { 'iss.only': 'coupons', 'iss.meta': 'off' });
L('default coupons rows:', r.json.coupons.data.length, '| blocks:', Object.keys(r.json).join(', '));
await sleep(150);
r = await iss('/iss/securities/SU26238RMFS4/bondization.json', { 'iss.only': 'coupons', 'iss.meta': 'off', limit: '100' });
const cl = r.json.coupons;
const cm = colIndex(cl);
L('limit=100 coupons rows:', cl.data.length);
L('   first:', JSON.stringify(pick(cl, cl.data[0], ['coupondate', 'value', 'valueprc'])));
L('   last:', JSON.stringify(pick(cl, cl.data[cl.data.length - 1], ['coupondate', 'value', 'valueprc'])));
await sleep(150);
r = await iss('/iss/securities/SU26238RMFS4/bondization.json', { 'iss.only': 'coupons', 'iss.meta': 'off', start: '20' });
L('start=20 coupons rows:', r.json.coupons.data.length, 'first coupondate:', r.json.coupons.data[0]?.[cm.coupondate ?? r.json.coupons.columns.indexOf('coupondate')]);
await sleep(150);
r = await iss('/iss/securities/SU26238RMFS4/bondization.json', { 'iss.only': 'coupons', 'iss.meta': 'off', limit: '5' });
L('limit=5 coupons rows:', r.json.coupons.data.length, '| cursor present:', Object.keys(r.json).filter((k) => /cursor/i.test(k)).join(',') || '(нет)');

// ---------- 5. Под-эндпоинты и блок returns ----------
S('SUBENDPOINTS: /returns /coupons /amortizations /offers для SU26238RMFS4');
for (const sub of ['returns', 'coupons', 'amortizations', 'amortization', 'offers']) {
  const rr = await iss(`/iss/securities/SU26238RMFS4/${sub}.json`);
  if (rr.json) {
    const blocks = Object.keys(rr.json).join(', ');
    const counts = Object.entries(rr.json).map(([k, v]) => `${k}:${v?.data?.length ?? '?'}`).join(', ');
    L(`/iss/securities/SU26238RMFS4/${sub}.json -> 200; blocks: ${blocks}; rows: ${counts}`);
    for (const [name, b] of Object.entries(rr.json)) {
      if (b && Array.isArray(b.columns) && b.data.length) {
        L(`   [${name}] columns:`, b.columns.join(', '));
        L(`   [${name}] row0:`, JSON.stringify(b.data[0]));
      }
    }
  } else L(`/iss/securities/SU26238RMFS4/${sub}.json -> ${rr.status} ${(rr.body || rr.error || '').slice(0, 60).replace(/\s+/g, ' ')}`);
  await sleep(150);
}
S('BONDIZATION iss.only=returns');
r = await iss('/iss/securities/SU26238RMFS4/bondization.json', { 'iss.only': 'returns' });
L('blocks:', r.json ? Object.keys(r.json).join(', ') : `FAIL ${r.status}`);

// ---------- 6. Поиск корп. облигации с реальной амортизацией (amortizations > 1) и будущей офертой ----------
S('CORP SEARCH v2: TQCB, ищем amortizations rows>1 и offers c offerdate>=2026-09-08');
r = await iss('/iss/engines/stock/markets/bonds/boards/TQCB/securities.json', { 'iss.only': 'securities', 'iss.meta': 'off' });
const tq = r.json.securities;
const tm = colIndex(tq);
const secids = tq.data.map((x) => x[tm.SECID]);
L('TQCB total:', secids.length, '; проверяем до 150 бумаг');
let amortBond = null;
let offerBond = null;
const checked = [];
for (const secid of secids.slice(0, 150)) {
  const bz = await iss(`/iss/securities/${secid}/bondization.json`, { 'iss.only': 'amortizations,offers', 'iss.meta': 'off' });
  if (!bz.json) continue;
  const am = bz.json.amortizations?.data ?? [];
  const of = bz.json.offers?.data ?? [];
  if (!amortBond && am.length > 1) {
    amortBond = secid;
    L(`  AMORT: ${secid} rows=${am.length}`);
  }
  if (!offerBond && of.some((x) => String(x[1]) >= '2026-09-08')) {
    offerBond = secid;
    L(`  OFFER(future): ${secid} rows=${of.length}`);
  }
  if (amortBond && offerBond) break;
  await sleep(120);
}
L('ИТОГ: amortBond =', amortBond ?? '(не найден за 150)', '| offerBond =', offerBond ?? '(не найден за 150)');

for (const [tag, secid] of [['AMORT-BOND', amortBond], ['OFFER-BOND', offerBond]]) {
  if (!secid) continue;
  S(`${tag}: ${secid}`);
  const d = await iss(`/iss/securities/${secid}.json`, { 'iss.only': 'description' });
  if (d.json) {
    const dm = colIndex(d.json.description);
    const map = {};
    for (const row of d.json.description.data) map[row[dm.name]] = row[dm.value];
    L('description:', JSON.stringify(Object.fromEntries(['SECID', 'SECNAME', 'ISIN', 'REGNUMBER', 'FACEVALUE', 'COUPONVALUE', 'COUPONFREQUENCY', 'MATDATE', 'EMITTER_ID', 'LISTLEVEL', 'TYPE', 'GROUP'].filter((k) => k in map).map((k) => [k, map[k]]))));
  }
  await sleep(150);
  const bz = await iss(`/iss/securities/${secid}/bondization.json`);
  if (bz.json) {
    L('URL:', bz.url);
    for (const [name, b] of Object.entries(bz.json)) {
      if (!b || !Array.isArray(b.columns)) continue;
      L(`\n[${name}] columns(${b.columns.length}):`, b.columns.join(', '));
      L(`[${name}] rows:`, b.data.length);
      for (const row of b.data.slice(0, 4)) L('   ', JSON.stringify(row));
      if (b.data.length > 4) L('   ... last:', JSON.stringify(b.data[b.data.length - 1]));
    }
  }
  await sleep(150);
  // история для OFFER-BOND: показать YIELDTOOFFER
  if (tag === 'OFFER-BOND') {
    const h = await iss(`/iss/history/engines/stock/markets/bonds/securities/${secid}.json`, { from: '2026-08-20', till: '2026-09-08', 'iss.meta': 'off', 'iss.only': 'history' });
    if (h.json) {
      const hb = h.json.history;
      const hm = colIndex(hb);
      const withYto = hb.data.filter((x) => x[hm.YIELDTOOFFER] != null);
      L('history rows:', hb.data.length, '| rows с YIELDTOOFFER != null:', withYto.length);
      if (withYto.length) L('   sample:', JSON.stringify(pick(hb, withYto[withYto.length - 1], ['TRADEDATE', 'CLOSE', 'YIELDCLOSE', 'YIELDTOOFFER', 'DURATION', 'ACCINT'])));
      else if (hb.data.length) L('   last row:', JSON.stringify(pick(hb, hb.data[hb.data.length - 1], ['TRADEDATE', 'CLOSE', 'YIELDCLOSE', 'YIELDTOOFFER'])));
    }
  }
}

writeFileSync('probe-out/probe-bonds2.log', out.join('\n'), 'utf8');
console.log('DONE probe-out/probe-bonds2.log');
