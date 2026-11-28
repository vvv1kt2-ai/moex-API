import json, urllib.request, urllib.parse, time, os, sys, concurrent.futures as cf

UA = {'User-Agent': 'Mozilla/5.0 (ISS-API research; personal use)'}
CACHE = 'data/debt-emitter-securities.json'
cache = json.load(open(CACHE, encoding='utf-8')) if os.path.exists(CACHE) else {}

def get(url, tries=3):
    for i in range(tries):
        try:
            r = urllib.request.Request(url, headers=UA)
            return json.load(urllib.request.urlopen(r, timeout=45))
        except Exception as e:
            if i == tries - 1:
                return {'error': str(e)}
            time.sleep(0.8 * (i + 1))

def secs(eid):
    if eid in cache:
        return cache[eid]
    d = get(f'https://iss.moex.com/iss/emitters/{eid}/securities.json?iss.meta=off')
    if 'error' in d:
        cache[eid] = {'error': d['error']}
        return cache[eid]
    b = d['securities']; c = {k: i for i, k in enumerate(b['columns'])}
    rows = []
    for r in b['data']:
        rows.append({
            'secid': r[c['SECID']], 'isin': r[c.get('ISIN', 0)] if 'ISIN' in c else None,
            'short': r[c['SHORTNAME']], 'name': r[c['NAME']],
            'type': r[c['TYPE']], 'sectype': r[c.get('SECTYPE')] if 'SECTYPE' in c else None,
            'facevalue': r[c.get('FACEVALUE')] if 'FACEVALUE' in c else None,
            'faceunit': r[c.get('FACEUNIT')] if 'FACEUNIT' in c else None,
            'is_traded': r[c.get('IS_TRADED')] if 'IS_TRADED' in c else None,
            'market': r[c.get('MARKET')] if 'MARKET' in c else None,
            'engine': r[c.get('ENGINE')] if 'ENGINE' in c else None,
        })
    cache[eid] = {'rows': rows}
    return cache[eid]

if __name__ == '__main__':
    ids = sys.argv[1:]
    with cf.ThreadPoolExecutor(max_workers=6) as ex:
        list(ex.map(secs, ids))
    json.dump(cache, open(CACHE, 'w', encoding='utf-8'), ensure_ascii=False)
    print('cached', len(cache))
