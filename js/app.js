// ARM Paper Trader Pro – application entry point.

import { $, $$, esc, fmtINR, fmtNum, fmtSignedINR, fmtDate, fmtDateTime, pnlClass, round2,
  istParts, isMarketOpen, todayISO, toLocalInput, download, csvCell, debounce, calendarDaysBetween, uid } from './utils.js';
import { TICKER_ITEMS, INDEX_META } from './constants.js';
import { store, on, emit, setSetting, setPrices, setQuotes, upsertTrade, removeTrade, connectCloud, uploadAllToFirebase, downloadAllFromFirebase, saveSnapshot, cloud } from './store.js';
import { Simulator, UpstoxClient, LiveFeed } from './upstox-api.js';
import { tradePnl, marginRequired, directionalPriceChange, deliveryPriceHighlight } from './brokerage-calc.js';
import { initModals, openModal, closeModal, toast, beep } from './ui.js';
import { initSettingsUI } from './settings-ui.js';
import { initOrderUI, modalKeys } from './order-ui.js';
import { initOptionChainAnalyzer } from './option-chain.js';

const sim = new Simulator();
const client = new UpstoxClient(() => store.settings, sim);

const MAIN_TABS = ['intraday', 'delivery', 'analytics', 'optionchain'];
const LAST_TAB_KEY = 'ptp.lastTab.v1';
const LEGACY_LAST_TAB_KEY = 'tp.lastTab.v1';
function readLastTab() {
  try {
    const tab = localStorage.getItem(LAST_TAB_KEY) || localStorage.getItem(LEGACY_LAST_TAB_KEY);
    return MAIN_TABS.includes(tab) ? tab : 'intraday';
  } catch {
    return 'intraday';
  }
}

const view = {
  tab: readLastTab(),
  sub: { intraday: 'open', delivery: 'open' },
  filter: 'all',
  monthExpanded: { intraday: new Map(), delivery: new Map() },
  sectionExpanded: { intraday: new Map(), delivery: new Map() },
};

const DELIVERY_SECTION_FOLD_KEY = 'ptp.delivery.sectionFold.v1';

function readDeliverySectionFold() {
  try {
    const saved = JSON.parse(localStorage.getItem(DELIVERY_SECTION_FOLD_KEY) || '{}');
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {};
    return saved;
  } catch {
    return {};
  }
}

function isDeliverySectionExpanded(sectionId) {
  return readDeliverySectionFold()[sectionId] === true;
}

function saveDeliverySectionFold(sectionId, expanded) {
  const folds = readDeliverySectionFold();
  if (expanded) folds[sectionId] = true;
  else delete folds[sectionId];
  try {
    localStorage.setItem(DELIVERY_SECTION_FOLD_KEY, JSON.stringify(folds));
  } catch {}
  view.sectionExpanded.delivery.set(sectionId, expanded);
}

/* =====================================================================
 * Derived values
 * ===================================================================== */
const livePrice = (t) => (t.status === 'CLOSED' ? t.exitPrice : store.prices.get(t.instrumentKey) ?? t.entryPrice);
const pnlOf = (t) => tradePnl(t, livePrice(t));
const fmtSignedNum = (n) => `${n > 0 ? '+' : n < 0 ? '-' : ''}${fmtNum(Math.abs(n))}`;
const openTrades = (seg) => store.trades.filter((t) => t.segment === seg && t.status === 'OPEN');
const closedTrades = (seg) => store.trades.filter((t) => (!seg || t.segment === seg) && t.status === 'CLOSED');
const byEntryDesc = (a, b) => new Date(b.entryTime) - new Date(a.entryTime);
const byExitDesc = (a, b) => new Date(b.exitTime) - new Date(a.exitTime);

const SECTION_COLORS = ['#4c8dff', '#00c087', '#f6b73c', '#a78bfa', '#ef629f', '#38bdf8', '#fb7185', '#84cc16'];
const sectionColor = (section) => /^#[0-9a-f]{6}$/i.test(section?.color || '') ? section.color : null;

const tradeSections = () => {
  const sections = store.settings.prefs.tradeSections;
  return Array.isArray(sections) && sections.length
    ? sections.map((section, index) => ({ ...section, color: sectionColor(section) || SECTION_COLORS[index % SECTION_COLORS.length] }))
    : [{ id: 'default', name: 'General', color: SECTION_COLORS[0] }];
};
const sectionName = (id) => tradeSections().find((section) => section.id === (id || 'default'))?.name || 'General';

function migrateTradeSections() {
  let changed = false;
  const validIds = new Set(tradeSections().map((section) => section.id));
  const normalizedSections = tradeSections();
  const originalSections = store.settings.prefs.tradeSections;
  if (!Array.isArray(originalSections) || originalSections.some((section, index) =>
    section.color !== normalizedSections[index]?.color)) {
    setSetting('prefs.tradeSections', normalizedSections);
  }
  for (const trade of store.trades) {
    if (trade.segment === 'delivery') {
      if (!trade.sectionId || !validIds.has(trade.sectionId)) {
        trade.sectionId = 'default';
        changed = true;
      }
    } else if (trade.segment === 'intraday' && trade.sectionId) {
      delete trade.sectionId;
      changed = true;
    }
  }
  if (changed) {
    store.trades.forEach((trade) => upsertTrade(trade));
  }
}
migrateTradeSections();

function computeTotals() {
  const pct = store.settings.prefs.shortMarginPct;
  const mk = () => ({ real: 0, unreal: 0, blocked: 0, invested: 0, current: 0 });
  const T = { intraday: mk(), delivery: mk() };
  for (const t of store.trades) {
    const seg = T[t.segment];
    if (!seg) continue;
    const p = pnlOf(t);
    if (t.status === 'CLOSED') {
      seg.real += p.net;
    } else {
      seg.unreal += p.net;
      seg.blocked += marginRequired(t, pct);
      seg.invested += t.entryPrice * t.qty;
      seg.current += p.mark * t.qty;
    }
  }
  const cap = store.settings.capital;
  T.intraday.available = cap.intraday - T.intraday.blocked + T.intraday.real;
  T.delivery.available = cap.delivery - T.delivery.blocked + T.delivery.real;
  return T;
}

const getAvailable = (seg) => computeTotals()[seg].available;

/* =====================================================================
 * Summary cards + header
 * ===================================================================== */
function setPnl(id, value) {
  const el = $('#' + id);
  el.textContent = fmtSignedINR(value);
  el.className = el.className.replace(/\b(pos|neg|flat)\b/g, '').trim() + ' ' + pnlClass(value);
}

function updateSummary() {
  const T = computeTotals();
  const i = T.intraday, d = T.delivery;
  setPnl('sum-total', i.real + i.unreal + d.real + d.unreal);
  $('#sum-total-real').textContent = fmtSignedINR(i.real + d.real);
  $('#sum-total-unreal').textContent = fmtSignedINR(i.unreal + d.unreal);
  setPnl('sum-intra', i.real + i.unreal);
  $('#sum-intra-margin').textContent = fmtINR(i.available, 0);
  $('#sum-intra-blocked').textContent = fmtINR(i.blocked, 0);
  setPnl('sum-deliv', d.real + d.unreal);
  $('#sum-deliv-inv').textContent = fmtINR(d.invested, 0);
  $('#sum-deliv-cur').textContent = fmtINR(d.current, 0);
  return T;
}

function setPill(id, state, text, title) {
  const el = $('#' + id);
  el.dataset.state = state;
  el.querySelector('span').textContent = text;
  if (title) el.title = title;
}

function updateMarketPill() {
  const open = isMarketOpen();
  setPill('pill-market', open ? 'ok' : 'warn', open ? 'Market open' : 'Market closed');
}

/* ---------- ticker ---------- */
function buildTicker() {
  $('#ticker').innerHTML = TICKER_ITEMS.map((t) => `
    <div class="tick" data-id="${t.id}">
      <span class="tick-name">${t.label}</span>
      <span class="tick-val num" data-f="v">–</span>
      <span class="tick-chg num" data-f="c">–</span>
    </div>`).join('');
  updateTicker(store.quotes);
}

function flash(el, up) {
  el.classList.remove('flash-up', 'flash-down');
  void el.offsetWidth; // restart the animation
  el.classList.add(up ? 'flash-up' : 'flash-down');
}

function updateTicker(quotes) {
  for (const t of TICKER_ITEMS) {
    const q = quotes.get(t.key);
    if (!q) continue;
    const row = $(`.tick[data-id="${t.id}"]`);
    const v = row.querySelector('[data-f="v"]');
    const c = row.querySelector('[data-f="c"]');
    const prev = Number(v.dataset.v);
    v.textContent = fmtNum(q.ltp);
    if (prev && prev !== q.ltp) flash(v, q.ltp > prev);
    v.dataset.v = q.ltp;
    const sign = q.change >= 0 ? '+' : '';
    c.textContent = `${sign}${fmtNum(q.change)} (${sign}${q.pct.toFixed(2)}%)`;
    c.className = 'tick-chg num ' + pnlClass(q.change);
  }
}

/* =====================================================================
 * Tables
 * ===================================================================== */
const HEAD = (closed, includeHoldingDays = false, includePriceChange = false) => `
  <thead><tr>
    <th>Symbol / Contract</th><th>Trade date</th><th>Qty</th><th>Entry price</th>
    <th>${closed ? 'Exit price' : 'Current price (LTP)'}</th>
    ${includePriceChange ? `<th>Price change </th>` : ''}
    <th>Gross P&amp;L</th><th>Total charges</th>
    <th>Final P&amp;L</th>${includeHoldingDays ? '<th>Days Held</th>' : ''}<th class="act">Actions</th>
  </tr></thead>`;

function chargesTitle(c) {
  const f = (n) => fmtNum(n);
  const t = c.total;
  return [
    `Entry leg: ${f(c.entry.total)}   Exit leg: ${f(c.exit.total)}`,
    `Brokerage: ${f(t.brokerage)}`, `STT: ${f(t.stt)}`, `Exchange txn: ${f(t.exchange)}`,
    `SEBI fee: ${f(t.sebi)}`, `Stamp duty: ${f(t.stamp)}`, `GST (18%): ${f(t.gst)}`,
  ].join('\n');
}

function symbolCell(t, journal) {
  if (t.segment === 'intraday') {
    return `<span class="sym">${esc(t.index)} ${t.strike}</span>
      <span class="badge ${t.optType.toLowerCase()}">${t.optType}</span><span class="badge ${t.side.toLowerCase()}">${t.side}</span>
      <span class="sym-sub">${esc(t.symbol)}${journal ? ' · Intraday' : ''}${t.status === 'CLOSED' && t.exitReason ? ` <span class="badge reason ${esc(t.exitReason)}">${esc(t.exitReason)}</span>` : ''}</span>`;
  }
  return `<span class="sym">${esc(t.symbol)}</span><span class="badge ${t.side === 'SELL' ? 'sell' : 'buy'}">${esc(t.side || 'BUY')}</span>
    <span class="sym-sub">${journal ? 'Delivery · ' : ''}${esc(t.instrumentKey)}${t.status === 'CLOSED' && t.exitReason ? ` <span class="badge reason ${esc(t.exitReason)}">${esc(t.exitReason)}</span>` : ''}</span>`;
}

function rowHtml(t, journal = false, includeHoldingDays = false, includePriceChange = false, monthKey = null, hidden = false) {
  const p = pnlOf(t);
  const closed = t.status === 'CLOSED';
  const cls = pnlClass(p.net);
  const when = t.segment === 'delivery' ? fmtDate(t.entryTime) : fmtDateTime(t.entryTime);
  const heldDays = includeHoldingDays ? calendarDaysBetween(t.entryTime, closed ? t.exitTime : new Date()) : null;
  const hasMark = closed || store.prices.has(t.instrumentKey);
  const lots = t.lots ? `<span class="sym-sub">${t.lots} lot${t.lots > 1 ? 's' : ''} × ${t.lotSize || '?'}</span>` : '';
  const exitSub = closed ? `<span class="sym-sub">${fmtDateTime(t.exitTime)}</span>` : '';
  const highlight = hasMark ? deliveryPriceHighlight(t, p.mark) : null;
  const highlightClass = highlight ? ` delivery-highlight-${highlight}` : '';
  return `<tr class="${highlightClass.trim()}" data-id="${t.id}" data-section-trade="${esc(t.sectionId || 'default')}"${monthKey === null ? '' : ` data-month-trade="${esc(monthKey)}"${hidden ? ' hidden' : ''}`}>
    <td>${symbolCell(t, journal)}</td>
    <td class="num">${when}</td>
    <td class="num">${fmtNum(t.qty, 0)}${lots}</td>
    <td class="num"><span class="editable" data-edit="entry" title="Double-click to edit">${fmtNum(t.entryPrice)}</span></td>
    <td class="num" data-f="ltp">${hasMark ? fmtNum(p.mark) : '–'}${exitSub}</td>
    ${includePriceChange ? `<td class="num ${pnlClass(directionalPriceChange(t, p.mark))}" data-f="price-change">${hasMark ? fmtSignedNum(directionalPriceChange(t, p.mark)) : '–'}</td>` : ''}
    <td class="num ${pnlClass(p.gross)}" data-f="gross">${fmtSignedINR(p.gross)}</td>
    <td class="num"><span class="charges" data-f="charges" title="${esc(chargesTitle(p.charges))}">${fmtINR(p.charges.total.total)}</span></td>
    <td class="num ${cls}" data-f="net"><b>${fmtSignedINR(p.net)}</b></td>
    ${includeHoldingDays ? `<td class="num" data-f="held-days">${heldDays ?? '–'}</td>` : ''}
    <td class="act"><span class="act-group">
      ${closed ? '' : `<button class="act-btn exit" data-act="exit">${t.segment === 'delivery' ? 'Sell' : 'Exit'}</button>`}
      <button class="act-btn" data-act="edit">Edit</button>
      <button class="act-btn del" data-act="del">Delete</button>
    </span></td>
  </tr>`;
}

function footHtml(seg) {
  return `<tfoot><tr>
    <td colspan="3">Total (${seg === 'intraday' ? 'open positions' : 'holdings'})</td>
    <td class="num" data-f="t-entry-value">–</td><td class="num" data-f="t-current-value">–</td>
    <td class="num">–</td>
    <td class="num" data-f="t-gross">–</td><td class="num" data-f="t-charges">–</td><td class="num" data-f="t-net">–</td>
    ${seg === 'delivery' ? '<td></td>' : ''}<td></td>
  </tr></tfoot>`;
}

function renderClosedByMonth(seg, list) {
  const includeHoldingDays = seg === 'delivery';
  const includePriceChange = seg === 'intraday' || seg === 'delivery';
  const cellsBeforeGross = 5 + Number(includePriceChange);
  const months = [];

  list.forEach((trade) => {
    const exitDate = new Date(trade.exitTime);
    const key = Number.isNaN(exitDate.getTime())
      ? 'unknown'
      : `${exitDate.getFullYear()}-${String(exitDate.getMonth() + 1).padStart(2, '0')}`;
    let month = months.find((item) => item.key === key);
    if (!month) {
      month = {
        key,
        label: Number.isNaN(exitDate.getTime())
          ? 'Unknown month'
          : exitDate.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' }),
        trades: [],
      };
      months.push(month);
    }
    month.trades.push(trade);
  });

  return months.map((month, index) => {
    const expanded = view.monthExpanded[seg].has(month.key)
      ? view.monthExpanded[seg].get(month.key)
      : index === 0;
    const tradeRows = month.trades.map((trade) =>
      rowHtml(trade, false, includeHoldingDays, includePriceChange, month.key, !expanded),
    ).join('');
    const totals = month.trades.reduce((sum, trade) => {
      const pnl = pnlOf(trade);
      sum.gross += pnl.gross;
      sum.charges += pnl.charges.total.total;
      sum.net += pnl.net;
      return sum;
    }, { gross: 0, charges: 0, net: 0 });
    return `<tr class="month-header">
      <td colspan="${cellsBeforeGross}">
        <button type="button" class="month-toggle" data-month-toggle data-month-key="${esc(month.key)}" aria-expanded="${expanded}">
          <span class="month-chevron" aria-hidden="true">${expanded ? '▾' : '▸'}</span>${esc(month.label)}
        </button>
      </td>
      <td class="num ${pnlClass(totals.gross)}"><b>${fmtSignedINR(totals.gross)}</b></td>
      <td class="num"><b>${fmtINR(totals.charges)}</b></td>
      <td class="num ${pnlClass(totals.net)}"><b>${fmtSignedINR(totals.net)}</b></td>
      ${includeHoldingDays ? '<td></td>' : ''}<td></td>
    </tr>${tradeRows}`;
  }).join('');
}

function renderSegmentTable(seg) {
  const table = $(`#table-${seg}`);
  const closed = view.sub[seg] === 'closed';
  const list = (closed ? closedTrades(seg).sort(byExitDesc) : openTrades(seg).sort(byEntryDesc));
  const emptyMsg = closed ? 'No closed trades yet.' : seg === 'intraday' ? 'No open positions. Tap “+ New Trade” to place a paper options trade.' : 'No holdings. Tap “+ New Trade” and choose Delivery to buy shares.';
  table.dataset.mode = closed ? 'closed' : 'open';
  const includeHoldingDays = seg === 'delivery';
  const includePriceChange = seg === 'intraday' || seg === 'delivery';
  const colCount = 9 + Number(includeHoldingDays) + Number(includePriceChange);
  const cellsBeforeGross = 5 + Number(includePriceChange);
  let bodyRows = '';
  if (list.length) {
    if (seg === 'intraday' && closed) {
      bodyRows = renderClosedByMonth(seg, list);
    } else if (seg === 'intraday') {
      bodyRows = list.map((trade) =>
        rowHtml(trade, false, includeHoldingDays, includePriceChange),
      ).join('');
    } else if (seg === 'delivery' && closed) {
      bodyRows = renderClosedByMonth(seg, list);
    } else {
    const grouped = new Map();
    list.forEach((trade) => {
      const id = trade.sectionId || 'default';
      if (!grouped.has(id)) grouped.set(id, []);
      grouped.get(id).push(trade);
    });
    const orderedIds = [
      ...tradeSections().map((section) => section.id),
      ...Array.from(grouped.keys()).filter((id) => !tradeSections().some((section) => section.id === id)),
    ];
    orderedIds.forEach((sectionId) => {
      const trades = grouped.get(sectionId);
      if (!trades?.length) return;
      const totals = trades.reduce((sum, trade) => {
        const pnl = pnlOf(trade);
        sum.gross += pnl.gross;
        sum.charges += pnl.charges.total.total;
        sum.net += pnl.net;
        return sum;
      }, { gross: 0, charges: 0, net: 0 });
      const sectionStates = view.sectionExpanded[seg];
      const expanded = seg === 'delivery'
        ? (sectionStates.has(sectionId) ? sectionStates.get(sectionId) : isDeliverySectionExpanded(sectionId))
        : (sectionStates.has(sectionId) ? sectionStates.get(sectionId) : true);
      const holdingCount = trades.length;
      let holdingSummary = `${holdingCount} trade${holdingCount === 1 ? '' : 's'}`;
      if (!closed) {
        const invested = trades.reduce((sum, trade) => sum + trade.entryPrice * trade.qty, 0);
        holdingSummary += ` · Invested ${fmtINR(invested)}`;
      }
      const color = sectionColor(tradeSections().find((section) => section.id === sectionId)) || SECTION_COLORS[0];
      bodyRows += `<tr class="section-header" data-section-id="${esc(sectionId)}" style="--section-color:${esc(color)}">
        <td colspan="${cellsBeforeGross}">
          <button type="button" class="section-toggle" data-section-toggle data-section-key="${esc(sectionId)}" aria-expanded="${expanded}">
            <span class="section-chevron" aria-hidden="true">${expanded ? '▾' : '▸'}</span>
            <span><span class="section-name">▦ ${esc(sectionName(sectionId))}</span><span class="section-summary">${esc(holdingSummary)}</span></span>
          </button>
        </td>
        <td class="num" data-section-f="gross"><b class="${pnlClass(totals.gross)}">${fmtSignedINR(totals.gross)}</b></td>
        <td class="num" data-section-f="charges"><b>${fmtINR(totals.charges)}</b></td>
        <td class="num" data-section-f="net"><b class="${pnlClass(totals.net)}">${fmtSignedINR(totals.net)}</b></td>
        ${includeHoldingDays ? '<td></td>' : ''}<td></td>
      </tr>`;
      if (closed) {
        const months = [];
        trades.forEach((trade) => {
          const exitDate = new Date(trade.exitTime);
          const key = Number.isNaN(exitDate.getTime())
            ? 'unknown'
            : `${exitDate.getFullYear()}-${String(exitDate.getMonth() + 1).padStart(2, '0')}`;
          let month = months.find((item) => item.key === key);
          if (!month) {
            month = {
              key,
              label: Number.isNaN(exitDate.getTime())
                ? 'Unknown month'
                : exitDate.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' }),
              trades: [],
            };
            months.push(month);
          }
          month.trades.push(trade);
        });
        bodyRows += months.map((month, index) => {
          const monthStates = view.monthExpanded[seg];
          const expanded = monthStates.has(month.key) ? monthStates.get(month.key) : index === 0;
          const tradeRows = month.trades.map((trade) =>
            rowHtml(trade, false, includeHoldingDays, includePriceChange, month.key, !expanded),
          ).join('');
          const monthTotals = month.trades.reduce((sum, trade) => {
            const pnl = pnlOf(trade);
            sum.gross += pnl.gross;
            sum.charges += pnl.charges.total.total;
            sum.net += pnl.net;
            return sum;
          }, { gross: 0, charges: 0, net: 0 });
          return `<tr class="month-header" data-section-month="${esc(sectionId)}">
            <td colspan="${cellsBeforeGross}">
              <button type="button" class="month-toggle" data-month-toggle data-month-key="${esc(month.key)}" aria-expanded="${expanded}">
                <span class="month-chevron" aria-hidden="true">${expanded ? '▾' : '▸'}</span>${esc(month.label)}
              </button>
            </td>
            <td class="num ${pnlClass(monthTotals.gross)}"><b>${fmtSignedINR(monthTotals.gross)}</b></td>
            <td class="num"><b>${fmtINR(monthTotals.charges)}</b></td>
            <td class="num ${pnlClass(monthTotals.net)}"><b>${fmtSignedINR(monthTotals.net)}</b></td>
            ${includeHoldingDays ? '<td></td>' : ''}<td></td>
          </tr>${tradeRows}`;
        }).join('');
      } else {
        bodyRows += trades.map((trade) =>
          rowHtml(trade, false, includeHoldingDays, includePriceChange),
        ).join('');
      }
    });
    }
  }
  table.innerHTML = HEAD(closed, includeHoldingDays, includePriceChange) +
    `<tbody>${list.length ? bodyRows : `<tr><td colspan="${colCount}" class="empty">${emptyMsg}</td></tr>`}</tbody>` +
    (closed || !list.length ? '' : footHtml(seg));
  applySectionFold(seg);
  $$(`[data-count="${seg}-open"]`).forEach((e) => (e.textContent = openTrades(seg).length));
  $$(`[data-count="${seg}-closed"]`).forEach((e) => (e.textContent = closedTrades(seg).length));
  updateFooter(seg);
}

function updateFooter(seg) {
  const table = $(`#table-${seg}`);
  if (table.dataset.mode !== 'open') return;
  let entryValue = 0, currentValue = 0, g = 0, c = 0, n = 0;
  let hasAllCurrentPrices = true;
  openTrades(seg).forEach((t) => {
    const p = pnlOf(t);
    g += p.gross; c += p.charges.total.total; n += p.net;
    entryValue += t.entryPrice * t.qty;
    const mark = store.prices.get(t.instrumentKey);
    if (Number.isFinite(mark)) currentValue += mark * t.qty;
    else hasAllCurrentPrices = false;
  });
  const set = (f, v, signed) => {
    const el = table.querySelector(`[data-f="${f}"]`);
    if (!el) return;
    el.textContent = signed ? fmtSignedINR(v) : fmtINR(v);
    if (signed) el.className = 'num ' + pnlClass(v);
  };
  set('t-entry-value', entryValue, false);
  const currentValueCell = table.querySelector('[data-f="t-current-value"]');
  if (currentValueCell) currentValueCell.textContent = hasAllCurrentPrices ? fmtINR(currentValue) : '–';
  set('t-gross', g, true); set('t-charges', c, false); set('t-net', n, true);
}

function updateSectionTotals(seg) {
  const table = $(`#table-${seg}`);
  for (const header of $$('tbody tr.section-header', table)) {
    const sectionId = header.dataset.sectionId;
    const trades = openTrades(seg).filter((trade) => (trade.sectionId || 'default') === sectionId);
    if (!trades.length) continue;
    let gross = 0, charges = 0, net = 0;
    let invested = 0, current = 0;
    trades.forEach((trade) => {
      const pnl = pnlOf(trade);
      gross += pnl.gross;
      charges += pnl.charges.total.total;
      net += pnl.net;
      invested += trade.entryPrice * trade.qty;
      current += pnl.mark * trade.qty;
    });
    const summary = header.querySelector('.section-summary');
    if (summary) {
      summary.textContent = seg === 'delivery'
        ? `${trades.length} holding${trades.length === 1 ? '' : 's'} · Invested ${fmtINR(invested)} · Current ${fmtINR(current)}`
        : `${trades.length} position${trades.length === 1 ? '' : 's'} · Gross ${fmtSignedINR(gross)} · Net ${fmtSignedINR(net)}`;
    }
    const setSectionValue = (field, value, signed) => {
      const el = header.querySelector(`[data-section-f="${field}"] b`);
      if (!el) return;
      el.textContent = signed ? fmtSignedINR(value) : fmtINR(value);
      if (field !== 'charges') el.className = pnlClass(value);
    };
    setSectionValue('gross', gross, true);
    setSectionValue('charges', charges, false);
    setSectionValue('net', net, true);
  }
}

function applySectionFold(seg) {
  const table = $(`#table-${seg}`);
  for (const header of $$('tbody tr.section-header', table)) {
    const sectionId = header.dataset.sectionId;
    const states = view.sectionExpanded[seg];
    const expanded = seg === 'delivery'
      ? (states.has(sectionId) ? states.get(sectionId) : isDeliverySectionExpanded(sectionId))
      : (states.has(sectionId) ? states.get(sectionId) : true);
    const toggle = header.querySelector('[data-section-toggle]');
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(expanded));
      const chevron = toggle.querySelector('.section-chevron');
      if (chevron) chevron.textContent = expanded ? '▾' : '▸';
    }
    $$('tbody tr[data-section-trade]', table).forEach((row) => {
      if (row.dataset.sectionTrade === sectionId) row.hidden = !expanded;
    });
    $$('tbody tr[data-section-month]', table).forEach((row) => {
      if (row.dataset.sectionMonth === sectionId) row.hidden = !expanded;
    });
  }
}

/** Cheap in-place refresh of live cells (keeps flash animations and open inputs intact). */
function updateLiveCells() {
  for (const seg of ['intraday', 'delivery']) {
    const table = $(`#table-${seg}`);
    if (table.dataset.mode !== 'open') continue;
    $$('tbody tr[data-id]', table).forEach((tr) => {
      const t = store.trades.find((x) => x.id === tr.dataset.id);
      if (!t) return;
      const p = pnlOf(t);
      const ltpEl = tr.querySelector('[data-f="ltp"]');
      const prev = Number(ltpEl.dataset.v);
      const hasMark = t.status === 'CLOSED' || store.prices.has(t.instrumentKey);
      ltpEl.textContent = hasMark ? fmtNum(p.mark) : '–';
      if (hasMark && prev && prev !== p.mark) flash(ltpEl, p.mark > prev);
      if (hasMark) ltpEl.dataset.v = p.mark;
      else delete ltpEl.dataset.v;
      const priceChange = tr.querySelector('[data-f="price-change"]');
      if (priceChange) {
        const change = directionalPriceChange(t, p.mark);
        priceChange.textContent = hasMark ? fmtSignedNum(change) : '–';
        priceChange.className = 'num ' + (hasMark ? pnlClass(change) : '');
      }
      tr.classList.remove('delivery-highlight-negative', 'delivery-highlight-positive');
      if (seg === 'delivery' && hasMark) {
        const highlight = deliveryPriceHighlight(t, p.mark);
        if (highlight) tr.classList.add(`delivery-highlight-${highlight}`);
      }
      const gross = tr.querySelector('[data-f="gross"]');
      gross.textContent = fmtSignedINR(p.gross);
      gross.className = 'num ' + pnlClass(p.gross);
      const ch = tr.querySelector('[data-f="charges"]');
      ch.textContent = fmtINR(p.charges.total.total);
      ch.title = chargesTitle(p.charges);
      const net = tr.querySelector('[data-f="net"]');
      net.innerHTML = `<b>${fmtSignedINR(p.net)}</b>`;
      net.className = 'num ' + pnlClass(p.net);
      if (seg === 'delivery') {
        const heldDays = calendarDaysBetween(t.entryTime, t.status === 'CLOSED' ? t.exitTime : new Date());
        const days = tr.querySelector('[data-f="held-days"]');
        if (days) days.textContent = heldDays ?? '–';
      }
    });
    updateFooter(seg);
    updateSectionTotals(seg);
  }
}

let renderPending = false;
function renderAll() {
  if (document.activeElement?.classList?.contains('inline-input')) {
    if (!renderPending) {
      renderPending = true;
      setTimeout(() => ((renderPending = false), renderAll()), 600);
    }
    return;
  }
  renderSegmentTable('intraday');
  renderSegmentTable('delivery');
  if (view.tab === 'analytics') renderAnalytics();
  updateSummary();
}

function refreshSectionUI() {
  const sections = tradeSections();
  $('#section-list').innerHTML = sections.map((section) => `
    <div class="section-list-item" data-section-row="${esc(section.id)}">
      <input class="section-name-input" value="${esc(section.name)}" maxlength="40" ${section.id === 'default' ? 'disabled' : ''} />
      <input type="color" class="section-color-input" value="${esc(sectionColor(section) || SECTION_COLORS[0])}" title="Section color" aria-label="Section color" />
      ${section.id === 'default'
        ? '<span class="section-default">Default</span>'
        : '<button type="button" class="act-btn del" data-section-delete="${esc(section.id)}">Delete</button>'}
    </div>`).join('');
  for (const select of ['#d-section', '#e-section']) {
    const el = $(select);
    if (!el) continue;
    const previous = el.value;
    el.innerHTML = sections.map((section) =>
      `<option value="${esc(section.id)}">${esc(section.name)}</option>`).join('');
    el.value = sections.some((section) => section.id === previous) ? previous : 'default';
  }
  emit('sections');
}

$$('[data-manage-sections]').forEach((button) => {
  button.addEventListener('click', () => {
    refreshSectionUI();
    openModal('sections-modal');
  });
});

$('#section-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('#section-name').value.trim();
  if (!name) return;
  const sections = tradeSections();
  sections.push({ id: uid(), name, color: SECTION_COLORS[sections.length % SECTION_COLORS.length] });
  setSetting('prefs.tradeSections', sections);
  $('#section-name').value = '';
  refreshSectionUI();
  toast('success', 'Section added', name);
});

$('#section-list').addEventListener('change', (e) => {
  const colorInput = e.target.closest('.section-color-input');
  if (colorInput) {
    const row = colorInput.closest('[data-section-row]');
    const sections = tradeSections().map((section) =>
      section.id === row.dataset.sectionRow ? { ...section, color: colorInput.value } : section,
    );
    setSetting('prefs.tradeSections', sections);
    refreshSectionUI();
    renderAll();
    return;
  }
  const input = e.target.closest('.section-name-input');
  if (!input) return;
  const row = input.closest('[data-section-row]');
  const name = input.value.trim();
  if (!name) return;
  const sections = tradeSections().map((section) =>
    section.id === row.dataset.sectionRow ? { ...section, name } : section,
  );
  setSetting('prefs.tradeSections', sections);
  refreshSectionUI();
  renderAll();
});

$('#section-list').addEventListener('click', async (e) => {
  const button = e.target.closest('[data-section-delete]');
  if (!button) return;
  const id = button.dataset.sectionDelete;
  const name = sectionName(id);
  if (!confirm(`Delete section "${name}"? Trades in it will move to General.`)) return;
  for (const trade of store.trades.filter((item) => item.sectionId === id)) {
    await upsertTrade({ ...trade, sectionId: 'default' });
  }
  setSetting('prefs.tradeSections', tradeSections().filter((section) => section.id !== id));
  refreshSectionUI();
  renderAll();
  toast('success', 'Section deleted', `${name} moved to General`);
});

/* =====================================================================
 * Table actions: exit / edit / delete / inline edit
 * ===================================================================== */
async function exitTrade(t, price, reason = 'MANUAL') {
  const closed = {
    ...t, status: 'CLOSED', exitPrice: round2(price), exitTime: new Date().toISOString(), exitReason: reason,
  };
  await upsertTrade(closed);
  const p = tradePnl(closed);
  return { closed, p };
}

async function manualExit(t) {
  const has = store.prices.has(t.instrumentKey);
  const price = livePrice(t);
  const action = t.segment === 'delivery' ? 'Sell' : 'Square off';
  const msg = `${action} ${t.symbol} × ${t.qty} at ${fmtNum(price)}?` + (has ? '' : '\n\nNo live price received yet – the entry price will be used.');
  if (!confirm(msg)) return;
  const { p } = await exitTrade(t, price, 'MANUAL');
  toast(p.net >= 0 ? 'success' : 'warn', 'Position closed', `${t.symbol}: net ${fmtSignedINR(p.net)}`);
}

function openEdit(t) {
  const m = $('#edit-modal');
  m.dataset.id = t.id;
  $('#edit-title').textContent = `Edit ${t.symbol}`;
  $('#e-side-wrap').classList.toggle('hidden', t.segment !== 'delivery');
  if (t.segment === 'delivery') {
    $$('button', $('#e-side')).forEach((button) =>
      button.classList.toggle('active', button.dataset.side === (t.side || 'BUY')));
  }
  $('#e-section-wrap').classList.toggle('hidden', t.segment !== 'delivery');
  if (t.segment === 'delivery') {
    $('#e-section').innerHTML = tradeSections().map((section) =>
      `<option value="${esc(section.id)}">${esc(section.name)}</option>`).join('');
    $('#e-section').value = t.sectionId || 'default';
  }
  const entry = t.entryPrice || 0;
  const side = (t.segment === 'delivery' ? $('#e-side').querySelector('button.active')?.dataset.side : t.side) || 'BUY';
  m.dataset.side = side;
  const sell = side === 'SELL';
  const target = t.target ?? null;
  const sl = t.sl ?? null;
  const targetPts = target && entry > 0 ? Math.abs(target - entry) : store.settings.prefs.intradayTargetPts;
  const slPts = sl && entry > 0 ? Math.abs(sl - entry) : store.settings.prefs.intradaySlPts;
  $('#e-entry').value = t.entryPrice;
  $('#e-qty').value = t.qty;
  $('#e-target').value = target ?? '';
  $('#e-sl').value = sl ?? '';
  $('#e-target-pts').value = round2(targetPts);
  $('#e-sl-pts').value = round2(slPts);
  $('#e-time').value = toLocalInput(new Date(t.entryTime));
  $('#e-notes').value = t.notes || '';
  $('#e-exit-wrap').classList.toggle('hidden', t.status !== 'CLOSED');
  $('#e-exit').value = t.exitPrice ?? '';
  openModal(m);
}

$('#e-side').addEventListener('click', (e) => {
  const button = e.target.closest('[data-side]');
  if (!button) return;
  $$('button', $('#e-side')).forEach((item) =>
    item.classList.toggle('active', item.dataset.side === button.dataset.side));
});

$('#e-target-pts').addEventListener('input', () => {
  const entry = Number($('#e-entry').value);
  const pts = Number($('#e-target-pts').value);
  if (!(entry > 0) || !(pts > 0)) return;
  const side = $('#e-side-wrap').classList.contains('hidden') ? ($('#edit-modal').dataset.side || 'BUY') : $('#e-side').querySelector('button.active')?.dataset.side || 'BUY';
  const sell = side === 'SELL';
  $('#e-target').value = round2(sell ? Math.max(0.05, entry - pts) : entry + pts).toFixed(2);
});
$('#e-sl-pts').addEventListener('input', () => {
  const entry = Number($('#e-entry').value);
  const pts = Number($('#e-sl-pts').value);
  if (!(entry > 0) || !(pts > 0)) return;
  const side = $('#e-side-wrap').classList.contains('hidden') ? ($('#edit-modal').dataset.side || 'BUY') : $('#e-side').querySelector('button.active')?.dataset.side || 'BUY';
  const sell = side === 'SELL';
  $('#e-sl').value = round2(sell ? entry + pts : Math.max(0.05, entry - pts)).toFixed(2);
});

$('#edit-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const t = store.trades.find((x) => x.id === $('#edit-modal').dataset.id);
  if (!t) return closeModal('edit-modal');
  const n = (s) => (($(s).value ?? '') === '' ? null : Number(($(s).value)));
  const entry = n('#e-entry'), qty = n('#e-qty');
  if (!(entry > 0) || !(qty >= 1)) return toast('error', 'Invalid values', 'Entry price and quantity must be positive.');
  let target = n('#e-target');
  let sl = n('#e-sl');
  const side = ($('#e-side-wrap').classList.contains('hidden') ? ($('#edit-modal').dataset.side || 'BUY') : $('#e-side').querySelector('button.active')?.dataset.side || t.side || 'BUY');
  const sell = side === 'SELL';
  const targetPts = n('#e-target-pts');
  const slPts = n('#e-sl-pts');
  if (target == null && targetPts && targetPts > 0 && entry > 0) target = round2(sell ? Math.max(0.05, entry - targetPts) : entry + targetPts);
  if (sl == null && slPts && slPts > 0 && entry > 0) sl = round2(sell ? entry + slPts : Math.max(0.05, entry - slPts));
  const upd = {
    ...t, entryPrice: round2(entry), qty: Math.round(qty), target, sl,
    notes: $('#e-notes').value.trim(),
  };
  if (t.segment === 'delivery') {
    upd.sectionId = $('#e-section').value || 'default';
    upd.side = side;
  }
  if ($('#e-time').value) upd.entryTime = new Date($('#e-time').value).toISOString();
  if (t.status === 'CLOSED' && n('#e-exit') > 0) upd.exitPrice = round2(n('#e-exit'));
  if (upd.lots && upd.lotSize) upd.lots = Math.max(1, Math.round(upd.qty / upd.lotSize));
  await upsertTrade(upd);
  closeModal('edit-modal');
  toast('success', 'Trade updated');
});

function startInlineEdit(span) {
  const tr = span.closest('tr');
  const t = store.trades.find((x) => x.id === tr.dataset.id);
  if (!t) return;
  const input = document.createElement('input');
  input.type = 'number';
  input.step = '0.05';
  input.className = 'inline-input';
  input.value = t.entryPrice;
  span.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const v = Number(input.value);
    if (save && v > 0 && v !== t.entryPrice) await upsertTrade({ ...t, entryPrice: round2(v) });
    else renderAll();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

document.addEventListener('dblclick', (e) => {
  const span = e.target.closest('[data-edit="entry"]');
  if (span) startInlineEdit(span);
});

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const tr = btn.closest('tr');
  const t = store.trades.find((x) => x.id === tr?.dataset.id);
  if (!t) return;
  if (btn.dataset.act === 'exit') await manualExit(t);
  if (btn.dataset.act === 'edit') openEdit(t);
  if (btn.dataset.act === 'del' && confirm(`Delete ${t.symbol}? This removes it from your journal and cannot be undone.`)) {
    await removeTrade(t.id);
    toast('success', 'Trade deleted');
  }
});

/* =====================================================================
 * Target / stop-loss / auto square-off
 * ===================================================================== */
const firing = new Set();

function triggerFor(t, p) {
  if (t.side === 'BUY') {
    if (t.sl && p <= t.sl) return 'SL';
    if (t.target && p >= t.target) return 'TARGET';
  } else {
    if (t.sl && p >= t.sl) return 'SL';
    if (t.target && p <= t.target) return 'TARGET';
  }
  return null;
}

async function runAutomation() {
  const prefs = store.settings.prefs;
  const { dow, mins } = istParts();
  const [hh, mm] = (prefs.squareOffTime || '15:20').split(':').map(Number);
  const sqWindow = prefs.autoSquareOff && dow >= 1 && dow <= 5 && mins >= hh * 60 + mm && mins <= 15 * 60 + 30;

  for (const t of store.trades) {
    if (t.status !== 'OPEN' || firing.has(t.id) || !store.prices.has(t.instrumentKey)) continue;
    const price = store.prices.get(t.instrumentKey);
    let reason = triggerFor(t, price);
    if (!reason && sqWindow && t.segment === 'intraday') reason = 'AUTO-SQOFF';
    if (!reason) continue;
    firing.add(t.id);
    try {
      const { p } = await exitTrade(t, price, reason);
      const label = reason === 'TARGET' ? '🎯 Target hit' : reason === 'SL' ? '🛑 Stop-loss hit' : '⏰ Auto square-off';
      toast(p.net >= 0 ? 'success' : 'error', label, `${t.symbol} closed @ ${fmtNum(price)} · net ${fmtSignedINR(p.net)}`, 8000);
      if (prefs.sound) beep(p.net >= 0 ? 'up' : 'down');
    } finally {
      firing.delete(t.id);
    }
  }
}

/* =====================================================================
 * Analytics & journal
 * ===================================================================== */
function analyticsList() {
  return closedTrades(view.filter === 'all' ? null : view.filter).sort((a, b) => new Date(a.exitTime) - new Date(b.exitTime));
}

function renderAnalytics() {
  const list = analyticsList();
  const nets = list.map((t) => tradePnl(t).net);
  const wins = nets.filter((n) => n > 0);
  const losses = nets.filter((n) => n < 0);
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const grossWin = sum(wins), grossLoss = Math.abs(sum(losses));
  const charges = sum(list.map((t) => tradePnl(t).charges.total.total));
  const avgWin = wins.length ? grossWin / wins.length : 0;
  const avgLoss = losses.length ? -grossLoss / losses.length : 0;
  const winRate = list.length ? (wins.length / list.length) * 100 : 0;
  const pf = grossLoss ? grossWin / grossLoss : wins.length ? Infinity : 0;
  const expectancy = list.length ? sum(nets) / list.length : 0;

  const stat = (label, val, cls = '') => `<div class="stat"><span>${label}</span><b class="${cls}">${val}</b></div>`;
  $('#an-stats').innerHTML = [
    stat('Total trades', list.length),
    stat('Win rate', list.length ? winRate.toFixed(1) + '%' : '–', winRate >= 50 ? 'pos' : list.length ? 'neg' : ''),
    stat('Final P&L', fmtSignedINR(sum(nets)), pnlClass(sum(nets))),
    stat('Avg profit (winners)', wins.length ? fmtSignedINR(avgWin) : '–', 'pos'),
    stat('Avg loss (losers)', losses.length ? fmtSignedINR(avgLoss) : '–', 'neg'),
    stat('Profit factor', pf === Infinity ? '∞' : list.length ? pf.toFixed(2) : '–'),
    stat('Expectancy / trade', list.length ? fmtSignedINR(expectancy) : '–', pnlClass(expectancy)),
    stat('Best trade', nets.length ? fmtSignedINR(Math.max(...nets)) : '–', 'pos'),
    stat('Worst trade', nets.length ? fmtSignedINR(Math.min(...nets)) : '–', 'neg'),
    stat('Total charges paid', fmtINR(charges)),
  ].join('');

  let run = 0;
  drawCurve($('#an-chart'), nets.map((n) => (run += n)));

  const table = $('#table-journal');
  const rows = [...list].reverse();
  table.innerHTML = HEAD(true) +
    `<tbody>${rows.length ? rows.map((t) => rowHtml(t, true)).join('') : '<tr><td colspan="9" class="empty">Closed trades will show up here as your trade journal.</td></tr>'}</tbody>`;
}

function drawCurve(canvas, series) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 600, h = canvas.clientHeight || 220;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);
  const css = getComputedStyle(document.documentElement);
  const green = css.getPropertyValue('--green').trim(), red = css.getPropertyValue('--red').trim(), muted = css.getPropertyValue('--muted').trim(), line = css.getPropertyValue('--line').trim();
  if (!series.length) {
    ctx.fillStyle = muted;
    ctx.font = '13px system-ui';
    ctx.textAlign = 'center';
    ctx.fillText('No closed trades yet', w / 2, h / 2);
    return;
  }
  const pts = [0, ...series];
  const pad = { l: 64, r: 14, t: 14, b: 22 };
  const min = Math.min(...pts), max = Math.max(...pts);
  const span = max - min || 1;
  const x = (i) => pad.l + (i / (pts.length - 1 || 1)) * (w - pad.l - pad.r);
  const y = (v) => pad.t + (1 - (v - min) / span) * (h - pad.t - pad.b);

  ctx.strokeStyle = line; ctx.lineWidth = 1; ctx.fillStyle = muted; ctx.font = '11px ui-monospace, monospace'; ctx.textAlign = 'right';
  for (let k = 0; k <= 4; k++) {
    const v = min + (span * k) / 4, yy = y(v);
    ctx.beginPath(); ctx.moveTo(pad.l, yy); ctx.lineTo(w - pad.r, yy); ctx.stroke();
    ctx.fillText(fmtNum(v, 0), pad.l - 8, yy + 4);
  }
  const zero = y(0);
  ctx.strokeStyle = muted; ctx.setLineDash([4, 4]);
  ctx.beginPath(); ctx.moveTo(pad.l, zero); ctx.lineTo(w - pad.r, zero); ctx.stroke(); ctx.setLineDash([]);

  const col = pts.at(-1) >= 0 ? green : red;
  ctx.beginPath();
  pts.forEach((v, i) => (i ? ctx.lineTo(x(i), y(v)) : ctx.moveTo(x(i), y(v))));
  ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.stroke();
  ctx.lineTo(x(pts.length - 1), zero); ctx.lineTo(x(0), zero); ctx.closePath();
  ctx.globalAlpha = 0.12; ctx.fillStyle = col; ctx.fill(); ctx.globalAlpha = 1;
}

/* ---------- CSV export ---------- */
function exportCsv(which) {
  const list = closedTrades(which === 'all' ? null : which).sort((a, b) => new Date(a.exitTime) - new Date(b.exitTime));
  if (!list.length) return toast('warn', 'Nothing to export', 'There are no closed trades in this view yet.');
  const head = ['Segment', 'Symbol', 'Side', 'Qty', 'Entry time', 'Entry price', 'Exit time', 'Exit price', 'Exit reason',
    'Gross P&L', 'Brokerage', 'STT', 'Exchange charges', 'SEBI fee', 'Stamp duty', 'GST', 'Total charges', 'Final P&L', 'Notes'];
  const rows = list.map((t) => {
    const p = tradePnl(t), c = p.charges.total;
    return [t.segment, t.symbol, t.side, t.qty, t.entryTime, t.entryPrice, t.exitTime, t.exitPrice, t.exitReason || '',
      p.gross, c.brokerage, c.stt, c.exchange, c.sebi, c.stamp, c.gst, c.total, p.net, t.notes || ''];
  });
  const csv = [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\n');
  download(`paper-trades-${which}-${todayISO()}.csv`, csv);
  toast('success', 'CSV exported', `${list.length} closed trades`);
}

document.addEventListener('click', (e) => {
  const sectionToggle = e.target.closest('[data-section-toggle]');
  if (sectionToggle) {
    const table = sectionToggle.closest('table');
    const segment = table.id.replace('table-', '');
    const sectionId = sectionToggle.dataset.sectionKey;
    const expanded = sectionToggle.getAttribute('aria-expanded') !== 'true';
    view.sectionExpanded[segment].set(sectionId, expanded);
    if (segment === 'delivery') saveDeliverySectionFold(sectionId, expanded);
    sectionToggle.setAttribute('aria-expanded', String(expanded));
    sectionToggle.querySelector('.section-chevron').textContent = expanded ? '▾' : '▸';
    $$('tbody tr[data-section-trade]', table).forEach((row) => {
      if (row.dataset.sectionTrade === sectionId) row.hidden = !expanded;
    });
    $$('tbody tr[data-section-month]', table).forEach((row) => {
      if (row.dataset.sectionMonth === sectionId) row.hidden = !expanded;
    });
    return;
  }
  const toggle = e.target.closest('[data-month-toggle]');
  if (toggle) {
    const table = toggle.closest('table');
    const monthKey = toggle.dataset.monthKey;
    const expanded = toggle.getAttribute('aria-expanded') !== 'true';
    const segment = table.id.replace('table-', '');
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.querySelector('.month-chevron').textContent = expanded ? '▾' : '▸';
    const monthStates = view.monthExpanded[segment];
    if (monthStates) monthStates.set(monthKey, expanded);
    $$('tbody tr[data-month-trade]', table).forEach((row) => {
      if (row.dataset.monthTrade === monthKey) row.hidden = !expanded;
    });
    return;
  }
  const b = e.target.closest('[data-export]');
  if (b) exportCsv(b.dataset.export);
});

/* =====================================================================
 * Tabs
 * ===================================================================== */
function showTab(tab) {
  if (!MAIN_TABS.includes(tab)) return;
  view.tab = tab;
  try { localStorage.setItem(LAST_TAB_KEY, tab); } catch { /* storage unavailable */ }
  $$('#main-tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  MAIN_TABS.forEach((t) => $('#panel-' + t).classList.toggle('hidden', t !== tab));
  renderAll();
}

$('#main-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (b) showTab(b.dataset.tab);
});

$$('.subtabs').forEach((box) =>
  box.addEventListener('click', (e) => {
    const b = e.target.closest('[data-sub]');
    if (!b) return;
    view.sub[box.dataset.seg] = b.dataset.sub;
    $$('.subtab', box).forEach((x) => x.classList.toggle('active', x === b));
    renderSegmentTable(box.dataset.seg);
  }));

$('#an-filter').addEventListener('click', (e) => {
  const b = e.target.closest('[data-f]');
  if (!b) return;
  view.filter = b.dataset.f;
  $$('#an-filter .subtab').forEach((x) => x.classList.toggle('active', x === b));
  renderAnalytics();
});

window.addEventListener('resize', debounce(() => view.tab === 'analytics' && renderAnalytics(), 200));

/* =====================================================================
 * Price feed
 * ===================================================================== */
const feed = new LiveFeed(client, {
  getKeys() {
    const keys = new Map();
    for (const t of store.trades) if (t.status === 'OPEN') keys.set(t.instrumentKey, t.entryPrice);
    for (const [k, seed] of modalKeys) if (!keys.has(k)) keys.set(k, seed);
    return keys;
  },
  onPrices(map) {
    setPrices(map);
    emit('prices');
    updateLiveCells();
    updateSummary();
    runAutomation();
  },
  onQuotes(map) {
    setQuotes(map);
    updateTicker(map);
  },
  onStatus({ mode, text, error }) {
    if (mode === 'live') setPill('pill-feed', 'ok', 'LIVE · Upstox', 'Live prices from Upstox. Click to refresh now.');
    else if (mode === 'off') setPill('pill-feed', 'warn', 'LIVE OFF', 'Live price updates are off.');
    else if (mode === 'fallback') setPill('pill-feed', 'bad', 'LIVE ERROR', 'Upstox token was rejected. Click to retry live data.');
    else setPill('pill-feed', 'bad', 'Data error', error || text);
    syncLiveToggle();
  },
  onNotice(type, msg) {
    toast(type, 'Upstox', msg, 7000);
  },
});

on('poll-now', () => feed.poll());
let lastFeedMode = store.settings.prefs.simMode;
on('mode:changed', () => {
  lastFeedMode = store.settings.prefs.simMode;
  syncLiveToggle();
  if (store.settings.prefs.simMode) {
    feed.stop();
    feed.status('off', 'Live off');
  } else {
    feed.start();
  }
  renderAll();
});

function syncLiveToggle() {
  const live = !store.settings.prefs.simMode;
  $('#live-toggle').checked = live;
  $('#live-toggle-label').textContent = live ? 'LIVE ON' : 'LIVE OFF';
}

$('#live-toggle').addEventListener('change', (e) => {
  const live = e.target.checked;
  setSetting('prefs.simMode', !live);
  client.fallback = false;
  syncLiveToggle();
  emit('mode:changed');
  toast('info', live ? 'Live mode on' : 'Live mode off', live ? 'Using the Upstox access token from Settings.' : 'Live price updates are paused.');
});

async function transferData(direction) {
  const buttons = [$('#btn-upload-data'), $('#btn-download-data')];
  if (direction === 'upload' && !confirm("Upload replaces this Firebase workspace's trades, settings and market data with this browser's saved data. Continue?")) return;
  if (direction === 'download' && !confirm("Syncing from Firebase replaces this browser's saved settings, trades, prices, quotes and selected page. Continue?")) return;
  buttons.forEach((button) => {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
  });
  const button = direction === 'upload' ? buttons[0] : buttons[1];
  const originalLabel = button.textContent;
  button.textContent = direction === 'upload' ? 'Uploading…' : 'Syncing…';
  try {
    const result = direction === 'upload'
      ? await uploadAllToFirebase()
      : await downloadAllFromFirebase();
    if (!result.ok) throw new Error(result.error);
    if (direction === 'upload') {
      await saveSnapshot(todayISO(), snapshotData());
      lastSnap = Date.now();
    }
    toast('success', direction === 'upload' ? 'Upload complete' : 'Sync complete',
      direction === 'upload'
        ? 'This browser’s settings, trades, prices, quotes and P&L are in Firebase.'
        : 'The app now shows the data from Firebase.');
  } catch (e) {
    toast('error', direction === 'upload' ? 'Upload failed' : 'Sync failed', e.message);
  } finally {
    buttons.forEach((item) => {
      item.disabled = false;
      item.removeAttribute('aria-busy');
    });
    button.textContent = originalLabel;
  }
}

$('#btn-upload-data').addEventListener('click', () => transferData('upload'));
$('#btn-download-data').addEventListener('click', () => transferData('download'));

$('#pill-feed').addEventListener('click', () => {
  if (client.fallback) {
    client.fallback = false;
    toast('info', 'Retrying live data…');
  }
  feed.poll();
});

/* =====================================================================
 * Cloud status, snapshots, boot
 * ===================================================================== */
function paintCloud({ status, text }) {
  const state = status === 'on' ? 'ok' : status === 'error' ? 'bad' : status === 'connecting' ? 'warn' : '';
  setPill('pill-cloud', state, status === 'on' ? 'Cloud synced' : status === 'error' ? 'Cloud error' : status === 'connecting' ? 'Connecting…' : 'Local only', text);
}
on('cloud:status', paintCloud);
on('trades', () => renderAll());
on('settings:saved', () => updateSummary());
on('settings:loaded', () => {
  syncLiveToggle();
  if (store.settings.prefs.simMode !== lastFeedMode) emit('mode:changed');
  else renderAll();
});
on('market:loaded', () => {
  updateTicker(store.quotes);
  renderAll();
});
on('ui:loaded', (tab) => showTab(tab));

let lastSnap = 0;
function maybeSnapshot() {
  if (!cloud.ready || Date.now() - lastSnap < 5 * 60 * 1000) return;
  lastSnap = Date.now();
  saveSnapshot(todayISO(), snapshotData()).catch(() => {});
}

function snapshotData() {
  const T = computeTotals();
  return {
    date: todayISO(),
    combinedNet: round2(T.intraday.real + T.intraday.unreal + T.delivery.real + T.delivery.unreal),
    intradayNet: round2(T.intraday.real + T.intraday.unreal),
    deliveryNet: round2(T.delivery.real + T.delivery.unreal),
    intradayAvailable: round2(T.intraday.available),
    deliveryInvested: round2(T.delivery.invested),
    deliveryValue: round2(T.delivery.current),
    mode: client.isSim ? 'sim' : 'live',
  };
}

function boot() {
  initModals();
  initOptionChainAnalyzer({
    client,
    getSpot: (indexName) => {
      const key = INDEX_META[indexName]?.key;
      return (key && (store.quotes.get(key)?.ltp || store.prices.get(key)))
        || sim.ltp(key);
    },
  });
  const order = initOrderUI({
    client,
    getAvailable,
    onPlaced: (t) => {
      view.sub[t.segment] = 'open';
      $$(`.subtabs[data-seg="${t.segment}"] .subtab`).forEach((b) => b.classList.toggle('active', b.dataset.sub === 'open'));
      showTab(t.segment);
    },
  });
  refreshSectionUI();
  $('#fab').addEventListener('click', () => order.open(view.tab === 'delivery' ? 'delivery' : 'intraday'));
  initSettingsUI({ client });

  buildTicker();
  paintCloud(store.cloud);
  updateMarketPill();
  setInterval(updateMarketPill, 30_000);
  setInterval(maybeSnapshot, 30_000);
  syncLiveToggle();
  showTab(view.tab);
  if (store.settings.prefs.simMode) {
    feed.status('off', 'Live off');
  } else {
    feed.start();
  }
  connectCloud();
}

boot();
