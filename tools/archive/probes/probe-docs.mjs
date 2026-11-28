// Официальная документация: страница https://www.moex.com/a2193 + ссылки на PDF + условия использования.
import { getHtml } from '../../iss-lib.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';

mkdirSync('probe-out', { recursive: true });
const out = [];
const L = (...a) => out.push(a.join(' '));

// 1) страница a2193
const page = await getHtml('https://www.moex.com/a2193');
L('A2193 STATUS:', page.status);
L('A2193 FINAL URL:', page.url);
const title = page.text.match(/<title>([\s\S]*?)<\/title>/i)?.[1]?.trim();
L('A2193 TITLE:', title);

const links = [...new Set([...page.text.matchAll(/https?:\/\/[^"'\s<>)]+/g)].map((m) => m[0]))];
L('\nALL UNIQUE LINKS (' + links.length + '):');
for (const l of links) L('  ', l);

L('\nPDF/FS LINKS:');
const pdfLinks = links.filter((l) => /\.pdf($|\?)|fs\.moex/i.test(l));
if (pdfLinks.length === 0) L('  (не найдены)');
for (const l of pdfLinks) L('  ', l);

// 2) текст страницы, контекст по ключевым словам (условия использования)
const text = page.text
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ')
  .replace(/&amp;/g, '&')
  .replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'")
  .replace(/\s+/g, ' ')
  .trim();
L('\nPAGE TEXT LENGTH:', text.length);
L('\nPAGE TEXT (полностью, до 6000 символов):\n' + text.slice(0, 6000));
for (const kw of ['Reference', 'бесплат', 'использован', 'ограничен', 'лимит', 'коммерческ', 'соглашен', 'запрос']) {
  const re = new RegExp(`.{0,160}${kw}.{0,320}`, 'gi');
  const seen = new Set();
  let n = 0;
  for (const m of text.matchAll(re)) {
    const s = m[0].trim();
    const key = s.slice(0, 80);
    if (seen.has(key)) continue;
    seen.add(key);
    L(`\nCTX[${kw}]: ...${s}...`);
    if (++n >= 4) break;
  }
}

// 3) PDF: только заголовки, без скачивания тела
for (const pdf of pdfLinks.slice(0, 3)) {
  try {
    const res = await fetch(pdf, { method: 'GET', headers: { 'User-Agent': 'Mozilla/5.0' } });
    L('\nPDF HEAD-через-GET:', pdf);
    L('  STATUS:', res.status, 'TYPE:', res.headers.get('content-type'), 'LEN:', res.headers.get('content-length'), 'MODIFIED:', res.headers.get('last-modified'));
    if (res.body) await res.body.cancel();
  } catch (e) {
    L('\nPDF FAIL:', pdf, e.message);
  }
}

writeFileSync('probe-out/probe-docs.log', out.join('\n'), 'utf8');
console.log('DONE probe-out/probe-docs.log, lines:', out.length);
