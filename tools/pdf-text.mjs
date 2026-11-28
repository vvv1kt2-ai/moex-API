// pdf-text.mjs — извлечение текста из PDF без внешних зависимостей.
//
// Зачем: условия выпусков приходят презентациями (PDF), а читать их надо в терминале.
// Внешних библиотек нет (pypdf не ставится, npm-пакеты недоступны) — разбираем PDF сами:
// объекты, сжатые объектные потоки (ObjStm), FlateDecode через zlib, Identity-H и ToUnicode-CMap.
//
// Запуск:
//   node tools/pdf-text.mjs <файл.pdf>                 текст постранично, строки по координате Y
//   node tools/pdf-text.mjs <файл.pdf> --grep "купон"  только строки с совпадением
//   node tools/pdf-text.mjs <файл.pdf> --raw           без разбивки на строки (поток текста)
//   node tools/pdf-text.mjs <файл.pdf> --dump 3        дамп потоков 3-й страницы (отладка)
//   node tools/pdf-text.mjs <файл.pdf> --fonts         какие шрифты и есть ли ToUnicode (отладка)
//
// Ограничения: FlateDecode и «голые» потоки; картинки/сканы не распознаёт (нет OCR).
// Шрифт без ToUnicode читается как есть (однобайтовые — по WinAnsi).

import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';

const argv = process.argv.slice(2);
const file = argv.find((a) => !a.startsWith('--'));
const flag = (name) => argv.includes('--' + name);
const opt = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
if (!file) {
  console.error('Укажите файл: node tools/pdf-text.mjs <файл.pdf> [--grep "текст"] [--raw] [--dump N] [--fonts]');
  process.exit(1);
}

const buf = readFileSync(file);
const raw = buf.toString('latin1');

// ================= 1. объекты (включая сжатые ObjStm) =================
const objects = new Map(); // номер → { body, stream }

function scanTopLevel() {
  const starts = [];
  const re = /(?:^|[\s>])(\d+)\s+(\d+)\s+obj\b/g;
  let m;
  while ((m = re.exec(raw))) starts.push({ num: +m[1], at: m.index + (m[0].length - m[0].trimStart().length), bodyAt: re.lastIndex });
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1].at : raw.length;
    const chunk = raw.slice(starts[i].bodyAt, end);
    const sIdx = chunk.indexOf('stream');
    let body = chunk, stream = null;
    if (sIdx >= 0 && !/^\s*(<<|endobj)/.test(chunk.slice(0, sIdx).trim() === '' ? '' : '')) {
      const before = chunk.slice(0, sIdx);
      if (/\/Length|\/Filter|\/Type|\/N\b|\/First/.test(before)) {
        body = before;
        let s = starts[i].bodyAt + sIdx + 6;
        if (raw[s] === '\r') s++;
        if (raw[s] === '\n') s++;
        const lenM = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(before);
        let e;
        if (lenM) e = s + +lenM[1];
        else {
          const lenRef = /\/Length\s+(\d+)\s+\d+\s+R/.exec(before);
          e = lenRef && objects.get(+lenRef[1]) ? s + parseInt(objects.get(+lenRef[1]).body.trim(), 10) : raw.indexOf('endstream', s);
        }
        stream = buf.subarray(s, Math.min(e, buf.length));
      }
    }
    objects.set(starts[i].num, { body, stream });
  }
}

const inflateBuf = (o) => {
  if (!o?.stream) return null;
  const filters = (/\/Filter\s*(\[[^\]]*\]|\/\w+)/.exec(o.body) || [])[1] || '';
  if (/DCTDecode|JPXDecode|CCITTFaxDecode/.test(filters)) return null;
  try { return /FlateDecode/.test(filters) || o.stream[0] === 0x78 ? zlib.inflateSync(o.stream) : null; } catch { return null; }
};

/** Разворачивает /ObjStm: внутри лежат остальные объекты (в т.ч. шрифты и ToUnicode) */
function expandObjectStreams() {
  const streams = [...objects.entries()].filter(([, o]) => /\/ObjStm/.test(o.body));
  for (const [num, o] of streams) {
    const data = inflateBuf(o);
    if (!data) continue;
    const n = +((/\/N\s+(\d+)/.exec(o.body) || [])[1] || 0);
    const first = +((/\/First\s+(\d+)/.exec(o.body) || [])[1] || 0);
    const text = data.toString('latin1');
    const pairs = [...text.slice(0, first).matchAll(/(\d+)\s+(\d+)/g)].map((m) => [+m[1], +m[2]]);
    for (let i = 0; i < Math.min(pairs.length, n); i++) {
      const [onum, off] = pairs[i];
      if (objects.has(onum) && objects.get(onum).stream) continue;
      const endOff = i + 1 < Math.min(pairs.length, n) ? pairs[i + 1][1] : text.length - first;
      const body = text.slice(first + off, first + endOff);
      const sIdx = body.indexOf('stream');
      let b = body, st = null;
      if (sIdx >= 0) {
        b = body.slice(0, sIdx);
        let s = first + off + sIdx + 6;
        if (text[s] === '\r') s++;
        if (text[s] === '\n') s++;
        const lenM = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(b);
        const e = lenM ? s + +lenM[1] : text.indexOf('endstream', s);
        st = data.subarray(s, Math.min(e, data.length));
      }
      objects.set(onum, { body: b, stream: st, inObjStm: true });
    }
  }
}

scanTopLevel();
expandObjectStreams();

/** Разрешает ссылку «12 0 R» в объект */
const resolve = (ref) => {
  if (!ref) return null;
  if (typeof ref === 'object') return ref;
  const m = /(\d+)\s+\d+\s+R/.exec(String(ref));
  return m ? objects.get(+m[1]) : null;
};

// ================= 2. ToUnicode-CMap =================
const hexToStr = (h) => {
  let s = h.replace(/\s+/g, '');
  if (s.length % 4) s = s.padStart(Math.ceil(s.length / 4) * 4, '0');
  let out = '';
  for (let i = 0; i < s.length; i += 4) out += String.fromCharCode(parseInt(s.slice(i, i + 4), 16));
  return out;
};

function parseCMap(text) {
  const map = new Map();
  if (!text) return map;
  for (const blk of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const p of blk[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) map.set(parseInt(p[1], 16), hexToStr(p[2]));
  }
  for (const blk of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const r of blk[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(\[[\s\S]*?\]|<[0-9A-Fa-f]+>)/g)) {
      const lo = parseInt(r[1], 16), hi = parseInt(r[2], 16);
      if (r[3].startsWith('[')) {
        [...r[3].matchAll(/<([0-9A-Fa-f]+)>/g)].forEach((x, i) => { if (lo + i <= hi) map.set(lo + i, hexToStr(x[1])); });
      } else {
        const base = hexToStr(r[3].slice(1, -1));
        const cp = base.length ? base.codePointAt(0) : 0;
        for (let c = lo; c <= hi && c - lo < 65536; c++) map.set(c, String.fromCodePoint(cp + (c - lo)));
      }
    }
  }
  return map;
}

// WinAnsi отличается от latin1 в диапазоне 0x80–0x9F
const WINANSI = { 0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡', 0x88: 'ˆ', 0x89: '‰', 0x8a: 'Š', 0x8b: '‹', 0x8c: 'Œ', 0x8e: 'Ž', 0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—', 0x98: '˜', 0x99: '™', 0x9a: 'š', 0x9b: '›', 0x9c: 'œ', 0x9e: 'ž', 0x9f: 'Ÿ' };

/** Сбалансированный словарь <<…>> или ссылка «N 0 R», начиная с позиции i */
function balancedAt(s, i) {
  if (s.startsWith('<<', i)) {
    let depth = 0, j = i;
    while (j < s.length) {
      if (s.startsWith('<<', j)) { depth++; j += 2; continue; }
      if (s.startsWith('>>', j)) { depth--; j += 2; if (!depth) return s.slice(i, j); continue; }
      j++;
    }
    return null;
  }
  const m = /^(\d+)\s+\d+\s+R/.exec(s.slice(i));
  return m ? m[0] : null;
}

/**
 * Значение ключа словаря. Нежадный `<<…>>` тут не годится: в /Resources первым идёт
 * /ExtGState с собственным `>>`, и нежадный захват обрезал бы словарь до шрифтов.
 */
function dictValue(s, key) {
  const m = new RegExp('/' + key + '\\s*').exec(s);
  if (!m) return null;
  return balancedAt(s, m.index + m[0].length);
}

/** Словарь шрифтов страницы: имя ресурса → { cmap, twoByte, winansi, base } */
function fontMaps(resDictRef) {
  const out = new Map();
  let resBody = resDictRef;
  if (!/^<</.test(resBody)) { const o = resolve(resDictRef); resBody = o ? o.body : ''; }
  const fontBlk = dictValue(resBody, 'Font');
  if (!fontBlk) return out;
  let dict = fontBlk;
  if (!dict.startsWith('<<')) { const o = resolve(dict); dict = o ? o.body : ''; }
  for (const f of dict.matchAll(/\/([A-Za-z0-9#+._-]+)\s+(\d+)\s+\d+\s+R/g)) {
    const fontObj = objects.get(+f[2]);
    if (!fontObj) continue;
    const isType0 = /\/Subtype\s*\/Type0/.test(fontObj.body);
    let cmap = null;
    const tu = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(fontObj.body);
    if (tu) { const c = objects.get(+tu[1]); if (c) cmap = parseCMap(inflateBuf(c)?.toString('latin1') || ''); }
    if (!cmap && isType0) {
      const desc = dictValue(fontObj.body, 'DescendantFonts');
      const dRef = desc && /(\d+)\s+\d+\s+R/.exec(desc);
      if (dRef) {
        const d = objects.get(+dRef[1]);
        const tu2 = d && /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(d.body);
        if (tu2) { const c = objects.get(+tu2[1]); if (c) cmap = parseCMap(inflateBuf(c)?.toString('latin1') || ''); }
      }
    }
    const enc = dictValue(fontObj.body, 'Encoding') || '';
    const encBody = /^<</.test(enc) ? enc : (resolve(enc)?.body || '');
    const winansi = /WinAnsiEncoding/.test(enc) || /WinAnsiEncoding/.test(encBody);
    out.set(f[1], { cmap, twoByte: isType0, winansi, base: (/\/BaseFont\s*\/([^\s/>]+)/.exec(fontObj.body) || [])[1] || '?' });
  }
  return out;
}

// ================= 3. страницы =================
const pages = [];
for (const [num, obj] of objects) {
  if (!/\/Type\s*\/Page[^s]/.test(obj.body)) continue;
  const contents = dictValue(obj.body, 'Contents') || '';
  const refs = [...contents.matchAll(/(\d+)\s+\d+\s+R/g)].map((m) => +m[1]);
  const resources = dictValue(obj.body, 'Resources') || '';
  pages.push({ num, resources, refs });
}

if (flag('fonts')) {
  console.log(`# страниц: ${pages.length}, объектов в карте: ${objects.size}`);
  const all = new Map();
  for (const p of pages) for (const [name, info] of fontMaps(p.resources)) all.set(name, info);
  for (const [name, i] of all) console.log(`  /${name.padEnd(6)} ${i.base.padEnd(34)} ${i.twoByte ? 'Type0(2 байта)' : 'simple(1 байт)'} ToUnicode: ${i.cmap ? i.cmap.size + ' кодов' : 'НЕТ'}`);
  process.exit(0);
}

// ================= 4. токенизатор контента =================
function tokenize(content) {
  const out = [];
  let i = 0;
  while (i < content.length) {
    const ch = content[i];
    if (ch === '(') {
      let depth = 1, j = i + 1, s = '';
      while (j < content.length && depth > 0) {
        const c = content[j];
        if (c === '\\') { s += c + (content[j + 1] ?? ''); j += 2; continue; }
        if (c === '(') depth++;
        else if (c === ')') { depth--; if (depth === 0) break; }
        s += c; j++;
      }
      out.push({ t: 'lit', v: s }); i = j + 1; continue;
    }
    if (ch === '<' && content[i + 1] !== '<') {
      const j = content.indexOf('>', i);
      if (j < 0) break;
      out.push({ t: 'hex', v: content.slice(i + 1, j) }); i = j + 1; continue;
    }
    if (ch === '<' && content[i + 1] === '<') {
      // словарь — пропускаем до сбалансированного >>
      let depth = 0, j = i;
      while (j < content.length) { if (content.startsWith('<<', j)) { depth++; j += 2; continue; } if (content.startsWith('>>', j)) { depth--; j += 2; if (!depth) break; continue; } j++; }
      i = j; continue;
    }
    if (ch === '/') {
      const m = /^\/([^\s/<>\[\]()]*)/.exec(content.slice(i));
      out.push({ t: 'name', v: m ? m[1] : '' }); i += m ? m[0].length : 1; continue;
    }
    if (ch === '[') { out.push({ t: 'arr_start' }); i++; continue; }
    if (ch === ']') { out.push({ t: 'arr_end' }); i++; continue; }
    const num = /^[-+]?[\d.]+/.exec(content.slice(i));
    if (num) { out.push({ t: 'num', v: parseFloat(num[0]) }); i += num[0].length; continue; }
    const op = /^[A-Za-z'"*]+/.exec(content.slice(i));
    if (op) { out.push({ t: 'op', v: op[0] }); i += op[0].length; continue; }
    i++;
  }
  return out;
}

const unescapeLit = (s) => s
  .replace(/\\([nrtbf()\\])/g, (_, c) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[c] ?? c))
  .replace(/\\([0-7]{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));

/** Текст из потока: собирает строки по смене координаты Y */
function textFromStream(content, fmap) {
  const toks = tokenize(content);
  const lines = [];
  let line = '';
  let cur = null; // { cmap, twoByte, winansi }
  let x = 0, y = 0, lineX = 0, lineY = 0, lastY = null;
  let operands = [], inArr = false, arr = [];
  let fontSize = 10;

  const show = (str) => {
    if (lastY === null || Math.abs(y - lastY) > 2.5) {
      if (line.trim()) lines.push(line);
      line = '';
      lastY = y;
    }
    line += str;
  };
  const decodeTok = (t) => {
    if (!cur) return t.t === 'hex' ? hexToStr(t.v) : unescapeLit(t.v);
    if (t.t === 'hex') {
      const h = t.v.replace(/\s+/g, '');
      let s = '';
      if (cur.twoByte || !cur.cmap) {
        for (let i = 0; i + 4 <= h.length; i += 4) {
          const code = parseInt(h.slice(i, i + 4), 16);
          s += (cur.cmap?.get(code)) ?? String.fromCharCode(code);
        }
      } else {
        for (let i = 0; i + 2 <= h.length; i += 2) {
          const code = parseInt(h.slice(i, i + 2), 16);
          s += cur.cmap.get(code) ?? '';
        }
      }
      return s;
    }
    const lit = unescapeLit(t.v);
    if (cur.cmap) return [...lit].map((c) => cur.cmap.get(c.charCodeAt(0)) ?? c).join('');
    if (cur.winansi) return [...lit].map((c) => WINANSI[c.charCodeAt(0)] ?? c).join('');
    return lit;
  };

  for (const t of toks) {
    if (t.t === 'arr_start') { inArr = true; arr = []; continue; }
    if (t.t === 'arr_end') { inArr = false; operands.push({ arr }); continue; }
    if (inArr) { arr.push(t); continue; }
    if (t.t !== 'op') { operands.push(t); continue; }
    const nums = operands.filter((o) => o.t === 'num').map((o) => o.v);
    switch (t.v) {
      case 'Tf': {
        const nm = operands.find((o) => o.t === 'name');
        if (nm) cur = fmap.get(nm.v) ?? null;
        if (nums.length) fontSize = Math.abs(nums[nums.length - 1]);
        break;
      }
      case 'Tm': if (nums.length >= 6) { x = nums[4]; y = nums[5]; lineX = x; lineY = y; } break;
      case 'Td': case 'TD': if (nums.length >= 2) { lineX += nums[0]; lineY += nums[1]; x = lineX; y = lineY; } break;
      case 'T*': y = lineY; if (line.trim()) { lines.push(line); line = ''; } lastY = null; break;
      case 'TL': break;
      case 'Tj': case "'": case '"': {
        const s = operands.find((o) => o.t === 'lit' || o.t === 'hex');
        if (s) show(decodeTok(s));
        break;
      }
      case 'TJ': {
        const a = operands.find((o) => o.arr);
        if (a) for (const it of a.arr) { if (it.t === 'num') { if (it.v < -180) line += ' '; } else show(decodeTok(it)); }
        break;
      }
      case 'ET': if (line.trim()) { lines.push(line); line = ''; } lastY = null; break;
      default: break;
    }
    operands = [];
  }
  if (line.trim()) lines.push(line);
  return lines;
}

// ================= 5. вывод =================
if (opt('dump', null)) {
  const n = +opt('dump', '1');
  const p = pages[n - 1];
  if (!p) { console.error(`страницы ${n} нет (всего ${pages.length})`); process.exit(1); }
  for (const r of p.refs) {
    const o = objects.get(r);
    const c = inflateBuf(o);
    console.log(`\n===== объект ${r} =====`);
    console.log(c ? c.toString('latin1').slice(0, 4000) : `(нет потока; body: ${String(o?.body).slice(0, 400)})`);
  }
  process.exit(0);
}

const pageLines = pages.map((p, i) => {
  const fmap = fontMaps(p.resources);
  const lines = [];
  for (const r of p.refs) {
    const o = objects.get(r);
    const c = o && inflateBuf(o);
    if (c) lines.push(...textFromStream(c.toString('latin1'), fmap));
  }
  return { page: i + 1, lines: lines.map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean) };
});

const grep = opt('grep', null);
if (grep) {
  const re = new RegExp(grep, 'i');
  let n = 0;
  for (const p of pageLines) {
    const hits = p.lines.filter((l) => re.test(l));
    if (hits.length) { console.log(`\n--- стр. ${p.page} ---`); for (const h of hits) { console.log('  ' + h); n++; } }
  }
  if (!n) console.log(`Совпадений с «${grep}» нет.`);
  process.exit(0);
}

console.log(`# ${file}`);
console.log(`# страниц: ${pages.length}, объектов: ${objects.size}`);
for (const p of pageLines) {
  console.log(`\n========== страница ${p.page} ==========`);
  console.log(flag('raw') ? p.lines.join(' ') : p.lines.join('\n'));
}
