// Отчет по портфелю всех счетов (из выгрузок QUIK data/portfolio_T*.csv).
//   node tools/portfolio-report.mjs [--accounts 0000A1,0000A2,...] [--tags T1,T2]
//        [--days 30] [--week] [--big 50000] [--html data/portfolio-report.html] [--open]
//        [--csv data/portfolio-positions.csv] [--json data/portfolio-report.json]
//        [--quiet] [--no-iss]
//
// Что делает:
//   1. читает все data/portfolio_*.csv (оба терминала), сводит позиции по счетам;
//   2. обогащает через ISS: эмитент, вид облигации (фикс/флоатер/линкер),
//      привязка номинала (валюта, золото/серебро — индексируемые), рейтинги
//      эмитентов, полный график выпусков (bondization);
//   3. считает: распределение по видам активов, консолидацию выпусков по
//      эмитенту, срезы облигаций по виду купона со средней дюрацией и
//      доходностью, срезы по валюте номинала/выплат и индексации,
//      распределение по кредитным рейтингам с датами пересмотра (+1 год),
//      секторам;
//   4. календарь выплат на неделю/месяц и крупные выплаты + корпоративные
//      действия (оферты, амортизация, погашение) со стоимостным риском;
//      даты — с учётом рабочих дней РФ: выплата в нерабочий день эмитент
//      делает в первый рабочий после, зачисление на счёт брокера — ещё на
//      один рабочий день позже (порядок НРД, см. tools/ru-cal.mjs);
//      события считаются по ВСЕМ выпускам эмитентов портфеля, в т.ч. вне
//      портфеля (тираж x номинал, валюта выпуска — переключатель в HTML);
//   5. HTML: все срезы + таблицы, фильтр по счетам в браузере (echarts встроен).
//
// Рейтинги: приоритет — рейтинг ВЫПУСКА (ISS /iss/cci/rating/.../isin_<ISIN>.json,
// затем реестр ЦБ ratings.cbr.ru по ISIN), затем эмитента; ручной рейтинг из
// data/ratings-manual.json (пресс-релизы агентств) — если всё выше пусто; ОФЗ
// (secCode SU* / SECTYPE=3 / Минфин) — условно AAA для аналитики.
// Амортизации: % в bondization МОЕХ — от НАЧАЛЬНОГО номинала (valueprc), суммы
// купонов — от текущего номинала периода; номинал на погашение/оферту = текущий
// остаток минус будущие амортизации до даты.
// Все таблицы HTML сортируются кликом по заголовку (числа — по убыванию);
// длинные имена эмитентов переносятся, полное имя — во всплывающей подсказке.
//
// Курсы валют берутся из выгрузки QUIK (колонка rate_to_rub) — как считал
// терминал; для валютных выплат из ISS это приближение, но согласованное
// со стоимостью позиций.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { iss } from './iss-lib.mjs';
import { emitterRatings, parseRating, ratingGroup, ratingColor, RATING_ORDER,
         issBondization, todayMsk, pause } from './bondmath.mjs';
import { prefetchCal, cashDates, calSourceName } from './ru-cal.mjs';
import { num, loadPositions } from './lib/portfolio-csv.mjs';
import { buildHtml } from './lib/portfolio-html.mjs';

// ---------- разбор аргументов ----------
const opts = { accounts: null, tags: null, days: 30, week: false, big: 50000, html: 'data/portfolio-report.html', open: false, csv: 'data/portfolio-positions.csv', json: 'data/portfolio-report.json', quiet: false, iss: true };
for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a === '--accounts') opts.accounts = process.argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--tags') opts.tags = process.argv[++i].split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    else if (a === '--days') opts.days = Number(process.argv[++i]);
    else if (a === '--week') opts.week = true;
    else if (a === '--big') opts.big = Number(process.argv[++i]);
    else if (a === '--html') opts.html = process.argv[++i];
    else if (a === '--open') opts.open = true;
    else if (a === '--csv') opts.csv = process.argv[++i];
    else if (a === '--json') opts.json = process.argv[++i];
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--no-iss') opts.iss = false;
    else if (a === '--help' || a === '-h') { console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(0, 14).join('\n')); process.exit(0); }
}
const say = (...m) => { if (!opts.quiet) console.log(...m); };

// ---------- маппинги ----------
const SECTYPE_NAME = { 1: 'Акции', 3: 'Государственные', 4: 'Субфедеральные/муниципальные', 6: 'Индексируемые', 8: 'Корпоративные', 9: 'Биржевые' };
const TYPE_NAME = { corporate_bond: 'Корпораты', exchange_bond: 'Биржевые', gov_bond: 'Государственные',
    common_share: 'Акции', preferred_share: 'Акции', etf: 'Фонды (ETF)', fund: 'Фонды (ПИФ/БПИФ)',
    exchange_ppif: 'Фонды (БПИФ)', public_ppif: 'Фонды (ПИФ)',
    stock_index_pf: 'Индексы', currency: 'Валюта', deposit: 'Денежные позиции' };
const assetClass = p => {
    if (p.rec_type === 'CASH') return 'Денежные позиции';
    if (p.is_bond === '1') return 'Облигации';
    // ETF денежного рынка по сути кэш (по решению владельца портфеля — считать в деньгах);
    // VDOR (фонд ВДО, облигации) пока остаётся фондом — отдельное решение
    if (p.sec_code === 'LQDT') return 'Денежные позиции';
    const t = (p.iss_type || p.sec_type || '').toLowerCase();
    if (/etf|fund|ppif|pif/.test(t)) return 'Фонды';
    if (/share/.test(t)) return 'Акции';
    return p.sec_type || 'Прочее';
};
// Оценка рейтинга для сортировки: выше = лучше (AAA=17, н/д=0)
const ratingScore = g => {
    const i = RATING_ORDER.indexOf(g);
    return i < 0 ? 0 : RATING_ORDER.length - i - 1;
};
// Короткое имя эмитента для консоли (в HTML — своя версия):
// убираем правовые формы — полные ведущие, короткие (ПАО/ООО/АО) и в скобках
const shortIssuer = n => {    if (!n) return '';
    if (/Министерство финансов/i.test(n)) return 'Минфин РФ (ОФЗ)';
    const s = String(n)
        .replace(/\s*\((?:публичное |открытое |закрытое |непубличное )?акционерное общество\)/gi, '')
        .replace(/\s*\(общество с ограниченной ответственностью\)/gi, '')
        .replace(/\s*\((?:ПАО|ОАО|ЗАО|ООО|АО|НАО)\)/gi, '')
        .replace(/^\s*(?:Публичное|Открытое|Закрытое|Непубличное)\s+акционерное\s+общество\s*/i, '')
        .replace(/^\s*Акционерное\s+общество\s*/i, '')
        .replace(/^\s*Общество\s+с\s+ограниченной\s+ответственностью\s*/i, '')
        .replace(/^\s*(?:Федеральное\s+государственное\s+)?(?:унитарное\s+)?предприятие\s*/i, '')
        .replace(/^\s*(?:ПАО|ОАО|ЗАО|ООО|НАО)\s+/i, '')
        .replace(/\s+(?:ПАО|ОАО|ЗАО|НАО)\s*$/i, '')
        .replace(/[«"]/g, '')
        .trim();
    return s || n;
};
const FMT = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });

// ---------- кэш обогащения ----------
const CACHE_FILE = 'data/portfolio-report-cache.json';
const BZ_CACHE_FILE = 'data/portfolio-bondization-cache.json';
const loadCache = f => existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {};
const saveCache = (f, c) => writeFileSync(f, JSON.stringify(c));
let emitterCache = loadCache(CACHE_FILE);      // SECID -> {emitent_id, emitent_title, type}
let bzCache = loadCache(BZ_CACHE_FILE);        // SECID -> {coupons:[], amort:[], rows:[]} (урезано)
// выпуски эмитентов портфеля, которых в портфеле НЕТ (для проверки событий по эмитенту)
let OTHER_ISSUES = [];

// ---------- рейтинги выпусков из реестра ЦБ (ratings.cbr.ru) ----------
// Портал отдаёт JSON-API (bitrix ajax): POST /bitrix/services/main/ajax.php?
// c=prr.form&action=searchRating, тело fields[isin]=<ISIN>. Публичных страниц без JS
// нет — работает только тот вызов; csrf-токен и cookies берём с главной страницы.
// Ответ — все рейтинговые действия по выпуску (в т.ч. отзыв: ratingAction WD).
const CBR_CACHE_FILE = 'data/portfolio-cbr-cache.json';   // ISIN -> {items, best}
let cbrSession = null;
async function cbrApiSearch(isin) {
    const post = async () => {
        if (!cbrSession) {
            const home = await fetch('https://ratings.cbr.ru/', {
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36' } });
            const html = await home.text();
            cbrSession = {
                csrf: html.match(/bitrix_sessid":"([a-f0-9]{32})"/)?.[1] || '',
                cookie: home.headers.getSetCookie().map(c => c.split(';')[0]).join('; '),
            };
        }
        return fetch('https://ratings.cbr.ru/bitrix/services/main/ajax.php?mode=ajax&c=prr.form&action=searchRating', {
            method: 'POST',
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
                       'Content-Type': 'application/x-www-form-urlencoded', 'bx-ajax': 'true',
                       'x-bitrix-site-id': 's1', 'x-bitrix-csrf-token': cbrSession.csrf, 'Referer': 'https://ratings.cbr.ru/',
                       Cookie: cbrSession.cookie },
            body: `fields[formSearh]=quick&fields[captchaCode]=&fields[dateFrom]=&fields[dateTo]=&fields[ratingName]=&fields[inn]=&fields[isin]=${encodeURIComponent(isin)}&fields[koNumber]=&page=1`,
        });
    };
    let res = await post();
    let j = await res.json().catch(() => null);
    if (!j || j.status !== 'success') {  // протухла сессия — обновляем и пробуем еще раз
        cbrSession = null;
        res = await post();
        j = await res.json().catch(() => null);
    }
    if (!j || j.status !== 'success') return [];
    const items = (j.data?.itemList || []).map(r => {
        const p = parseRating(r.ratingValue);
        const d = String(r.releaseDate || '');
        return { agency: r.kraName, value: r.ratingValue, object: r.objectName,
                 date: /^(\d{2})\.(\d{2})\.(\d{4})$/.test(d) ? `${d.slice(6, 10)}-${d.slice(3, 5)}-${d.slice(0, 2)}` : d,
                 action: r.ratingAction, withdrawn: /^WD/i.test(r.ratingAction || ''),
                 code: p?.code ?? null, score: p?.score ?? null };
    });
    // актуальный рейтинг: последнее действие без отзыва; при нескольких агентствах — лучший
    const best = items.filter(x => !x.withdrawn && x.score != null)
        .sort((a, b) => (b.score - a.score) || String(b.date).localeCompare(String(a.date)))[0] || null;
    return { items, best };
}

// ---------- ISS ----------
async function loadIssLists() {
    const [bonds, shares] = await Promise.all([
        iss('/iss/engines/stock/markets/bonds/securities.json', { limit: 'unlimited' }),
        iss('/iss/engines/stock/markets/shares/securities.json', { limit: 'unlimited' }),
    ]);
    const mapOf = resp => {
        const b = resp.json?.securities;
        if (!b) return { map: {}, ci: {} };
        const ci = Object.fromEntries(b.columns.map((c, i) => [c, i]));
        return { map: Object.fromEntries(b.data.map(r => [r[ci.SECID], r])), ci };
    };
    const B = mapOf(bonds), S = mapOf(shares);

    const pickBond = row => row ? {
        bondtype: row[B.ci.BONDTYPE] ?? '', bondsubtype: row[B.ci.BONDSUBTYPE] ?? '',
        coupon_details: row[B.ci.COUPON_DETAILS] ?? '', facevalue_type: row[B.ci.FACEVALUE_TYPE] ?? '',
        faceunit: row[B.ci.FACEUNIT] ?? '', matdate: row[B.ci.MATDATE] ?? '',
        sectype: row[B.ci.SECTYPE] ?? '', listlevel: row[B.ci.LISTLEVEL] ?? '',
        secname: row[B.ci.SECNAME] ?? '', isin: row[B.ci.ISIN] ?? '',
        currencyid: row[B.ci.CURRENCYID] ?? '', buybackprice: row[B.ci.BUYBACKPRICE] ?? '',
        buybackdate: row[B.ci.BUYBACKDATE] ?? '', offerdate: row[B.ci.OFFERDATE] ?? '',
        prevprice: row[B.ci.PREVPRICE] ?? '', yield: row[B.ci.YIELDATPREVWAPRICE] ?? '',
        emitent_id: row[B.ci.EMITENT_ID] ?? '', facevalue: row[B.ci.FACEVALUE] ?? '',
        couponpercent: row[B.ci.COUPONPERCENT] ?? '', couponvalue: row[B.ci.COUPONVALUE] ?? '',
    } : null;
    const pickShare = row => row ? {
        secname: row[S.ci.SECNAME] ?? '', isin: row[S.ci.ISIN] ?? '',
        faceunit: row[S.ci.FACEUNIT] ?? '', sectype: row[S.ci.SECTYPE] ?? '',
        listlevel: row[S.ci.LISTLEVEL] ?? '', currencyid: row[S.ci.CURRENCYID] ?? '',
    } : null;

    return { bondsMap: B.map, bondsRows: Object.values(B.map), bondsCi: B.ci, sharesMap: S.map, pickBond, pickShare };
}

// ---------- группы эмитентов (data/issuer-groups.json) ----------
const ISSUER_GROUPS = {};
(function loadIssuerGroups() {
    const f = 'data/issuer-groups.json';
    if (!existsSync(f)) return;
    try {
        const g = JSON.parse(readFileSync(f, 'utf8'));
        for (const [key, v] of Object.entries(g)) {
            if (key.startsWith('_') || !v || typeof v !== 'object') continue;
            for (const id of v.emitters || []) ISSUER_GROUPS[String(id)] = v['название'] || key;
        }
    } catch { /* группы - необязательное обогащение */ }
})();

// ---------- ручные рейтинги (data/ratings-manual.json) ----------
// Конвенция как у market-map.mjs: ключ — EMITTER_ID либо regexp по названию бумаги/эмитента;
// записи с пустым rating — список известных пробелов, игнорируются.
// Смысл файла — «дописать то, чего нет в ISS/реестре ЦБ» (см. _комментарий в самом файле),
// поэтому в отчёте применяется только когда ни ISS, ни ЦБ рейтинг не отдали.
const MANUAL_RATINGS = {};
(function loadManualRatings() {
    const f = 'data/ratings-manual.json';
    if (!existsSync(f)) return;
    try {
        const raw = JSON.parse(readFileSync(f, 'utf8'));
        for (const [k, v] of Object.entries(raw)) {
            if (k.startsWith('_') || !v || !v.rating) continue;
            MANUAL_RATINGS[k] = { rating: v.rating, agency: v.agency || null, date: v.date || null, who: v._кто || null };
        }
    } catch { /* ручные рейтинги - необязательное обогащение */ }
})();
const manualRatingFor = p => {
    const direct = MANUAL_RATINGS[String(p.emitent_id ?? '')];
    if (direct) return direct;
    const text = `${p.name || ''} ${p.iss_bond?.secname || ''} ${p.emitent_title || ''}`;
    for (const [k, v] of Object.entries(MANUAL_RATINGS)) {
        if (new RegExp(k, 'i').test(text)) return v;
    }
    return null;
};

// ---------- даты ----------
const addYear = s => { // +1 год к дате ГГГГ-ММ-ДД (29.02 -> 28.02)
    const d = String(s).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
    let [y, m, dd] = d.split('-').map(Number);
    y += 1;
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    if (dd > last) dd = last;
    return `${y}-${String(m).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
};

// ---------- обогащение позиций ----------
async function enrich(positions, L, horizonDays = opts.days) {
    const bonds = [...new Set(positions.filter(p => p.is_bond === '1').map(p => p.sec_code))];
    const others = [...new Set(positions.filter(p => p.rec_type === 'SEC' && p.is_bond !== '1').map(p => p.sec_code))];

    // 1) справочник: эмитент по бумаге (/iss/securities.json?q=<SECID>, кэш)
    const needRef = [...bonds, ...others].filter(s => !(s in emitterCache));
    for (let i = 0; i < needRef.length; i++) {
        const s = needRef[i];
        try {
            const r = await iss('/iss/securities.json', { q: s });
            const row = r.json?.securities?.data?.find(x => x[0] === s);
            emitterCache[s] = row ? { emitent_id: row[6], emitent_title: row[7], type: row[10], inn: row[8] } : null;
        } catch { emitterCache[s] = null; }
        if (i % 20 === 19) { saveCache(CACHE_FILE, emitterCache); say(`  справочник инструментов: ${i + 1}/${needRef.length}`); }
        await pause(120);
    }
    saveCache(CACHE_FILE, emitterCache);

    // 2) рейтинги эмитентов (один запрос на эмитента, кэш)
    const RATING_CACHE_FILE = 'data/portfolio-ratings-cache.json';
    const ratingCache = loadCache(RATING_CACHE_FILE);
    const emitterIds = [...new Set(Object.values(emitterCache).map(v => v?.emitent_id).filter(Boolean))];
    for (let i = 0; i < emitterIds.length; i++) {
        const id = String(emitterIds[i]);
        if (ratingCache[id]) continue;
        ratingCache[id] = await emitterRatings(id);
        if (i % 10 === 9) { saveCache(RATING_CACHE_FILE, ratingCache); say(`  рейтинги: ${i + 1}/${emitterIds.length}`); }
        await pause(120);
    }
    saveCache(RATING_CACHE_FILE, ratingCache);

    // 2b) рейтинги ВЫПУСКОВ (/iss/cci/rating/companies/ecbd_<EMITTER_ID>/securities/isin_<ISIN>.json)
    // В ISS заполнены у меньшинства бумаг, но когда есть — приоритетнее эмитентского
    const ISSUE_RATING_FILE = 'data/portfolio-rating-issue-cache.json';
    const issueRatingCache = loadCache(ISSUE_RATING_FILE);
    const issueNeed = bonds.filter(s => {
        const ref = emitterCache[s];
        const isin = positions.find(p => p.sec_code === s)?.isin;
        return ref?.emitent_id && isin && !issueRatingCache[isin];
    }).map(s => ({ sec: s, emitter: emitterCache[s].emitent_id,
                   isin: positions.find(p => p.sec_code === s)?.isin }));
    for (let i = 0; i < issueNeed.length; i++) {
        const b = issueNeed[i];
        try {
            const r = await iss(`/iss/cci/rating/companies/ecbd_${b.emitter}/securities/isin_${b.isin}.json`);
            const blk = r.json?.cci_rating_securities;
            const items = [];
            if (blk?.columns) {
                const idx = blk.columns.reduce((m, c, j) => { m[c] = j; return m; }, {});
                for (const row of blk.data) {
                    const p = parseRating(row[idx.rating_level_name_short_ru]);
                    items.push({ agency: row[idx.agency_name_short_ru], value: row[idx.rating_level_name_short_ru],
                                 date: String(row[idx.rating_date] || '').slice(0, 10),
                                 code: p?.code ?? null, score: p?.score ?? null });
                }
            }
            issueRatingCache[b.isin] = { items, best: items.filter(x => x.score != null).sort((a, b2) => b2.score - a.score)[0] || null };
        } catch { issueRatingCache[b.isin] = { items: [], best: null, error: true }; }
        if (i % 20 === 19) { saveCache(ISSUE_RATING_FILE, issueRatingCache); say(`  рейтинги выпусков: ${i + 1}/${issueNeed.length}`); }
        await pause(120);
    }
    saveCache(ISSUE_RATING_FILE, issueRatingCache);

    // 2c) рейтинги ВЫПУСКОВ из реестра ЦБ (ratings.cbr.ru): добираем ISIN, по которым
    // ISS ничего не дал. Учитываем только актуальные действия (без WD - отзыв).
    const cbrCache = loadCache(CBR_CACHE_FILE);
    const cbrNeed = bonds.filter(s => {
        const isin = positions.find(p => p.sec_code === s)?.isin;
        return isin && !cbrCache[isin] && !issueRatingCache[isin]?.best;
    });
    for (let i = 0; i < cbrNeed.length; i++) {
        const isin = positions.find(p => p.sec_code === cbrNeed[i])?.isin;
        try { cbrCache[isin] = await cbrApiSearch(isin); }
        catch { cbrCache[isin] = { items: [], best: null, error: true }; }
        if (i % 10 === 9) { saveCache(CBR_CACHE_FILE, cbrCache); say(`  рейтинги ЦБ: ${i + 1}/${cbrNeed.length}`); }
        await pause(250);
    }
    saveCache(CBR_CACHE_FILE, cbrCache);

    // 3) полные графики выпусков (купоны + амортизация, кэш)
    for (let i = 0; i < bonds.length; i++) {
        const s = bonds[i];
        if (bzCache[s]) continue;
        try {
            const bz = await issBondization(s);
            bzCache[s] = { coupons: bz.coupons, amortizations: bz.amortizations,
                           rows: bz.rows, currentFace: bz.currentFace, initialFace: bz.initialFace };
        } catch { bzCache[s] = { error: true }; }
        if (i % 20 === 19) { saveCache(BZ_CACHE_FILE, bzCache); say(`  графики выпусков: ${i + 1}/${bonds.length}`); }
        await pause(120);
    }
    saveCache(BZ_CACHE_FILE, bzCache);

    // 3b) ВСЕ остальные выпуски эмитентов портфеля (не только hold):
    // для проверки погашений/оферт/амортизаций по долгу эмитента целиком.
    // Связь выпуск->эмитент: поиск ISS по ИНН эмитента (/iss/securities.json?q=<ИНН>,
    // поиск отдаёт ВСЕ бумаги компании, включая облигации), кэш на файл.
    // Если ИНН неизвестен (старый кэш) — добираем запросом по одной бумаге эмитента;
    // для регионов без ИНН — поиск по названию.
    const heldSec = new Set(positions.filter(p => p.is_bond === '1').map(p => p.sec_code));
    const horizonDate = addDaysStr(todayMsk(), horizonDays);
    const emitterInfo = new Map();      // eid -> { title, inn, probe: первая бумага }
    for (const [sec, v] of Object.entries(emitterCache)) {
        if (!v?.emitent_id) continue;
        const eid = String(v.emitent_id);
        if (!emitterInfo.has(eid)) emitterInfo.set(eid, { title: v.emitent_title, inn: v.inn || null, probe: sec });
    }
    const EMITTER_ISSUES_FILE = 'data/portfolio-emitter-issues-cache.json';
    const emitterIssuesCache = loadCache(EMITTER_ISSUES_FILE);

    // поиск бумаг эмитента: страницы по 100, пока не кончатся или 2 страницы без совпадений
    const searchIssuerSecids = async (query, eid) => {
        const found = [];
        let start = 0, emptyPages = 0;
        for (let page = 0; page < 8; page++) {
            const params = { q: query, 'iss.meta': 'off', limit: 100 };
            if (start) params.start = start;
            const r = await iss('/iss/securities.json', params);
            const cols = r.json?.securities?.columns ?? [], data = r.json?.securities?.data ?? [];
            const ci = Object.fromEntries(cols.map((c, i) => [c, i]));
            const mine = data.filter(x => String(x[ci.emitent_id] ?? '') === eid);
            found.push(...mine.map(x => x[ci.secid]));
            if (data.length < 100) break;
            if (!mine.length && ++emptyPages >= 2) break;
            emptyPages = 0;
            start += 100;
            await pause(150);
        }
        return found;
    };

    const needIssuers = [...emitterInfo.keys()].filter(id => !emitterIssuesCache[id]);
    for (let i = 0; i < needIssuers.length; i++) {
        const eid = needIssuers[i];
        const info = emitterInfo.get(eid);
        let secids = [];
        // ИНН: из кэша или добираем запросом по бумаге эмитента
        let inn = info.inn;
        if (!inn && info.probe) {
            const r = await iss('/iss/securities.json', { q: info.probe, 'iss.meta': 'off' });
            const row = r.json?.securities?.data?.find(x => x[0] === info.probe);
            if (row) { const ci = Object.fromEntries((r.json?.securities?.columns ?? []).map((c, j) => [c, j])); inn = row[ci.emitent_inn] || null; }
        }
        if (inn) secids = await searchIssuerSecids(inn, eid);
        // фолбэк: поиск по короткому названию (регионы-эмитенты без ИНН и пр.):
        // из кавычек «...», иначе — без скобок и правовых форм
        if (!secids.length && info.title) {
            const q = info.title.match(/["«»]\s*([^"«»]{2,}?)\s*[»"]/);
            let key = q ? q[1] : info.title.replace(/\([^)]*\)/g, ' ');
            key = key.replace(/^\s*(?:Публичное|Открытое|Закрытое|Непубличное)\s+акционерное\s+общество\s*/i, '')
                     .replace(/^\s*Акционерное\s+общество\s*/i, '')
                     .replace(/^\s*Общество\s+с\s+ограниченной\s+ответственностью\s*/i, '')
                     .replace(/^\s*(?:ПАО|ОАО|ЗАО|ООО|НАО)\s+/i, '')
                     .replace(/["«»]/g, ' ').replace(/\s+/g, ' ').trim();
            if (key) secids = await searchIssuerSecids(key, eid);
        }
        // оставляем только облигации из рыночного списка: детали возьмем из bondsRows
        emitterIssuesCache[eid] = secids.filter(s => L.bondsMap[s]);
        if (i % 10 === 9) { saveCache(EMITTER_ISSUES_FILE, emitterIssuesCache); say(`  выпуски эмитентов: ${i + 1}/${needIssuers.length}`); }
        await pause(150);
    }
    saveCache(EMITTER_ISSUES_FILE, emitterIssuesCache);

    // выпуски вне портфеля: непогашенные облигации эмитентов портфеля, которых нет в позициях
    const emitterSecids = new Map();   // eid -> [SECID]
    const today0 = todayMsk();
    for (const [eid, secids] of Object.entries(emitterIssuesCache)) {
        const mine = secids.filter(s => {
            if (!L.bondsMap[s] || heldSec.has(s)) return false;
            const mat = String((L.pickBond(L.bondsMap[s]) || {}).matdate || '');
            return mat > today0;   // непогашенные
        });
        if (mine.length) emitterSecids.set(eid, mine);
    }
    // графики bondization нужны только там, где может быть событие в горизонте:
    // погашение/оферта в горизонте или амортизируемый выпуск (529 в рыночном списке)
    const otherNeed = [];
    for (const [eid, secids] of emitterSecids) {
        for (const sec of secids) {
            if (bzCache[sec]) continue;
            const b = L.pickBond(L.bondsMap[sec]) || {};
            const mat = String(b.matdate || '');
            const bb = String(b.buybackdate || '');
            const amortizing = /Амортизируемая облигация/i.test(b.bondtype || '');
            const soon = !!((mat && mat > todayMsk() && mat <= horizonDate)
                           || (bb && /^\d{4}-\d{2}-\d{2}/.test(bb) && bb > todayMsk() && bb <= horizonDate));
            if (amortizing || soon) otherNeed.push(sec);
        }
    }
    for (let i = 0; i < otherNeed.length; i++) {
        const s = otherNeed[i];
        try {
            const bz = await issBondization(s);
            bzCache[s] = { coupons: bz.coupons, amortizations: bz.amortizations,
                           rows: bz.rows, currentFace: bz.currentFace, initialFace: bz.initialFace };
        } catch { bzCache[s] = { error: true }; }
        if (i % 20 === 19) { saveCache(BZ_CACHE_FILE, bzCache); say(`  графики остальных выпусков: ${i + 1}/${otherNeed.length}`); }
        await pause(120);
    }
    saveCache(BZ_CACHE_FILE, bzCache);

    // сбор выпусков вне портфеля (по эмитентам портфеля): список + графики
    OTHER_ISSUES = [];
    const emitterIdTitle = {};
    for (const v of Object.values(emitterCache)) {
        if (v?.emitent_id) emitterIdTitle[String(v.emitent_id)] = v.emitent_title;
    }
    for (const [eid, secids] of emitterSecids) {
        for (const sec of secids) {
            const row = L.bondsMap[sec];
            OTHER_ISSUES.push({
                emitent_id: eid, secid: sec,
                secname: row[L.bondsCi.SECNAME] || sec, isin: row[L.bondsCi.ISIN] || '',
                matdate: row[L.bondsCi.MATDATE] || '', buybackdate: row[L.bondsCi.BUYBACKDATE] || '',
                buybackprice: row[L.bondsCi.BUYBACKPRICE] || '', bondtype: row[L.bondsCi.BONDTYPE] || '',
                sectype: row[L.bondsCi.SECTYPE] || '', listlevel: row[L.bondsCi.LISTLEVEL] || '',
                facevalue: row[L.bondsCi.FACEVALUE] || '', faceunit: row[L.bondsCi.FACEUNIT] || '',
                issuesize: row[L.bondsCi.ISSUESIZE] || '', couponpercent: row[L.bondsCi.COUPONPERCENT] || '',
                emitent_title: emitterIdTitle[eid] || null,
                bondization: bzCache[sec] && !bzCache[sec].error
                    ? { rows: bzCache[sec].rows, currentFace: bzCache[sec].currentFace,
                        initialFace: bzCache[sec].initialFace,
                        amortizations: bzCache[sec].amortizations } : null,
            });
        }
    }
    say(`  выпусков эмитентов вне портфеля: ${OTHER_ISSUES.length}`);

    // 4) производные поля позиции
    for (const p of positions) {
        const ref = emitterCache[p.sec_code] || null;
        p.emitent_id = ref?.emitent_id ?? null;
        p.emitent_title = ref?.emitent_title || null;
        p.iss_type = ref?.type || null;
        p.iss_bond = p.is_bond === '1' ? (L.pickBond(L.bondsMap[p.sec_code]) || null) : null;
        p.iss_share = (!p.iss_bond && p.rec_type === 'SEC') ? (L.pickShare(L.sharesMap[p.sec_code]) || null) : null;

        if (p.is_bond === '1') {
            const bz = bzCache[p.sec_code];
            p.bondization = bz && !bz.error ? { rows: bz.rows, currentFace: bz.currentFace,
                                                initialFace: bz.initialFace,
                                                amortizations: bz.amortizations } : null;
        }

        // вид облигации: авторитетный - из ISS (BONDTYPE / COUPON_DETAILS / FACEVALUE_TYPE)
        if (p.is_bond === '1' && p.iss_bond) {
            const bt = `${p.iss_bond.bondtype || ''} ${p.iss_bond.bondsubtype || ''} ${p.iss_bond.facevalue_type || ''}`;
            const cd = p.iss_bond.coupon_details || '';
            if (/Линкер|индексируемым номиналом|Индексированный/i.test(bt)) p.bond_kind = 'линкер';
            else if (/Плавающий|плавающ|RUONIA|руoния|Ключевая ставка|ИПЦ/i.test(cd)
                     || p.bond_kind_term === 'флоатер') p.bond_kind = 'флоатер';
            else p.bond_kind = 'фикс';

            // привязка номинала и выплат
            if (/Индексированный/i.test(p.iss_bond.facevalue_type || '')) {
                const nm = `${p.name || ''} ${p.iss_bond.secname || ''}`;
                if (/gold|золот/i.test(nm)) p.face_link = 'индекс: золото';
                else if (/silv|серебр/i.test(nm)) p.face_link = 'индекс: серебро';
                else p.face_link = 'индекс: иной актив';
            } else {
                p.face_link = p.iss_bond.faceunit || p.currency || 'SUR';
            }
        } else if (p.rec_type === 'CASH') {
            p.face_link = p.currency || 'SUR';
        } else {
            p.face_link = p.iss_share?.faceunit || p.currency || 'SUR';
        }

        // сектор: группа эмитентов -> иначе тип по SECTYPE/типу инструмента
        const grp = ISSUER_GROUPS[String(p.emitent_id)];
        if (grp) p.sector = grp;
        else if (p.rec_type === 'CASH') p.sector = 'Денежные позиции';
        else if (p.is_bond === '1') p.sector = SECTYPE_NAME[Number(p.iss_bond?.sectype)] || TYPE_NAME[p.iss_type] || 'н/д';
        else p.sector = SECTYPE_NAME[Number(p.iss_share?.sectype)] || TYPE_NAME[p.iss_type] || 'Прочее';

        // кредитный рейтинг и дата пересмотра (+1 год):
        // приоритет - рейтинг ВЫПУСКА (ISS, затем реестр ЦБ), затем эмитента;
        // ручной рейтинг из ratings-manual.json (пресс-релизы агентств) — если всё выше пусто;
        // ОФЗ условно AAA (договоренность для аналитики — по уровню суверена)
        const issueR = p.is_bond === '1' && p.isin ? issueRatingCache[p.isin] : null;
        const bestIssue = issueR?.best || null;
        const bestCbr = p.is_bond === '1' && p.isin ? (cbrCache[p.isin]?.best || null) : null;
        const bestEmitter = p.emitent_id ? (ratingCache[String(p.emitent_id)]?.best || null) : null;
        const isOfz = p.is_bond === '1'
            && (/^SU/i.test(p.sec_code) || Number(p.iss_bond?.sectype) === 3
                || /Министерство финансов/i.test(p.emitent_title || ''));
        const m = (!bestIssue && !bestCbr && !bestEmitter) ? manualRatingFor(p) : null;
        const mRating = m ? { value: m.rating, code: parseRating(m.rating)?.code ?? null,
                              agency: m.agency, date: m.date || null, manual: true } : null;
        p.rating = bestIssue || bestCbr || bestEmitter || mRating
            || (isOfz ? { value: 'AAA.ru', code: 'AAA', agency: null, date: null, ofz: true } : null);
        p.rating_src = bestIssue ? 'выпуск' : (bestCbr ? 'ЦБ (выпуск)' : (bestEmitter ? 'эмитент'
            : (mRating ? 'вручную' : (p.rating ? 'ОФЗ' : null))));
        p.rating_group = p.rating ? ratingGroup(p.rating.code) : 'н/д';
        // score для сортировки: выше = лучше (AAA=17 ... н/д=0)
        p.rating_score = ratingScore(p.rating_group);
        p.rating_review = p.rating?.date ? addYear(p.rating.date) : null;

        // запасные значения, если ISS не отдал бумагу (новый выпуск, кэш пуст):
        // вид купона - из терминала, привязка - из выгрузки
        if (!p.bond_kind && p.rec_type === 'SEC') p.bond_kind = p.bond_kind_term || null;
        if (!p.face_link) p.face_link = p.currency || p.face_unit || 'SUR';
    }
}

// ---------- расчет срезов ----------
const wavg = (items, key, weight) => {
    let sw = 0, sv = 0;
    for (const it of items) {
        const v = it[key], w = it[weight] || 0;
        if (v != null && w > 0) { sw += w; sv += v * w; }
    }
    return sw > 0 ? sv / sw : null;
};
const groupBy = (arr, keyFn) => {
    const m = new Map();
    for (const x of arr) {
        const k = keyFn(x);
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(x);
    }
    return m;
};
// Остаток номинала на дату. Semantic: в bondization МОЕХ % амортизации (valueprc) — от
// НАЧАЛЬНОГО номинала (проверено: 78.98/1000 = 7.9%), а суммы купонов уже от текущего
// номинала на период. currentFace из кэша — остаток на СЕГОДНЯ, поэтому номинал на
// погашение/оферту = текущий остаток минус будущие амортизации до даты (у полностью
// амортизируемых выпусков, где Σ амортизаций = initialFace, на погашение выходит 0).
const faceAtDate = (bz, date, today) => {
    if (!bz || !date) return null;
    const cur = num(bz.currentFace);
    if (cur == null) return null;
    let rest = cur;
    for (const r of bz.rows || []) {
        const am = num(r.amort) || 0;
        if (r.date > today && r.date <= date) rest -= am;
    }
    return rest;
};

function buildReport(positions, horizonDays) {
    const total = positions.reduce((s, p) => s + p.value_rub, 0);
    const today = todayMsk();
    const horizon = addDaysStr(today, horizonDays);

    // A. виды активов
    const assetMix = [...groupBy(positions, assetClass)].map(([name, ps]) => ({
        name, value: sum(ps, 'value_rub'), count: ps.length,
    })).sort((a, b) => b.value - a.value);

    // B. эмитенты (только эмиссионные бумаги)
    const bondPos = positions.filter(p => p.is_bond === '1');
    const issuers = [...groupBy(bondPos, p => p.emitent_title || '(эмитент не определен)')].map(([name, ps]) => ({
        name, value: sum(ps, 'value_rub'), count: ps.length,
        rating_group: ps[0].rating_group, rating: ps[0].rating?.value || null,
        rating_score: ps[0].rating_score ?? 0, agency: ps[0].rating?.agency || null,
        rating_src: ps[0].rating_src, emitent_id: ps[0].emitent_id,
    })).sort((a, b) => b.value - a.value);

    // C. вид купона: фикс/флоатер/линкер + средние дюрация и доходность
    const bondKinds = [...groupBy(bondPos, p => p.bond_kind || '?')].map(([kind, ps]) => ({
        kind, value: sum(ps, 'value_rub'), count: ps.length,
        avgDur: wavg(ps, 'duration_years', 'value_rub'),
        avgYtm: wavg(ps, 'ytm_pct', 'value_rub'),
    })).sort((a, b) => b.value - a.value);

    // D. привязка номинала/выплат
    const faceLinks = [...groupBy(positions, p => p.face_link || '?')].map(([link, ps]) => ({
        link, value: sum(ps, 'value_rub'), count: ps.length,
    })).sort((a, b) => b.value - a.value);

    // E. кредитные рейтинги (вес эмитента = вес его бумаг в портфеле)
    const ratings = [...groupBy(bondPos, p => p.rating_group || 'н/д')].map(([group, ps]) => ({
        group, value: sum(ps, 'value_rub'), count: ps.length,
    })).sort((a, b) => RATING_ORDER.indexOf(a.group) - RATING_ORDER.indexOf(b.group));

    // F. сектора
    const sectors = [...groupBy(positions, p => p.sector || 'н/д')].map(([sector, ps]) => ({
        sector, value: sum(ps, 'value_rub'), count: ps.length,
    })).sort((a, b) => b.value - a.value);

    // G/H. календарь выплат и корпоративные действия
    // Даты: выплата из графика МОЕХ, но платеж в нерабочий день эмитент делает
    // в первый рабочий после; деньги приходят на счёт брокера еще на один
    // рабочий день позже (порядок перечисления через НРД). Поэтому в календаре:
    // date - фактическая дата выплаты, dep - дата зачисления (НРД Д+1)
    const flows = [], actions = [];
    let shiftedPays = 0;
    const cd = d => { const r = cashDates(d); if (r.shifted) shiftedPays++; return r; };
    for (const p of bondPos) {
        const rate = p.rate_to_rub || 1;
        const bz = p.bondization;
        if (!bz) continue;
        for (const r of bz.rows) {
            if (r.date <= today || r.date > horizon) continue;
            const amt = ((r.coupon || 0) + (r.amort || 0)) * p.qty * rate;
            if (amt <= 0) continue;
            const { pay, dep } = cd(r.date);
            flows.push({ date: pay, dep, sec_code: p.sec_code, issuer: p.emitent_title || '?',
                         name: p.name || p.iss_bond?.secname || p.sec_code,
                         coupon: (r.coupon || 0) * p.qty * rate, amort: (r.amort || 0) * p.qty * rate,
                         amount: amt, account: p.client_code });
        }
        // погашение (если в тот же день оферта — событие «Оферта», одно событие)
        const matHeld = p.iss_bond?.matdate || '';
        const bbHeld = /^\d{4}-\d{2}-\d{2}/.test(p.iss_bond?.buybackdate || '')
            ? p.iss_bond.buybackdate.slice(0, 10) : '';
        if (matHeld && matHeld > today && matHeld <= horizon && matHeld !== bbHeld) {
            const face = faceAtDate(bz, matHeld, today) ?? bz.currentFace ?? p.face_value ?? 0;
            if (face > 0) {   // полностью амортизированный к погашению выпуск не гасит номинал
            const { pay, dep } = cd(p.iss_bond.matdate);
            flows.push({ date: pay, dep, sec_code: p.sec_code, issuer: p.emitent_title || '?',
                         name: p.name || p.iss_bond?.secname || p.sec_code,
                         coupon: 0, amort: face * p.qty * rate, amount: face * p.qty * rate,
                         account: p.client_code, maturity: true });
            actions.push({ date: pay, dep, sec_code: p.sec_code, issuer: p.emitent_title || '?',
                           name: p.name || p.iss_bond?.secname || p.sec_code, in_port: true,
                           type: 'Погашение', amount_rub: face * p.qty * rate,
                           detail: `номинал ${face} x ${p.qty}` });
            }
        }
        // оферта (дата выкупа из списка бумаг)
        if (p.iss_bond?.buybackdate && /^\d{4}-\d{2}-\d{2}/.test(p.iss_bond.buybackdate)
            && p.iss_bond.buybackdate > today && p.iss_bond.buybackdate <= horizon) {
            const face = faceAtDate(bz, p.iss_bond.buybackdate.slice(0, 10), today) ?? bz.currentFace ?? p.face_value ?? 0;
            const price = num(p.iss_bond.buybackprice) || 100;
            const amount = face * p.qty * price / 100 * rate;
            const { pay, dep } = cd(p.iss_bond.buybackdate.slice(0, 10));
            actions.push({ date: pay, dep, sec_code: p.sec_code,
                           issuer: p.emitent_title || '?',
                           name: p.name || p.iss_bond?.secname || p.sec_code, in_port: true,
                           type: 'Оферта', amount_rub: amount,
                           detail: `выкуп по ${price}% номинала (остаток ${face})` });
        }
        // крупная амортизация (>=5% номинала) - риск;
        // % в bondization считается от НАЧАЛЬНОГО номинала (valueprc), согласуем фолбэк;
        // на дату погашения — пропуск (это уже событие «Погашение», не дублируем)
        const lastDay = p.iss_bond?.matdate || '';
        for (const a of bz.amortizations || bz.rows) {
            const prc = a.prc ?? (bz.initialFace && (a.amort || a.value) ? (a.amort || a.value) / bz.initialFace * 100 : 0);
            if (a.date === lastDay) continue;
            if (a.date > today && a.date <= horizon && prc >= 5) {
                const { pay, dep } = cd(a.date);
                actions.push({ date: pay, dep, sec_code: p.sec_code, issuer: p.emitent_title || '?',
                               name: p.name || p.iss_bond?.secname || p.sec_code, in_port: true,
                               type: 'Амортизация', amount_rub: (a.amort || a.value || 0) * p.qty * rate,
                               detail: `${prc.toFixed(1)}% номинала` });
            }
        }
    }
    // G2. события по ВСЕМ выпускам эмитентов портфеля (не только тем, что в портфеле):
    // сумма - обязательство по ВСЕМУ выпуску (тираж x номинал), в валюте выпуска
    const portEmitters = new Set(bondPos.map(p => String(p.emitent_id || '')).filter(s => s && s !== 'null'));
    for (const o of OTHER_ISSUES) {
        if (!portEmitters.has(String(o.emitent_id))) continue;
        const bz = o.bondization;
        const size = num(o.issuesize) || 0;
        const cur = o.faceunit || 'SUR';
        const bbDay = /^\d{4}-\d{2}-\d{2}/.test(o.buybackdate) ? o.buybackdate.slice(0, 10) : '';
        // погашение в горизонте (если в тот же день оферта — это одна выплата, событие «Оферта»);
        // номинал на дату = текущий остаток минус будущие амортизации до даты
        if (o.matdate && o.matdate > today && o.matdate <= horizon && o.matdate !== bbDay) {
            const f = faceAtDate(bz, o.matdate, today) ?? num(o.facevalue) ?? 0;
            const { pay, dep } = cd(o.matdate);
            actions.push({ date: pay, dep, sec_code: o.secid, issuer: o.emitent_title,
                           name: o.secname || o.secid, in_port: false, currency: cur,
                           type: 'Погашение', amount_rub: f * size,
                           detail: `номинал ${f} x ${size} шт., вне портфеля` });
        }
        if (o.buybackdate && bbDay && bbDay > today && bbDay <= horizon) {
            const price = num(o.buybackprice) || 100;
            const f = faceAtDate(bz, bbDay, today) ?? num(o.facevalue) ?? 0;
            const { pay, dep } = cd(bbDay);
            actions.push({ date: pay, dep, sec_code: o.secid, issuer: o.emitent_title,
                           name: o.secname || o.secid, in_port: false, currency: cur,
                           type: 'Оферта', amount_rub: f * size * price / 100,
                           detail: `выкуп по ${price}%: ${f} x ${size} шт., вне портфеля` });
        }
        if (bz) {
            for (const a of bz.amortizations || bz.rows) {
                const prc = a.prc ?? (bz.initialFace && (a.amort || a.value) ? (a.amort || a.value) / bz.initialFace * 100 : 0);
                if (a.date === o.matdate || a.date === bbDay) continue;
                if (a.date > today && a.date <= horizon && prc >= 5) {
                    const { pay, dep } = cd(a.date);
                    actions.push({ date: pay, dep, sec_code: o.secid, issuer: o.emitent_title,
                                   name: o.secname || o.secid, in_port: false, currency: cur,
                                   type: 'Амортизация', amount_rub: (a.amort || a.value || 0) * size,
                                   detail: `${prc.toFixed(1)}% номинала x ${size} шт., вне портфеля` });
                }
            }
        }
    }
    for (const f of flows) {
        if (f.maturity) continue;   // погашение уже учтено действием «Погашение»
        if (f.amount >= opts.big) actions.push({ date: f.date, dep: f.dep, sec_code: f.sec_code,
            issuer: f.issuer, name: f.name, in_port: true,
            type: 'Крупная выплата', amount_rub: f.amount, detail: 'купон/амортизация' });
    }
    // сортировка календаря — по дате зачисления (деньги на счёте), затем по дате выплаты
    flows.sort((a, b) => (a.dep || a.date).localeCompare(b.dep || b.date) || a.date.localeCompare(b.date) || b.amount - a.amount);
    actions.sort((a, b) => (a.dep || a.date).localeCompare(b.dep || b.date) || b.amount_rub - a.amount_rub);
    const shiftNote = shiftedPays ? `, сдвинуто с нерабочих дней: ${shiftedPays}` : '';

    // I. даты пересмотра рейтингов (эмитент -> дата + 1 год)
    const byEmitter = groupBy(bondPos, p => String(p.emitent_id || '?'));
    const ratingReviews = [...byEmitter].map(([id, ps]) => {
        const r = ps[0].rating;
        return {
            emitent_id: id, emitent_title: ps[0].emitent_title || '(эмитент не определен)',
            rating: r?.value || null, agency: r?.agency || null, date: r?.date || null,
            review: ps[0].rating_review, value: sum(ps, 'value_rub'),
            rating_score: ps[0].rating_score ?? 0,
            ofz: !!(r && r.ofz),
            overdue: ps[0].rating_review && ps[0].rating_review < today,
        };
        // ОФЗ с условным AAA исключены: пересматривать нечего
    }).filter(x => x.rating && !x.ofz).sort((a, b) => (b.value || 0) - (a.value || 0));

    return { total, horizonDays, generated: new Date().toISOString(), today,
             nSec: bondPos.length, nCash: positions.filter(p => p.rec_type === 'CASH').length,
             nOther: positions.length - bondPos.length - positions.filter(p => p.rec_type === 'CASH').length,
             assetMix, issuers, bondKinds, faceLinks, ratings, sectors,
             flows, actions, ratingReviews, shiftNote, calSource: calSourceName(),
             positions: positions.map(p => ({
                 account: p.client_code, terminal: p.terminal, trdaccid: p.trdaccid,
                 sec_code: p.sec_code, isin: p.isin, name: p.name || p.iss_bond?.secname || p.sec_code,
                 rec: p.rec_type, asset: assetClass(p), qty: p.qty,
                currency: p.face_link || p.currency, value_rub: p.value_rub,
                value_native: p.value_native, bond_kind: p.bond_kind || null,
                issuer: p.emitent_title || null, rating: p.rating_group,
                rating_value: p.rating?.value || null, rating_score: p.rating_score ?? -1,
                rating_src: p.rating_src || null,
                sector: p.sector, mat_date: p.iss_bond?.matdate || p.mat_date,
                ytm: p.ytm_pct, duration: p.duration_years,
             })) };
}

const sum = (arr, k) => arr.reduce((s, x) => s + (x[k] || 0), 0);
const addDaysStr = (s, n) => {
    const d = new Date(s + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
};

// ---------- вывод ----------
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmtRub = v => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(v || 0) + ' ₽';
const f2 = v => v == null ? '—' : (+v).toFixed(2);
const pct = (v, total) => total > 0 ? (v / total * 100).toFixed(1) + '%' : '—';

function writeCsv(report, file) {
    const head = ['account', 'trdaccid', 'terminal', 'rec_type', 'sec_code', 'isin', 'name',
        'asset_class', 'qty', 'currency_face', 'value_rub', 'value_native',
        'bond_kind', 'issuer', 'rating', 'rating_value', 'rating_src', 'sector', 'mat_date', 'ytm_pct', 'duration_years'];
    const rows = report.positions.map(p => [p.account, p.trdaccid, p.terminal, p.rec, p.sec_code,
        p.isin, p.name, p.asset, p.qty, p.currency, p.value_rub?.toFixed(2), p.value_native?.toFixed(2),
        p.bond_kind || '', p.issuer || '', p.rating, p.rating_value || '', p.rating_src || '',
        p.sector, p.mat_date || '', p.ytm ?? '', p.duration ?? '']);
    const csv = [head, ...rows].map(r => r.map(v => {
        v = String(v ?? '');
        return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
    }).join(',')).join('\n');
    writeFileSync(file, csv);
    return csv.length;
}
// ---------- консольная сводка ----------
function printSummary(r) {
    say('');
    say(`Итого: ${fmtRub(r.total)}  (облигаций ${r.nSec} выпусков, акций/фондов ${r.nOther}, денежных строк ${r.nCash})`);
    say('Виды активов: ' + r.assetMix.map(a => `${a.name} ${fmtRub(a.value)} (${pct(a.value, r.total)})`).join(' · '));
    say('Вид купона:  ' + r.bondKinds.map(k => `${k.kind} ${fmtRub(k.value)} (${pct(k.value, r.total)}), ср.дюрация ${f2(k.avgDur)} л., ср.YTM ${f2(k.avgYtm)}%`).join('\n            '));
    say('Привязка:    ' + r.faceLinks.map(l => `${l.link} ${fmtRub(l.value)}`).join(' · '));
    say('Рейтинги:    ' + r.ratings.map(x => `${x.group} ${pct(x.value, r.total)}`).join(' · '));
    say('Сектора:     ' + r.sectors.slice(0, 6).map(s => `${s.sector} ${pct(s.value, r.total)}`).join(' · '));
    say('Эмитентов:   ' + r.issuers.length + ', топ-3: ' + r.issuers.slice(0, 3).map(i => `${shortIssuer(i.name).slice(0, 22)} ${fmtRub(i.value)} (${i.rating || i.rating_group})`).join(' · '));
    say(`Календарь выплат (${r.horizonDays} дн.): ${r.flows.length} выплат на ${fmtRub(r.flows.reduce((s, f) => s + f.amount, 0))} — даты ЗАЧИСЛЕНИЯ с учётом НРД Д+1${r.shiftNote || ''}`);
    const outPort = r.actions.filter(a => !a.in_port).length;
    say(`Корпоративные действия/крупные выплаты: ${r.actions.length}` + (outPort ? `, в т.ч. по выпускам вне портфеля: ${outPort}` : ''));
    if (r.ratingReviews.length) {
        say('Пересмотр рейтингов: ' + r.ratingReviews.slice(0, 5).map(x => `${shortIssuer(x.emitent_title).slice(0, 20)} ${x.rating} -> ${x.review}${x.overdue ? ' (просрочен!)' : ''}`).join('\n                     '));
    }
}

async function main() {
    const positions = loadPositions(opts, say);
    say(`Позиций после сводки: ${positions.length}`);

    if (opts.iss) {
        say('Обогащение через ISS (списки бумаг, эмитенты, рейтинги, графики выпусков)...');
        const L = await loadIssLists();
        await enrich(positions, L);
    } else {
        // без сети: вид купона из терминала, привязка из выгрузки, рейтинги пусты
        for (const p of positions) {
            p.emitent_title = null; p.iss_bond = null; p.iss_share = null;
            p.sector = p.rec_type === 'CASH' ? 'Денежные позиции' : 'н/д';
            p.rating_group = 'н/д'; p.rating = null; p.rating_review = null;
            p.bond_kind = p.bond_kind_term || (p.is_bond === '1' ? 'фикс' : null);
            p.face_link = p.currency || p.face_unit || 'SUR';
        }
        say('Режим --no-iss: обогащение из ISS отключено, срезы - по данным выгрузки');
    }

    // рабочие дни РФ: календарь выплат считает зачисление через НРД (след. рабочий день)
    await prefetchCal(todayMsk(), addDaysStr(todayMsk(), opts.days + 7), say);

    const accounts = [...new Set(positions.map(p => p.client_code))];
    const terminals = [...new Set(positions.map(p => p.terminal))];
    const order = ['all', ...terminals, ...accounts];
    const labels = { all: 'Все счета' };
    for (const t of terminals) labels[t] = 'Терминал ' + t;
    for (const a of accounts) labels[a] = 'Счет ' + a;

    const datasets = {};
    for (const k of order) {
        const ps = k === 'all' ? positions : positions.filter(p => p.client_code === k || p.terminal === k);
        datasets[k] = buildReport(ps, opts.days);
    }
    printSummary(datasets.all);

    if (opts.csv) { writeCsv(datasets.all, opts.csv); say(`CSV позиций: ${opts.csv}`); }
    if (opts.json) {
        mkdirSync('data', { recursive: true });
        writeFileSync(opts.json, JSON.stringify({ order, labels, datasets }, null, 1));
        say(`JSON отчета: ${opts.json}`);
    }
    if (opts.html) {
        mkdirSync('data', { recursive: true });
        const echartsSrc = existsSync('tools/vendor/echarts.min.js')
            ? readFileSync('tools/vendor/echarts.min.js', 'utf8') : null;
        writeFileSync(opts.html, buildHtml({ order, labels, datasets }, echartsSrc));
        say(`HTML: ${opts.html}${echartsSrc ? ' (echarts встроен — открывается без интернета)' : ' (echarts с CDN — нужен интернет)'}`);
        if (opts.open) execFile('cmd', ['/c', 'start', '', opts.html]);
    }
}

main().catch(e => { console.error('Ошибка:', e.message); process.exit(1); });
