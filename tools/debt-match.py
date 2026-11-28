import json, re, difflib, sys, openpyxl

EM = json.load(open('data/debt-emitters-raw.json', encoding='utf-8'))['emitters']
cols = {c: i for i, c in enumerate(EM['columns'])}
emitters = [dict(id=str(r[cols['EMITTER_ID']]), title=r[cols['TITLE']], short=r[cols['SHORT_TITLE']], inn=r[cols['INN']]) for r in EM['data']]

STOP = {'пао','ао','ооо','зао','ао','оао','публичное','акционерное','общество','общество','с','ограниченной','ответственностью','банк','гк','группа','компаний','компания','нао','пко','мкк','мфк','ип','наименование','торговая','фирма'}

def norm(s):
    s = str(s or '').lower().replace('ё','е')
    s = re.sub(r'[«»"\'`]', ' ', s)
    s = re.sub(r'[^\wа-я0-9]+', ' ', s)
    return ' '.join(t for t in s.split() if t)

def toks(s):
    return [t for t in norm(s).split() if t not in STOP]

# Путь к своду задаётся окружением: DEBT_SRC_XLSX (по умолчанию — как на машине автора)
SRC = os.environ.get('DEBT_SRC_XLSX', 'D:/models/Свод_ВДО_9мес_2025-2026.xlsx')
wb = openpyxl.load_workbook(SRC, data_only=True)
ws = wb['Свод']
names = [r[1] for r in ws.iter_rows(min_row=3, max_row=ws.max_row, values_only=True) if r[1]]
seen = []
for n in names:
    if n not in seen: seen.append(n)

out = []
for n in seen:
    nt = toks(n)
    scored = []
    for e in emitters:
        et = toks(e['title']) + toks(e['short'])
        # score: token overlap + difflib on joined
        a = ' '.join(nt); b = ' '.join(et)
        r = difflib.SequenceMatcher(None, a, b).ratio()
        overlap = len(set(nt) & set(et)) / max(1, len(set(nt)))
        score = 0.6 * overlap + 0.4 * r
        if overlap == 0:
            # try substring of any token length>=4
            sub = any(t in b for t in nt if len(t) >= 4)
            if not sub:
                continue
            score = 0.35
        scored.append((score, e))
    scored.sort(key=lambda x: -x[0])
    out.append({'name': n, 'cands': [{'score': round(s, 3), **e} for s, e in scored[:3]]})

json.dump(out, open('data/debt-match-candidates.json', 'w', encoding='utf-8'), ensure_ascii=False, indent=1)

for row in out:
    c = row['cands']
    if not c:
        print(f"{row['name']:45s} | --- НЕТ ---")
    else:
        best = c[0]
        print(f"{row['name']:45s} | {best['score']:.2f} {best['id']:>6} {best['short'][:55]}")
        for alt in c[1:]:
            if alt['score'] > 0.5:
                print(f"{'':45s} |   alt {alt['score']:.2f} {alt['id']:>6} {alt['short'][:55]}")
print('всего', len(out))
