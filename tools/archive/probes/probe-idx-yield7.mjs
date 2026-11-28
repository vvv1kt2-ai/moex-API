// Разобрать справочник ISS (/iss/reference/) и найти методы про доходность индексов.
const res = await fetch('https://iss.moex.com/iss/reference/', { headers: { 'User-Agent': 'Mozilla/5.0' } });
const html = await res.text();
console.log('status=' + res.status + ' len=' + html.length);

// откуда справочник берёт данные
const dataSrc = [...new Set((html.match(/[`'"][^`'"]*(json|api|reference)[^`'"]*[`'"]/gi) || [])
  .map(m => m.slice(1, -1)).filter(p => p.length < 160))];
for (const p of dataSrc.slice(0, 20)) console.log('SRC: ' + p);

// ищем встроенные данные методов
const m = html.match(/engines\s*[:=]/);
console.log('engines в HTML: ' + !!m);
