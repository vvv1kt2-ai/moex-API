// Минимальная библиотека для опроса MOEX ISS API (используется probe-скриптами).
// Запускается в Node.js >= 18 (используется глобальный fetch, OpenSSL вместо SChannel).

export const ISS_BASE = 'https://iss.moex.com';
const UA = 'Mozilla/5.0 (ISS-API research probe; personal use)';

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * GET к ISS. Никогда не бросает исключение: возвращает { url, status, json? , error?, body? }.
 * Сетевые сбои («fetch failed») и 5xx повторяются: ISS периодически рвёт соединения на массовых
 * запросах, разовый обрыв не должен ронять прогон. retries — число ПОВТОРОВ (по умолчанию 3).
 */
export async function iss(path, params = {}, { retries = 3, backoffMs = 600 } = {}) {
  const u = new URL(ISS_BASE + path);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  let last = { url: u.toString(), status: 0, error: 'нет попыток' };
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await sleep(backoffMs * attempt);
    try {
      const res = await fetch(u, { headers: { 'User-Agent': UA }, redirect: 'follow' });
      const url = u.toString();
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        last = { url, status: res.status, error: `HTTP ${res.status}`, body: body.slice(0, 400) };
        if (res.status < 500) return last; // 4xx повторять бессмысленно
        continue;
      }
      const json = await res.json();
      return { url, status: res.status, json, attempts: attempt + 1 };
    } catch (e) {
      last = { url: u.toString(), status: 0, error: e.message };
    }
  }
  return last;
}

/** GET произвольной страницы. Возвращает { url (финальный), status, text } */
export async function getHtml(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'ru' },
    redirect: 'follow',
  });
  return { url: res.url, status: res.status, text: await res.text() };
}

/** mapping имя-колонки -> индекс */
export function colIndex(block) {
  const m = {};
  block.columns.forEach((c, i) => (m[c] = i));
  return m;
}

/** выбор полей из строки блока */
export function pick(block, row, fields) {
  const m = colIndex(block);
  const o = {};
  for (const f of fields) if (f in m) o[f] = row[m[f]];
  return o;
}

/** текстовое описание ответа ISS: блоки, колонки, типы (metadata), строки */
export function describe(json, { rowsPerBlock = 2 } = {}) {
  const lines = [];
  for (const [name, b] of Object.entries(json)) {
    if (!b || !Array.isArray(b.columns)) {
      lines.push(`[${name}] (не блок: ${typeof b})`);
      continue;
    }
    lines.push(`[${name}] columns(${b.columns.length}): ${b.columns.join(', ')}`);
    lines.push(`[${name}] rows: ${b.data.length}`);
    if (b.metadata) {
      const t = {};
      for (const [k, v] of Object.entries(b.metadata)) t[k] = v.type;
      lines.push(`[${name}] types: ${JSON.stringify(t)}`);
    }
    for (const r of b.data.slice(0, rowsPerBlock)) lines.push(`[${name}] row: ${JSON.stringify(r)}`);
  }
  return lines.join('\n');
}

/** description-блок (/iss/securities/<SECID>.json) как NAME->VALUE */
export function descMap(descriptionBlock) {
  const m = colIndex(descriptionBlock);
  const o = {};
  for (const r of descriptionBlock.data) o[r[m.name]] = r[m.value];
  return o;
}
