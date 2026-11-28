// Инспекция чанка IndexLastValues: строковые константы, похожие на поля/URL.
const r = await fetch('https://www.moex.com/js/newmoex/js/views-IndexLastValues.17d0fcd0.js');
const js = await r.text();
console.log('len=' + js.length);

// все строковые литералы длиной 3..60, отфильтровать интересные
const strs = [...new Set((js.match(/"[^"]{3,60}"|'[^']{3,60}'|`[^`]{3,60}`/g) || []).map(s => s.slice(1, -1)))];
const interesting = strs.filter(s => /[A-Z]{3,}[_A-Z]*|iss|moex|json|index|yield|analyt|marketdata|securit|http/i.test(s))
  .filter(s => !/^(function|object|undefined|number|string|boolean)$/.test(s));
for (const s of interesting.slice(0, 120)) console.log('S: ' + s);
