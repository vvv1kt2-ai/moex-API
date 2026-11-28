// Найти в JS-бандлах moex.com эндпоинт, откуда берётся «доходность» индекса RGBI.
import { iss, describe } from '../../iss-lib.mjs';

// 1) marketdata_yields по всей доске SNDX и RTSI
for (const board of ['SNDX', 'RTSI']) {
  try {
    const r = await iss(`/iss/engines/stock/markets/index/boards/${board}/securities.json`, { iss: 'only=marketdata_yields' });
    const blk = r.json.marketdata_yields;
    console.log(`=== ${board}: marketdata_yields rows=${blk.data.length} cols=${blk.columns.join(',')}`);
    for (const row of blk.data.slice(0, 5)) console.log('  ' + JSON.stringify(row));
  } catch (e) { console.log(`=== ${board}: FAILED ${(e.cause && e.cause.message) || e.message}`); }
}

// 2) вытащить src скриптов со страницы индекса и прошерстить бандлы
const res = await fetch('https://www.moex.com/ru/index/RGBI', { headers: { 'User-Agent': 'Mozilla/5.0' } });
const html = await res.text();
const srcs = [...new Set((html.match(/src="([^"]+\.js[^"]*)"/g) || []).map(s => s.slice(5, -1)))];
console.log('scripts on page: ' + srcs.length);

const hits = [];
for (const src of srcs) {
  const url = src.startsWith('http') ? src : 'https://www.moex.com' + src;
  try {
    const r = await fetch(url);
    if (!r.ok) continue;
    const js = await r.text();
    // все вхождения путей iss/... рядом с yield/YIELD
    const m = js.match(/[`'"]\/?[a-z0-9\/._-]*iss\/[a-zA-Z0-9\/._{}$-]+[`'"]/g) || [];
    const uniq = [...new Set(m.map(s => s.replace(/[`'"]/g, '')))];
    const rel = uniq.filter(u => /yield|index|indices/i.test(u));
    if (rel.length) hits.push({ url, rel });
    // отдельно: контексты вокруг слова yield (в JS может быть поле данных)
    const ym = [...js.matchAll(/.{60}[Yy]ield.{80}/g)].slice(0, 3);
    if (ym.length) hits.push({ url, ctx: ym.map(x => x[0].replace(/\s+/g, ' ')) });
  } catch { /* ignore */ }
}
for (const h of hits) {
  console.log('=== ' + h.url);
  if (h.rel) for (const u of h.rel) console.log('  PATH: ' + u);
  if (h.ctx) for (const c of h.ctx) console.log('  CTX: ' + c);
}
if (!hits.length) console.log('ничего с yield не найдено в бандлах');
