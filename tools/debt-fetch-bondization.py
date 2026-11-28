"""Сбор графика выплат по облигациям эмитентов рабочей таблицы (MOEX ISS).

Источник: /iss/securities/<SECID>/bondization.json (купон+амортизация+оферты).
Кэш: data/debt-bondization-cache.json
Выход: data/debt-bonds-universe.json, data/debt-schedule.json
"""
import json, os, time, sys, urllib.request, concurrent.futures as cf
from datetime import date, timedelta

UA = {'User-Agent': 'Mozilla/5.0 (ISS-API research; personal use)'}
DATA = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'data')
CACHE = os.path.join(DATA, 'debt-bondization-cache.json')
cache = json.load(open(CACHE, encoding='utf-8')) if os.path.exists(CACHE) else {}

# 4 эмитента, у которых справочник эмитента не отдаёт бумаг (выпуски сняты с торгов):
EXTRA = {
    '10433': ['RU000A1030N0'],
    '14934': ['RU000A107BH2'],
    '14886': ['RU000A107225'],
    '1202': ['RU000A0JNWR6'],
}


def get(url, tries=4):
    for i in range(tries):
        try:
            r = urllib.request.Request(url, headers=UA)
            return json.load(urllib.request.urlopen(r, timeout=60))
        except Exception as e:
            if i == tries - 1:
                return {'error': str(e)}
            time.sleep(0.7 * (i + 1))


def block(d, name):
    b = d.get(name) or {}
    if not b.get('columns'):
        return [], {}
    c = {k: i for i, k in enumerate(b['columns'])}
    return b['data'], c


def bondization(secid):
    if secid in cache and cache[secid].get('ok'):
        return cache[secid]
    coup, amort, offers, start, err = [], [], [], 0, None
    while True:
        d = get(f'https://iss.moex.com/iss/securities/{secid}/bondization.json?iss.meta=off&limit=100&start={start}')
        if 'error' in d:
            err = d['error']
            break
        crows, cc = block(d, 'coupons')
        arows, ac = block(d, 'amortizations')
        orows, oc = block(d, 'offers')
        for r in crows:
            coup.append({'date': str(r[cc['coupondate']])[:10],
                         'value': r[cc['value']] if 'value' in cc else None,
                         'valueprc': r[cc['valueprc']] if 'valueprc' in cc else None,
                         'face': r[cc['facevalue']] if 'facevalue' in cc else None})
        for r in arows:
            amort.append({'date': str(r[ac['amortdate']])[:10],
                          'value': r[ac['value']] if 'value' in ac else None,
                          'valueprc': r[ac['valueprc']] if 'valueprc' in ac else None})
        for r in orows:
            offers.append({'date': str(r[oc['offerdate']])[:10],
                           'start': str(r[oc.get('offerdatestart', 0)])[:10],
                           'end': str(r[oc.get('offerdateend', 0)])[:10],
                           'price': r[oc['price']] if 'price' in oc else None,
                           'type': r[oc['offertype']] if 'offertype' in oc else None})
        if len(crows) < 100 and len(arows) < 100:
            break
        start += 100
        time.sleep(0.1)
    res = {'ok': err is None, 'error': err, 'coupons': coup, 'amortizations': amort, 'offers': offers}
    cache[secid] = res
    return res


if __name__ == '__main__':
    mp = json.load(open(os.path.join(DATA, 'debt-issuer-map.json'), encoding='utf-8'))
    sec = json.load(open(os.path.join(DATA, 'debt-emitter-securities.json'), encoding='utf-8'))
    bl = json.load(open(os.path.join(DATA, f"debt-bondlist-{os.environ.get('DEBT_DATE', '2026-11-25')}.json"), encoding='utf-8'))['securities']
    bc = {k: i for i, k in enumerate(bl['columns'])}
    list_by_isin = {}
    for r in bl['data']:
        list_by_isin.setdefault(r[bc['ISIN']], r)
    isd = json.load(open(os.path.join(DATA, 'iss-issuedate-cache.json'), encoding='utf-8'))

    universe = {}
    for name, ids in mp.items():
        bonds = {}
        for eid in ids:
            for r in sec.get(eid, {}).get('rows', []):
                if r.get('market') != 'bonds':
                    continue
                bonds[r['isin'] or r['secid']] = {'secid': r['secid'], 'isin': r['isin'], 'emitter': eid}
            for isin in EXTRA.get(eid, []):
                bonds.setdefault(isin, {'secid': isin, 'isin': isin, 'emitter': eid})
        # добираем снятые с торгов выпуски из кэша справочников
        for isin, v in isd.items():
            if not isinstance(v, dict):
                continue
            if v.get('emitter') in ids and v.get('type') in ('exchange_bond', 'corporate_bond'):
                bonds.setdefault(v.get('isin') or isin, {'secid': isin, 'isin': v.get('isin'), 'emitter': v['emitter']})
        universe[name] = list(bonds.values())

    allsec = sorted({b['secid'] for v in universe.values() for b in v})
    print('эмитентов', len(universe), 'выпусков', len(allsec))
    with cf.ThreadPoolExecutor(max_workers=6) as ex:
        list(ex.map(bondization, allsec))
    json.dump(cache, open(CACHE, 'w', encoding='utf-8'), ensure_ascii=False)
    json.dump(universe, open(os.path.join(DATA, 'debt-bonds-universe.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    ok = sum(1 for s in allsec if cache.get(s, {}).get('ok'))
    print('bondization ok', ok, 'из', len(allsec))
