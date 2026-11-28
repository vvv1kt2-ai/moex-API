// Эмитенты и индексы облигаций: проверка /iss/emitters, /iss/issuers, index/boards/SNDX и др.
import { iss, describe, colIndex, pick, getHtml, sleep } from '../../iss-lib.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';

mkdirSync('probe-out', { recursive: true });
const out = [];
const L = (...a) => out.push(a.join(' '));
const S = (t) => out.push('\n======== ' + t + ' ========');

// ---------- 1. /iss/emitters ----------
S('/iss/emitters.json (существует?)');
let r = await iss('/iss/emitters.json');
if (r.json) {
  L('URL:', r.url, 'STATUS:', r.status);
  for (const [name, b] of Object.entries(r.json)) {
    if (!b || !Array.isArray(b.columns)) continue;
    L(`[${name}] columns:`, b.columns.join(', '));
    L(`[${name}] rows:`, b.data.length);
    for (const row of b.data.slice(0, 5)) L('   ', JSON.stringify(row));
    if (b.data.length > 5) {
      const m = colIndex(b);
      L('   ... last:', JSON.stringify(b.data[b.data.length - 1]));
      // ищем РЖД/Газпром/Минфин примеры
      const nm = m.title ?? m.name ?? -1;
      if (nm >= 0) {
        const hits = b.data.filter((x) => /Газпром|Сбербанк|Российская Федерация|РЖД/i.test(String(x[nm]))).slice(0, 3);
        for (const h of hits) L('   sample hit:', JSON.stringify(h));
      }
    }
  }
} else L('FAIL', r.status, r.error, r.body || '');
await sleep(200);

S('/iss/emitters.json?iss.meta=off&limit=5');
r = await iss('/iss/emitters.json', { 'iss.meta': 'off', limit: '5' });
L(r.json ? 'blocks: ' + Object.keys(r.json).join(', ') + '; rows=' + (r.json.emitters?.data.length ?? '?') : 'FAIL ' + r.status + ' ' + (r.body || r.error));

// ---------- 2. /iss/issuers ----------
S('/iss/issuers.json (существует?)');
r = await iss('/iss/issuers.json');
L(r.json ? 'STATUS: ' + r.status + '; blocks: ' + Object.keys(r.json).join(', ') : 'FAIL ' + r.status + ' ' + (r.body || r.error));
await sleep(200);

S('/iss/issuers/11395.json (RUSFL = issuers на securities-ответе Минфина? Проверим, существует ли issuer id)');
// сначала возьмём issuerid из securities-ответа ОФЗ ниже; сейчас просто пробуем несколько ID
for (const id of ['11395', '5', '11182']) {
  const rr = await iss(`/iss/issuers/${id}.json`);
  L(`/iss/issuers/${id}.json ->`, rr.status, rr.json ? 'blocks: ' + Object.keys(rr.json).join(', ') : (rr.body || rr.error || '').slice(0, 120));
  await sleep(150);
}

// ---------- 3. ISSUERNAME в деталях ОФЗ и корпоративной ----------
S('ISSUERNAME в /iss/securities/SU26238RMFS4.json');
r = await iss('/iss/securities/SU26238RMFS4.json');
if (r.json && r.json.description) {
  const m = colIndex(r.json.description);
  for (const row of r.json.description.data) {
    if (/ISSUER|EMITTER|SECFULLNAME|REGNUMBER|ISIN/i.test(String(row[m.name]))) L('   ', row[m.name], '=', JSON.stringify(row[m.value]));
  }
}
await sleep(200);

S('ISSUERNAME в /iss/engines/stock/markets/bonds/securities/SU26238RMFS4.json (блок securities)');
r = await iss('/iss/engines/stock/markets/bonds/securities/SU26238RMFS4.json');
if (r.json) {
  const m = colIndex(r.json.securities);
  L('columns с ISSUER/EMITTER:', r.json.securities.columns.filter((c) => /ISSUER|EMITTER/i.test(c)).join(', ') || '(нет)');
  const row = r.json.securities.data[0];
  if (row) {
    L('SECID:', row[m.SECID], '| ISSUERNAME:', m.ISSUERNAME >= 0 ? row[m.ISSUERNAME] : '(нет колонки)', '| ISSUERID:', m.ISSUERID >= 0 ? row[m.ISSUERID] : '(нет колонки)', '| EMITTER_ID:', m.EMITTER_ID >= 0 ? row[m.EMITTER_ID] : '(нет колонки)');
  }
}

// ---------- 4. Индексы: markets/index/boards/SNDX ----------
S('INDEX LIST: /iss/engines/stock/markets/index/boards/SNDX/securities.json (ищем RGBI*)');
r = await iss('/iss/engines/stock/markets/index/boards/SNDX/securities.json', { 'iss.meta': 'off', 'iss.only': 'securities,marketdata' });
if (r.json) {
  const m = colIndex(r.json.securities);
  L('URL:', r.url);
  L('rows:', r.json.securities.data.length);
  const wanted = r.json.securities.data.filter((x) => /RGBI|RGBI|CBI|DUR/i.test(String(x[m.SECID])) || /облигаци/i.test(String(x[m.SHORTNAME] ?? '')));
  const names = wanted.map((x) => x[m.SECID] + ' (' + (x[m.SHORTNAME] ?? '') + ' / ' + (x[m.PREVPRICE] ?? '') + ')');
  L('найдено облигационных индексов (' + wanted.length + '):', names.join('; '));
  L('все SECID первой страницы:', r.json.securities.data.slice(0, 15).map((x) => x[m.SECID]).join(', '));
} else L('FAIL', r.status, r.error, r.body || '');
await sleep(200);

// ---------- 5. RGBI текущее значение ----------
S('RGBI: /iss/engines/stock/markets/index/boards/SNDX/securities/RGBI.json');
r = await iss('/iss/engines/stock/markets/index/boards/SNDX/securities/RGBI.json');
if (r.json) {
  L('URL:', r.url);
  L('BLOCKS:', Object.keys(r.json).join(', '));
  for (const [name, b] of Object.entries(r.json)) {
    if (!b || !Array.isArray(b.columns)) continue;
    L(`\n[${name}] columns:`, b.columns.join(', '));
    L(`[${name}] rows:`, b.data.length);
    for (const row of b.data.slice(0, 3)) L('   ', JSON.stringify(row));
  }
} else L('FAIL', r.status, r.error, r.body || '');
await sleep(200);

// ---------- 6. RGBITR и RGCBI: поиск через разные площадки индексного рынка ----------
S('ПОИСК RGBITR/RGCBI по boards: SNDX, RTSI, IINFO');
for (const board of ['RTSI', 'IINFO']) {
  const rr = await iss(`/iss/engines/stock/markets/index/boards/${board}/securities.json`, { 'iss.meta': 'off', 'iss.only': 'securities' });
  if (rr.json) {
    const m = colIndex(rr.json.securities);
    const hits = rr.json.securities.data.filter((x) => /RGBITR|RGCBI|RUGCBI|RGBI/i.test(String(x[m.SECID])));
    L(`${board}: rows=${rr.json.securities.data.length}, hits=`, hits.map((x) => x[m.SECID]).join(', ') || '(нет)');
  } else L(`${board}: FAIL ${rr.status} ${(rr.body || rr.error || '').slice(0, 100)}`);
  await sleep(150);
}
S('ПРЯМЫЕ ЗАПРОСЫ индексов');
for (const idx of ['RGBI', 'RGBITR', 'RGCBI', 'RUGCBI', 'MRGBI', 'RGBI1', 'RGBIG', 'RUSFAR', 'MOEXBC', 'MOEXCN', 'RGBI-CBICORP']) {
  const rr = await iss(`/iss/engines/stock/markets/index/boards/SNDX/securities/${idx}.json`, { 'iss.meta': 'off', 'iss.only': 'securities,marketdata,history' });
  if (rr.json && rr.json.securities && rr.json.securities.data.length) {
    const m = colIndex(rr.json.securities);
    const row = rr.json.securities.data[0];
    L(`${idx}: OK | SECID=${row[m.SECID]} SHORTNAME=${row[m.SHORTNAME]} PREVPRICE=${row[m.PREVPRICE]} DECIMALS=${row[m.DECIMALS] ?? '-'}`);
  } else {
    L(`${idx}: ${rr.status} ${rr.json ? '(пусто/нет securities)' : (rr.body || rr.error || '').slice(0, 80)}`);
  }
  await sleep(120);
}

// ---------- 7. История индекса RGBI ----------
S('HISTORY RGBI: /iss/history/engines/stock/markets/index/boards/SNDX/securities/RGBI.json');
r = await iss('/iss/history/engines/stock/markets/index/boards/SNDX/securities/RGBI.json', {
  from: '2025-12-01', till: '2025-12-31', 'iss.meta': 'off', 'iss.only': 'history',
});
if (r.json) {
  const b = r.json.history;
  L('URL:', r.url);
  L('history columns:', b.columns.join(', '));
  L('rows:', b.data.length);
  for (const row of b.data.slice(0, 3)) L('   ', JSON.stringify(pick(b, row, ['BOARDID', 'TRADEDATE', 'SECID', 'CLOSE', 'OPEN', 'HIGH', 'LOW', 'VOLUME'])));
} else L('FAIL', r.status, r.error, r.body || '');

// ---------- 8. Официальные страницы индексов ----------
for (const u of ['https://www.moex.com/ru/index/RGBI', 'https://www.moex.com/ru/index/RGBITR', 'https://www.moex.com/ru/index/RGCBI']) {
  try {
    const p = await getHtml(u);
    const title = p.text.match(/<title>([\s\S]*?)<\/title>/i)?.[1]?.trim();
    const h1 = p.text.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const params = p.text.match(/[Дд]ата расчёта|внутренняя доходность|Yield|индекс «?МосБиржи/i)?.[0];
    L(`PAGE ${u} -> ${p.status}; title=${title}; h1=${h1}; kw=${params ?? '-'}`);
  } catch (e) {
    L(`PAGE ${u} -> FAIL ${e.message}`);
  }
  await sleep(200);
}

writeFileSync('probe-out/probe-index-emitters.log', out.join('\n'), 'utf8');
console.log('DONE probe-out/probe-index-emitters.log, lines:', out.length);
