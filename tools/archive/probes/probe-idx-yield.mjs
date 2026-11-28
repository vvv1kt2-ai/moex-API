// Поиск источника «доходность индекса за сегодня» (как показывает сайт moex.com).
import { iss, describe } from '../../iss-lib.mjs';

const candidates = [
  '/iss/engines/stock/markets/index/boards/SNDX/securities/RGBI/yields.json',
  '/iss/engines/stock/markets/index/securities/RGBI.json',
  '/iss/indices/RGBI.json',
  '/iss/statistics/engines/stock/markets/index/boards/SNDX/securities/RGBI.json',
  '/iss/engines/stock/markets/index/boards/SNDX/securities/RGBI/description.json',
];

for (const p of candidates) {
  try {
    const r = await iss(p);
    console.log('=== ' + r.url + ' -> ' + r.status);
    if (r.json) console.log(describe(r.json, { rowsPerBlock: 1 }));
  } catch (e) {
    console.log('=== ' + p + ' FAILED: ' + (e.cause ? e.cause.message || e.cause : e.message));
  }
}

// Какие endpoint'ы упоминает официальная страница индекса
try {
  const res = await fetch('https://www.moex.com/ru/index/RGBI', { headers: { 'User-Agent': 'Mozilla/5.0' } });
  const html = await res.text();
  console.log('=== moex.com/ru/index/RGBI -> ' + res.status + ', длина ' + html.length);
  const refs = [...new Set(html.match(/https?:\/\/[^"'\s)]*iss\.moex\.com[^"'\s)]*/g) || [])];
  console.log('iss.moex.com ссылки на странице:');
  for (const r of refs) console.log('  ' + r);
  for (const kw of ['yield', 'YIELD', 'dohod', 'Доходность', 'ajax', 'analytic']) {
    const i = html.indexOf(kw);
    if (i !== -1) console.log('  контекст "' + kw + '": ' + html.slice(Math.max(0, i - 80), i + 120).replace(/\s+/g, ' '));
  }
} catch (e) {
  console.log('moex.com fetch failed: ' + (e.cause ? e.cause.message || e.cause : e.message));
}
