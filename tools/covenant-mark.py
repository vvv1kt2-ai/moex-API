# -*- coding: utf-8 -*-
"""Помечает в реестрах ковенантов выпуски, гасящиеся до конца года.

Вход (папка `--dir`, по умолчанию data/covenants):
  maturities.json               — результат `node tools/covenant-maturities.mjs`
  Реестр_ковенантов_*.xlsx      — исходные реестры (не перезаписываются)

Выход (подпапка `marked/`):
  Реестр_ковенантов_<…>_погашение.xlsx — копия реестра: +4 колонки и заливка строк,
                                          + лист «Погашения до <отсечки>»;
  Погашения_до_<дата>.xlsx              — сводка по всем трём реестрам (4 листа + метод);
  Погашения_до_<дата>.md                — тот же отчёт в Markdown.

Пометка:
  красная заливка — дата погашения ≤ отсечки (включая уже погашенные);
  жёлтая заливка  — погашение позже отсечки, но до неё есть put-оферта или амортизация.

Запуск: python tools/covenant-mark.py [--dir data/covenants]
"""
import argparse
import datetime as dt
import io
import json
import os
import sys
from copy import copy

import openpyxl
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ap = argparse.ArgumentParser()
ap.add_argument('--dir', default=os.path.join(ROOT, 'data/covenants'), help='папка с реестрами и выгрузками')
ap.add_argument('--allow-missing', action='store_true',
                help='не останавливаться, если ISIN из реестра нет в выгрузке ISS (строки получат «нет данных ISS»)')
args = ap.parse_args()
HERE = os.path.abspath(args.dir)
ALLOW_MISSING = args.allow_missing
OUT_DIR = os.path.join(HERE, 'marked')
os.makedirs(OUT_DIR, exist_ok=True)

REQUIRED_TOP = ('today', 'cutoff', 'records', 'totals')
REQUIRED_REC = ('isin', 'resolved', 'files', 'rows')


def check_contract(data):
    """Структура maturities.json. Возвращает список проблем (пусто — всё в порядке)."""
    problems = []
    for k in REQUIRED_TOP:
        if k not in data:
            problems.append('нет поля верхнего уровня «%s»' % k)
    for k in ('today', 'cutoff'):
        try:
            dt.date.fromisoformat(str(data.get(k)))
        except (TypeError, ValueError):
            problems.append('поле «%s» — не дата ISO: %r' % (k, data.get(k)))

    recs = data.get('records')
    if not isinstance(recs, list) or not recs:
        problems.append('«records» — не непустой список')
        return problems

    seen = {}
    for i, r in enumerate(recs):
        if not isinstance(r, dict):
            problems.append('records[%d] — не объект' % i)
            continue
        isin = r.get('isin')
        if not isinstance(isin, str) or not isin:
            problems.append('records[%d]: нет строкового isin' % i)
            continue
        if isin in seen:
            problems.append('isin %s встречается дважды (records[%d] и records[%d]) — '
                            'словарь MATS оставит одну запись' % (isin, seen[isin], i))
        seen[isin] = i
        for f in REQUIRED_REC:
            if f not in r:
                problems.append('%s: нет поля «%s»' % (isin, f))
        for f in ('matdate', 'offerdate'):
            v = r.get(f)
            if v in (None, ''):
                continue
            try:
                dt.date.fromisoformat(str(v))
            except ValueError:
                problems.append('%s: %s=%r — не дата ISO' % (isin, f, v))
        for f in ('files', 'rows'):
            if not isinstance(r.get(f), list):
                problems.append('%s: «%s» — не список (по нему реестр сопоставляется со строками)' % (isin, f))

    t = data.get('totals') or {}
    if t.get('isins') not in (None, len(recs)):
        problems.append('totals.isins=%s, а записей %d — сводка и выгрузка расходятся'
                        % (t.get('isins'), len(recs)))
    return problems


with io.open(os.path.join(HERE, 'maturities.json'), encoding='utf-8') as fh:
    DATA = json.load(fh)

# Контракт проверяем ДО разбора дат и до словаря MATS: иначе битый файл падает трейсбеком
# в неочевидном месте либо молча даёт книгу без дат.
_problems = check_contract(DATA)
if _problems:
    print('maturities.json не прошёл проверку контракта (%d):' % len(_problems))
    for _p in _problems[:10]:
        print('  ·', _p)
    if len(_problems) > 10:
        print('  … ещё %d' % (len(_problems) - 10))
    print('  Перезапустите: node tools/covenant-maturities.mjs — и повторите пометку.')
    sys.exit(1)

MATS = {r['isin']: r for r in DATA['records']}

TODAY = dt.date.fromisoformat(DATA['today'])
CUTOFF = dt.date.fromisoformat(DATA['cutoff'])
CUTOFF_RU = CUTOFF.strftime('%d.%m.%Y')

RED = PatternFill('solid', fgColor='FFFFC7CE')          # как в исходном реестре B
YELLOW = PatternFill('solid', fgColor='FFFFF2CC')
HEAD_FILL = PatternFill('solid', fgColor='FF1F3864')
RED_FONT = Font(bold=True, color='FF9C0006', size=10)
YELLOW_FONT = Font(color='FF7F6000', size=9)
PLAIN_FONT = Font(size=9, color='FF808080')
THICK_LEFT = Side(style='medium', color='FF9C0006')

NEW_COLS = ['Дата погашения (MOEX ISS)', 'Дней до погашения',
            'Гасится до %s' % CUTOFF_RU, 'Примечание (оферта / амортизация)']

FILES = ['Реестр_ковенантов_B.xlsx', 'Реестр_ковенантов_BBB.xlsx', 'Реестр_ковенантов_BB_ИТОГ.xlsx']


def fmt(date_str):
    return dt.date.fromisoformat(date_str).strftime('%d.%m.%Y') if date_str else '—'


def num(v):
    try:
        return float(str(v).replace(',', '.'))
    except (TypeError, ValueError):
        return None


def status_of(rec):
    """('ДА'|'ПОГАШЕНА'|'нет'|'нет данных', пояснение)"""
    if not rec or not rec.get('resolved'):
        return 'нет данных', (rec or {}).get('note') or 'нет в ISS'
    if rec['alreadyMatured']:
        return 'ПОГАШЕНА', 'уже погашена %s' % fmt(rec['matdate'])
    if rec['maturesBeforeCutoff']:
        return 'ДА', 'погашение %s (через %d дн.)' % (fmt(rec['matdate']), rec['daysToMat'])
    return 'нет', ''


def note_of(rec):
    """Примечание: для красных — деталь погашения, для жёлтых — оферта/амортизация."""
    if not rec or not rec.get('resolved'):
        return (rec or {}).get('note') or 'нет в ISS'
    parts = []
    if rec['alreadyMatured']:
        parts.append('погашена %s' % fmt(rec['matdate']))
    elif rec['maturesBeforeCutoff']:
        parts.append('погашение %s (через %d дн.)' % (fmt(rec['matdate']), rec['daysToMat']))
    for o in rec.get('offersBeforeCutoff') or []:
        price = ('%.4g%%' % num(o['price'])) if o.get('price') else 'цена не объявлена'
        parts.append('put-оферта %s (%s)' % (fmt(o['date']), price))
    if rec.get('amortBeforeCutoffPct'):
        parts.append('амортизация %g%% номинала до %s (по выпуску всего %g%%)'
                     % (round(rec['amortBeforeCutoffPct'], 2), CUTOFF_RU, round(rec.get('amortTotalPct') or 0, 2)))
    return '; '.join(parts)


def blocks_of(ws):
    """[(isin, первая строка, последняя строка)] — блоки строк одного выпуска.

    Строка продолжает блок, если пусты и ISIN, и «Эмитент»/«Выпуск» (в файле BBB
    объединённых ячеек нет, и ковенанты одного выпуска идут несколькими строками).
    Итоговые строки (заполнена A, ISIN пуст) в блоки не попадают.
    """
    out, cur, start = [], None, None
    for row in range(2, ws.max_row + 1):
        C = ws.cell(row=row, column=3).value
        A = ws.cell(row=row, column=1).value
        B = ws.cell(row=row, column=2).value
        if all(ws.cell(row=row, column=k).value in (None, '') for k in range(1, ws.max_column + 1)):
            if cur:
                out.append((cur, start, row - 1))
                cur = None
            continue
        if C:
            if cur:
                out.append((cur, start, row - 1))
            cur, start = str(C).strip(), row
        elif A or B:
            if cur:
                out.append((cur, start, row - 1))
                cur = None
    if cur:
        out.append((cur, start, ws.max_row))
    return out


# ---------- проверка стыка Node -> Python ----------
# Выгрузку `maturities.json` делает Node (`covenant-maturities.mjs`), а читает этот скрипт.
# Если поле переименовано или файл обрезан, пометка не падает: строки просто остаются без дат,
# а колонка честно пишет «нет данных ISS». Такую книгу легко принять за результат, поэтому
# контракт проверяется до того, как что-то записано.

def check_coverage(mats):
    """ISIN, которые есть в реестрах, но отсутствуют в выгрузке ISS.

    Проверяются те же листы, что и при пометке (`wb.active`), иначе проверка и работа
    смотрели бы на разные данные.
    """
    unknown = []
    for f in FILES:
        path = os.path.join(HERE, f)
        if not os.path.exists(path):
            print('  ! реестр не найден: %s — пропущен' % f)
            continue
        ws = openpyxl.load_workbook(path, data_only=True).active
        for isin, r0, _r1 in blocks_of(ws):
            if isin and isin not in mats:
                unknown.append((f, r0, isin))
    return unknown


def mark_file(name):
    wb = openpyxl.load_workbook(os.path.join(HERE, name))
    ws = wb.active
    last = ws.max_column
    first_new = last + 1

    for i, title in enumerate(NEW_COLS):
        c = ws.cell(row=1, column=first_new + i)
        c._style = copy(ws.cell(row=1, column=last)._style)
        c.value = title
        c.alignment = Alignment(wrap_text=True, vertical='center', horizontal='center')

    info_rows = []
    for isin, r0, r1 in blocks_of(ws):
        rec = MATS.get(isin)
        st, msg = status_of(rec)
        note = note_of(rec)
        resolved = bool(rec and rec.get('resolved'))
        mat = rec['matdate'] if resolved else None
        days = rec['daysToMat'] if resolved else None
        red = st in ('ДА', 'ПОГАШЕНА')
        yellow = (not red) and bool(note)

        for r in range(r0, r1 + 1):
            src = ws.cell(row=r, column=last)
            for i in range(4):
                dst = ws.cell(row=r, column=first_new + i)
                dst._style = copy(src._style)
                dst.alignment = Alignment(vertical='top', wrap_text=(i == 3),
                                          horizontal='center' if i in (1, 2) else 'left')
                if i == 0:
                    dst.border = Border(left=THICK_LEFT, **{k: getattr(src.border, k) for k in
                                                            ('right', 'top', 'bottom')})
                if red:
                    dst.fill = copy(RED)
                elif yellow:
                    dst.fill = copy(YELLOW)

        c = ws.cell(row=r0, column=first_new)
        if mat:
            c.value = dt.date.fromisoformat(mat)
            c.number_format = 'DD.MM.YYYY'
            c.font = Font(size=10, bold=True, color='FF9C0006' if red else 'FF000000')
        else:
            c.value = 'нет данных ISS'
            c.font = PLAIN_FONT
        c.alignment = Alignment(horizontal='center', vertical='top')

        c = ws.cell(row=r0, column=first_new + 1, value=days)
        c.alignment = Alignment(horizontal='center', vertical='top')
        c.font = Font(size=10)

        c = ws.cell(row=r0, column=first_new + 2, value=msg or ('нет' if resolved else ''))
        c.alignment = Alignment(vertical='top', wrap_text=True)
        c.font = RED_FONT if red else (Font(size=10, color='FF808080') if resolved else PLAIN_FONT)

        c = ws.cell(row=r0, column=first_new + 3, value=note)
        c.alignment = Alignment(vertical='top', wrap_text=True)
        c.font = YELLOW_FONT if yellow else PLAIN_FONT

        if r1 > r0:
            for i in range(4):
                ws.merge_cells(start_row=r0, start_column=first_new + i, end_row=r1, end_column=first_new + i)

        info_rows.append({'isin': isin, 'row': r0, 'rowEnd': r1, 'status': st, 'msg': msg, 'note': note,
                          'mat': mat, 'days': days, 'red': red, 'yellow': yellow, 'file': name,
                          'emitter': ws.cell(row=r0, column=1).value, 'issue': ws.cell(row=r0, column=2).value})

    for i, w in enumerate([17, 11, 30, 46]):
        ws.column_dimensions[get_column_letter(first_new + i)].width = w
    if ws.auto_filter.ref:
        ws.auto_filter.ref = 'A1:%s%d' % (get_column_letter(first_new + 3), ws.max_row)

    # лист-сводка внутри книги
    head = ['Эмитент / выпуск (как в реестре)', 'Выпуск', 'ISIN', 'Дата погашения',
            'Дней до погашения', 'Гасится до %s' % CUTOFF_RU, 'Примечание']
    ws2 = wb.create_sheet('Погашения до %s' % CUTOFF_RU)
    ws2.cell(row=1, column=1, value='Дата погашения — MATDATE из MOEX ISS (справочник бумаги по ISIN). Проверка %s.' % TODAY.strftime('%d.%m.%Y')).font = Font(bold=True, size=11)
    ws2.cell(row=2, column=1, value='Красным в реестре помечены выпуски с погашением до %s (включая уже погашенные), жёлтым — те, у кого до этой даты есть put-оферта или амортизация номинала.' % CUTOFF_RU).font = Font(size=10, italic=True)
    for i, h in enumerate(head, start=1):
        c = ws2.cell(row=4, column=i, value=h)
        c.font = Font(bold=True, color='FFFFFFFF')
        c.fill = copy(HEAD_FILL)
        c.alignment = Alignment(wrap_text=True, vertical='center', horizontal='center')
    r = 5
    for info in sorted(info_rows, key=lambda x: (x['mat'] or '9999')):
        vals = [ws.cell(row=info['row'], column=1).value, ws.cell(row=info['row'], column=2).value,
                info['isin'], info['mat'], info['days'], info['msg'], info['note']]
        for i, v in enumerate(vals, start=1):
            c = ws2.cell(row=r, column=i, value=v)
            if i == 4 and v:
                c.number_format = 'DD.MM.YYYY'
            if i == 6:
                c.font = RED_FONT if info['red'] else Font(size=10)
            if info['red']:
                c.fill = copy(RED)
            elif info['yellow']:
                c.fill = copy(YELLOW)
        r += 1
    for i, w in enumerate([30, 22, 16, 14, 11, 26, 52], start=1):
        ws2.column_dimensions[get_column_letter(i)].width = w
    ws2.freeze_panes = 'A5'
    ws2.auto_filter.ref = 'A4:G%d' % (r - 1)

    out = os.path.join(OUT_DIR, name.replace('.xlsx', '_погашение.xlsx'))
    wb.save(out)
    print('%s: выпусков %d, красных %d, жёлтых %d -> %s' % (
        name, len(info_rows), sum(1 for x in info_rows if x['red']), sum(1 for x in info_rows if x['yellow']),
        os.path.basename(out)))
    return info_rows


def _sheet(ws, rows, title, paint=None):
    ws.title = title
    head = ['Реестр', 'Эмитент', 'Выпуск', 'ISIN', 'Дата погашения', 'Дней до погашения',
            'Гасится до %s' % CUTOFF_RU, 'Примечание (оферта / амортизация)']
    for i, h in enumerate(head, start=1):
        c = ws.cell(row=1, column=i, value=h)
        c.font = Font(bold=True, color='FFFFFFFF')
        c.fill = copy(HEAD_FILL)
        c.alignment = Alignment(wrap_text=True, vertical='center', horizontal='center')
    r = 2
    for info in sorted(rows, key=lambda x: (x['mat'] or '9999', str(x['issue'] or ''))):
        vals = [info['file'].replace('Реестр_ковенантов_', '').replace('.xlsx', ''),
                info['emitter'], info['issue'], info['isin'], info['mat'], info['days'], info['msg'], info['note']]
        for i, v in enumerate(vals, start=1):
            c = ws.cell(row=r, column=i, value=v)
            if i == 5 and v:
                c.number_format = 'DD.MM.YYYY'
                c.font = Font(bold=True, color='FF9C0006')
            if paint:
                c.fill = copy(paint)
        r += 1
    for i, w in enumerate([16, 30, 24, 16, 14, 11, 26, 52], start=1):
        ws.column_dimensions[get_column_letter(i)].width = w
    ws.freeze_panes = 'A2'
    ws.auto_filter.ref = 'A1:H%d' % (r - 1)
    return r


def build_combined(all_rows):
    wb = openpyxl.Workbook()
    red_rows = [x for x in all_rows if x['red']]
    yellow_rows = [x for x in all_rows if x['yellow']]
    nodata = [x for x in all_rows if not x['mat']]

    _sheet(wb.active, red_rows, 'Гасятся до %s' % CUTOFF_RU)
    _sheet(wb.create_sheet(), yellow_rows, 'Оферты и амортизация', paint=YELLOW)
    _sheet(wb.create_sheet(), all_rows, 'Все выпуски реестров')
    _sheet(wb.create_sheet(), nodata, 'Нет данных ISS')

    ws = wb.create_sheet('Метод')
    rows = [
        ('Проверка дат погашения выпусков из реестров ковенантов', ''),
        ('Дата проверки', TODAY.strftime('%d.%m.%Y')),
        ('Отсечка «до конца этого года»', CUTOFF.strftime('%d.%m.%Y')),
        ('Источник дат', 'MOEX ISS: список рынка облигаций /iss/engines/stock/markets/bonds/securities.json, '
                         'справочник бумаги /iss/securities/<ISIN>.json (работает и по снятым с торгов), '
                         'график выплат /iss/securities/<SECID>/bondization.json (амортизации и put-оферты)'),
        ('', ''),
        ('«Дата погашения»', 'MATDATE биржи — дата полного погашения выпуска; у амортизируемых это последняя '
                             'выплата номинала (частичные выплаты идут раньше)'),
        ('Красная пометка', 'выпуск гасится до %s: дата погашения ≤ отсечки, включая уже погашенные' % CUTOFF_RU),
        ('Жёлтая пометка', 'погашение позже отсечки, но до неё есть put-оферта или амортизация номинала — '
                           'бумага фактически уходит с рынка раньше'),
        ('Отрицательное «Дней до погашения»', 'столько дней прошло с даты погашения — бумага уже погашена'),
        ('Нет данных ISS', 'бумага не найдена по ISIN или у неё не заполнена дата погашения'),
        ('', ''),
        ('Выпусков в трёх реестрах', len(all_rows)),
        ('Найдено в ISS', sum(1 for x in all_rows if x['mat'])),
        ('Гасятся до отсечки', len(red_rows)),
        ('в том числе уже погашены', sum(1 for x in red_rows if x['status'] == 'ПОГАШЕНА')),
        ('Оферта или амортизация до отсечки (погашение позже)', len(yellow_rows)),
        ('Без данных', len(nodata)),
        ('', ''),
        ('Скрипты', 'tools/covenant-maturities.mjs — даты из ISS; data/covenants/mark_registry.py — пометка реестров'),
        ('Выгрузки', 'maturities.json / maturities.csv — все 407 выпусков с датами и пометками'),
    ]
    for i, (a, b) in enumerate(rows, start=1):
        ws.cell(row=i, column=1, value=a).font = Font(bold=True, size=11)
        ws.cell(row=i, column=2, value=b).alignment = Alignment(wrap_text=True, vertical='top')
    ws.column_dimensions['A'].width = 52
    ws.column_dimensions['B'].width = 100

    out = os.path.join(OUT_DIR, 'Погашения_до_%s.xlsx' % CUTOFF.strftime('%Y-%m-%d'))
    wb.save(out)
    print('сводка -> %s' % os.path.basename(out))


def report_md(all_rows, path):
    red = sorted([x for x in all_rows if x['red']], key=lambda x: x['mat'])
    yellow = sorted([x for x in all_rows if x['yellow']], key=lambda x: x['mat'])
    nodata = [x for x in all_rows if not x['mat']]
    short = lambda f: f.replace('Реестр_ковенантов_', '').replace('.xlsx', '')
    L = []
    L.append('# Даты погашения выпусков из реестров ковенантов')
    L.append('')
    L.append('Проверка **%s**, отсечка «до конца этого года» — **%s**. Даты взяты из MOEX ISS '
             '(`/iss/securities/<ISIN>.json` + список рынка облигаций); в самих реестрах дат нет, только ISIN.'
             % (TODAY.strftime('%d.%m.%Y'), CUTOFF_RU))
    L.append('')
    L.append('Гасятся до %s: **%d**, в том числе уже погашено: **%d**. Погашение позже, но до отсечки '
             'есть put-оферта или амортизация номинала: **%d**. Отрицательное число дней — сколько дней '
             'прошло с даты погашения.'
             % (CUTOFF_RU, len(red), sum(1 for x in red if x['status'] == 'ПОГАШЕНА'), len(yellow)))
    L.append('')
    L.append('| Реестр | Выпусков | Гасятся до %s | Уже погашены | Оферта/амортизация до %s |'
             % (CUTOFF_RU, CUTOFF_RU))
    L.append('|---|---|---|---|---|')
    for f in FILES:
        rows_f = [x for x in all_rows if x['file'] == f]
        L.append('| %s | %d | %d | %d | %d |' % (
            short(f), len(rows_f), sum(1 for x in rows_f if x['red']),
            sum(1 for x in rows_f if x['status'] == 'ПОГАШЕНА'), sum(1 for x in rows_f if x['yellow'])))
    L.append('| **итого** | **%d** | **%d** | **%d** | **%d** |' % (
        len(all_rows), len(red), sum(1 for x in red if x['status'] == 'ПОГАШЕНА'), len(yellow)))
    L.append('')
    L.append('## Гасятся до %s — выпусков: %d' % (CUTOFF_RU, len(red)))
    L.append('')
    L.append('| Дата погашения | Дней | Статус | ISIN | Выпуск | Реестр |')
    L.append('|---|---|---|---|---|---|')
    for x in red:
        L.append('| %s | %s | %s | %s | %s | %s |' % (fmt(x['mat']), x['days'], x['status'], x['isin'],
                                                      (x['issue'] or x['emitter'] or '').replace('|', '/'),
                                                      short(x['file'])))
    L.append('')
    L.append('## Погашение позже, но до %s есть оферта или амортизация — выпусков: %d'
             % (CUTOFF_RU, len(yellow)))
    L.append('')
    L.append('Выпуск, попавший в два реестра, стоит в таблице дважды.')
    L.append('')
    L.append('| Дата погашения | ISIN | Выпуск | Примечание | Реестр |')
    L.append('|---|---|---|---|---|')
    for x in yellow:
        L.append('| %s | %s | %s | %s | %s |' % (fmt(x['mat']), x['isin'],
                                                 (x['issue'] or x['emitter'] or '').replace('|', '/'),
                                                 (x['note'] or '').replace('|', '/'), short(x['file'])))
    L.append('')
    if nodata:
        L.append('## Нет данных ISS — выпусков: %d' % len(nodata))
        L.append('')
        L.append('| ISIN | Выпуск | Реестр | Что не так |')
        L.append('|---|---|---|---|')
        for x in nodata:
            L.append('| %s | %s | %s | %s |' % (x['isin'], (x['issue'] or x['emitter'] or '').replace('|', '/'),
                                                short(x['file']), x['note']))
        L.append('')
    L.append('Файлы с пометкой — в `data/covenants/marked/`.')
    # newline='\n' — чтобы .md в git не переписывался целиком из-за CRLF на Windows
    with io.open(path, 'w', encoding='utf-8', newline='\n') as fh:
        fh.write('\n'.join(L) + '\n')
    print('отчёт -> %s' % os.path.basename(path))


if __name__ == '__main__':
    print('контракт maturities.json: ок — %d выпусков, проверка %s, отсечка %s'
          % (len(MATS), TODAY.strftime('%d.%m.%Y'), CUTOFF_RU))

    unknown = check_coverage(MATS)
    if unknown:
        print('в реестрах есть ISIN, которых нет в выгрузке ISS (%d):' % len(unknown))
        for f, row, isin in unknown[:10]:
            print('  · %s, строка %d: %s' % (f, row, isin))
        if len(unknown) > 10:
            print('  … ещё %d' % (len(unknown) - 10))
        if not ALLOW_MISSING:
            print('  Пометка остановлена, чтобы не выпустить книгу без дат: перезапустите '
                  'node tools/covenant-maturities.mjs или повторите с --allow-missing.')
            sys.exit(1)
        print('  --allow-missing: продолжаю, эти строки получат «нет данных ISS»')

    all_rows = []
    for f in FILES:
        all_rows.extend(mark_file(f))
    build_combined(all_rows)
    report_md(all_rows, os.path.join(OUT_DIR, 'Погашения_до_%s.md' % CUTOFF.strftime('%Y-%m-%d')))
    print('\nвсего помечено красным: %d, жёлтым: %d' % (sum(1 for x in all_rows if x['red']),
                                                        sum(1 for x in all_rows if x['yellow'])))
