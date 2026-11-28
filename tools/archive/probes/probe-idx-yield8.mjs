// Все методы справочника ISS, связанные с индексами/доходностями/аналитикой.
const res = await fetch('https://iss.moex.com/iss/reference/', { headers: { 'User-Agent': 'Mozilla/5.0' } });
const html = await res.text();
const items = [...html.matchAll(/<a href=\s*"[^"]*"(\/iss[^"]*)<\/a><\/dt>\s*<dd>\s*<p>([^<]*)<\/p>/g)];
if (!items.length) {
  // запасной разбор: href затем текст
  const blocks = [...html.matchAll(/<dt><a href=\s*"?([^">\s]+)"?>([^<]*)<\/a><\/dt>\s*<dd>\s*<p>([^<]*)<\/p>/g)];
  for (const b of blocks) {
    const [_, href, txt, desc] = b;
    if (/index|indices|yield|analytic|zspread|gspread|duration/i.test(href + desc)) console.log(href + '  ::  ' + desc);
  }
} else {
  for (const it of items) if (/index|indices|yield|analytic/i.test(it[1] + it[2])) console.log(it[1] + '  ::  ' + it[2]);
}
console.log('--- всего методов в справочнике: ' + (html.match(/<dt>/g) || []).length);
