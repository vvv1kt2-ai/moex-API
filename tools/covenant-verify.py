# -*- coding: utf-8 -*-
"""Проверка выгрузок `covenant-mark.py`: новые колонки, заливка, счётчики помеченных строк.

Запуск: python tools/covenant-verify.py [--dir data/covenants]
"""
import argparse
import io
import os

import openpyxl

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ap = argparse.ArgumentParser()
ap.add_argument('--dir', default=os.path.join(ROOT, 'data/covenants'))
args = ap.parse_args()
HERE = os.path.join(os.path.abspath(args.dir), 'marked')

out = io.open(os.path.join(HERE, 'verify.txt'), 'w', encoding='utf-8')
for f in ['Реестр_ковенантов_B_погашение.xlsx', 'Реестр_ковенантов_BBB_погашение.xlsx',
          'Реестр_ковенантов_BB_ИТОГ_погашение.xlsx']:
    wb = openpyxl.load_workbook(os.path.join(HERE, f))
    out.write('===== %s\n  листы: %s\n' % (f, wb.sheetnames))
    ws = wb.worksheets[0]
    out.write('  dims=%s max_col=%d auto_filter=%s merged=%d freeze=%s\n'
              % (ws.dimensions, ws.max_column, ws.auto_filter.ref, len(ws.merged_cells.ranges), ws.freeze_panes))
    out.write('  шапка: %s\n' % [ws.cell(row=1, column=c).value for c in range(1, ws.max_column + 1)])
    dated, fills, marked = 0, {}, []
    for row in range(2, ws.max_row + 1):
        v = ws.cell(row=row, column=ws.max_column - 3).value
        if v is None or isinstance(v, str):
            continue
        dated += 1
        rgb = ws.cell(row=row, column=ws.max_column - 3).fill.fgColor.rgb
        fills[rgb] = fills.get(rgb, 0) + 1
        if ws.cell(row=row, column=ws.max_column - 1).value in ('ДА', 'ПОГАШЕНА'):
            marked.append((row, ws.cell(row=row, column=2).value, v,
                           ws.cell(row=row, column=ws.max_column - 1).value,
                           str(ws.cell(row=row, column=ws.max_column).value)[:60]))
    out.write('  строк с датой: %d, заливок: %s\n' % (dated, fills))
    for r in marked:
        out.write('  ПОМЕЧЕНО стр %-4d %-14s %s %-10s %s\n' % r)
    ws2 = wb.worksheets[1]
    out.write('  сводка «%s»: %s, строк данных %d\n' % (ws2.title, ws2.dimensions, ws2.max_row - 4))
out.close()
print('ok -> %s' % os.path.join(HERE, 'verify.txt'))
