"""Дополнение справочников: размер выпуска и валюта по /iss/securities/<SECID>.json,
курсы ЦБ на дату расчёта. Пишет data/debt-securities-desc.json и data/debt-fx.json.
"""
import json, os, re, time, urllib.request
import xml.etree.ElementTree as ET

DATA = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'data')
UA = {'User-Agent': 'Mozilla/5.0 (ISS-API research; personal use)'}
DATE = os.environ.get('DEBT_DATE', '2026-11-25')  # дата расчёта: DEBT_DATE=ГГГГ-ММ-ДД

# --- курсы ЦБ ---
fx_file = os.path.join(DATA, 'debt-fx.json')
fx = json.load(open(fx_file, encoding='utf-8')) if os.path.exists(fx_file) else {}
if DATE not in fx:
    req = urllib.request.Request(f'https://www.cbr.ru/scripts/XML_daily.asp?date_req={DATE[8:10]}/{DATE[5:7]}/{DATE[:4]}',
                                 headers=UA)
    root = ET.fromstring(urllib.request.urlopen(req, timeout=30).read())
    rates = {}
    for v in root.findall('Valute'):
        code = v.find('CharCode').text
        nom = float(v.find('Nominal').text)
        val = float(v.find('Value').text.replace(',', '.'))
        rates[code] = val / nom
    fx[DATE] = rates
    json.dump(fx, open(fx_file, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print('USD', fx[DATE].get('USD'), 'CNY', fx[DATE].get('CNY'))

# --- описания бумаг, которых нет в списке рынка ---
desc_file = os.path.join(DATA, 'debt-securities-desc.json')
desc = json.load(open(desc_file, encoding='utf-8')) if os.path.exists(desc_file) else {}
sched = json.load(open(os.path.join(DATA, 'debt-schedule.json'), encoding='utf-8'))
need = sorted({p['secid'] for p in sched['problems']})
for s in need:
    if s in desc:
        continue
    try:
        d = json.load(urllib.request.urlopen(urllib.request.Request(
            f'https://iss.moex.com/iss/securities/{s}.json?iss.meta=off', headers=UA), timeout=30))
        b = d['description']
        c = {k: i for i, k in enumerate(b['columns'])}
        desc[s] = {r[c['name']]: r[c['value']] for r in b['data']}
        time.sleep(0.12)
    except Exception as e:
        desc[s] = {'error': str(e)}
json.dump(desc, open(desc_file, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print('описаний:', len(desc))
