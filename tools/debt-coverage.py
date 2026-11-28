"""Покрытие выплат 2027: год и кварталы.

База потока выбирается по свежести отчётности:
  1) 4100 за 9 мес 2026 × 4/3 — если есть отчёт за 9 мес 2026;
  2) 4100 за 2025 год (факт, без приведения) — если 9 мес нет, но есть год;
  3) 4100 за 1 пол 2026 × 2 — если нет ни того, ни другого;
  4) нет данных.
Проценты (2330) берутся за тот же период, что и поток: иначе корректировка не парная.

Покрытие = (1250 + поток + купоны) / (купоны + погашение): поток после процентов,
купоны возвращаются в числитель, чтобы проценты не считались дважды.
Квартальное покрытие — накопленное: (1250 + поток×k/4 + купоны до k) / выплаты до k.

ПКО и лизинг считаются по прибыли (2300), а не по 4100: выкуп портфеля идёт по текущей
деятельности и делает поток отрицательным при растущем бизнесе.

Холдинги (проценты > 30% выручки) считаются отдельно и в итоги не входят.
Выход: data/debt-coverage.json
"""
import json, os, glob, collections
import openpyxl

DATA = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'data')
# Внешние книги задаются окружением: DEBT_SRC_XLSX (свод) и DEBT_WORKTABLE_XLSX (рабочая таблица)
SRC = os.environ.get('DEBT_SRC_XLSX', 'D:/models/Свод_ВДО_9мес_2025-2026.xlsx')
WT = os.environ.get('DEBT_WORKTABLE_XLSX', 'D:/data-scraping/ВДО отчетность Рабочая таблица (заполнено).xlsx')
QS = ['2027Q1', '2027Q2', '2027Q3', '2027Q4']


def q(dt):
    return f'{dt[:4]}Q{(int(dt[5:7]) - 1) // 3 + 1}'


def num(x):
    if x is None:
        return None
    if isinstance(x, (int, float)):
        return float(x)
    s = str(x).strip().replace(' ', '').replace('\u00a0', '').replace(',', '.')
    try:
        return float(s)
    except Exception:
        return None


# ---------- свод: 9 мес 2026 ----------
wb = openpyxl.load_workbook(SRC, data_only=True)
ws = wb['Свод']
src = {}
for r in ws.iter_rows(min_row=3, values_only=True):
    if not r[1] or r[1] in src:
        continue
    src[r[1]] = {
        'rev': num(r[3]), 'pbt': num(r[5]), 'int': num(r[7]), 'cash': num(r[19]),
        'ocf25': num(r[22]), 'ocf': num(r[23]),
        'debt': sum(x or 0 for x in (num(r[11]), num(r[13]), num(r[15]), num(r[17]))),
    }

# ---------- рабочая таблица: 2025 год, 1 пол 2026 ----------
wt = {}
if os.path.exists(WT):
    wbw = openpyxl.load_workbook(WT, data_only=True)
    wsw = wbw['Основной лист']
    for r in wsw.iter_rows(min_row=2, values_only=True):
        if not r[2]:
            continue
        nm = str(r[2]).strip()
        if nm in wt:
            continue
        wt[nm] = {
            'ocf2025': num(r[292]), 'ocf_q1': num(r[293]), 'ocf_h1': num(r[294]), 'ocf_9m': num(r[295]),
            'int2025': num(r[76]), 'int_h1': num(r[81]), 'int_9m': num(r[82]),
            'cash2025': num(r[231]), 'cash_h1': num(r[233]),
        }

# ---------- дебиторка / кредиторка на 30.09.2026 ----------
wc = {}
for f in glob.glob('D:/models/extracted/*.json'):
    if os.path.basename(f).startswith('_'):
        continue
    try:
        d = json.load(open(f, encoding='utf-8'))
    except Exception:
        continue
    b = d.get('balance') or {}
    cols = b.get('columns') or []
    idx = None
    for i, c in enumerate(cols):
        if '2026' in str(c) and ('сентября' in str(c) or '09-30' in str(c)):
            idx = i
            break
    if idx is None:
        continue
    name = (d.get('company') or {}).get('name')
    if not name:
        continue
    v = {}
    for it in b.get('items', []):
        if it.get('code') in ('1230', '1520'):
            v[it['code']] = (it.get('values') or [None] * len(cols))[idx]
    if v.get('1230') is not None or v.get('1520') is not None:
        wc[name] = (v.get('1230') or 0, v.get('1520') or 0)

# ---------- подтверждение процентов по OCR ----------
OCR_FILE = 'D:/models/_ocr_4123_results.json'
ocr_int = {}
if os.path.exists(OCR_FILE):
    for nm, v in json.load(open(OCR_FILE, encoding='utf-8')).items():
        rows = ((v.get('result') or {}).get('rows') or [])
        vals = [x.get('value') for x in rows if str(x.get('code')) in ('4123', '41232') and x.get('value')]
        if vals:
            ocr_int[nm] = abs(sum(vals)) / 1e6

# ---------- выплаты ----------
sch = json.load(open(os.path.join(DATA, 'debt-schedule.json'), encoding='utf-8'))
pay = collections.defaultdict(lambda: collections.defaultdict(float))
pay_q = collections.defaultdict(lambda: collections.defaultdict(lambda: collections.defaultdict(float)))
for p in sch['payments']:
    if p['date'][:4] == '2027':
        pay[p['issuer']][p['type']] += p['total_rub']
        pay_q[p['issuer']][q(p['date'])][p['type']] += p['total_rub']
off = collections.defaultdict(float)
off_q = collections.defaultdict(lambda: collections.defaultdict(float))
for o in sch['offers']:
    if o['date'][:4] == '2027':
        off[o['issuer']] += o['total_rub']
        off_q[o['issuer']][q(o['date'])] += o['total_rub']

# ПКО и лизинг: выкуп портфеля идёт по текущей деятельности
FIN = {'АйДи Коллект', 'ПКБ', 'СЗА', 'ПКО ЮСВ', 'Интел Коллект', 'Агентство судебного взыскания',
       'Защита онлайн', 'Бустер', 'Финэква', 'Вернем', 'Филберт', 'ММЦБ',
       'Спектр', 'ЛК Прогресс', 'Л-старт', 'ФДВ Факторинг'}

out = []
for name in src:
    p = pay.get(name, {})
    ds = p.get('coupon', 0) + p.get('amort', 0) + p.get('redemption', 0)
    o = off.get(name, 0)
    if not ds and not o:
        continue
    s = src[name]
    w = wt.get(name, {})
    fin = name in FIN

    # --- выбор базы: поток и проценты за ОДИН период ---
    period, mult, flow9, accrued = None, 1.0, None, None
    if fin and s['pbt'] is not None:
        # прибыль: берём самую свежую
        if s['pbt'] is not None:
            period, flow9 = '2026 9м', s['pbt']
        accrued = s['int']
    elif s['ocf'] is not None:
        period, flow9, accrued = '2026 9м', s['ocf'], s['int']
    elif w.get('ocf2025') is not None:
        period, flow9, accrued = '2025 год', w['ocf2025'], w['int2025']
    elif w.get('ocf_h1') is not None:
        period, flow9, accrued = '2026 1п', w['ocf_h1'], w['int_h1']
    elif w.get('ocf_9m') is not None:
        period, flow9, accrued = '2026 9м', w['ocf_9m'], w['int_9m']

    ANN = {'2026 9м': 4 / 3, '2026 1п': 2.0, '2025 год': 1.0, None: 1.0}[period]
    flow27 = flow9 * ANN / 1e6 if flow9 is not None else None

    # --- денежные средства: самая свежая дата ---
    cash = s['cash']
    if cash is None:
        cash = w.get('cash_h1')
    if cash is None:
        cash = w.get('cash2025')
    cash_b = (cash or 0) / 1e6

    coup_b = p.get('coupon', 0) / 1e9
    princ_b = (p.get('amort', 0) + p.get('redemption', 0)) / 1e9
    ds_b = ds / 1e9
    o_b = o / 1e9
    dz, kz = wc.get(name, (None, None))
    net_wc = (dz - kz) / 1e6 if (dz is not None and kz is not None) else None

    cov = cov_off = cov_wc = None
    if flow27 is not None and ds_b > 0:
        cov = (cash_b + flow27 + coup_b) / ds_b
        cov_off = (cash_b + flow27 + coup_b) / (ds_b + o_b) if (ds_b + o_b) > 0 else None
        if net_wc is not None and net_wc > 0:
            cov_wc = (cash_b + flow27 + coup_b + net_wc * 0.5) / ds_b

    qcov, qcov_off, qpay, qcoup = {}, {}, {}, {}
    cum_pay = cum_coup = cum_off = 0.0
    if flow27 is not None:
        for k, qq in enumerate(QS, start=1):
            v = pay_q[name].get(qq, {})
            cum_coup += v.get('coupon', 0) / 1e9
            cum_pay += (v.get('coupon', 0) + v.get('amort', 0) + v.get('redemption', 0)) / 1e9
            cum_off += off_q[name].get(qq, 0) / 1e9
            qpay[qq] = round(cum_pay, 3)
            qcoup[qq] = round(cum_coup, 3)
            qcov[qq] = round((cash_b + flow27 * k / 4 + cum_coup) / cum_pay, 2) if cum_pay > 0 else None
            qcov_off[qq] = (round((cash_b + flow27 * k / 4 + cum_coup) / (cum_pay + cum_off), 2)
                            if (cum_pay + cum_off) > 0 else None)

    int_flag = ('подтверждено OCR' if name in ocr_int else
                ('начисление есть' if (accrued or 0) else 'нет данных'))

    out.append({'issuer': name, 'base': 'PBT' if fin else ('OCF' if flow27 is not None else None),
                'base_period': period, 'fin': fin,
                'cash': round(cash_b, 3),
                'ocf9': round((flow9 / 1e6), 3) if flow9 is not None else None,
                'ocf25_9m': round(s['ocf25'] / 1e6, 3) if s['ocf25'] is not None else None,
                'pbt9': round(s['pbt'] / 1e6, 3) if s['pbt'] is not None else None,
                'flow27': round(flow27, 3) if flow27 is not None else None,
                'flow_q': round(flow27 / 4, 3) if flow27 is not None else None,
                'coupons27': round(coup_b, 3), 'principal27': round(princ_b, 3),
                'ds27': round(ds_b, 3), 'offers27': round(o_b, 3),
                'dz': round(dz / 1e6, 2) if dz is not None else None,
                'kz': round(kz / 1e6, 2) if kz is not None else None,
                'net_wc': round(net_wc, 2) if net_wc is not None else None,
                'coverage': round(cov, 2) if cov is not None else None,
                'coverage_offers': round(cov_off, 2) if cov_off is not None else None,
                'coverage_wc': round(cov_wc, 2) if cov_wc is not None else None,
                'q_cov': qcov, 'q_cov_off': qcov_off, 'q_cum_pay': qpay, 'q_cum_coup': qcoup,
                'debt': round(s['debt'] / 1e6, 2), 'rev': round((s['rev'] or 0) / 1e6, 2),
                'int_accrued': round(abs(accrued) / 1e6, 3) if accrued is not None else None,
                'int_paid': round(ocr_int[name], 3) if name in ocr_int else None,
                'int_flag': int_flag,
                'hold': bool(s['rev'] and abs(s['int'] or 0) / s['rev'] > 0.3)})

out.sort(key=lambda x: -x['ds27'])
json.dump(out, open(os.path.join(DATA, 'debt-coverage.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)

core = [x for x in out if not x['hold']]
known = [x for x in core if x['coverage'] is not None]
tot_ds = sum(x['ds27'] for x in core)
cov_ds = sum(x['ds27'] for x in known)
cash = sum(x['cash'] for x in known)
flow = sum(x['flow27'] for x in known)
coup = sum(x['coupons27'] for x in known)
print(f'без холдингов: {len(core)} эмитентов, выплаты {tot_ds:.1f} млрд, с расчётом {cov_ds:.1f} ({cov_ds/tot_ds*100:.0f}%)')
print(f'1250 {cash:.1f} | поток 2027 {flow:.1f} | покрытие {(cash + flow + coup) / cov_ds:.2f}')
cnt = collections.Counter(x['base_period'] for x in known)
print('база:', dict(cnt))
for k, qq in enumerate(QS, start=1):
    cp = sum(x['q_cum_pay'].get(qq, 0) or 0 for x in known)
    cc = sum(x['q_cum_coup'].get(qq, 0) or 0 for x in known)
    print(f'  {qq}: выплаты накопл. {cp:6.1f} | купоны {cc:5.1f} | покрытие {(cash + flow * k / 4 + cc) / cp:.2f}')
