import { getHtml, iss } from '../../iss-lib.mjs';

const t = (await getHtml('https://iss.moex.com/iss/reference/')).text;
const hits = [...t.matchAll(/href="(\.\/\d+)">([^<]+)/g)];
for (const h of hits) if (/правочник|араметр|ict|Сложн/i.test(h[2])) console.log('ref:', h[1], h[2]);

for (const u of [
  '/iss/dictionary.json',
  '/iss/dict/sfptype.json',
  '/iss/dictionaries.json',
  '/iss/statistics/complex/securities/RU000A10FZQ0.json', // обычная бумага — тоже под замком?
  '/iss/statistics/complex/securities/SR.json',
]) {
  const r = await fetch('https://iss.moex.com' + u);
  const txt = await r.text();
  const isJson = txt.trim()[0] === '{';
  const body = !isJson ? txt.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) : txt.slice(0, 200);
  console.log(u, r.status, isJson ? 'JSON ' + body : body);
}
