#!/usr/bin/env node
// Навигатор по docs/research/moex-api-bonds.md — справочнику ISS Мосбиржи по облигациям.
// Документ ~272 КБ / 800 строк, строки местами по 3–5 тыс. знаков, поэтому читать его
// целиком нельзя: скрипт выдаёт ровно нужный кусок, обрезая строки.
//
//   node doc-find.mjs --list                       все разделы с номерами строк и объёмом
//   node doc-find.mjs --section 7.4                раздел целиком (с подразделами)
//   node doc-find.mjs --grep "оферта" [--all]      поиск по тексту, с указанием раздела
//   node doc-find.mjs --pitfall 62                 пункт §9 целиком
//   node doc-find.mjs --pitfalls                   индекс всех пунктов §9 (номер + тема)
//   node doc-find.mjs --stats                      размеры разделов (что где лежит по объёму)
//
// Опции: --max N (обрезка строки, по умолчанию 300, 0 = без обрезки), --limit N (число совпадений),
//        --doc <путь> (если справочник не найден от текущего каталога вверх).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_REL = 'docs/research/moex-api-bonds.md';

function findDoc(explicit) {
  if (explicit) return explicit;
  const candidates = [];
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    candidates.push(path.join(dir, DEFAULT_REL));
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  // сам скрипт лежит в <repo>/.workbuddy-ai/skills/<skill>/scripts/ — репозиторий в 4 уровнях выше
  const here = path.dirname(fileURLToPath(import.meta.url));
  candidates.push(path.join(here, '..', '..', '..', '..', DEFAULT_REL));
  for (const p of candidates) if (fs.existsSync(p)) return path.normalize(p);
  throw new Error('Справочник не найден: ' + DEFAULT_REL + '. Укажите --doc <путь>.');
}

const argv = process.argv.slice(2);
const opt = { max: 300, limit: 40, all: false };
let mode = null, arg = null, docArg = null;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--doc') docArg = argv[++i];
  else if (a === '--max') opt.max = Number(argv[++i]);
  else if (a === '--limit') opt.limit = Number(argv[++i]);
  else if (a === '--all') opt.all = true;
  else if (a.startsWith('--')) { mode = a.slice(2); if (argv[i + 1] && !argv[i + 1].startsWith('--')) arg = argv[++i]; }
  else if (!arg) arg = a;
}

if (!mode) {
  console.log(`usage: node doc-find.mjs --list | --section <7.4|9> | --grep <regex> | --pitfall <N> | --pitfalls | --stats
       [--max N] [--limit N] [--all] [--doc путь]`);
  process.exit(1);
}

const docPath = findDoc(docArg);
const raw = fs.readFileSync(docPath, 'utf8');
const lines = raw.split(/\r?\n/);
const docDir = path.dirname(docPath);

const cut = (s) => (opt.max > 0 && s.length > opt.max ? s.slice(0, opt.max).replace(/\s+$/, '') + ` …[+${s.length - opt.max} зн.]` : s);
const head = (t, extra = '') => console.log(`\n\u001b[1m${t}\u001b[0m${extra ? '  ' + extra : ''}`);

// ---- карта заголовков -------------------------------------------------------
const heads = [];
lines.forEach((l, i) => {
  const m = l.match(/^(#{1,4})\s+(.+?)\s*$/);
  if (m) heads.push({ i, lvl: m[1].length, title: m[2] });
});
const endsAt = (k) => {
  for (let j = k + 1; j < heads.length; j++) if (heads[j].lvl <= heads[k].lvl) return heads[j].i;
  return lines.length;
};
const sizeOf = (a, b) => Buffer.byteLength(lines.slice(a, b).join('\n'), 'utf8');
const kb = (n) => (n / 1024).toFixed(1) + ' КБ';

function sectionOf(lineIdx) {
  let found = null;
  for (const h of heads) { if (h.i <= lineIdx) found = h; else break; }
  return found;
}

// ---- §9: пункты нумерованного списка --------------------------------------
const s9 = heads.find((h) => /^##\s*9\./.test(lines[h.i] + '') || /^9\.\s/.test(h.title));
const s9Start = s9 ? s9.i : -1;
const s9End = s9 ? endsAt(heads.indexOf(s9)) : -1;
const pitfallLines = [];
if (s9) {
  for (let i = s9Start + 1; i < s9End; i++) {
    const m = lines[i].match(/^(\d+)\.\s+(.*)$/);
    if (m) pitfallLines.push({ n: Number(m[1]), i });
  }
}
const pitfallTitle = (s) => {
  const b = s.match(/\*\*(.+?)\*\*/);
  const t = (b ? b[1] : s).replace(/\s+/g, ' ').trim();
  return t.length > 160 ? t.slice(0, 160) + '…' : t;
};

// ---- режимы ---------------------------------------------------------------
if (mode === 'list' || mode === 'toc') {
  console.log(`\u001b[1m${docPath}\u001b[0m  ${lines.length} строк, ${kb(Buffer.byteLength(raw, "utf8"))}`);
  for (let k = 0; k < heads.length; k++) {
    const h = heads[k], b = endsAt(k);
    const pad = '  '.repeat(h.lvl - 1);
    console.log(`${String(h.i + 1).padStart(4)}  ${pad}${h.title}  \u001b[2m(${b - h.i} стр., ${kb(sizeOf(h.i, b))})\u001b[0m`);
  }
}

else if (mode === 'stats') {
  console.log(`\u001b[1m${docPath}\u001b[0m  ${lines.length} строк, ${kb(Buffer.byteLength(raw, "utf8"))}`);
  const rows = [];
  for (let k = 0; k < heads.length; k++) {
    if (heads[k].lvl > 2) continue;
    const b = endsAt(k);
    rows.push({ t: heads[k].title, n: b - heads[k].i, bytes: sizeOf(heads[k].i, b), line: heads[k].i + 1 });
  }
  rows.sort((a, b) => b.bytes - a.bytes);
  for (const r of rows) console.log(`${kb(r.bytes).padStart(9)}  ${String(r.n).padStart(4)} стр.  стр.${String(r.line).padStart(4)}  ${r.t}`);
}

else if (mode === 'section') {
  if (!arg) throw new Error('--section требует номер, например 7.4 или 9');
  const want = String(arg).replace(/^§/, '').trim();
  let k = heads.findIndex((h) => h.title === want || h.title.startsWith(want + ' ') || h.title.startsWith(want + '.'));
  if (k < 0) k = heads.findIndex((h) => h.title.toLowerCase().includes(want.toLowerCase()));
  if (k < 0) throw new Error(`Раздел «${want}» не найден. Список: --list`);
  const b = endsAt(k);
  head(`${heads[k].title}`, `стр. ${heads[k].i + 1}${b > heads[k].i + 1 ? "–" + b : ""}, ${kb(sizeOf(heads[k].i, b))}`);
  if (sizeOf(heads[k].i, b) > 24000) console.log('  \u001b[2m(раздел большой: точечно — --pitfalls / --pitfall N / --grep)\u001b[0m');
  for (let i = heads[k].i; i < b; i++) if (lines[i].trim()) console.log(cut(lines[i]));
}

else if (mode === 'grep') {
  if (!arg) throw new Error('--grep требует regex');
  let re;
  try { re = new RegExp(arg, 'i'); } catch { re = new RegExp(arg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); }
  const hits = [];
  lines.forEach((l, i) => { if (re.test(l)) hits.push(i); });
  if (!hits.length) { console.log(`Нет совпадений по «${arg}»`); process.exit(0); }
  console.log(`Совпадений: ${hits.length}${opt.all ? '' : `, показано ${Math.min(opt.limit, hits.length)} (--all — все)`}`);
  let lastSec = null;
  for (const i of hits.slice(0, opt.all ? hits.length : opt.limit)) {
    const sec = sectionOf(i);
    if (sec !== lastSec) { console.log(`\n\u001b[1m§ ${sec ? sec.title : '(без раздела)'}\u001b[0m`); lastSec = sec; }
    // обрезаем вокруг совпадения, а не только хвост — иначе совпадение в конце длинной строки теряется
    let s = lines[i];
    const m = s.match(re);
    if (opt.max > 0 && s.length > opt.max && m && m.index > opt.max * 0.6) {
      const from = Math.max(0, m.index - Math.floor(opt.max * 0.4));
      s = '…' + s.slice(from, from + opt.max) + ` …[строка ${s.length} зн.]`;
    } else s = cut(s);
    console.log(`  ${String(i + 1).padStart(4)}: ${s}`);
  }
  if (!opt.all && hits.length > opt.limit) console.log(`\n…ещё ${hits.length - opt.limit} совпадений (--limit ${hits.length} или --all)`);
}

else if (mode === 'pitfalls') {
  if (!pitfallLines.length) throw new Error('Раздел §9 с нумерованными пунктами не найден');
  console.log(`\u001b[1m§9 Подводные камни\u001b[0m — ${pitfallLines.length} пунктов, стр. ${s9Start + 1}–${s9End}`);
  for (const p of pitfallLines) console.log(`${String(p.n).padStart(3)}. ${pitfallTitle(lines[p.i].replace(/^\d+\.\s+/, ''))}  \u001b[2m[стр.${p.i + 1}]\u001b[0m`);
}

else if (mode === 'pitfall') {
  const n = Number(arg);
  const p = pitfallLines.find((x) => x.n === n);
  if (!p) throw new Error(`Пункта §9.${n} нет. Всего: ${pitfallLines.length}. Список: --pitfalls`);
  const next = pitfallLines.find((x) => x.i > p.i);
  const b = next ? next.i : s9End;
  head(`§9.${n}`, `стр. ${p.i + 1}${b > p.i + 1 ? "–" + b : ""}`);
  for (let i = p.i; i < b; i++) if (lines[i].trim()) console.log(cut(lines[i]));
}

else throw new Error(`Неизвестный режим --${mode}`);
