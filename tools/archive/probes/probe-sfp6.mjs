// Проверяем веб-API, которыми сайт moex.com отдаёт карточку выпуска — может, там СФП открыт.
import { getHtml, iss } from '../../iss-lib.mjs';
const sid = 'RU000A10CXK5';

async function j(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
    const t = await r.text();
    const isJson = t.trim()[0] === '{' || t.trim()[0] === '[';
    console.log(r.status, isJson ? 'JSON' : 'html', url.replace('https://', ''), isJson ? t.slice(0, 240) : t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 80));
  } catch (e) { console.log('ERR', url, e.message); }
}

await j(`https://iss.moex.com/iss/statistics/complex/securities/${sid}.json?iss.data.as=json`);
await j(`https://apim.moex.com/moex-web/dictionaries`);
await j(`https://web.moex.com/moex-web-icdb-api/instruments/${sid}`);
await j(`https://web.moex.com/moex-web-iss-api/iss/statistics/complex/securities/${sid}.json`);
await j(`https://iss.moex.com/cs`);
