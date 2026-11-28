"""История ключевой ставки ЦБ и RUONIA → data/debt-rates.json.

Нужна, чтобы восстановить спред флоатера: последняя объявленная ставка купона минус
значение базы на дату последней фиксации.
"""
import json, os, re, urllib.request, time

DATA = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'data')
OUT = os.path.join(DATA, 'debt-rates.json')
UA = {'User-Agent': 'Mozilla/5.0'}


def html(url):
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60).read().decode('utf-8', 'ignore')


def parse_table(t):
    out = {}
    for tr in re.findall(r'<tr[^>]*>(.*?)</tr>', t, re.S):
        tds = re.findall(r'<td[^>]*>(.*?)</td>', tr, re.S)
        if len(tds) < 2:
            continue
        d = re.sub(r'<[^>]+>', '', tds[0]).strip()
        v = re.sub(r'<[^>]+>', '', tds[1]).strip()
        if not re.fullmatch(r'\d{2}\.\d{2}\.\d{4}', d) or not re.fullmatch(r'[\d,\.]+', v):
            continue
        iso = f'{d[6:10]}-{d[3:5]}-{d[0:2]}'
        out[iso] = float(v.replace(',', '.'))
    return out


res = json.load(open(OUT, encoding='utf-8')) if os.path.exists(OUT) else {}

if 'keyrate' not in res:
    res['keyrate'] = parse_table(html('https://www.cbr.ru/hd_base/KeyRate/?UniDbQuery.Posted=True'
                                      '&UniDbQuery.From=01.01.2024&UniDbQuery.To=25.11.2026'))
    time.sleep(0.3)
if 'ruonia' not in res:
    t = html('https://www.cbr.ru/hd_base/ruonia/?UniDbQuery.Posted=True'
             '&UniDbQuery.From=01.01.2024&UniDbQuery.To=25.11.2026')
    rows = []
    for tr in re.findall(r'<tr[^>]*>(.*?)</tr>', t, re.S):
        cells = [re.sub(r'<[^>]+>', '', x).strip() for x in re.findall(r'<td[^>]*>(.*?)</td>', tr, re.S)]
        if cells:
            rows.append(cells)
    dates = next((c[1:] for c in rows if c and 'Дата ставки' in c[0]), [])
    rates = next((c[1:] for c in rows if c and 'Ставка RUONIA' in c[0]), [])
    res['ruonia'] = {}
    for d, v in zip(dates, rates):
        if re.fullmatch(r'\d{2}\.\d{2}\.\d{4}', d) and re.fullmatch(r'[\d,\.]+', v):
            res['ruonia'][f'{d[6:10]}-{d[3:5]}-{d[0:2]}'] = float(v.replace(',', '.'))

json.dump(res, open(OUT, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
for k in ('keyrate', 'ruonia'):
    v = res[k]
    last = max(v)
    print(k, len(v), 'последняя', last, v[last])


def at(series, dt):
    """Значение на дату или ближайшее предыдущее."""
    keys = [k for k in series if k <= dt]
    return series[max(keys)] if keys else None


if __name__ == '__main__':
    d = os.environ.get('DEBT_DATE', '2026-11-25')  # дата расчёта: DEBT_DATE=ГГГГ-ММ-ДД
    print(f'КС на {d}:', at(res['keyrate'], d))
