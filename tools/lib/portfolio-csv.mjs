// Чтение выгрузок QUIK (data/portfolio_*.csv) и сведение позиций по счёту и бумаге.
//
// Вынесено из portfolio-report.mjs: разбор CSV не должен меняться вместе с расчётом срезов
// и сборкой HTML. Логгер и параметры приходят снаружи — модуль ничего не знает про CLI.

import { readFileSync, readdirSync } from 'node:fs';

// ---------- CSV ----------
export function parseCsv(text) {
    const rows = [];
    let row = [], cur = '', inq = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inq) {
            if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else inq = false; }
            else cur += ch;
        } else if (ch === '"') inq = true;
        else if (ch === ',') { row.push(cur); cur = ''; }
        else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
        else if (ch !== '\r') cur += ch;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    if (!rows.length) return [];
    const head = rows[0];
    return rows.slice(1).map(r => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}
export const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };

// ---------- загрузка выгрузок QUIK ----------
export function loadPositions(opts, say) {
    const files = readdirSync('data').filter(f => /^portfolio_.*\.csv$/.test(f)).sort();
    if (!files.length) { console.error('Не найдено data/portfolio_*.csv — сначала запусти portfolio_export_T*.lua в терминалах'); process.exit(1); }
    const raw = [];
    for (const f of files) {
        const term = f.replace(/^portfolio_/, '').replace(/\.csv$/, '');
        if (opts.tags && !opts.tags.includes(term.toUpperCase())) continue;
        for (const r of parseCsv(readFileSync('data/' + f, 'utf8'))) {
            raw.push({ terminal: term, ...r });
        }
    }
    say(`Загружено: ${files.join(', ')} -> строк ${raw.length}`);

    // сводка по (счет, бумага): количества и стоимости складываем
    const byKey = new Map();
    for (const r of raw) {
        const account = r.client_code || r.account || '?';
        if (opts.accounts && !opts.accounts.some(a => a === account || a === (r.account || ''))) continue;
        const key = account + '|' + r.trdaccid + '|' + r.sec_code;
        let p = byKey.get(key);
        if (!p) {
            p = { terminal: r.terminal, client_code: account, trdaccid: r.trdaccid, firmid: r.firmid,
                  sec_code: r.sec_code, isin: r.isin, rec_type: r.rec_type, qty: 0,
                  value_rub: 0, value_native: 0, currency: r.currency,
                  sec_type: r.sec_type, is_bond: r.is_bond, class_code: r.class_code,
                  name: r.name, face_value: num(r.face_value), face_unit: r.face_unit,
                  mat_date: r.mat_date, bond_kind_term: r.bond_kind,
                  ytm_pct: num(r.ytm_pct), duration_years: num(r.duration_years),
                  coupon_percent: num(r.coupon_percent), coupon_value: num(r.coupon_value),
                  next_coupon: r.next_coupon, rate_to_rub: num(r.rate_to_rub) };
            byKey.set(key, p);
        }
        p.qty += num(r.qty) || 0;
        p.value_rub += num(r.value_rub) || 0;
        p.value_native += num(r.value_native) || 0;
        if (r.rate_to_rub) p.rate_to_rub = num(r.rate_to_rub);
    }
    return [...byKey.values()].filter(p => p.qty !== 0);
}
