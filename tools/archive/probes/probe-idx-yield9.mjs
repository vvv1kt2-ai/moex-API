// Простой разбор справочника ISS: все <dt><a href> + <dd><p>, фильтр по ключевым словам.
const res = await fetch('https://iss.moex.com/iss/reference/', { headers: { 'User-Agent': 'Mozilla/5.0' } });
const html = await res.text();
const entries = [...html.matchAll(/<dt>\s*<a href="([^"]+)"[^>]*>([^<]+)<\/a>\s*<\/dt>\s*<dd>\s*<p>([\s\S]*?)<\/p>/g)];
console.log('разобрано: ' + entries.length);
for (const [, href, txt, desc] of entries) {
  const d = desc.replace(/\s+/g, ' ').trim();
  if (/Индекс|доходн|крив|аналит|RGBI|RGBITR/i.test(txt + ' ' + d)) console.log(href + '\n   ' + txt + ' :: ' + d.slice(0, 160) + '\n');
}
