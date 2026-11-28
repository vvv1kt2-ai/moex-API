// Разбор блока `description` из /iss/securities/<SECID>.json и единая схема кэша описаний.
//
// Зачем отдельным модулем: одну и ту же таблицу «поле ISS → поле записи» используют три
// инструмента (bond-screener, market-map, floater-map), и три копии разъезжаются при первом
// же изменении — в одной добавляется `qgroup`, в другой забывается `tn`.
//
// Кэш `data/iss-emitter-cache.json` общий, ключ — SECID, запись:
//   id     = EMITTER_ID          (только цифры; строка SECID -> '123' — устаревший формат)
//   kval   = ISQUALIFIEDINVESTORS
//   qgroup = QUALINVESTORGROUP
//   def    = HASDEFAULT
//   tdef   = HASTECHNICALDEFAULT
//   tn     = TYPENAME
//   bt     = BOND_TYPE
//
// Правило: инструмент дополняет запись своими полями и не затирает чужие. Поле, которого
// нет в ответе ISS, остаётся прежним — иначе кэш «худеет» при каждом частичном запросе.

export const DESC_CACHE = 'data/iss-emitter-cache.json';

/**
 * `description` → { ИМЯ_ПОЛЯ: значение }.
 * При `iss.meta=off` ответ приходит без `metadata`, и значение лежит в индексе 2 строки.
 */
export function parseDescription(json) {
  const dm = {};
  for (const row of json?.description?.data || []) dm[row[0]] = row[2];
  return dm;
}

/** Слить описание в запись кэша по единой схеме. `prev` не мутируется. */
export function applyDescription(prev, dm) {
  const o = { ...(prev && typeof prev === 'object' ? prev : {}) };
  if (/^\d+$/.test(String(dm?.EMITTER_ID ?? ''))) o.id = String(dm.EMITTER_ID);
  if (dm?.ISQUALIFIEDINVESTORS !== undefined) o.kval = dm.ISQUALIFIEDINVESTORS;
  if (dm?.QUALINVESTORGROUP !== undefined) o.qgroup = dm.QUALINVESTORGROUP;
  if (dm?.HASDEFAULT !== undefined) o.def = dm.HASDEFAULT;
  if (dm?.HASTECHNICALDEFAULT !== undefined) o.tdef = dm.HASTECHNICALDEFAULT;
  if (dm?.TYPENAME !== undefined) o.tn = dm.TYPENAME;
  if (dm?.BOND_TYPE !== undefined) o.bt = dm.BOND_TYPE;
  return o;
}

/**
 * Запись кэша в объект: устаревший строковый формат (SECID → '123') приводится к `{ id }`,
 * мусор — к `null`. Нужен, чтобы все инструменты читали общий файл одинаково.
 */
export function normalizeDescEntry(v) {
  if (v == null) return null;
  if (/^\d+$/.test(String(v))) return { id: String(v) };
  return typeof v === 'object' ? v : null;
}
