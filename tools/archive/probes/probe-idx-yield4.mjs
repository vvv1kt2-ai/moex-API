// Разбор страницы RGBI: виджеты и их источники данных.
const res = await fetch('https://www.moex.com/ru/index/RGBI', { headers: { 'User-Agent': 'Mozilla/5.0' } });
const html = await res.text();

// 1) контексты вокруг «Доходность»
const ctxs = [...html.matchAll(/.{120}[Дд]оходност\w*.{160}/g)].slice(0, 8);
for (const m of ctxs) console.log('ДОХОДНОСТЬ: ' + m[0].replace(/\s+/g, ' ') + '\n---');

// 2) все url-подобные строки в разметке/атрибутах
const urls = [...new Set((html.match(/(data-[a-z-]*url|href|src)="([^"]*(iss|ajax|analytic|csi)[^"]*)"/gi) || []).map(m => m[0]))];
for (const u of urls) console.log('URL-ATTR: ' + u);

// 3) inline JSON / JS конфиги с путями
const inline = [...new Set((html.match(/['"]\/[a-z0-9\/._-]*(iss|analytic|indices|index)[a-z0-9\/._-]*['"]/gi) || []).map(s => s.replace(/['"]/g, '')))];
for (const p of inline) console.log('INLINE-PATH: ' + p);
