// Сборка самодостаточного HTML-отчёта портфеля: клиентский рендер + шаблон.
//
// Вынесено из portfolio-report.mjs: правки вёрстки и клиентского JS не должны соседствовать
// с расчётом срезов. Модуль чистый — на вход payload и текст echarts, на выход строка HTML.

// === HTML ===

// ---------- клиентская часть: рендер срезов, фильтр по счетам ----------
export const RENDER_JS = `
const RC = { AAA:'#1a7f37','AA+':'#3f9c46',AA:'#6cb254','AA-':'#97c26a','A+':'#c3cf7a',A:'#ded08b','A-':'#e8c07d','BBB+':'#e5a866',BBB:'#e09055','BBB-':'#d97b4c','BB+':'#cd6244',BB:'#c04c3e','BB-':'#b03a3a','B+':'#a02b34',B:'#8f1f2e','B-':'#7d1628',CCC:'#6a0f22' };
const PALETTE = ['#5470c6','#91cc75','#fac858','#ee6666','#73c0de','#3ba272','#fc8452','#9a60b4','#ea7ccc','#4e8d7c'];
const rub = v => new Intl.NumberFormat('ru-RU',{maximumFractionDigits:0}).format(v||0)+' \\u20BD';
const pc = (v,t) => t>0 ? (v/t*100).toFixed(1)+'%' : '\\u2014';
const f2 = v => v==null ? '\\u2014' : (+v).toFixed(2);
const charts = {};
function chart(id, option){ if(charts[id]) charts[id].dispose(); charts[id]=echarts.init(document.getElementById(id)); charts[id].setOption(option); }
// Короткое имя эмитента: убираем правовую форму (полную, короткую, в скобках), полное - во всплывающей подсказке
function shortIssuer(n){
  if(!n) return '';
  if(/Министерство финансов/i.test(n)) return 'Минфин РФ (ОФЗ)';
  let s = String(n)
    .replace(/\\s*\\((?:публичное |открытое |закрытое |непубличное )?акционерное общество\\)/gi,'')
    .replace(/\\s*\\(общество с ограниченной ответственностью\\)/gi,'')
    .replace(/\\s*\\((?:ПАО|ОАО|ЗАО|ООО|АО|НАО)\\)/gi,'')
    .replace(/^\\s*(?:Публичное|Открытое|Закрытое|Непубличное)\\s+акционерное\\s+общество\\s*/i,'')
    .replace(/^\\s*Акционерное\\s+общество\\s*/i,'')
    .replace(/^\\s*Общество\\s+с\\s+ограниченной\\s+ответственностью\\s*/i,'')
    .replace(/^\\s*(?:Федеральное\\s+государственное\\s+)?(?:унитарное\\s+)?предприятие\\s*/i,'')
    .replace(/^\\s*(?:ПАО|ОАО|ЗАО|ООО|НАО)\\s+/i,'')
    .replace(/\\s+(?:ПАО|ОАО|ЗАО|НАО)\\s*$/i,'')
    .replace(/[\\u00ab\\u00bb""]/g,'')
    .trim();
  return s || n;
}
function cellName(n){ const f = esc(n); if(!f) return ''; const s = esc(shortIssuer(n));
  return s === f ? f : '<span title="'+f+'">'+s+'</span>'; }
function esc(s){ return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
// Сортируемая таблица. cols: [{t:'заголовок', k:'поле сортировки', num:true|false, f:(row)=>html, cls:'класс td'}]
function table(el, cols, rows){
  el.innerHTML = '<table><thead><tr>'
    + cols.map(c=>'<th data-num="'+(c.num?1:0)+'" title="Нажмите для сортировки">'+c.t
        +(c.num?' <span class="arr">\\u21c5</span>':'')+'</th>').join('')
    + '</tr></thead><tbody></tbody></table>';
  const tbody = el.querySelector('tbody');
  const draw = () => { tbody.innerHTML = rows.map(r=>'<tr>'
    + cols.map(c=>'<td class="'+(c.cls||'')+'">'+(c.f?c.f(r):esc(r[c.k]))+'</td>').join('')
    + '</tr>').join(''); };
  draw();
  const ths = el.querySelectorAll('th');
  let sk = null, asc = false;
  ths.forEach((th, i) => {
    th.onclick = () => {
      const k = cols[i].k, num = cols[i].num;
      asc = (sk === k) ? !asc : (num ? false : true);
      sk = k;
      ths.forEach(t=>t.classList.remove('sorted'));
      th.classList.add('sorted');
      rows.sort((a,b) => {
        let va = a[k], vb = b[k];
        if (va == null || va === '') va = num ? -Infinity : '';
        if (vb == null || vb === '') vb = num ? -Infinity : '';
        if (num) return ((va > vb) - (va < vb)) * (asc ? 1 : -1);
        return String(va).localeCompare(String(vb), 'ru') * (asc ? 1 : -1);
      });
      draw();
    };
  });
}
const NUM = 'num';

// Корпоративные действия: 'all' - все выпуски эмитентов портфеля, 'port' - только портфель.
// Для выпусков вне портфеля сумма - обязательство по ВСЕМУ выпуску (тираж x номинал) в его валюте.
let actMode = 'all';
function drawActions(r){
  const AC = {'Оферта':'#ee6666','Амортизация':'#fac858','Погашение':'#5470c6','Крупная выплата':'#73c0de'};
  const amt = (v, cur) => new Intl.NumberFormat('ru-RU',{maximumFractionDigits:0}).format(v||0) + (cur && cur!=='SUR' ? ' '+cur : ' \\u20bd');
  const rows = actMode==='port' ? r.actions.filter(a=>a.in_port) : r.actions;
  table(document.getElementById('t-actions'), [
    {t:'Дата', k:'date'},
    {t:'Зачисление', k:'dep', f:a=>a.dep ? (a.dep!==a.date
      ? '<b title="выплата по графику выпала на нерабочий день — сдвинута на первый рабочий">'+a.dep+'</b>'
      : a.dep) : ''},
    {t:'Тип', k:'type', f:a=>'<b style="color:'+(AC[a.type]||'#333')+'">'+a.type+'</b>'},
    {t:'Бумага', k:'sec_code'},
    {t:'Выпуск', k:'name', f:a=>cellName(a.name)},
    {t:'Эмитент', k:'issuer', f:a=>cellName(a.issuer)},
    {t:'В портфеле', k:'in_port', num:true, f:a=>a.in_port ? '<b style="color:#2e7d32">да</b>' : '<span style="color:#999">\\u2014</span>'},
    {t:'Сумма', k:'amount_rub', num:true, f:a=>amt(a.amount_rub, a.currency), cls:NUM},
    {t:'Детально', k:'detail'}],
    rows);
}

function render(){
  const r = DATA.datasets[cur]; if(!r) return;
  document.querySelectorAll('[data-filter]').forEach(b=>b.classList.toggle('on', b.dataset.filter===cur));
  document.getElementById('hdr').innerHTML =
    'Портфель всех счетов \\u00b7 срез: <b>'+DATA.labels[cur]+'</b> \\u00b7 итого <b>'+rub(r.total)+'</b>' +
    ' \\u00b7 облигаций '+r.nSec+' выпусков, денежных строк '+r.nCash+' \\u00b7 данные QUIK на '+r.today+
    ' \\u00b7 горизонт выплат '+r.horizonDays+' дн.';

  // сводка по видам активов
  chart('c-mix', { color: PALETTE, tooltip:{trigger:'item',formatter:p=>p.name+': '+rub(p.value)+' ('+p.percent+'%)'},
    legend:{bottom:0,textStyle:{fontSize:11}}, series:[{type:'pie',radius:['38%','68%'],
      data:r.assetMix.map(a=>({name:a.name,value:Math.round(a.value)})), label:{fontSize:11,formatter:'{b}\\n{d}%'}}]});
  table(document.getElementById('t-mix'), [
    {t:'Вид актива', k:'name'},
    {t:'Стоимость', k:'value', num:true, f:a=>rub(a.value), cls:NUM},
    {t:'Доля', k:'value', num:true, f:a=>pc(a.value,r.total), cls:NUM},
    {t:'Позиций', k:'count', num:true, f:a=>a.count, cls:NUM}],
    r.assetMix);

  // эмитенты
  const top = r.issuers.slice(0,15);
  chart('c-iss', { grid:{left:150,right:60,top:10,bottom:24}, tooltip:{trigger:'axis'},
    xAxis:{type:'value',axisLabel:{formatter:v=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:0}).format(v)}},
    yAxis:{type:'category',data:top.map(i=>i.name.length>26?i.name.slice(0,25)+'\\u2026':i.name),axisLabel:{fontSize:11}},
    series:[{type:'bar',data:top.map(i=>Math.round(i.value)),barWidth:12,
      itemStyle:{color:p=>RC[i_group(top[p.dataIndex])]||'#5470c6'}}]});
  function i_group(i){ return (top[i]&&top[i].rating_group)||''; }
  table(document.getElementById('t-iss'), [
    {t:'Эмитент', k:'name', f:i=>cellName(i.name)},
    {t:'Выпусков', k:'count', num:true, f:i=>i.count, cls:NUM},
    {t:'Стоимость', k:'value', num:true, f:i=>rub(i.value), cls:NUM},
    {t:'Доля', k:'value', num:true, f:i=>pc(i.value,r.total), cls:NUM},
    {t:'Рейтинг', k:'rating_score', num:true,
     f:i=>'<span style="color:'+(RC[i.rating_group]||'#666')+'">'+(i.rating||i.rating_group||'н/д')+'</span>'}],
    r.issuers);

  // вид купона
  const KIND_COLOR = {'фикс':'#5470c6','флоатер':'#fac858','линкер':'#ee6666','?':'#999'};
  chart('c-kind', { color:[KIND_COLOR['фикс'],KIND_COLOR['флоатер'],KIND_COLOR['линкер'],'#999'],
    tooltip:{trigger:'item',formatter:p=>p.name+': '+rub(p.value)+' ('+p.percent+'%)'},
    legend:{bottom:0,textStyle:{fontSize:11}}, series:[{type:'pie',radius:['35%','65%'],
      data:r.bondKinds.map(k=>({name:k.kind,value:Math.round(k.value)})), label:{fontSize:11,formatter:'{b}\\n{d}%'}}]});
  table(document.getElementById('t-kind'), [
    {t:'Вид купона', k:'kind', f:k=>'<b style="color:'+(KIND_COLOR[k.kind]||'#666')+'">'+k.kind+'</b>'},
    {t:'Выпусков', k:'count', num:true, f:k=>k.count, cls:NUM},
    {t:'Стоимость', k:'value', num:true, f:k=>rub(k.value), cls:NUM},
    {t:'Доля', k:'value', num:true, f:k=>pc(k.value,r.total), cls:NUM},
    {t:'Ср. дюрация, лет', k:'avgDur', num:true, f:k=>f2(k.avgDur), cls:NUM},
    {t:'Ср. YTM, %', k:'avgYtm', num:true, f:k=>f2(k.avgYtm), cls:NUM}],
    r.bondKinds);

  // привязка номинала и выплат
  chart('c-link', { color:PALETTE, tooltip:{trigger:'item',formatter:p=>p.name+': '+rub(p.value)+' ('+p.percent+'%)'},
    legend:{bottom:0,textStyle:{fontSize:11}}, series:[{type:'pie',radius:['35%','65%'],
      data:r.faceLinks.map(l=>({name:l.link,value:Math.round(l.value)})), label:{fontSize:11,formatter:'{b}\\n{d}%'}}]});
  table(document.getElementById('t-link'), [
    {t:'Привязка номинала/выплат', k:'link'},
    {t:'Позиций', k:'count', num:true, f:l=>l.count, cls:NUM},
    {t:'Стоимость', k:'value', num:true, f:l=>rub(l.value), cls:NUM},
    {t:'Доля', k:'value', num:true, f:l=>pc(l.value,r.total), cls:NUM}],
    r.faceLinks);

  // кредитные рейтинги
  chart('c-rating', { grid:{left:90,right:40,top:10,bottom:24}, tooltip:{trigger:'axis'},
    xAxis:{type:'value',axisLabel:{formatter:v=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:0}).format(v)}},
    yAxis:{type:'category',data:r.ratings.map(x=>x.group),axisLabel:{fontSize:11}},
    series:[{type:'bar',data:r.ratings.map(x=>Math.round(x.value)),barWidth:12,
      itemStyle:{color:p=>RC[r.ratings[p.dataIndex].group]||'#9aa0a6'}}]});
  table(document.getElementById('t-rating'), [
    {t:'Группа рейтинга', k:'group', f:x=>'<b style="color:'+(RC[x.group]||'#666')+'">'+x.group+'</b>'},
    {t:'Выпусков', k:'count', num:true, f:x=>x.count, cls:NUM},
    {t:'Стоимость', k:'value', num:true, f:x=>rub(x.value), cls:NUM},
    {t:'Доля', k:'value', num:true, f:x=>pc(x.value,r.total), cls:NUM}],
    r.ratings);

  // сектора
  chart('c-sector', { color:PALETTE, tooltip:{trigger:'item',formatter:p=>p.name+': '+rub(p.value)+' ('+p.percent+'%)'},
    legend:{bottom:0,textStyle:{fontSize:11}}, series:[{type:'pie',radius:['35%','65%'],
      data:r.sectors.map(s=>({name:s.sector,value:Math.round(s.value)})), label:{fontSize:11,formatter:'{b}\\n{d}%'}}]});
  table(document.getElementById('t-sector'), [
    {t:'Сектор', k:'sector'},
    {t:'Позиций', k:'count', num:true, f:s=>s.count, cls:NUM},
    {t:'Стоимость', k:'value', num:true, f:s=>rub(s.value), cls:NUM},
    {t:'Доля', k:'value', num:true, f:s=>pc(s.value,r.total), cls:NUM}],
    r.sectors);

  // календарь выплат: группировка по дате ЗАЧИСЛЕНИЯ (НРД Д+1)
  const byDay = {};
  for(const f of r.flows){ const d=f.dep||f.date; byDay[d]=(byDay[d]||0)+f.amount; }
  const days = Object.keys(byDay).sort();
  chart('c-cal', { grid:{left:80,right:20,top:10,bottom:60}, tooltip:{trigger:'axis',valueFormatter:v=>rub(v)},
    xAxis:{type:'category',data:days,axisLabel:{rotate:60,fontSize:10}},
    yAxis:{type:'value',axisLabel:{formatter:v=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:0}).format(v)}},
    series:[{type:'bar',data:days.map(d=>Math.round(byDay[d])),barWidth:8}]});
  const w = days.length ? days[0] : null;
  const wk = w ? r.flows.filter(f=>daysBetween(f.dep||f.date,w)<=7) : [];
  const depCell = f => f.dep ? (f.dep!==f.date
    ? '<b title="выплата по графику выпала на нерабочий день — сдвинута на первый рабочий">'+f.dep+'</b>'
    : f.dep) : '';
  table(document.getElementById('t-cal-week'), [
    {t:'Дата', k:'date'},
    {t:'Зачисление', k:'dep', f:depCell},
    {t:'Бумага', k:'sec_code'},
    {t:'Выпуск', k:'name', f:f=>cellName(f.name)},
    {t:'Эмитент', k:'issuer', f:f=>cellName(f.issuer)},
    {t:'Купон', k:'coupon', num:true, f:f=>rub(f.coupon), cls:NUM},
    {t:'Амортизация/погашение', k:'amort', num:true, f:f=>rub(f.amort), cls:NUM},
    {t:'Всего', k:'amount', num:true, f:f=>'<b>'+rub(f.amount)+'</b>', cls:NUM}],
    wk);
  table(document.getElementById('t-cal-month'), [
    {t:'Дата', k:'date'},
    {t:'Зачисление', k:'dep', f:depCell},
    {t:'Бумага', k:'sec_code'},
    {t:'Выпуск', k:'name', f:f=>cellName(f.name)},
    {t:'Эмитент', k:'issuer', f:f=>cellName(f.issuer)},
    {t:'Всего', k:'amount', num:true, f:f=>rub(f.amount), cls:NUM}],
    r.flows);

  // корпоративные действия / крупные выплаты
  const AC = {'Оферта':'#ee6666','Амортизация':'#fac858','Погашение':'#5470c6','Крупная выплата':'#73c0de'};
  drawActions(r);

  // даты пересмотра рейтингов
  table(document.getElementById('t-reviews'), [
    {t:'Эмитент', k:'emitent_title', f:x=>cellName(x.emitent_title)},
    {t:'Рейтинг', k:'rating_score', num:true, f:x=>'<b style="color:'+(RC[x.rating_group]||'#666')+'">'+(x.rating||'')+'</b>'},
    {t:'Агентство', k:'agency'},
    {t:'Дата', k:'date'},
    {t:'Пересмотр (~+1 год)', k:'review', f:x=>x.overdue ? '<b style="color:#c0392b">'+x.review+' (просрочен)</b>' : (x.review||'')},
    {t:'Вес в портфеле', k:'value', num:true, f:x=>rub(x.value), cls:NUM}],
    r.ratingReviews);

  // все позиции
  table(document.getElementById('t-pos'), [
    {t:'Счет', k:'account'},
    {t:'Терм.', k:'terminal'},
    {t:'Бумага', k:'sec_code'},
    {t:'Название', k:'name', f:p=>esc(p.name||'')},
    {t:'Вид', k:'bond_kind', f:p=>esc(p.bond_kind||p.rec)},
    {t:'Кол-во', k:'qty', num:true, f:p=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(p.qty), cls:NUM},
    {t:'Валюта номинала', k:'currency'},
    {t:'YTM, %', k:'ytm', num:true, f:p=>f2(p.ytm), cls:NUM},
    {t:'Дюрация, лет', k:'duration', num:true, f:p=>f2(p.duration), cls:NUM},
    {t:'Рейтинг', k:'rating_score', num:true,
     f:p=>'<span style="color:'+(RC[p.rating]||'#666')+'">'+(p.rating||'н/д')+'</span>'},
    {t:'Стоимость', k:'value_rub', num:true, f:p=>'<b>'+rub(p.value_rub)+'</b>', cls:NUM}],
    r.positions);
}
function daysBetween(a,b){ return Math.round((new Date(b)-new Date(a))/86400000); }
document.addEventListener('DOMContentLoaded', () => {
  for (const b of document.querySelectorAll('[data-act]')) b.onclick = () => {
    actMode = b.dataset.act;
    document.querySelectorAll('[data-act]').forEach(x=>x.classList.toggle('on', x.dataset.act===actMode));
    drawActions(DATA.datasets[cur]);
  };
  for (const b of document.querySelectorAll('[data-filter]')) b.onclick = () => { cur = b.dataset.filter; render(); };
  render(); window.addEventListener('resize', () => render());
});
`;
export function buildHtml(payload, echartsSrc) {
    const libTag = echartsSrc
        ? '<script>' + echartsSrc + '</script>'
        : '<script src="https://cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js"></script>';
    const data = JSON.stringify(payload).replace(/</g, '\\u003c');
    return `<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8">
<title>Портфель всех счетов — анализ</title>
${libTag}
<style>
body{font-family:'Segoe UI',Arial,sans-serif;margin:0;background:#f5f6f8;color:#222}
header{padding:12px 20px;background:#fff;border-bottom:1px solid #dde;position:sticky;top:0;z-index:5}
h1{font-size:18px;margin:0 0 2px}#hdr{font-size:12.5px;color:#444;margin-top:4px}
.filters{margin-top:8px;display:flex;gap:6px;flex-wrap:wrap}
.filters button{border:1px solid #ccd;background:#fff;border-radius:14px;padding:3px 12px;font-size:12px;cursor:pointer}
.filters button.on{background:#2f54eb;border-color:#2f54eb;color:#fff}
main{padding:14px 20px;max-width:1280px;margin:0 auto}
.card{background:#fff;border:1px solid #e4e6eb;border-radius:10px;padding:12px 14px;margin:12px 0}
.card h2{font-size:14.5px;margin:0 0 8px}
.row{display:flex;gap:14px;flex-wrap:wrap}
.row>div{flex:1;min-width:300px}
.chart{width:100%;height:280px}
table{border-collapse:collapse;width:100%;font-size:12px;margin-top:6px}
th,td{border-bottom:1px solid #eee;padding:3px 6px;text-align:left;vertical-align:top}
th{color:#555;font-weight:600;background:#f0f2f5;cursor:pointer;user-select:none;white-space:nowrap;position:relative}
th:hover{background:#e6eaf2}
th.sorted{background:#dde6ff;color:#1a3fa0}
th .arr{color:#8a94a6;font-size:10px;margin-left:3px}
th.sorted .arr{color:#2f54eb}
td{word-break:break-word;overflow-wrap:anywhere}
td.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
td [title]{cursor:help}
.warn{color:#c0392b;font-weight:600}
@media print{header{position:static}.filters{display:none}}
</style></head><body>
<header>
<h1>Портфель всех счетов — анализ</h1>
<div id="hdr"></div>
<div class="filters" id="filters"></div>
</header><main>
<div class="card"><h2>1. Распределение по видам активов</h2>
<div class="row"><div class="chart" id="c-mix"></div><div id="t-mix"></div></div></div>
<div class="card"><h2>2. Облигации: выпуски по эмитентам</h2>
<div class="chart" id="c-iss" style="height:360px"></div><div id="t-iss"></div></div>
<div class="card"><h2>3. Вид купона: фикс / флоатер / линкер</h2>
<div class="row"><div class="chart" id="c-kind"></div><div id="t-kind"></div></div></div>
<div class="card"><h2>4. Привязка номинала и выплат (валюта, индексация)</h2>
<div class="row"><div class="chart" id="c-link"></div><div id="t-link"></div></div></div>
<div class="card"><h2>5. Кредитные рейтинги</h2>
<div class="row"><div class="chart" id="c-rating"></div><div id="t-rating"></div></div></div>
<div class="card"><h2>6. Сектора</h2>
<div class="row"><div class="chart" id="c-sector"></div><div id="t-sector"></div></div></div>
<div class="card"><h2>7. Календарь выплат на неделю <span style="font-weight:400;font-size:11.5px;color:#666">— «Дата» = фактическая выплата эмитента, «Зачисление» = деньги на счёте брокера: НРД перечисляет на следующий рабочий день</span></h2><div id="t-cal-week"></div></div>
<div class="card"><h2>8. Календарь выплат на месяц <span style="font-weight:400;font-size:11.5px;color:#666">— группировка по дате зачисления (НРД Д+1)</span></h2>
<div class="chart" id="c-cal" style="height:220px"></div><div id="t-cal-month"></div></div>
<div class="card"><h2>9. Корпоративные действия и крупные выплаты</h2>
<div class="filters" id="t-actions-filters" style="margin-bottom:6px">
<button data-act="all" class="on">Все выпуски эмитентов</button><button data-act="port">Только портфель</button>
</div>
<div style="font-size:11.5px;color:#666;margin-bottom:4px">Выпуски вне портфеля: сумма — обязательство эмитента по ВСЕМУ выпуску (тираж &times; номинал) в валюте выпуска.</div>
<div id="t-actions"></div></div>
<div class="card"><h2>10. Даты пересмотра кредитных рейтингов</h2><div id="t-reviews"></div></div>
<div class="card"><h2>11. Все позиции среза</h2><div id="t-pos"></div></div>
</main>
<script>
const DATA=${data};
const labels=DATA.labels;
const box=document.getElementById('filters');
for(const k of DATA.order){const b=document.createElement('button');b.dataset.filter=k;b.textContent=labels[k]||k;box.appendChild(b);}
let cur='all';
${RENDER_JS}
</script></body></html>`;
}

// ---------- main ----------
