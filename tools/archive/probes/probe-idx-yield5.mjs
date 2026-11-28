// Страница /ru/index/technical/RGBI — параметры графика и его источники данных.
const res = await fetch('https://www.moex.com/ru/index/technical/RGBI', { headers: { 'User-Agent': 'Mozilla/5.0' } });
const html = await res.text();
console.log('status=' + res.status + ' len=' + html.length);

// «Доходность» в разметке
const ctxs = [...html.matchAll(/.{100}[Дд]оходност\w*.{140}/g)].slice(0, 6);
for (const m of ctxs) console.log('ДОХОДНОСТЬ: ' + m[0].replace(/\s+/g, ' ') + '\n---');

// все iss/ajax пути
const paths = [...new Set((html.match(/[`'"]([^`'"]*(iss|ajax)[^`'"]{0,150})[`'"]/gi) || []).map(m => m[1]))];
for (const p of paths) console.log('PATH: ' + p);
