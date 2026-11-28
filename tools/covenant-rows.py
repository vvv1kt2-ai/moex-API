# -*- coding: utf-8 -*-
"""Готовит список выпусков из реестров ковенантов для проверки дат погашения.

Читает xlsx-реестры в `data/covenants/`, разворачивает объединённые ячейки (эмитент/выпуск/ISIN
заданы в первой строке блока и наследуются остальными строками) и пишет:

  data/covenants/rows.json   — все строки-ковенанты: {file, sheet, row, A..P}
  data/covenants/isins.json  — уникальные ISIN: {isin, names, files, rows}

Дальше: `node tools/covenant-maturities.mjs` (даты из ISS) → `tools/covenant-mark.py` (пометка).

Особенность файлов: в `B` и `BB_ИТОГ` блоки выпуска сшиты объединёнными ячейками, а в `BBB`
объединённых ячеек нет вообще — ISIN стоит только в первой строке блока, остальные строки пусты.

Запуск: python tools/covenant-rows.py [--dir data/covenants]
"""
import argparse
import glob
import io
import json
import os
from collections import OrderedDict

import openpyxl

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

ap = argparse.ArgumentParser()
ap.add_argument('--dir', default=os.path.join(ROOT, 'data/covenants'), help='папка с реестрами и выгрузками')
args = ap.parse_args()
HERE = os.path.abspath(args.dir)

COLS = 'ABCDEFGHIJKLMNOP'

rows = []
for f in sorted(glob.glob(os.path.join(HERE, '*.xlsx'))):
    if os.path.basename(f).endswith('_погашение.xlsx'):
        continue  # уже помеченные копии не берём
    wb = openpyxl.load_workbook(f, data_only=True)
    for ws in wb.worksheets:
        cells = {}
        for r in ws.iter_rows():
            for c in r:
                if c.value is not None:
                    cells[c.coordinate] = c.value
        # раскрытие объединённых диапазонов: значение верхней левой ячейки — во все
        for rng in ws.merged_cells.ranges:
            v = cells.get(rng.coord.split(':')[0])
            if v is None:
                continue
            for row in ws[rng.coord]:
                for c in row:
                    cells[c.coordinate] = v
        for row in range(2, ws.max_row + 1):
            rec = {'file': os.path.basename(f), 'sheet': ws.title, 'row': row}
            empty = True
            for col in COLS:
                v = cells.get('%s%d' % (col, row))
                if isinstance(v, str):
                    v = v.strip()
                rec[col] = v
                if v not in (None, ''):
                    empty = False
            if not empty:
                rows.append(rec)

with io.open(os.path.join(HERE, 'rows.json'), 'w', encoding='utf-8') as fh:
    json.dump(rows, fh, ensure_ascii=False, indent=1)

by_isin = OrderedDict()
for r in rows:
    isin = (r.get('C') or '').strip()
    if not isin:
        continue
    rec = by_isin.setdefault(isin, {'isin': isin, 'names': [], 'files': [], 'rows': []})
    name = (r.get('B') or r.get('A') or '').strip()
    if name and name not in rec['names']:
        rec['names'].append(name)
    if r['file'] not in rec['files']:
        rec['files'].append(r['file'])
    rec['rows'].append([r['file'], r['row']])

with io.open(os.path.join(HERE, 'isins.json'), 'w', encoding='utf-8') as fh:
    json.dump(list(by_isin.values()), fh, ensure_ascii=False, indent=1)

print('строк-ковенантов: %d' % len(rows))
for f in sorted({r['file'] for r in rows}):
    recs = [r for r in rows if r['file'] == f]
    print('  %s: строк %d, выпусков %d' % (f, len(recs), len({r['C'] for r in recs if r['C']})))
print('уникальных ISIN: %d (в двух реестрах сразу: %d)'
      % (len(by_isin), sum(1 for v in by_isin.values() if len(v['files']) > 1)))
print('записано: rows.json, isins.json в %s' % HERE)
