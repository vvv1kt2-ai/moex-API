// Найти чанк, который запрашивает доходность индекса, и его URL к ISS.
const appUrl = 'https://www.moex.com/js/newmoex/js/app.js?v=20260902171516330';
const app = await (await fetch(appUrl)).text();

// как webpack строит URL чанков
for (const m of [...app.matchAll(/\.u\s*=\s*[^;]{0,200}/g)].slice(0, 3)) console.log('U-FN: ' + m[0].replace(/\s+/g, ' ').slice(0, 180));
for (const m of [...app.matchAll(/\.miniCssF[^;]{0,160}/g)].slice(0, 2)) console.log('CSS-FN: ' + m[0].replace(/\s+/g, ' ').slice(0, 140));

// карта чанков: все ключи с Index
const map = [...app.matchAll(/"(views-[A-Za-z0-9]+)":"([a-f0-9]+)"/g)].map(m => [m[1], m[2]]);
console.log('всего чанков: ' + map.length);
const idx = map.filter(([k]) => /Index|index/i.test(k));
for (const [k, v] of idx) console.log('  ' + k + ' -> ' + v);

// функция сборки URL (типовая для webpack 5): "js/newmoex/js/" + id + "." + hash + ".chunk.js"
async function grabChunk(name, hash) {
  const guesses = [
    `https://www.moex.com/js/newmoex/js/${name}.${hash}.chunk.js`,
    `https://www.moex.com/js/newmoex/js/${name}.${hash}.js`,
    `https://www.moex.com/js/newmoex/${name}.${hash}.chunk.js`,
  ];
  for (const u of guesses) {
    const r = await fetch(u);
    if (r.ok) { console.log('CHUNK OK: ' + u); return await r.text(); }
  }
  return null;
}

for (const [name, hash] of idx) {
  const js = await grabChunk(name, hash);
  if (!js) { console.log(name + ': chunk не найден по типовым путям'); continue; }
  const paths = [...new Set((js.match(/[`'"](\/?iss\/[a-zA-Z0-9\/._${}-]*)[`'"]/g) || []).map(s => s.replace(/[`'"]/g, '')))];
  const yl = [...new Set((js.match(/[`'"][^`'"]*[Yy]ield[A-Za-z]*[^`'"]*[`'"]/g) || []).map(s => s.slice(1, -1)).filter(s => s.length < 120))];
  console.log('--- ' + name);
  console.log('  iss-пути: ' + (paths.join(' | ') || '—'));
  console.log('  yield-строки: ' + (yl.slice(0, 15).join(' | ') || '—'));
}
