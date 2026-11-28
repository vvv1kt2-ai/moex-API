// Раунд 2: индексные доски и все облигационные индексы, эмитенты (EMITTER_ID->TITLE),
// официальные страницы индексов, история RGBITR.
import { iss, colIndex, pick, getHtml, sleep } from '../../iss-lib.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';

mkdirSync('probe-out', { recursive: true });
const out = [];
const L = (...a) => out.push(a.join(' '));
const S = (t) => out.push('\n======== ' + t + ' ========');

// ---------- 1. Доски индексного рынка ----------
S('INDEX BOARDS: /iss/engines/stock/markets/index/boards.json');
let r = await iss('/iss/engines/stock/markets/index/boards.json', { 'iss.meta': 'off', 'iss.only': 'boards' });
if (r.json) L(r.json.boards.data.map((x) => x.join('|')).join('\n    '));

// ---------- 2. Все облигационные индексы SNDX ----------
S('SNDX: все секьюрити, фильтр по облигационным');
r = await iss('/iss/engines/stock/markets/index/boards/SNDX/securities.json', { 'iss.meta': 'off', 'iss.only': 'securities' });
if (r.json) {
  const m = colIndex(r.json.securities);
  L('total rows:', r.json.securities.data.length);
  L('ALL SECIDS:', r.json.securities.data.map((x) => x[m.SECID]).join(', '));
  const bond = r.json.securities.data.filter((x) => /RGBI|CBI|GBI/i.test(String(x[m.SECID])) || /облигац/i.test(String(x[m.SECNAME] ?? x[m.NAME] ?? '')));
  L('\nBOND-RELATED (secid|shortname|name):');
  for (const x of bond) L('   ', x[m.SECID], '|', x[m.SHORTNAME], '|', x[m.SECNAME] ?? x[m.NAME] ?? '');
}

// ---------- 3. RTSI: облигационные индексы ----------
S('RTSI: фильтр по облигационным');
r = await iss('/iss/engines/stock/markets/index/boards/RTSI/securities.json', { 'iss.meta': 'off', 'iss.only': 'securities' });
if (r.json) {
  const m = colIndex(r.json.securities);
  const bond = r.json.securities.data.filter((x) => /RGBI|CBI|GBI/i.test(String(x[m.SECID])));
  L('total:', r.json.securities.data.length, '; bond-related:');
  for (const x of bond) L('   ', x[m.SECID], '|', x[m.SHORTNAME], '|', x[m.SECNAME] ?? x[m.NAME] ?? '');
}

// ---------- 4. История RGBITR и RUCBICP ----------
for (const idx of ['RGBITR', 'RUCBICP']) {
  S(`HISTORY ${idx}`);
  r = await iss(`/iss/history/engines/stock/markets/index/boards/SNDX/securities/${idx}.json`, { from: '2026-08-25', till: '2026-09-08', 'iss.meta': 'off', 'iss.only': 'history' });
  if (r.json) {
    const b = r.json.history;
    L('rows:', b.data.length, '| columns:', b.columns.join(', '));
    for (const row of b.data.slice(0, 2)) L('   ', JSON.stringify(pick(b, row, ['TRADEDATE', 'CLOSE', 'YIELD', 'DURATION', 'CAPITALIZATION'])));
  } else L(`FAIL ${r.status}`);
  await sleep(150);
}

// ---------- 5. Эмитенты: найти EMITTER_ID 1228 (ОФЗ) и 656 (ДОМ.РФ) ----------
S('EMITTERS: ищем EMITTER_ID 1228 и 656 (limit=100)');
const targets = new Set(['1228', '656']);
const found = {};
let start = 0;
for (let page = 0; page < 16 && targets.size > 0; page++) {
  const rr = await iss('/iss/emitters.json', { 'iss.meta': 'off', start: String(start), limit: '100' });
  if (!rr.json) { L('FAIL at start=' + start, rr.status); break; }
  const b = rr.json.emitters;
  const bm = colIndex(b);
  for (const row of b.data) {
    const id = String(row[bm.EMITTER_ID]);
    if (targets.has(id)) {
      found[id] = row;
      targets.delete(id);
      L(`   FOUND ${id}:`, JSON.stringify(row));
    }
  }
  const cur = rr.json['emitters.cursor'];
  if (cur) {
    const cim = colIndex(cur);
    const total = cur.data[0][cim.TOTAL];
    L(`page start=${start}: rows=${b.data.length}, cursor=`, JSON.stringify(cur.data[0]), `/ total ${total}`);
    start += 100;
    if (start >= total) break;
  } else break;
  await sleep(150);
}
L('NOT FOUND:', [...targets].join(', ') || '(все найдены)');

// ---------- 6. /iss/emitters/<id>.json под-ресурсы ----------
for (const u of ['/iss/emitters/1228.json', '/iss/emitters/1228/securities.json']) {
  const rr = await iss(u);
  if (rr.json) {
    const parts = Object.entries(rr.json).map(([k, v]) => `${k}:${v?.data?.length ?? '?'}`).join(', ');
    L(`${u} -> 200; ${parts}`);
    for (const [name, b] of Object.entries(rr.json)) {
      if (b && Array.isArray(b.columns)) {
        L(`   [${name}] columns:`, b.columns.join(', '));
        for (const row of b.data.slice(0, 3)) L(`   [${name}]`, JSON.stringify(row));
      }
    }
  } else L(`${u} -> ${rr.status} ${(rr.body || rr.error || '').slice(0, 60).replace(/\s+/g, ' ')}`);
  await sleep(150);
}

// ---------- 7. Официальные страницы индексов ----------
for (const code of ['RUCBICP', 'RUCBITR', 'RGBILP', 'RUGBI', 'RGBICP']) {
  try {
    const p = await getHtml('https://www.moex.com/ru/index/' + code);
    const title = p.text.match(/<title>([\s\S]*?)<\/title>/i)?.[1]?.trim();
    L(`PAGE /ru/index/${code} -> ${p.status}; title=${title}`);
  } catch (e) {
    L(`PAGE /ru/index/${code} -> FAIL ${e.message}`);
  }
  await sleep(200);
}

writeFileSync('probe-out/probe-idx2.log', out.join('\n'), 'utf8');
console.log('DONE probe-out/probe-idx2.log');
