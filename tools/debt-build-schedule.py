"""Сборка квартального графика выплат по облигациям (купоны, амортизация, погашение).

Вход: data/debt-bondization-cache.json, data/debt-bonds-universe.json, список бумаг рынка,
      data/debt-securities-desc.json (размер/валюта для снятых с торгов), data/debt-fx.json.
Выход: data/debt-schedule.json (выплаты и параметры бумаг), data/debt-quarterly.csv.
"""
import json, os, csv
from datetime import date

DATA = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'data')
# Дата расчёта и горизонт — аргументами окружения, не правкой кода (AGENTS.md: «параметры — не хардкодом»).
# Значения по умолчанию — те, на которых считался график 2026-11-25.
TODAY = os.environ.get('DEBT_DATE', '2026-11-25')
HORIZON_END = os.environ.get('DEBT_HORIZON_END', '2028-12-31')


def load(n):
    return json.load(open(os.path.join(DATA, n), encoding='utf-8'))


def d(s):
    return date.fromisoformat(s)


mp = load('debt-issuer-map.json')
universe = load('debt-bonds-universe.json')
cache = load('debt-bondization-cache.json')
desc = load('debt-securities-desc.json')
fx = load('debt-fx.json')[TODAY]
bl = load(f'debt-bondlist-{TODAY}.json')['securities']
bc = {k: i for i, k in enumerate(bl['columns'])}
list_by_isin, list_by_secid = {}, {}
for r in bl['data']:
    rec = {k: r[i] for k, i in bc.items()}
    list_by_isin.setdefault(rec['ISIN'], rec)
    list_by_secid.setdefault(rec['SECID'], rec)
isd = load('iss-issuedate-cache.json')
rates = load('debt-rates.json')
KR_FORECAST = 0.13          # допущение: КС = RUONIA = 13% в среднем за 2027


def rate_at(series, dt):
    keys = [k for k in series if k <= dt]
    return series[max(keys)] if keys else None

rows, bond_meta, problems = [], [], []

for issuer, bonds in universe.items():
    for b in bonds:
        secid = b['secid']
        z = cache.get(secid, {})
        if not z.get('ok'):
            problems.append({'issuer': issuer, 'secid': secid, 'problem': 'нет bondization'})
            continue
        rec = list_by_secid.get(secid) or list_by_isin.get(b.get('isin') or '') or {}
        dsc = desc.get(secid, {})
        isdrec = isd.get(secid) or isd.get(b.get('isin') or '') or {}
        unit = rec.get('FACEUNIT') or dsc.get('FACEUNIT') or isdrec.get('faceunit') or 'SUR'
        size = rec.get('ISSUESIZEPLACED') or rec.get('ISSUESIZE') or dsc.get('ISSUESIZE') or isdrec.get('issuesize') or 0
        try:
            size = int(float(size))
        except Exception:
            size = 0
        mat = rec.get('MATDATE') or dsc.get('MATDATE') or isdrec.get('mat') or None
        if mat in ('0000-00-00', ''):
            mat = None
        face0 = rec.get('FACEVALUE') or dsc.get('FACEVALUE') or isdrec.get('facevalue') or None
        name = rec.get('SHORTNAME') or dsc.get('SHORTNAME') or isdrec.get('shortname') or secid

        amorts = sorted([a for a in z['amortizations'] if a['date'] and a['date'] != '0000-00-00'], key=lambda x: x['date'])
        coups = sorted([c for c in z['coupons'] if c['date'] and c['date'] != '0000-00-00'], key=lambda x: x['date'])
        if not face0:
            for a in reversed(amorts):
                if a.get('value') and a.get('valueprc'):
                    face0 = a['value'] / (a['valueprc'] / 100)
                    break
        if not face0 and coups:
            face0 = coups[0].get('face')

        def face_at(dt):
            f = face0 or 0
            for a in amorts:
                if a['date'] < dt and a.get('value'):
                    f -= a['value']
            return max(f, 0)

        last_rate, last_rate_date, prev = None, None, None
        for c in coups:
            if c.get('value') and c.get('face'):
                days = (d(c['date']) - d(prev)).days if prev else None
                if days and days > 0:
                    last_rate = c['value'] / c['face'] * 365 / days
                    last_rate_date = c['date']
            prev = c['date']

        # --- база флоатера и спред ---
        cdet = str(rec.get('COUPON_DETAILS') or dsc.get('COUPON_DETAILS') or '')
        if 'Ключевая ставка' in cdet:
            base = 'KR'
        elif 'RUONIA' in cdet:
            base = 'RUONIA'
        elif cdet:
            base = 'FIX'
        else:
            base = None
        spread = None
        rate_used = last_rate
        if base in ('KR', 'RUONIA') and last_rate is not None and last_rate_date:
            series = rates['keyrate'] if base == 'KR' else (rates.get('ruonia') or rates['keyrate'])
            base_val = rate_at(series, last_rate_date) or rate_at(rates['keyrate'], last_rate_date)
            if base_val:
                spread = last_rate - base_val / 100
                rate_used = KR_FORECAST + spread
        rate_fx = fx.get(unit, 1.0) if unit != 'SUR' else 1.0
        bond_meta.append({'issuer': issuer, 'secid': secid, 'isin': b.get('isin'), 'name': name,
                          'faceunit': unit, 'size': size, 'matdate': mat, 'face0': face0,
                          'bondtype': rec.get('BONDTYPE'), 'offerdate': rec.get('OFFERDATE'),
                          'amort_steps': sum(1 for a in amorts if (a.get('valueprc') or 0) < 99.9),
                          'n_coupons': len(coups),
                          'floater_rate': round(last_rate, 4) if last_rate else None,
                          'floater_rate_date': last_rate_date, 'fx': rate_fx,
                          'base': base, 'spread_pp': round(spread * 100, 3) if spread is not None else None,
                          'rate_used': round(rate_used, 4) if rate_used else None,
                          'coupon_details': cdet or None,
                          'in_market_list': bool(rec)})

        if not size:
            problems.append({'issuer': issuer, 'secid': secid, 'problem': 'размер выпуска не найден'})
            continue

        def add(dt, typ, per, est=False):
            rows.append({'issuer': issuer, 'secid': secid, 'name': name, 'date': dt, 'type': typ,
                         'per_bond': round(per, 2), 'cur': unit,
                         'total_cur': round(per * size, 2),
                         'total_rub': round(per * size * rate_fx, 2), 'est': est})

        prev = None
        for c in coups:
            if c['date'] < TODAY or c['date'] > HORIZON_END:
                prev = c['date']
                continue
            val = c.get('value')
            est = False
            if val is None:
                if last_rate is None:
                    problems.append({'issuer': issuer, 'secid': secid, 'problem': f'купон {c["date"]}: ставка неизвестна'})
                    prev = c['date']
                    continue
                days = (d(c['date']) - d(prev)).days if prev else 30
                val = face_at(c['date']) * (rate_used if rate_used is not None else last_rate) * days / 365
                est = True
            add(c['date'], 'coupon', val, est)
            prev = c['date']

        amort_sum_prc = sum(a.get('valueprc') or 0 for a in amorts)
        for a in amorts:
            if a['date'] < TODAY or a['date'] > HORIZON_END or not a.get('value'):
                continue
            typ = 'redemption' if (a.get('valueprc') or 0) >= 99.9 else 'amort'
            add(a['date'], typ, a['value'])
        if amort_sum_prc < 99.5 and mat and TODAY <= mat <= HORIZON_END:
            per = (face0 or 0) * (100 - amort_sum_prc) / 100
            if per > 0:
                add(mat, 'redemption', per)

offers = []
bmeta = {m['secid']: m for m in bond_meta}
for issuer, bonds in universe.items():
    for b in bonds:
        secid = b['secid']
        z = cache.get(secid, {})
        m = bmeta.get(secid)
        if not m:
            continue
        mat = m.get('matdate')
        amorts_b = sorted([a for a in z.get('amortizations', [])
                           if a.get('date') and a['date'] != '0000-00-00'], key=lambda x: x['date'])
        for o in z.get('offers', []):
            if not (TODAY <= o['date'] <= HORIZON_END):
                continue
            # оферта имеет смысл только если бумага к этой дате ещё не погашена
            if mat and o['date'] >= mat:
                continue
            face = (m.get('face0') or 0)
            for a in amorts_b:
                if a['date'] < o['date'] and a.get('value'):
                    face -= a['value']
            face = max(face, 0)
            unit = m.get('faceunit') or 'SUR'
            price = o['price'] if o['price'] not in (None, 0) else 100
            offers.append({'issuer': issuer, 'secid': secid, 'name': m.get('name'), 'date': o['date'],
                           'price': price, 'type': o['type'], 'cur': unit, 'face': round(face, 2),
                           'size': m.get('size'), 'matdate': mat,
                           'total_rub': round((m.get('size') or 0) * face * price / 100 *
                                              (fx.get(unit, 1) if unit != 'SUR' else 1), 2)})

# на одну бумагу — только ближайшая оферта горизонта (после выкупа следующих уже не будет)
first_offer = {}
for o in sorted(offers, key=lambda x: x['date']):
    first_offer.setdefault(o['secid'], o)
offers_all = offers
offers = sorted(first_offer.values(), key=lambda x: x['date'])

rows.sort(key=lambda r: (r['date'], r['issuer']))
json.dump({'payments': rows, 'bonds': bond_meta, 'offers': offers, 'offers_all': offers_all,
           'problems': problems, 'fx': fx, 'today': TODAY, 'kr_forecast': KR_FORECAST},
          open(os.path.join(DATA, 'debt-schedule.json'), 'w', encoding='utf-8'), ensure_ascii=False)

# --- квартальная матрица ---
def q(dt):
    y, m = int(dt[:4]), int(dt[5:7])
    return f'{y}Q{(m - 1) // 3 + 1}'

qs = ['2026Q4', '2027Q1', '2027Q2', '2027Q3', '2027Q4', '2028Q1', '2028Q2', '2028Q3', '2028Q4']
agg = {}
for r in rows:
    k = (r['issuer'], q(r['date']))
    a = agg.setdefault(k, {'coupon': 0.0, 'amort': 0.0, 'redemption': 0.0})
    a[r['type']] += r['total_rub']

out = os.path.join(DATA, 'debt-quarterly.csv')
with open(out, 'w', newline='', encoding='utf-8-sig') as f:
    w = csv.writer(f, delimiter=';')
    hdr = ['Эмитент']
    for qq in qs:
        hdr += [f'{qq} купоны', f'{qq} амортизация', f'{qq} погашение', f'{qq} итого']
    w.writerow(hdr)
    for issuer in mp:
        line = [issuer]
        for qq in qs:
            a = agg.get((issuer, qq), {'coupon': 0, 'amort': 0, 'redemption': 0})
            line += [round(a['coupon']), round(a['amort']), round(a['redemption']),
                     round(a['coupon'] + a['amort'] + a['redemption'])]
        w.writerow(line)

print('выплат:', len(rows), '| оценённых купонов:', sum(1 for r in rows if r['est']))
print('бумаг:', len(bond_meta), '| с амортизацией:', sum(1 for m in bond_meta if m['amort_steps']))
print('валютных бумаг:', sum(1 for m in bond_meta if m['faceunit'] != 'SUR'))
print('проблем:', len(problems))
for p in problems[:15]:
    print('  !', p['issuer'], p['secid'], p['problem'])
tot27 = sum(r['total_rub'] for r in rows if r['date'][:4] == '2027')
print('всего 2027, млрд ₽:', round(tot27 / 1e9, 2))
