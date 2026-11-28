#!/usr/bin/env node
/* Дымовой тест HTML-отчёта portfolio-report.mjs:
   вытаскивает клиентский <script> из готового HTML, исполняет его с DOM-заглушками,
   проверяет отсутствие NaN/undefined в сгенерированном DOM и переключение фильтров.
   Использование: node tools/smoke_portfolio_html.mjs [data/portfolio-report.html] */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const htmlPath = process.argv[2] || resolve(here, '..', 'data', 'portfolio-report.html');
const html = readFileSync(htmlPath, 'utf8');

const m = html.match(/<script>\n(const DATA=[\s\S]*?)<\/script><\/body>/);
if (!m) { console.error('FAIL: клиентский <script> не найден'); process.exit(1); }
const code = m[1];
// данные отчёта: первая строка клиентского скрипта — const DATA={...}; (JSON одной строкой)
const DATAParsed = JSON.parse(code.split('\n')[0].replace(/^const DATA=/, '').replace(/;\s*$/, ''));

// ---- DOM-заглушки ----
const nodes = new Map();          // id -> элемент
const allEls = [];                // все созданные элементы (для выгрузки HTML)
function mkEl(tag) {
    const el = {
        tagName: tag, children: [], textContent: '', dataset: {}, style: {},
        classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
        _id: null, _html: '', _ths: null, _tbody: null,
        width: 0, height: 0,
        appendChild(c) { this.children.push(c); return c; },
        addEventListener() {}, removeEventListener() {},
        setAttribute(k, v) { if (k === 'id') this._id = v; }, getAttribute(k) { return this._id; },
        getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 360 }; },
        querySelector(sel) {
            if (sel === 'tbody') return this._tbody;
            return null;
        },
        querySelectorAll(sel) {
            if (sel === 'th') return this._ths || [];
            if (sel === 'td') return [];
            return [];
        },
    };
    Object.defineProperty(el, 'innerHTML', {
        get() { return this._html; },
        set(v) {
            this._html = v;
            if (/<th[\s>]/.test(v)) {
                // сколько <th> — столько и заголовков-стабов, с текстом из разметки
                const labels = [...v.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map(m => m[1]);
                const n = labels.length;
                this._ths = [];
                for (let i = 0; i < n; i++) {
                    const th = mkEl('th'); th._parent = this; th._html = labels[i] || '';
                    this._ths.push(th);
                }
                if (this._parent && !this._parent._ths) this._parent._ths = this._ths;
            } else this._ths = null;
            if (/<tbody[\s>]/.test(v)) {
                this._tbody = mkEl('tbody'); this._tbody._parent = this;
                allEls.push(this._tbody);
            } else this._tbody = null;
            if (/<tr[\s>]/.test(v) && this._parent && this._parent._ths) {
                // строка: каждой ячейке-стабу повесим onclick от заголовка,
                // чтобы клик по th в тесте реально сортировал
                const parent = this._parent;
                for (const th of parent._ths) if (th.onclick) th._wired = true;
            }
        },
    });
    allEls.push(el);
    return el;
}
const byId = id => { if (!nodes.has(id)) { const e = mkEl('div'); e._id = id; nodes.set(id, e); } return nodes.get(id); };
const buttons = [];
const document = {
  getElementById: byId,
  createElement: mkEl,
  querySelectorAll(sel) {
    if (sel === '[data-filter]') return buttons;
    return [];
  },
  addEventListener() {},
  body: mkEl('body'),
};
const charts = [];
const chartsMap = new Map();
const echarts = {
  init(el) {
    const ch = { el, options: [], setOption(o) { this.options.push(o); }, resize() {}, dispose() {} };
    charts.push(ch); chartsMap.set(el, ch);
    return ch;
  },
  getInstanceByDom() { return null; },
};
const window = { addEventListener() {}, echarts, navigator: { userAgent: 'smoke' }, open() {} };

// исполняем клиентский код (const DATA объявляется внутри него самого)
const fn = new Function('document', 'echarts', 'window', 'navigator',
  code + '\n;return typeof render === "function" ? render : null;');
// buttons заполняются внутри через querySelectorAll('[data-filter]') — подделать нельзя,
// поэтому передаём фиктивные кнопки и вешаем onclick как настоящие
// фильтры берём из данных отчёта: набор счетов у каждого свой, хардкод тут не нужен
const btnAll = DATAParsed.order.map(f => {
  const b = mkEl('button'); b.dataset.filter = f; return b;
});
document.querySelectorAll = sel => (sel === '[data-filter]' ? btnAll : []);
// DOMContentLoaded колбэк нужно запустить вручную
let domReady = null;
document.addEventListener = (ev, cb) => { if (ev === 'DOMContentLoaded') domReady = cb; };

const renderFn = fn(document, echarts, window, window.navigator);
if (typeof renderFn !== 'function') { console.error('FAIL: render не определена'); process.exit(1); }
if (typeof domReady !== 'function') { console.error('FAIL: обработчик DOMContentLoaded не зарегистрирован'); process.exit(1); }
domReady(); // как в браузере: вешает onclick на кнопки фильтров и делает первый render()

// ---- прогон: all + каждый фильтр ----
const bad = [];
function dumpEl(el) {
    let out = el._html || '';
    for (const t of (el._ths || [])) out += dumpEl(t);
    if (el._tbody) out += dumpEl(el._tbody);
    return out;
}
function dumpHtml() {
    let out = '';
    for (const [, el] of nodes) out += dumpEl(el);
    return out;
}
function checkSlices() {
    const h = dumpHtml();
    for (const tok of ['NaN', 'undefined', 'null']) {
        if (h.includes(tok)) bad.push(`DOM содержит "${tok}"`);
    }
}
domReady(); // первый render()
checkSlices();
for (const b of btnAll) {
    b.onclick();
    checkSlices();
    if (charts.length === 0) bad.push(`фильтр ${b.dataset.filter}: графики не построены`);
}
// сортировка: клик по заголовку «Стоимость» должен выстроить позиции по убыванию
{
    const tpos = nodes.get('t-pos');
    if (process.env.PE_DEBUG) console.error('tpos html:', tpos && (tpos._html || '').slice(0, 200), '\nths:', tpos && tpos._ths);
    const ths = tpos?._ths || [];
    if (!ths.length) bad.push('таблица позиций: нет заголовков для сортировки');
    else {
        const cost = () => ths.find(t => (t._html || '').includes('Стоимость'));
        const vals = () => [...tpos._tbody._html.matchAll(/<tr>(.*?)<\/tr>/g)]
            .map(m => [...m[1].matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(x => x[1]))
            .map(cells => cells[cells.length - 1])            // последняя колонка — Стоимость
            .map(s => Number(String(s).replace(/[^\d]/g, '')));
        cost().onclick();                                     // числовой столбец -> убывание
        const desc = vals();
        for (let i = 1; i < desc.length; i++) {
            if (desc[i] > desc[i - 1] + 1) { bad.push(`сортировка по Стоимость: ${desc[i - 1]} < ${desc[i]} на позиции ${i}`); break; }
        }
        cost().onclick();                                     // повторный клик -> возрастание
        const asc = vals();
        for (let i = 1; i < asc.length; i++) {
            if (asc[i] < asc[i - 1] - 1) { bad.push(`обратная сортировка по Стоимость: ${asc[i - 1]} > ${asc[i]} на позиции ${i}`); break; }
        }
        const alpha = ths.find(t => (t._html || '').includes('Название')) || ths[0];
        alpha.onclick();                                      // текстовая колонка
        checkSlices();
    }
}
// корпоративные действия: колонки по всем выпускам эмитентов (в т.ч. вне портфеля)
{
    const t = nodes.get('t-actions');
    const labels = (t?._ths || []).map(x => String(x._html || ''));
    for (const want of ['Дата', 'Зачисление', 'Тип', 'Бумага', 'Выпуск', 'Эмитент', 'В портфеле', 'Сумма', 'Детально']) {
        if (!labels.some(l => l.includes(want))) bad.push(`таблица действий: нет колонки «${want}»`);
    }
    const body = t?._tbody?._html || '';
    if (/NaN|undefined/.test(body)) bad.push('таблица действий: NaN/undefined в теле');
}
// календарь выплат: колонка «Зачисление» + порядок НРД (dep >= date, dep — рабочий день)
{
    for (const id of ['t-cal-week', 't-cal-month']) {
        const t = nodes.get(id);
        const labels = (t?._ths || []).map(x => String(x._html || ''));
        for (const want of ['Дата', 'Зачисление', 'Всего']) {
            if (!labels.some(l => l.includes(want))) bad.push(`${id}: нет колонки «${want}»`);
        }
    }
    const R = DATAParsed.datasets.all;
    for (const f of R.flows) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(f.dep || '')) { bad.push(`поток ${f.sec_code}: нет даты зачисления`); break; }
        if (f.dep < f.date) { bad.push(`поток ${f.sec_code}: зачисление раньше выплаты`); break; }
    }
    for (const a of R.actions) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(a.dep || '')) { bad.push(`действие ${a.sec_code}: нет даты зачисления`); break; }
    }
    const dates = R.flows.map(f => f.date);
    const off = dates.filter(d => { const w = new Date(d + 'T00:00:00Z').getUTCDay(); return w === 0 || w === 6; });
    if (off.length) bad.push(`календарь: выплаты на выходной без сдвига: ${off.slice(0, 3).join(', ')}`);
}
if (!dumpHtml().length) bad.push('DOM пуст после рендера');

if (bad.length) {
  console.error('FAIL:');
  for (const b of bad) console.error('  - ' + b);
  process.exit(1);
}
console.log(`SMOKE OK: срезов=${btnAll.length}, графиков построено=${charts.length}, DOM без NaN/undefined`);
