// Карта сайта-навигации: куда ведут ссылки страницы индекса; заодно чанк views-MarketData*.
const res = await fetch('https://www.moex.com/ru/index/RGBI', { headers: { 'User-Agent': 'Mozilla/5.0' } });
const html = await res.text();
const hrefs = [...new Set((html.match(/href="([^"]*index[^"]*)"/g) || []).map(m => m.slice(6, -1)))];
for (const h of hrefs) console.log('HREF: ' + h);

// чанки с MarketData в app.js — там могут быть виджеты котировок
const app = await (await fetch('https://www.moex.com/js/newmoex/js/app.js?v=20260902171516330')).text();
const map = [...app.matchAll(/"(views-[A-Za-z0-9]+)":"([a-f0-9]+)"/g)].map(m => [m[1], m[2]]);
const md = map.filter(([k]) => /MarketData/i.test(k));
console.log('MarketData чанки: ' + md.map(([k]) => k).join(', '));
for (const [name, hash] of md.slice(0, 12)) {
  const r = await fetch(`https://www.moex.com/js/newmoex/js/${name}.${hash}.js`);
  if (!r.ok) continue;
  const js = await r.text();
  const paths = [...new Set((js.match(/[`'"]([^`'"]*iss[^`'"]*)[`'"]/g) || []).map(m => m[1]).filter(p => p.length < 140))];
  if (paths.length) console.log('--- ' + name + '\n  ' + paths.join('\n  '));
}
