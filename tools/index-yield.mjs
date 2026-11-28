// index-yield.mjs — параметризованный расчёт доходности индексов Мосбиржи по составу.
// Порт ноутбука «доходности индекса по составу.ipynb»: без Colab, время — МСК.
//
// Параметры (аргументы командной строки, ничего в коде менять не надо):
//   node tools/index-yield.mjs RGBITR RUCBTRA2A [КОД ...] --days 90 --base RGBITR --csv data/yields.csv
//
//   КОД ...        — индексы облигаций (SNDX/RTSI, регистр не важен), несколько через пробел
//   --days N       — сколько дней истории строить (по умолчанию 90)
//   --base КОД     — база для спредов (по умолчанию первый указанный индекс)
//   --csv ФАЙЛ     — сохранить широкую таблицу {дата: {индекс: доходность, спред: ...}}
//   --html ФАЙЛ    — интерактивный график (3 панели: доходности / спреды / уровни) одним
//                  самодостаточным HTML-файлом (echarts встроен, интернет для просмотра не нужен)
//   --open         — открыть сгенерированный --html в браузере автоматически
//   --trading yes|no — форсировать источник доходности (сессия: marketdata_yields.EFFECTIVEYIELD,
//                      вне сессии: securities.YIELDATPREVWAPRICE); по умолчанию — авто по МСК
//   --sleep MS     — пауза между запросами к ISS (по умолчанию 120)
//   --quiet        — не печатать прогресс
//
// Пример: node tools/index-yield.mjs RGBITR RUCBTRA2A --days 180 --html data/spreads.html --open
import { iss, sleep, colIndex } from './iss-lib.mjs';
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawn } from 'node:child_process';

// ---------- разбор аргументов ----------
const argv = process.argv.slice(2);
const opts = { days: 90, base: null, csv: null, html: null, open: false, trading: 'auto', sleep: 120, quiet: false };
const codes = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--days') opts.days = Number(argv[++i]);
  else if (a === '--base') opts.base = argv[++i];
  else if (a === '--csv') opts.csv = argv[++i];
  else if (a === '--html') opts.html = argv[++i];
  else if (a === '--open') opts.open = true;
  else if (a === '--trading') opts.trading = argv[++i];
  else if (a === '--sleep') opts.sleep = Number(argv[++i]);
  else if (a === '--quiet' || a === '-q') opts.quiet = true;
  else if (!a.startsWith('--')) codes.push(a.toUpperCase());
}
if (!codes.length) {
  console.log('Использование: node tools/index-yield.mjs RGBITR RUCBTRA2A [...] [--days 90] [--base RGBITR] [--csv data/yields.csv] [--trading yes|no]');
  process.exit(1);
}
const log = (...a) => { if (!opts.quiet) console.log(...a); };

// ---------- часы МСК (в Colab/UTC datetime.now() врёт — здесь явно +3) ----------
function mskNow() { return new Date(Date.now() + 3 * 3600 * 1000); } // getters getUTC* дают время МСК
function isTrading() {
  if (opts.trading === 'yes') return true;
  if (opts.trading === 'no') return false;
  const d = mskNow();
  const day = d.getUTCDay();
  const t = d.getUTCHours() * 60 + d.getUTCMinutes();
  return day >= 1 && day <= 5 && t >= 7 * 60 + 30 && t <= 22 * 60;
}

// ---------- ISS-хелперы ----------
async function resolveBoard(code) {
  for (const board of ['SNDX', 'RTSI']) {
    const r = await iss(`/iss/history/engines/stock/markets/index/boards/${board.toLowerCase()}/securities/${code}.json`,
      { from: ymd(-10), till: ymd(0), 'iss.only': 'history', 'iss.meta': 'off' });
    if (r.json && r.json.history && r.json.history.data.length) return board;
  }
  return null;
}
function ymd(offsetDays) {
  return new Date(Date.now() + offsetDays * 864e5).toISOString().slice(0, 10);
}

async function indexHistory(code, board, days) {
  const out = new Map();
  for (let start = 0; ; start += 100) {
    const r = await iss(`/iss/history/engines/stock/markets/index/boards/${board.toLowerCase()}/securities/${code}.json`,
      { from: ymd(-days), till: ymd(0), start, 'iss.only': 'history', 'history.columns': 'TRADEDATE,YIELD,CLOSE', 'iss.meta': 'off' });
    await sleep(opts.sleep);
    const h = r.json && r.json.history;
    if (!h || !h.data.length) break;
    const c = colIndex(h);
    for (const row of h.data) out.set(row[c.TRADEDATE], { YIELD: row[c.YIELD], CLOSE: row[c.CLOSE] });
    if (h.data.length < 100) break;
  }
  return out;
}

async function constituents(code) {
  const all = [];
  for (let start = 0; ; start += 500) {
    const r = await iss(`/iss/statistics/engines/stock/markets/index/analytics/${code}.json`,
      { start, limit: 500, 'iss.meta': 'off' });
    await sleep(opts.sleep);
    const a = r.json && r.json.analytics;
    if (!a || !a.data.length) break;
    const c = colIndex(a);
    for (const row of a.data) if (row[c.ticker] && row[c.weight] > 0) all.push({ secid: row[c.ticker], weight: row[c.weight] });
    if (a.data.length < 500) break;
  }
  return all;
}

async function bondYield(secid, trading) {
  const field = trading ? 'EFFECTIVEYIELD' : 'YIELDATPREVWAPRICE';
  const alt = trading ? 'YIELDATPREVWAPRICE' : 'EFFECTIVEYIELD';
  const r = await iss(`/iss/engines/stock/markets/bonds/securities/${secid}.json`, { 'iss.only': 'marketdata_yields,securities', 'iss.meta': 'off' });
  await sleep(opts.sleep);
  const blocks = r.json || {};
  for (const [blk, f] of [[blocks.marketdata_yields, field], [blocks.securities, alt]]) {
    if (blk && blk.data.length) {
      const v = blk.data[0][colIndex(blk)[f]];
      if (typeof v === 'number' && v > 0) return v;
    }
  }
  return null;
}

// ---------- основная часть ----------
const trading = isTrading();
log(`Расчёт ${mskNow().toISOString().slice(0, 16).replace('T', ' ')} МСК; источник доходностей: ${trading ? 'EFFECTIVEYIELD (сессия)' : 'YIELDATPREVWAPRICE (вне сессии)'}`);

const results = {};
for (const code of codes) {
  const board = await resolveBoard(code);
  if (!board) { log(`❌ ${code}: не найден на досках SNDX/RTSI`); continue; }
  const cons = await constituents(code);
  if (!cons.length) { log(`❌ ${code}: пустой состав (analytics)`); continue; }
  let wsum = 0, ysum = 0, ok = 0, miss = 0;
  for (const c of cons) {
    const y = await bondYield(c.secid, trading);
    if (y == null) { miss++; continue; }
    ok++; ysum += y * c.weight; wsum += c.weight;
  }
  const nowYield = wsum ? ysum / wsum : null;
  const hist = await indexHistory(code, board, opts.days);
  let lastOfficial = null, lastDate = null;
  for (const [d, v] of hist) if (typeof v.YIELD === 'number') { if (!lastDate || d > lastDate) { lastDate = d; lastOfficial = v.YIELD; } }
  results[code] = { board, n: cons.length, ok, miss, nowYield, official: lastOfficial, officialDate: lastDate, hist };
  log(`✅ ${code} (SNDX/RTSI=${board}): состав ${cons.length}, найдено ${ok}, без данных ${miss}`);
  if (nowYield != null) log(`   сейчас (по составу): ${nowYield.toFixed(4)}%  |  официальная история: ${lastOfficial != null ? lastOfficial.toFixed(2) + '% на ' + lastDate : '—'}`);
}

const base = opts.base ? results[opts.base.toUpperCase()] ? opts.base.toUpperCase() : Object.keys(results)[0] : Object.keys(results)[0];
log(`\nСпреды к базе ${base}:`);
for (const [code, r] of Object.entries(results)) {
  if (code === base || r.nowYield == null || results[base].nowYield == null) continue;
  log(`   ${code}: ${(r.nowYield - results[base].nowYield).toFixed(4)} п.п.`);
}

// ---------- CSV ----------
if (opts.csv) {
  const dates = [...new Set(Object.values(results).flatMap(r => [...r.hist.keys()]))].sort();
  const head = ['TRADEDATE', ...codes.flatMap(c => results[c] ? [c + '.YIELD', results[base] && c !== base ? c + '.SPREAD' : c + '.CLOSE'] : [])];
  const rows = [head.join(';')];
  for (const d of dates) {
    const row = [d];
    for (const c of codes) {
      if (!results[c]) continue;
      const v = results[c].hist.get(d);
      row.push(v && v.YIELD != null ? String(v.YIELD).replace('.', ',') : '');
      if (results[base] && c !== base) {
        const bv = results[base].hist.get(d);
        row.push(v && bv && v.YIELD != null && bv.YIELD != null ? String(+(v.YIELD - bv.YIELD).toFixed(4)).replace('.', ',') : '');
      } else row.push(v && v.CLOSE != null ? String(v.CLOSE).replace('.', ',') : '');
    }
    rows.push(row.join(';'));
  }
  mkdirSync(dirname(opts.csv), { recursive: true });
  writeFileSync(opts.csv, '\uFEFF' + rows.join('\n'), 'utf8'); // BOM — Excel корректно откроет кириллицу/запятые
  log(`\n💾 Таблица (история YIELD + спреды) сохранена: ${opts.csv} (${dates.length} дат)`);
}

// ---------- HTML-график (echarts встроен — файл открывается офлайн) ----------
if (opts.html) {
  const live = codes.filter(c => results[c]);
  const dates = [...new Set(live.flatMap(c => [...results[c].hist.keys()]))].sort();
  const num = c => typeof c === 'number' ? +c : null;
  const yields = {}, spreads = {}, closes = {};
  for (const c of live) {
    yields[c] = dates.map(d => num(results[c].hist.get(d)?.YIELD));
    closes[c] = dates.map(d => num(results[c].hist.get(d)?.CLOSE));
    spreads[c] = c === base ? null : dates.map((d, i) => {
      const bv = results[base].hist.get(d)?.YIELD;
      return yields[c][i] != null && typeof bv === 'number' ? +(yields[c][i] - bv).toFixed(4) : null;
    });
  }
  const payload = {
    dates, base,
    now: Object.fromEntries(live.map(c => [c, results[c].nowYield != null ? +results[c].nowYield.toFixed(4) : null])),
    yields, spreads, closes,
    generated: mskNow().toISOString().slice(0, 16).replace('T', ' ') + ' МСК',
  };
  const echartsPath = 'tools/vendor/echarts.min.js';
  const echartsSrc = existsSync(echartsPath)
    ? readFileSync(echartsPath, 'utf8')
    : null; // если вендора нет — ссылка на CDN, нужен интернет при просмотре
  const libTag = echartsSrc ? `<script>${echartsSrc}</script>` : `<script src="https://cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js"></script>`;
  const html = `<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8">
<title>Спреды доходностей: ${live.join(' · ')}</title>
${libTag}
<style>body{font-family:'Segoe UI',Arial,sans-serif;margin:0;background:#fafafa}
header{padding:10px 18px;background:#fff;border-bottom:1px solid #ddd}
h1{font-size:17px;margin:0 0 4px}.meta{font-size:12px;color:#666}
#ch{width:100%;height:92vh}</style></head><body>
<header><h1>Доходности и спреды индексов облигаций</h1>
<div class="meta">База: <b id="b"></b> · расчёт «сейчас» по составу: <span id="now"></span> · сгенерировано <span id="g"></span> · история ISS (YIELD на закрытие) · скролл/рамка — зум, клик по легенде — вкл/выкл</div>
</header><div id="ch"></div>
<script>
const D=${JSON.stringify(payload)};
const grids=[{left:70,right:24,top:34,height:'27%'},{left:70,right:24,top:'37%',height:'27%'},{left:70,right:24,top:'70%',height:'23%'}];
const titles=[{text:'Доходность, % годовых',left:70,top:8},{text:'Спред к '+D.base+', п.п.',left:70,top:'31%'},{text:'Уровень индекса, пт',left:70,top:'64%'}];
const axes=[];const series=[];
for(let i=0;i<3;i++){axes.push({type:'category',gridIndex:i,data:D.dates,axisLabel:{show:i===2},axisLine:{lineStyle:{color:'#999'}}});
 axes.push({type:'value',gridIndex:i,scale:true,splitLine:{lineStyle:{color:'#eee'}}});}
function line(name,arr,g,extra){series.push(Object.assign({name,type:'line',data:arr,xAxisIndex:g,yAxisIndex:g,showSymbol:false,connectNulls:true,lineStyle:{width:2}},extra||{}));}
for(const c in D.yields){line(c+' (сейчас '+(D.now[c]??'—')+'%)',D.yields[c],0,c===D.base?{lineStyle:{width:3}}:{});}
for(const c in D.spreads) line(c,D.spreads[c],1);
for(const c in D.closes) line(c,D.closes[c],2);
const ch=echarts.init(document.getElementById('ch'));
ch.setOption({backgroundColor:'#fafafa',title:titles,tooltip:{trigger:'axis',axisPointer:{type:'cross'}},
 legend:[{top:8,gridIndex:0,type:'scroll'},{top:'31%',gridIndex:1,type:'scroll'},{top:'64%',gridIndex:2,type:'scroll'}],
 grid:grids,xAxis:axes.filter((_,i)=>i%2===0),yAxis:axes.filter((_,i)=>i%2===1),dataZoom:[{type:'inside',xAxisIndex:[0,1,2]},{type:'slider',xAxisIndex:[0,1,2],bottom:4,height:16}],series});
document.getElementById('b').textContent=D.base;
document.getElementById('now').textContent=Object.entries(D.now).map(([k,v])=>k+'='+v).join(', ');
document.getElementById('g').textContent=D.generated;
</script></body></html>`;
  mkdirSync(dirname(opts.html), { recursive: true });
  writeFileSync(opts.html, html, 'utf8');
  log(`\n📈 График сохранён: ${opts.html}${echartsSrc ? ' (echarts встроен — открывается без интернета)' : ' (echarts с CDN — нужен интернет при просмотре)'}`);
  if (opts.open) {
    try { spawn('cmd.exe', ['/c', 'start', '', resolve(opts.html)], { stdio: 'inherit', detached: true }).unref(); log('🌐 Открыто в браузере'); }
    catch { log(`Откройте вручную: ${resolve(opts.html)}`); }
  }
}
