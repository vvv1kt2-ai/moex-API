// Финальная разведка источника кода СФП.
import { getHtml } from '../../iss-lib.mjs';
const sid = 'RU000A10CXK5';

// 1) ISS карточка — есть ли где-то токен sfp/complex/test8
const iss = await getHtml(`https://iss.moex.com/iss/securities/${sid}.json`);
console.log('ISS card len', iss.text.length, 'sfp:', /sfp/i.test(iss.text), 'complex:', /complex/i.test(iss.text), 'test8:', /test[- ]?8/i.test(iss.text));

// 2) Страница moex.com — извлечь все .json-эндпоинты и маркеры СФП
const page = await getHtml(`https://www.moex.com/ru/issue.aspx?boardid=TQCB&code=${sid}`);
console.log('page len', page.text.length, 'has Сложн:', /[Сс]ложн/.test(page.text), 'has 800:', /800/.test(page.text), 'has __NUXT|__NEXT:', /__NUXT__|__NEXT_DATA__|window\.__/i.test(page.text));
const urls = [...new Set([...page.text.matchAll(/['"]([^'"]*(?:statistics|iss|api|complex|json)[^'"]*)['"]/gi)].map((m) => m[1]))];
console.log('candidate urls:', urls.slice(0, 25));
