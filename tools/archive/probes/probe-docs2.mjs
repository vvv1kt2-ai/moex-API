// Уточнение: привязка PDF-ссылок к названиям на странице a2193, /iss/reference/, доступность PDF.
import { getHtml, iss, sleep } from '../../iss-lib.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';

mkdirSync('probe-out', { recursive: true });
const out = [];
const L = (...a) => out.push(a.join(' '));

// 1) якоря с текстом
const page = await getHtml('https://www.moex.com/a2193');
const anchors = [...page.text.matchAll(/<a[^>]+href="(https?:\/\/fs\.moex\.com[^"]+|https?:\/\/iss\.moex\.com[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
L('ANCHORS на a2193 (fs.moex.com и iss.moex.com):');
for (const m of anchors) {
  const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  L('  ', m[1], ' => ', text || '(без текста)');
}

// 2) /iss/reference/
const ref = await iss('/reference/');
L('\n/iss/reference/ STATUS:', ref.status, ref.json ? 'JSON' : '');
if (ref.json) L('blocks:', Object.keys(ref.json).join(', '));
// reference — это HTML SPA, проверим через getHtml
try {
  const r2 = await getHtml('https://iss.moex.com/iss/reference/');
  L('/iss/reference/ HTML STATUS:', r2.status, 'TITLE:', r2.text.match(/<title>([\s\S]*?)<\/title>/i)?.[1]?.trim());
  L('/iss/reference/ LENGTH:', r2.text.length);
} catch (e) { L('/iss/reference/ HTML FAIL:', e.message); }

// 3) PDF с браузерными заголовками
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
for (const u of ['https://fs.moex.com/files/6523', 'https://fs.moex.com/files/6524', 'https://fs.moex.com/files/7800/', 'https://fs.moex.com/f/3499/agreement.pdf']) {
  for (const attempt of ['https-browser', 'http']) {
    try {
      const url = attempt === 'http' ? u.replace('https://', 'http://') : u;
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/pdf,*/*', Referer: 'https://www.moex.com/a2193' }, redirect: 'follow' });
      L(`PDF ${attempt} ${u} -> ${res.status} ${res.headers.get('content-type')} len=${res.headers.get('content-length')} final=${res.url}`);
      if (res.body) await res.body.cancel();
      break;
    } catch (e) {
      L(`PDF ${attempt} ${u} -> FAIL ${e.message}`);
    }
    await sleep(150);
  }
}

writeFileSync('probe-out/probe-docs2.log', out.join('\n'), 'utf8');
console.log('DONE probe-out/probe-docs2.log');
