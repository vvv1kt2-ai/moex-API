"""Сборка книги «График выплат по облигациям 2027» из data/debt-schedule.json.

Допущения:
  - флоатеры с базой «ключевая ставка»/RUONIA: ставка = 13% + спред (спред восстановлен
    по последнему объявленному купону и значению базы на дату фиксации);
  - оферты (put) — три сценария предъявления: 0%, 50%, 100%.
"""
import json, os, collections
import openpyxl
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter
from openpyxl.chart import BarChart, Reference

DATA = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'data')
OUT = os.environ.get('DEBT_XLSX_OUT', 'D:/models/График_выплат_по_облигациям_2027.xlsx')
SRC = os.environ.get('DEBT_SRC_XLSX', 'D:/models/Свод_ВДО_9мес_2025-2026.xlsx')

sch = json.load(open(os.path.join(DATA, 'debt-schedule.json'), encoding='utf-8'))
mp = json.load(open(os.path.join(DATA, 'debt-issuer-map.json'), encoding='utf-8'))
pay, bonds, offers = sch['payments'], sch['bonds'], sch['offers']
FX = sch['fx']
KR = sch.get('kr_forecast', 0.13)

# --- долг из рабочей таблицы (на 30.06.2026) ---
wb_src = openpyxl.load_workbook(SRC, data_only=True)
ws_src = wb_src['Свод']
debt, ALL_NAMES = {}, []
for r in ws_src.iter_rows(min_row=3, values_only=True):
    if not r[1]:
        continue
    if r[1] not in ALL_NAMES:
        ALL_NAMES.append(r[1])
    vals = []
    for i in (11, 13, 15, 17):
        try:
            vals.append(float(r[i]) if r[i] not in (None, '') else 0.0)
        except Exception:
            vals.append(0.0)
    debt[r[1]] = sum(vals) / 1e6

QS = ['2027Q1', '2027Q2', '2027Q3', '2027Q4']
MONTHS = [f'2027-{m:02d}' for m in range(1, 13)]
QALL = ['2026Q4', '2027Q1', '2027Q2', '2027Q3', '2027Q4', '2028Q1', '2028Q2', '2028Q3', '2028Q4']
QN = ('I', 'II', 'III', 'IV')


def q(dt):
    return f'{dt[:4]}Q{(int(dt[5:7]) - 1) // 3 + 1}'


agg = collections.defaultdict(lambda: collections.defaultdict(float))
agg_t = collections.defaultdict(lambda: collections.defaultdict(lambda: collections.defaultdict(float)))
agg_m = collections.defaultdict(lambda: collections.defaultdict(float))
agg_q = collections.defaultdict(lambda: collections.defaultdict(float))
est27 = collections.defaultdict(float)
cur27 = collections.defaultdict(float)
bond_cnt = collections.defaultdict(set)
for p in pay:
    if p['date'] == '0000-00-00':
        continue
    if p['date'][:4] == '2027':
        agg[p['issuer']][q(p['date'])] += p['total_rub']
        agg_t[p['issuer']][q(p['date'])][p['type']] += p['total_rub']
        agg_m[p['issuer']][p['date'][:7]] += p['total_rub']
        if p['est']:
            est27[p['issuer']] += p['total_rub']
        if p['cur'] != 'SUR':
            cur27[p['issuer']] += p['total_rub']
        bond_cnt[p['issuer']].add(p['secid'])
    agg_q[p['issuer']][q(p['date'])] += p['total_rub']

tot27 = {k: sum(v.values()) for k, v in agg.items()}
GRAND = sum(tot27.values())

# --- оферты 2027 ---
off27 = [o for o in offers if o['date'][:4] == '2027']
off_iss = collections.defaultdict(float)
off_q = collections.defaultdict(lambda: collections.defaultdict(float))
for o in off27:
    off_iss[o['issuer']] += o['total_rub']
    off_q[o['issuer']][q(o['date'])] += o['total_rub']
OFF_GRAND = sum(off_iss.values())
OFF_Q = {qq: sum(off_q[n][qq] for n in off_q) for qq in QS}

H_FILL = PatternFill('solid', fgColor='1F3864')
H_FONT = Font(color='FFFFFF', bold=True, size=10)
SUB_FILL = PatternFill('solid', fgColor='D9E2F3')
BOLD = Font(bold=True)
THIN = Side(style='thin', color='BFBFBF')
BORDER = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)
CENTER = Alignment(horizontal='center', vertical='center', wrap_text=True)
GOLD = PatternFill('solid', fgColor='FFF2CC')
GREY = Font(size=8, color='7F7F7F')


def sheet_title(ws, text, sub, ncols):
    ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=ncols)
    c = ws.cell(row=1, column=1, value=text)
    c.font = Font(bold=True, size=14, color='1F3864')
    ws.merge_cells(start_row=2, start_column=1, end_row=2, end_column=ncols)
    c2 = ws.cell(row=2, column=1, value=sub)
    c2.font = Font(size=9, italic=True, color='595959')


wb = openpyxl.Workbook()

# ==================== Лист 1: 2027 по кварталам ====================
ws = wb.active
ws.title = '2027 по кварталам'
NC = 27
sheet_title(ws, 'График выплат по облигациям эмитентов рабочей таблицы — 2027 год',
            f'MOEX ISS (bondization), расчёт на {sch["today"]}; млрд ₽. '
            f'Флоатеры: КС = RUONIA = {KR*100:.0f}% + спред. Оферты — сценарий 100% предъявления. '
            f'Курс ЦБ: USD {FX["USD"]:.2f}, CNY {FX["CNY"]:.4f} ₽.', NC)

hdr1 = ['Эмитент', 'Долг на 30.06.26,\nмлрд ₽']
for qq in QS:
    hdr1 += [f'{QN[int(qq[-1])-1]} квартал {qq[:4]}', '', '', '']
hdr1 += ['Итого 2027\n(график)', 'в т.ч. оценка\nфлоатеров', 'в т.ч.\nвалютные',
         'Оферты 2027\n(100%)', 'Итого с офертами\n100%', 'Доля в графике\n2027, %',
         '2027 / долг, %', 'Выпусков\nс выплатами', 'Примечание']
for j, h in enumerate(hdr1, start=1):
    c = ws.cell(row=4, column=j, value=h)
    c.fill = H_FILL
    c.font = H_FONT
    c.alignment = CENTER
ws.merge_cells(start_row=4, start_column=1, end_row=5, end_column=1)
ws.merge_cells(start_row=4, start_column=2, end_row=5, end_column=2)
for i in range(4):
    col = 3 + i * 4
    ws.merge_cells(start_row=4, start_column=col, end_row=4, end_column=col + 3)
    for k, sub in enumerate(['купоны', 'амортизация', 'погашение', 'итого']):
        c = ws.cell(row=5, column=col + k, value=sub)
        c.fill = SUB_FILL
        c.font = Font(bold=True, size=9)
        c.alignment = CENTER
for j in range(19, 28):
    ws.merge_cells(start_row=4, start_column=j, end_row=5, end_column=j)

C_TOT, C_EST, C_CUR, C_OFF, C_TOT100, C_SHARE, C_RATIO, C_NB, C_NOTE = 19, 20, 21, 22, 23, 24, 25, 26, 27

names = sorted(ALL_NAMES, key=lambda n: -tot27.get(n, 0))
r = 6
for n in names:
    dbt = debt.get(n, 0)
    t = tot27.get(n, 0)
    o = off_iss.get(n, 0)
    ws.cell(row=r, column=1, value=n).font = Font(bold=t > 1e9)
    ws.cell(row=r, column=2, value=round(dbt, 2) if dbt else None)
    for i, qq in enumerate(QS):
        col = 3 + i * 4
        for k, typ in enumerate(('coupon', 'amort', 'redemption')):
            v = agg_t[n][qq][typ]
            ws.cell(row=r, column=col + k, value=round(v / 1e9, 3) if v else None)
        v = agg[n].get(qq, 0)
        ws.cell(row=r, column=col + 3, value=round(v / 1e9, 3) if v else None)
    ws.cell(row=r, column=C_TOT, value=round(t / 1e9, 3))
    ws.cell(row=r, column=C_EST, value=round(est27.get(n, 0) / 1e9, 3) if est27.get(n) else None)
    ws.cell(row=r, column=C_CUR, value=round(cur27.get(n, 0) / 1e9, 3) if cur27.get(n) else None)
    ws.cell(row=r, column=C_OFF, value=round(o / 1e9, 3) if o else None)
    ws.cell(row=r, column=C_TOT100, value=round((t + o) / 1e9, 3))
    ws.cell(row=r, column=C_SHARE, value=round(t / GRAND * 100, 2) if GRAND else None)
    ws.cell(row=r, column=C_RATIO, value=round(t / (dbt * 1e9) * 100, 1) if dbt else None)
    ws.cell(row=r, column=C_NB, value=len(bond_cnt.get(n, ())))
    note = []
    if not mp.get(n):
        note.append('выпусков в ISS не найдено')
    if not t:
        note.append('выплат в 2027 нет')
    if cur27.get(n):
        note.append('валютные выпуски')
    if est27.get(n) and t and est27[n] / t > 0.3:
        note.append('>30% — оценка флоатеров')
    if o:
        note.append('есть оферта')
    ws.cell(row=r, column=C_NOTE, value='; '.join(note) if note else None).font = GREY
    for j in range(2, C_TOT):
        ws.cell(row=r, column=j).number_format = '0.000'
    for j in (C_TOT, C_EST, C_CUR, C_OFF, C_TOT100):
        ws.cell(row=r, column=j).number_format = '0.00'
    ws.cell(row=r, column=C_SHARE).number_format = '0.0'
    ws.cell(row=r, column=C_RATIO).number_format = '0'
    r += 1

ws.cell(row=r, column=1, value='ИТОГО').font = Font(bold=True, size=11)
ws.cell(row=r, column=2, value=round(sum(debt.get(n, 0) for n in names), 1)).font = BOLD
ws.cell(row=r, column=2).number_format = '0.0'
for i, qq in enumerate(QS):
    col = 3 + i * 4
    for k, typ in enumerate(('coupon', 'amort', 'redemption')):
        v = sum(agg_t[n][qq][typ] for n in names)
        c = ws.cell(row=r, column=col + k, value=round(v / 1e9, 2))
        c.font = BOLD
        c.number_format = '0.00'
    v = sum(agg[n].get(qq, 0) for n in names)
    c = ws.cell(row=r, column=col + 3, value=round(v / 1e9, 2))
    c.font = BOLD
    c.number_format = '0.00'
ws.cell(row=r, column=C_TOT, value=round(GRAND / 1e9, 2)).font = BOLD
ws.cell(row=r, column=C_EST, value=round(sum(est27.values()) / 1e9, 2)).font = BOLD
ws.cell(row=r, column=C_CUR, value=round(sum(cur27.values()) / 1e9, 2)).font = BOLD
ws.cell(row=r, column=C_OFF, value=round(OFF_GRAND / 1e9, 2)).font = BOLD
ws.cell(row=r, column=C_TOT100, value=round((GRAND + OFF_GRAND) / 1e9, 2)).font = BOLD
ws.cell(row=r, column=C_SHARE, value=100).font = BOLD
for j in (C_TOT, C_EST, C_CUR, C_OFF, C_TOT100):
    ws.cell(row=r, column=j).number_format = '0.00'
for j in range(1, C_NOTE + 1):
    ws.cell(row=r, column=j).fill = GOLD
    ws.cell(row=r, column=j).border = BORDER

ws.freeze_panes = 'C6'
ws.column_dimensions['A'].width = 34
ws.column_dimensions['B'].width = 13
for j in range(3, 19):
    ws.column_dimensions[get_column_letter(j)].width = 8.5
for j, w in [(C_TOT, 11), (C_EST, 11), (C_CUR, 10), (C_OFF, 11), (C_TOT100, 13),
             (C_SHARE, 10), (C_RATIO, 10), (C_NB, 9), (C_NOTE, 32)]:
    ws.column_dimensions[get_column_letter(j)].width = w

# ==================== Лист 2: сценарии оферт ====================
ws2 = wb.create_sheet('Сценарии оферт')
sheet_title(ws2, 'Оферты (put): три сценария предъявления — 0%, 50%, 100%',
            'Нагрузка = график купонов/амортизации/погашения + сумма выкупа по офертам × доля предъявления. '
            'Оферта учитывается один раз на выпуск (ближайшая в 2027 году); если бумага гасится раньше оферты — не учитывается.', 9)

ws2.cell(row=4, column=1, value='По кварталам, млрд ₽').font = Font(bold=True, size=11)
hdr = ['Квартал', 'График', 'Оферты', 'Сценарий 0%', 'Сценарий 50%', 'Сценарий 100%']
for j, h in enumerate(hdr, 1):
    c = ws2.cell(row=5, column=j, value=h)
    c.fill = H_FILL
    c.font = H_FONT
    c.alignment = CENTER
r = 6
for qq in QS:
    base = sum(agg[n].get(qq, 0) for n in names) / 1e9
    off = OFF_Q[qq] / 1e9
    ws2.cell(row=r, column=1, value=f'{QN[int(qq[-1])-1]} квартал')
    ws2.cell(row=r, column=2, value=round(base, 2))
    ws2.cell(row=r, column=3, value=round(off, 2))
    ws2.cell(row=r, column=4, value=round(base, 2))
    ws2.cell(row=r, column=5, value=round(base + off / 2, 2))
    ws2.cell(row=r, column=6, value=round(base + off, 2))
    for j in range(2, 7):
        ws2.cell(row=r, column=j).number_format = '0.00'
    r += 1
ws2.cell(row=r, column=1, value='2027 год').font = BOLD
for j, v in enumerate([GRAND / 1e9, OFF_GRAND / 1e9, GRAND / 1e9,
                       (GRAND + OFF_GRAND / 2) / 1e9, (GRAND + OFF_GRAND) / 1e9], start=2):
    c = ws2.cell(row=r, column=j, value=round(v, 2))
    c.font = BOLD
    c.fill = GOLD
    c.number_format = '0.00'

ch = BarChart()
ch.type = 'col'
ch.title = 'Нагрузка 2027 по кварталам: график и оферты'
ch.y_axis.title = 'млрд ₽'
data = Reference(ws2, min_col=2, max_col=6, min_row=5, max_row=5 + len(QS))
cats = Reference(ws2, min_col=1, min_row=6, max_row=5 + len(QS))
ch.add_data(data, titles_from_data=True)
ch.set_categories(cats)
ch.height = 8.5
ch.width = 19
ws2.add_chart(ch, 'H4')

start_row = r + 3
ws2.cell(row=start_row - 1, column=1, value='По эмитентам, млрд ₽').font = Font(bold=True, size=11)
hdr = ['Эмитент', 'График 2027', 'Оферты 2027', '0%', '50%', '100%', 'Оферты / график, %']
for j, h in enumerate(hdr, 1):
    c = ws2.cell(row=start_row, column=j, value=h)
    c.fill = H_FILL
    c.font = H_FONT
    c.alignment = CENTER
r = start_row + 1
for n in names:
    t = tot27.get(n, 0) / 1e9
    o = off_iss.get(n, 0) / 1e9
    if not t and not o:
        continue
    ws2.cell(row=r, column=1, value=n)
    ws2.cell(row=r, column=2, value=round(t, 3)).number_format = '0.00'
    ws2.cell(row=r, column=3, value=round(o, 3) if o else None).number_format = '0.00'
    ws2.cell(row=r, column=4, value=round(t, 3)).number_format = '0.00'
    ws2.cell(row=r, column=5, value=round(t + o / 2, 3)).number_format = '0.00'
    ws2.cell(row=r, column=6, value=round(t + o, 3)).number_format = '0.00'
    ws2.cell(row=r, column=7, value=round(o / t * 100, 0) if t else None).number_format = '0'
    if o:
        ws2.cell(row=r, column=3).font = Font(bold=True, color='993C1D')
    r += 1
ws2.cell(row=r, column=1, value='ИТОГО').font = BOLD
for j, v in [(2, GRAND), (3, OFF_GRAND), (4, GRAND), (5, GRAND + OFF_GRAND / 2), (6, GRAND + OFF_GRAND)]:
    c = ws2.cell(row=r, column=j, value=round(v / 1e9, 2))
    c.font = BOLD
    c.fill = GOLD
    c.number_format = '0.00'

ws2.column_dimensions['A'].width = 34
for j in range(2, 8):
    ws2.column_dimensions[get_column_letter(j)].width = 15

# ==================== Лист 3: по месяцам ====================
ws3 = wb.create_sheet('2027 по месяцам')
sheet_title(ws3, 'Выплаты по облигациям по месяцам 2027 года, млрд ₽',
            'Пики внутри года: даты купонов, амортизаций и погашений по графику ISS. Оферты не включены.', 14)
MN = ('янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек')
hdr = ['Эмитент'] + list(MN) + ['Итого 2027']
for j, h in enumerate(hdr, 1):
    c = ws3.cell(row=4, column=j, value=h)
    c.fill = H_FILL
    c.font = H_FONT
    c.alignment = CENTER
r = 5
for n in names:
    ws3.cell(row=r, column=1, value=n)
    for i, m in enumerate(MONTHS):
        v = agg_m[n].get(m, 0)
        ws3.cell(row=r, column=2 + i, value=round(v / 1e9, 3) if v else None)
    ws3.cell(row=r, column=14, value=round(tot27.get(n, 0) / 1e9, 3))
    r += 1
ws3.cell(row=r, column=1, value='ИТОГО').font = BOLD
for i, m in enumerate(MONTHS):
    v = sum(agg_m[n].get(m, 0) for n in names)
    c = ws3.cell(row=r, column=2 + i, value=round(v / 1e9, 2))
    c.font = BOLD
    c.fill = GOLD
ws3.cell(row=r, column=14, value=round(GRAND / 1e9, 2)).font = BOLD
ws3.freeze_panes = 'B5'
ws3.column_dimensions['A'].width = 34
for j in range(2, 15):
    ws3.column_dimensions[get_column_letter(j)].width = 8

# ==================== Лист 4: 2026-2028 ====================
ws4 = wb.create_sheet('2026-2028 по кварталам')
sheet_title(ws4, 'Квартальная динамика выплат 2026 Q4 — 2028 Q4, млрд ₽',
            'Купоны + амортизация + погашение, без оферт. Нужен для оценки «горбов» за пределами 2027 года.', 11)
hdr = ['Эмитент'] + QALL + ['Итого за период']
for j, h in enumerate(hdr, 1):
    c = ws4.cell(row=4, column=j, value=h)
    c.fill = H_FILL
    c.font = H_FONT
    c.alignment = CENTER
r = 5
tot_all = {n: sum(agg_q[n].values()) for n in names}
for n in sorted(names, key=lambda x: -tot_all[x]):
    ws4.cell(row=r, column=1, value=n)
    for i, qq in enumerate(QALL):
        v = agg_q[n].get(qq, 0)
        ws4.cell(row=r, column=2 + i, value=round(v / 1e9, 3) if v else None)
    ws4.cell(row=r, column=11, value=round(tot_all[n] / 1e9, 3))
    r += 1
ws4.cell(row=r, column=1, value='ИТОГО').font = BOLD
for i, qq in enumerate(QALL):
    v = sum(agg_q[n].get(qq, 0) for n in names)
    c = ws4.cell(row=r, column=2 + i, value=round(v / 1e9, 2))
    c.font = BOLD
    c.fill = GOLD
ws4.cell(row=r, column=11, value=round(sum(tot_all.values()) / 1e9, 2)).font = BOLD
ws4.freeze_panes = 'B5'
ws4.column_dimensions['A'].width = 34
for j in range(2, 12):
    ws4.column_dimensions[get_column_letter(j)].width = 10

# ==================== Лист 5: выплаты по выпускам ====================
ws5 = wb.create_sheet('Выплаты по выпускам')
hdr = ['Дата', 'Эмитент', 'ISIN', 'Выпуск', 'Тип выплаты', 'На бумагу, ₽', 'Валюта',
       'Выплата по выпуску, ₽', 'Оценка купона']
for j, h in enumerate(hdr, 1):
    c = ws5.cell(row=1, column=j, value=h)
    c.fill = H_FILL
    c.font = H_FONT
    c.alignment = CENTER
TYPE_RU = {'coupon': 'купон', 'amort': 'амортизация', 'redemption': 'погашение'}
for i, p in enumerate(sorted(pay, key=lambda x: (x['date'], -x['total_rub'])), start=2):
    ws5.cell(row=i, column=1, value=p['date'])
    ws5.cell(row=i, column=2, value=p['issuer'])
    ws5.cell(row=i, column=3, value=p['secid'])
    ws5.cell(row=i, column=4, value=p['name'])
    ws5.cell(row=i, column=5, value=TYPE_RU[p['type']])
    ws5.cell(row=i, column=6, value=p['per_bond']).number_format = '0.00'
    ws5.cell(row=i, column=7, value=p['cur'])
    ws5.cell(row=i, column=8, value=p['total_rub']).number_format = '#,##0'
    ws5.cell(row=i, column=9, value='да' if p['est'] else '')
ws5.auto_filter.ref = f'A1:I{len(pay)+1}'
ws5.freeze_panes = 'A2'
for j, w in [(1, 11), (2, 30), (3, 14), (4, 20), (5, 13), (6, 12), (7, 7), (8, 18), (9, 13)]:
    ws5.column_dimensions[get_column_letter(j)].width = w

# ==================== Лист 6: оферты ====================
ws6 = wb.create_sheet('Оферты 2027-2028')
sheet_title(ws6, 'Оферты (put) по выпускам эмитентов — 2027–2028',
            'Одна строка на выпуск — ближайшая оферта горизонта. Сумма к выкупу = остаток номинала на дату оферты × цена.', 7)
hdr = ['Дата оферты', 'Эмитент', 'Выпуск', 'Цена, %', 'Остаток номинала', 'Сумма к выкупу, ₽', 'Погашение']
for j, h in enumerate(hdr, 1):
    c = ws6.cell(row=4, column=j, value=h)
    c.fill = H_FILL
    c.font = H_FONT
    c.alignment = CENTER
r = 5
for o in sorted(offers, key=lambda x: (x['date'], -x['total_rub'])):
    ws6.cell(row=r, column=1, value=o['date'])
    ws6.cell(row=r, column=2, value=o['issuer'])
    ws6.cell(row=r, column=3, value=o.get('name') or o['secid'])
    ws6.cell(row=r, column=4, value=o['price']).number_format = '0.0'
    ws6.cell(row=r, column=5, value=o.get('face')).number_format = '#,##0.00'
    ws6.cell(row=r, column=6, value=o['total_rub']).number_format = '#,##0'
    ws6.cell(row=r, column=7, value=o.get('matdate'))
    r += 1
ws6.auto_filter.ref = f'A4:G{r-1}'
for j, w in [(1, 12), (2, 30), (3, 22), (4, 9), (5, 15), (6, 18), (7, 12)]:
    ws6.column_dimensions[get_column_letter(j)].width = w

# ==================== Лист 7: валютные выпуски ====================
ws7 = wb.create_sheet('Валютные выпуски')
sheet_title(ws7, 'Валютные выпуски (CNY / USD): параметры и выплаты 2027',
            f'Пересчёт по курсу ЦБ на {sch["today"]}: USD {FX["USD"]:.4f}, CNY {FX["CNY"]:.4f} ₽. '
            'Валютная переоценка и будущий курс не моделируются.', 8)
hdr = ['Эмитент', 'ISIN', 'Выпуск', 'Валюта', 'Номинал', 'Кол-во бумаг', 'Погашение', 'Выплаты 2027, ₽ (эквивалент)']
for j, h in enumerate(hdr, 1):
    c = ws7.cell(row=4, column=j, value=h)
    c.fill = H_FILL
    c.font = H_FONT
    c.alignment = CENTER
r = 5
cur_bonds = [m for m in bonds if m['faceunit'] != 'SUR']
pay_by_sec = collections.defaultdict(float)
for p in pay:
    if p['date'][:4] == '2027':
        pay_by_sec[p['secid']] += p['total_rub']
for m in sorted(cur_bonds, key=lambda x: -pay_by_sec.get(x['secid'], 0)):
    ws7.cell(row=r, column=1, value=m['issuer'])
    ws7.cell(row=r, column=2, value=m['secid'])
    ws7.cell(row=r, column=3, value=m['name'])
    ws7.cell(row=r, column=4, value=m['faceunit'])
    ws7.cell(row=r, column=5, value=m['face0']).number_format = '#,##0.00'
    ws7.cell(row=r, column=6, value=m['size']).number_format = '#,##0'
    ws7.cell(row=r, column=7, value=m['matdate'])
    ws7.cell(row=r, column=8, value=round(pay_by_sec.get(m['secid'], 0))).number_format = '#,##0'
    r += 1
for j, w in [(1, 30), (2, 14), (3, 20), (4, 8), (5, 12), (6, 14), (7, 12), (8, 20)]:
    ws7.column_dimensions[get_column_letter(j)].width = w

# ==================== Лист 8: флоатеры ====================
ws8 = wb.create_sheet('Флоатеры')
sheet_title(ws8, 'Флоатеры: база, спред и ставка, применённая к будущим купонам',
            f'Ставка будущих купонов = {KR*100:.0f}% + спред. Спред = последняя объявленная ставка − значение базы '
            'на дату последней фиксации (КС — история ЦБ; RUONIA — история ЦБ).', 10)
hdr = ['Эмитент', 'Выпуск', 'База', 'Последняя ставка, %', 'Дата фиксации', 'Спред, п.п.',
       'Ставка в расчёте, %', 'Купоны 2027, млрд ₽', 'в т.ч. оценка', 'Погашение']
for j, h in enumerate(hdr, 1):
    c = ws8.cell(row=4, column=j, value=h)
    c.fill = H_FILL
    c.font = Font(color='FFFFFF', bold=True, size=9)
    c.alignment = CENTER
fl = [m for m in bonds if m.get('base') in ('KR', 'RUONIA')]
fl.sort(key=lambda m: -(sum(p['total_rub'] for p in pay if p['secid'] == m['secid'] and p['date'][:4] == '2027')))
r = 5
for m in fl:
    coup27 = sum(p['total_rub'] for p in pay if p['secid'] == m['secid'] and p['date'][:4] == '2027' and p['type'] == 'coupon')
    est = sum(p['total_rub'] for p in pay if p['secid'] == m['secid'] and p['date'][:4] == '2027' and p['est'])
    ws8.cell(row=r, column=1, value=m['issuer'])
    ws8.cell(row=r, column=2, value=m['name'])
    ws8.cell(row=r, column=3, value=m['base'])
    ws8.cell(row=r, column=4, value=round((m['floater_rate'] or 0) * 100, 2))
    ws8.cell(row=r, column=5, value=m['floater_rate_date'])
    ws8.cell(row=r, column=6, value=m['spread_pp'])
    ws8.cell(row=r, column=7, value=round((m['rate_used'] or 0) * 100, 2))
    ws8.cell(row=r, column=8, value=round(coup27 / 1e9, 3)).number_format = '0.00'
    ws8.cell(row=r, column=9, value=round(est / 1e9, 3)).number_format = '0.00'
    ws8.cell(row=r, column=10, value=m['matdate'])
    r += 1
ws8.auto_filter.ref = f'A4:J{r-1}'
ws8.freeze_panes = 'A5'
for j, w in [(1, 28), (2, 20), (3, 9), (4, 14), (5, 13), (6, 11), (7, 13), (8, 14), (9, 12), (10, 12)]:
    ws8.column_dimensions[get_column_letter(j)].width = w

# ==================== Лист 9: методика ====================
cov_m = json.load(open(os.path.join(DATA, 'debt-coverage.json'), encoding='utf-8'))
core_m = [x for x in cov_m if not x['hold']]
known_m = [x for x in core_m if x['coverage'] is not None]


def base_stats(per):
    s_ = [x for x in known_m if x['base_period'] == per]
    return len(s_), sum(x['ds27'] for x_ in s_ for x in [x_])


ws9 = wb.create_sheet('Методика')
sheet_title(ws9, 'Методика: как поток и прибыль переносятся на 2027 год',
            'Каждый шаг воспроизводится скриптами из D://API мосбиржи\\tools. Суммы выплат — млрд ₽.', 6)

ws9.cell(row=4, column=1, value='1. Аппроксимация денежного потока и прибыли на 2027').font = Font(bold=True, size=11)
hdr = ['Показатель', 'База (период)', 'Приведение к 2027', 'Эмитентов', 'Выплаты 2027', 'Что искажает']
for j, h in enumerate(hdr, 1):
    c = ws9.cell(row=5, column=j, value=h)
    c.fill = H_FILL
    c.font = H_FONT
    c.alignment = CENTER

n9, ds9 = base_stats('2026 9м')
n25, ds25 = base_stats('2025 год')
n1h, ds1h = base_stats('2026 1п')
fin_m = [x for x in known_m if x['fin']]
coupons_known = sum(x['coupons27'] for x in known_m)

rows_t = [
    ('Операционный поток, 4100', '9 мес 2026', '× 4/3 — 9 месяцев приводим к 12,\nIV квартал = среднему кварталу',
     n9, ds9, 'Сезонность и разовые обороты не учтены; IV квартал может отличаться от среднего. '
              'Поток уже уменьшен на все проценты (4123 внутри 4100).'),
    ('Операционный поток, 4100', '2025 год', '× 1 — фактический год,\nбез приведения',
     n25, ds25, '2025 год был лучше 2026-го, поэтому для этих эмитентов оценка сверху; '
                'отставание от 2027 года — 1,5 года.'),
    ('Операционный поток, 4100', '1 пол 2026', '× 2 — полугодие к году',
     n1h, ds1h, 'Полугодие не показательно (сезонность, разовые сделки); применяется, '
                'только если нет ни 9 мес, ни 2025 года.'),
    ('Прибыль до налогов, 2300\n(ПКО и лизинг)', '9 мес 2026', '× 4/3',
     len(fin_m), sum(x['ds27'] for x in fin_m),
     'Прибыль уже после процентов, но уменьшена на резервы и амортизацию портфеля — они не денежные. '
     'Выкуп портфеля (рост) не учтён вовсе: его можно остановить, поэтому в расчёт он не входит.'),
    ('Денежные средства, 1250', 'последняя дата', 'без прироста',
     len(known_m), None,
     'Остаток на 30.09.2026 (или 30.06.2026, где 9 мес нет); в течение 2027 года не пополняется.'),
    ('Купоны 2027', 'график ISS', 'флоатеры: 13% + спред',
     len(known_m), coupons_known,
     'Ставка флоатера удерживается постоянной весь год; фактическая будет зависеть от КС.'),
    ('Оферты (put), сценарии 0/50/100%', 'ISS, ближайшая оферта', 'сумма выкупа × доля предъявления',
     len({o['issuer'] for o in offers if o['date'][:4] == '2027'}), OFF_GRAND / 1e9,
     'Складываются с графиком аддитивно: купоны и погашение выкупленной бумаги в модели остаются — оценка сверху.'),
]
r = 6
for row in rows_t:
    for j, v in enumerate(row, 1):
        c = ws9.cell(row=r, column=j, value=v)
        c.alignment = Alignment(wrap_text=True, vertical='top')
        if j in (4, 5):
            c.number_format = '0.0'
        if j == 1:
            c.font = Font(bold=True)
    ws9.row_dimensions[r].height = 58
    r += 1

r += 1
ws9.cell(row=r, column=1, value='2. Формула покрытия и прочие допущения').font = Font(bold=True, size=11)
r += 1
lines = [
    ('Формула', 'Покрытие = (1250 + поток 2027 + купоны 2027) / (купоны 2027 + погашение 2027). '
                'Поток (4100) уже уменьшен на все уплаченные проценты, а в знаменателе стоят только облигационные '
                'выплаты — поэтому купоны возвращаются в числитель. Иначе проценты посчитались бы дважды.'),
    ('Кварталы', 'Поток делится на 4 равные части (квартальных данных в отчётности нет — только накопленные 9 мес). '
                 'Покрытие считается накопленным итогом: (1250 + поток×k/4 + купоны до k) / выплаты до k.'),
    ('Проверка процентов', 'Строка 4123 «проценты по долговым обязательствам» проверена OCR формы 4 у 6 эмитентов: '
                           'заполнена у всех, уплачено 97–99% начисленного — капитализации не видно. У ВИС и Автобан '
                           'строка 2330 в ОФР пустая при уплаченных 7,5 и 3,4 млрд ₽.'),
    ('Что в таблице', 'Все выплаты по облигациям 136 эмитентов рабочей таблицы: купоны, амортизация, финальное погашение. '
                      'Горизонт 2026 Q4 — 2028 Q4, 2027 выделен отдельно. 133 эмитента сопоставлены с ISS, 378 выпусков.'),
    ('Источник', 'MOEX ISS: /iss/emitters/<ID>/securities.json, /iss/securities/<SECID>/bondization.json (пагинация по 100 строк), '
                 '/iss/securities/<ISIN>.json для снятых с торгов выпусков. Ключевая ставка и RUONIA — ЦБ РФ.'),
    ('Сумма по выпуску', 'Выплата на бумагу × количество бумаг (ISSUESIZEPLACED, при отсутствии — ISSUESIZE или карточка бумаги).'),
    ('Флоатеры', f'Допущение: КС = RUONIA = {KR*100:.0f}% в среднем за год. Ставка будущего купона = {KR*100:.0f}% + спред. '
                 'Спред восстановлен как «последняя объявленная ставка − значение базы на дату фиксации». '
                 'Медианный спред — 4,0 п.п. Выпуски с фиксированным купоном, но неизвестными будущими значениями, '
                 'оценены по последней ставке.'),
    ('Оферты', 'Три сценария предъявления: 0%, 50%, 100%. Сумма выкупа = остаток номинала на дату оферты × цена оферты. '
               'Учитывается ближайшая оферта на выпуск; если бумага гасится раньше оферты — не учитывается.'),
    ('Валютные выпуски', 'CNY/USD пересчитаны по курсу ЦБ на дату расчёта; валютная переоценка не моделируется.'),
    ('Индексируемые выпуски', 'SELGOLD/SELSILV (Селигдар) — номинал привязан к цене металла; используется текущий остаток номинала ISS.'),
    ('Холдинги', '15 эмитентов с процентами > 30% выручки исключены из итогов: их РСБУ не отражает группу. '
                 'Вынесены отдельным блоком на листе «Покрытие 2027».'),
    ('Что не включено', 'Банковские кредиты, коммерческие бумаги и внебиржевые займы; выпуски, погашенные до даты расчёта. '
                        'Нет данных по 6 эмитентам: ПГК, ОДК, Гидромаш, Симпл, Рестор, ВТ-Логистик.'),
    ('Проверка', 'График сверен с балансовым долгом (1510+1410+1550+1450): отношение 2027/долг у крупнейших '
                 'заёмщиков 45–67%, выше 90% — только у КИФА.'),
]
for k, v in lines:
    c = ws9.cell(row=r, column=1, value=k)
    c.font = BOLD
    c.alignment = Alignment(vertical='top')
    ws9.merge_cells(start_row=r, start_column=2, end_row=r, end_column=6)
    c2 = ws9.cell(row=r, column=2, value=v)
    c2.alignment = Alignment(wrap_text=True, vertical='top')
    ws9.row_dimensions[r].height = 58
    r += 1

for col, w in (('A', 30), ('B', 18), ('C', 30), ('D', 11), ('E', 13), ('F', 62)):
    ws9.column_dimensions[col].width = w

# ==================== Лист: покрытие 2027 ====================
cov = json.load(open(os.path.join(DATA, 'debt-coverage.json'), encoding='utf-8'))
core = [x for x in cov if not x['hold']]
hold = [x for x in cov if x['hold']]
known = [x for x in core if x['coverage'] is not None]


def _agg(per):
    s_ = [x for x in known if x['base_period'] == per]
    d_ = sum(x['ds27'] for x in s_)
    return ((sum(x['cash'] for x in s_) + sum(x['flow27'] for x in s_) + sum(x['coupons27'] for x in s_)) / d_) if d_ else 0
tot_ds = sum(x['ds27'] for x in core)
cov_ds = sum(x['ds27'] for x in known)
sum_cash = sum(x['cash'] for x in known)
sum_flow = sum(x['flow27'] for x in known)
sum_coup = sum(x['coupons27'] for x in known)
bad = [x for x in known if x['coverage'] < 1]
neg = [x for x in known if x['flow27'] < 0]
wc_up = sum(x['net_wc'] for x in core if (x.get('net_wc') or 0) > 0)

wsc = wb.create_sheet('Покрытие 2027')
sheet_title(wsc, 'Покрытие выплат 2027: денежные средства + операционный поток (2027 = АППГ)',
            'Без эмитентов с профилем холдинга (проценты > 30% выручки) — они вынесены в блок ниже. '
            'Поток 2027 = 4100 за 9 мес 2026 × 4/3. Покрытие = (1250 + поток + купоны) / (купоны + погашение): '
            'проценты уже вычтены в 4100, купоны возвращаются в числитель — двойного счёта нет.', 14)

summ = [
    ('Эмитентов в расчёте', f'{len(core)} (исключено холдингов: {len(hold)} — {sum(x["ds27"] for x in hold):.1f} млрд ₽ выплат)'),
    ('База расчёта', f"ОДДС (4100): {sum(1 for x in core if x['base'] == 'OCF')} эмитентов; "
                     f"прибыль (2300) для ПКО и лизинга: {sum(1 for x in core if x['base'] == 'PBT')} — "
                     f"вместе покрывают {cov_ds:.1f} млрд ₽ ({cov_ds/tot_ds*100:.0f}% выплат)"),
    ('Период базы', ' | '.join(f"{k}: {v} эмитентов, {sum(x['ds27'] for x in core if x['base_period'] == k and x['coverage'] is not None):.1f} млрд ₽, "
                               f"покрытие {_agg(k):.2f}" for k, v in
                               sorted(collections.Counter(x['base_period'] for x in core if x['coverage'] is not None).items(),
                                      key=lambda z: -sum(x['ds27'] for x in core if x['base_period'] == z[0])))),
    ('Нет данных', f"{sum(1 for x in core if x['base'] is None)} — {sum(x['ds27'] for x in core if x['base'] is None):.1f} млрд ₽ выплат"),
    ('Денежные средства (1250)', f'{sum_cash:.1f} млрд ₽'),
    ('Операционный поток 2027 (АППГ ×4/3)', f'{sum_flow:.1f} млрд ₽'),
    ('Выплаты по графику 2027', f'{tot_ds:.1f} млрд ₽'),
    ('Агрегатное покрытие', f'{(sum_cash + sum_flow + sum_coup) / cov_ds:.2f}×'),
    ('Покрытие < 1', f"{len(bad)} эмитентов, {sum(x['ds27'] for x in bad):.1f} млрд ₽"),
    ('Отрицательный поток 2027', f"{len(neg)} эмитентов, {sum(x['ds27'] for x in neg):.1f} млрд ₽"),
    ('Нетто-дебиторка по положительным', f'{wc_up:.1f} млрд ₽; при сборе 50% — +{wc_up*0.5:.1f} млрд ₽ (в базу не входит)'),
]
r = 4
for k, v in summ:
    c = wsc.cell(row=r, column=1, value=k)
    c.font = Font(size=9, color='595959')
    c2 = wsc.cell(row=r, column=2, value=v)
    c2.font = Font(bold=True, size=10)
    wsc.merge_cells(start_row=r, start_column=2, end_row=r, end_column=6)
    r += 1

RED = PatternFill('solid', fgColor='FCE4E4')
ORA = PatternFill('solid', fgColor='FDF0E0')


def cov_table(rows_list, row0, title):
    c = wsc.cell(row=row0, column=1, value=title)
    c.font = Font(bold=True, size=11)
    hdr = ['Эмитент', 'База', '1250', '4100 9м26', 'Поток 2027', 'Купоны', 'Погашение',
           'Выплаты 2027', 'Покрытие', 'Оферты', 'Покрытие\nс офертами', 'Нетто ДЗ−КЗ',
           'Покрытие\n+50% ДЗ', 'Проценты\nуплачено (OCR)', 'Проценты\nначислено',
           'Проценты:\nстатус', 'Флаг']
    rr = row0 + 1
    for j, h in enumerate(hdr, 1):
        cc = wsc.cell(row=rr, column=j, value=h)
        cc.fill = H_FILL
        cc.font = H_FONT
        cc.alignment = CENTER
    rr += 1
    for x in rows_list:
        wsc.cell(row=rr, column=1, value=x['issuer'])
        per = {'2026 9м': '9м26', '2025 год': '2025', '2026 1п': '1п26', None: ''}.get(x.get('base_period'), '')
        wsc.cell(row=rr, column=2, value=({'OCF': 'ОДДС', 'PBT': 'ОФР', None: '—'}[x['base']] + (' ' + per if per else '')))
        for j, key in ((3, 'cash'), (4, 'ocf9'), (5, 'flow27'), (6, 'coupons27'), (7, 'principal27'),
                       (8, 'ds27'), (9, 'coverage'), (10, 'offers27'), (11, 'coverage_offers'),
                       (12, 'net_wc'), (13, 'coverage_wc'), (14, 'int_paid'), (15, 'int_accrued')):
            v = x.get(key)
            cc = wsc.cell(row=rr, column=j, value=v if v not in (None, 0) or key in ('ds27', 'coupons27', 'principal27') else None)
            cc.number_format = '0.00'
        fl = []
        if x['base'] is None:
            fl.append('нет данных')
        if x['flow27'] is not None and x['flow27'] < 0:
            fl.append('поток < 0')
        if x['hold']:
            fl.append('исключён: профиль холдинга')
        if x['coverage'] is not None and x['coverage'] < 1:
            fl.append('покрытие < 1')
        wsc.cell(row=rr, column=16, value=x.get('int_flag')).font = Font(size=8)
        if x.get('int_flag') == 'нет данных':
            wsc.cell(row=rr, column=16).fill = ORA
        wsc.cell(row=rr, column=17, value='; '.join(fl)).font = GREY
        if x['coverage'] is not None and x['coverage'] < 1:
            wsc.cell(row=rr, column=9).fill = RED
            wsc.cell(row=rr, column=11).fill = RED
        if x['flow27'] is not None and x['flow27'] < 0:
            wsc.cell(row=rr, column=5).fill = ORA
        rr += 1
    return rr


r = cov_table(core, r + 1, 'Основная выборка (без холдингов)')
r = cov_table(hold, r + 2, 'Исключены: профиль холдинга (проценты > 30% выручки) — РСБУ не отражает группу')

wsc.column_dimensions['A'].width = 34
for j in range(2, 17):
    wsc.column_dimensions[get_column_letter(j)].width = 11
wsc.column_dimensions['Q'].width = 38

# ==================== Лист: покрытие по кварталам ====================
wsq = wb.create_sheet('Покрытие по кварталам')
sheet_title(wsq, 'Поквартальное покрытие 2027 (накопленным итогом)',
            'Поток распределён равномерно: 4100(9м) / 3 в квартал — в отчётности только накопленные 9 мес, '
            'квартальных данных нет. Покрытие_k = (1250 + поток×k/4 + купоны до k) / выплаты до k. '
            'Без холдингов.', 9)

wsq.cell(row=4, column=1, value='Портфель, млрд ₽').font = Font(bold=True, size=11)
hdr = ['Показатель', 'Q1', 'Q2', 'Q3', 'Q4']
for j, h in enumerate(hdr, 1):
    c = wsq.cell(row=5, column=j, value=h)
    c.fill = H_FILL
    c.font = H_FONT
    c.alignment = CENTER
rows_pf = []
cum_pay, cum_coup, cum_off = [], [], []
for k, qq in enumerate(QS, start=1):
    cum_pay.append(sum(x['q_cum_pay'].get(qq, 0) or 0 for x in known))
    cum_coup.append(sum(x['q_cum_coup'].get(qq, 0) or 0 for x in known))
    cum_off.append(sum((x['q_cum_pay'].get(qq, 0) or 0) for x in known) * 0)  # заглушка
off_cum = []
cump = 0.0
for qq in QS:
    cump += sum(x['offers27'] for x in known if False)  # не используется
rows_pf.append(('Выплаты накопленным итогом', [round(v, 1) for v in cum_pay]))
rows_pf.append(('в т.ч. купоны', [round(v, 1) for v in cum_coup]))
rows_pf.append(('Поток накопленным итогом (×k/4)', [round(sum_flow * k / 4, 1) for k in range(1, 5)]))
rows_pf.append(('Денежные средства', [round(sum_cash, 1)] * 4))
rows_pf.append(('Доступно = 1250 + поток + купоны',
                [round(sum_cash + sum_flow * k / 4 + cum_coup[k - 1], 1) for k in range(1, 5)]))
rows_pf.append(('Покрытие (график)',
                [round((sum_cash + sum_flow * k / 4 + cum_coup[k - 1]) / cum_pay[k - 1], 2) for k in range(1, 5)]))
r = 6
for name, vals in rows_pf:
    wsq.cell(row=r, column=1, value=name).font = Font(bold=name.startswith('Покрытие'))
    for j, v in enumerate(vals, start=2):
        c = wsq.cell(row=r, column=j, value=v)
        c.number_format = '0.00'
        if name.startswith('Покрытие'):
            c.font = BOLD
            c.fill = RED if v < 1 else PatternFill('solid', fgColor='E2F0E6')
    r += 1

# оферты накопленным итогом
r += 1
wsq.cell(row=r, column=1, value='С офертами 100%').font = Font(bold=True, size=11)
r += 1
for j, h in enumerate(hdr, 1):
    c = wsq.cell(row=r, column=j, value=h)
    c.fill = H_FILL
    c.font = H_FONT
    c.alignment = CENTER
r += 1
cum_off = []
acc = 0.0
for qq in QS:
    acc += sum(x['offers27'] * 0 for x in known)
# считаем по фактическим датам оферт
import collections as _c
off_by_q = _c.defaultdict(float)
for o in offers:
    if o['date'][:4] == '2027' and o['issuer'] in {x['issuer'] for x in known}:
        off_by_q[q(o['date'])] += o['total_rub'] / 1e9
acc = 0.0
cum_off = []
for qq in QS:
    acc += off_by_q.get(qq, 0)
    cum_off.append(acc)
wsq.cell(row=r, column=1, value='Выплаты + оферты накопленным итогом')
for j, v in enumerate([round(cum_pay[k] + cum_off[k], 1) for k in range(4)], start=2):
    wsq.cell(row=r, column=j, value=v).number_format = '0.00'
r += 1
wsq.cell(row=r, column=1, value='Покрытие с офертами').font = BOLD
for j in range(4):
    v = (sum_cash + sum_flow * (j + 1) / 4 + cum_coup[j]) / (cum_pay[j] + cum_off[j])
    c = wsq.cell(row=r, column=j + 2, value=round(v, 2))
    c.font = BOLD
    c.fill = RED if v < 1 else PatternFill('solid', fgColor='E2F0E6')
    c.number_format = '0.00'

# --- по эмитентам ---
r += 3
wsq.cell(row=r, column=1, value='По эмитентам: накопленное покрытие').font = Font(bold=True, size=11)
r += 1
hdr = ['Эмитент', 'Выплаты 2027', 'Покрытие Q1', 'Покрытие Q2', 'Покрытие Q3', 'Покрытие Q4',
       'Первый провал', 'Поток < 0']
for j, h in enumerate(hdr, 1):
    c = wsq.cell(row=r, column=j, value=h)
    c.fill = H_FILL
    c.font = H_FONT
    c.alignment = CENTER
r += 1
for x in sorted(known, key=lambda z: -z['ds27']):
    wsq.cell(row=r, column=1, value=x['issuer'])
    wsq.cell(row=r, column=2, value=x['ds27']).number_format = '0.00'
    first = ''
    for j, qq in enumerate(QS, start=3):
        v = x['q_cov'].get(qq)
        c = wsq.cell(row=r, column=j, value=v)
        c.number_format = '0.00'
        if v is not None and v < 1:
            c.fill = RED
            if not first:
                first = qq[-2:] + ' кв.'
    wsq.cell(row=r, column=7, value=first or '—')
    wsq.cell(row=r, column=8, value='да' if (x['flow27'] or 0) < 0 else '')
    r += 1

wsq.column_dimensions['A'].width = 34
for j in range(2, 9):
    wsq.column_dimensions[get_column_letter(j)].width = 12

wb.save(OUT)
print('saved', OUT)
print('график 2027:', round(GRAND / 1e9, 2), '| оферты 2027:', round(OFF_GRAND / 1e9, 2),
      '| с офертами 100%:', round((GRAND + OFF_GRAND) / 1e9, 2))
