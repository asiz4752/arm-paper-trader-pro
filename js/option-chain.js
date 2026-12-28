// NIFTY 50 option-chain parsing and analysis.

import { $, esc, fmtNum } from './utils.js';
import { INDEX_KEYS, INDEX_META } from './constants.js';
import { simExpiries, simStrikes } from './simulator.js';

const num = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};
const first = (obj, keys, fallback = 0) => {
  if (!obj) return fallback;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== '') return num(obj[key], fallback);
  }
  return fallback;
};

export function normalizeUpstoxChain(payload, spot) {
  const findRows = (value) => {
    if (Array.isArray(value)) {
      if (value.some((item) => item && typeof item === 'object'
        && (item.strike_price !== undefined || item.strikePrice !== undefined || item.strike !== undefined))) return value;
    }
    if (!value || typeof value !== 'object') return null;
    for (const key of ['option_chain', 'optionChain', 'data', 'rows']) {
      if (value[key] !== undefined) {
        const found = findRows(value[key]);
        if (found) return found;
      }
    }
    for (const valuePart of Object.values(value)) {
      if (valuePart && typeof valuePart === 'object') {
        const found = findRows(valuePart);
        if (found) return found;
      }
    }
    return null;
  };
  const rows = findRows(payload) || [];
  return rows.map((row) => {
    const c = row.call_options || row.call || row.CE || {};
    const p = row.put_options || row.put || row.PE || {};
    const cm = c.market_data || c.quote || c.marketData || c;
    const pm = p.market_data || p.quote || p.marketData || p;
    const cg = c.option_greeks || c.greeks || c.optionGreeks || {};
    const pg = p.option_greeks || p.greeks || p.optionGreeks || {};
    const strike = num(row.strike_price ?? row.strikePrice ?? row.strike);
    
    // Upstox API v2 option chain often nests open interest change directly inside market_data or under specific properties
    const callOI = first(cm, ['oi', 'open_interest', 'OI', 'openInterest', 'totalOI']);
    const putOI = first(pm, ['oi', 'open_interest', 'OI', 'openInterest', 'totalOI']);
    
    let callOIChange = first(cm, ['oi_day_change', 'oi_change', 'change_oi', 'changein_oi', 'change_in_oi', 'OIChange', 'changeInOI', 'oiChange', 'change_in_open_interest', 'net_change_oi']);
    let putOIChange = first(pm, ['oi_day_change', 'oi_change', 'change_oi', 'changein_oi', 'change_in_oi', 'OIChange', 'changeInOI', 'oiChange', 'change_in_open_interest', 'net_change_oi']);

    // If API returns previous OI and current OI separately, compute the change accurately!
    if (!callOIChange) {
      const prevCallOI = first(cm, ['prev_oi', 'previous_oi', 'prevOI']);
      if (prevCallOI > 0 && callOI > 0) callOIChange = callOI - prevCallOI;
    }
    if (!putOIChange) {
      const prevPutOI = first(pm, ['prev_oi', 'previous_oi', 'prevOI']);
      if (prevPutOI > 0 && putOI > 0) putOIChange = putOI - prevPutOI;
    }

    return {
      strike,
      callOI,
      putOI,
      callOIChange,
      putOIChange,
      callLTP: first(cm, ['ltp', 'last_price', 'price', 'lastPrice', 'closePrice']),
      putLTP: first(pm, ['ltp', 'last_price', 'price', 'lastPrice', 'closePrice']),
      callIV: first(cg, ['iv', 'implied_volatility'], first(cm, ['iv', 'implied_volatility', 'impliedVolatility'])),
      putIV: first(pg, ['iv', 'implied_volatility'], first(pm, ['iv', 'implied_volatility', 'impliedVolatility'])),
      callVolume: first(cm, ['volume', 'traded_volume', 'totalTradedVolume']),
      putVolume: first(pm, ['volume', 'traded_volume', 'totalTradedVolume']),
    };
  }).filter((row) => row.strike > 0);
}

export function getUpstoxSpot(payload) {
  if (!payload || typeof payload !== 'object') return 0;
  for (const key of ['underlying_spot_price', 'underlyingSpotPrice', 'spot_price', 'underlying_value']) {
    if (payload[key] !== undefined) return num(payload[key]);
  }
  for (const value of Object.values(payload)) {
    if (value && typeof value === 'object') {
      const spot = getUpstoxSpot(value);
      if (spot > 0) return spot;
    }
  }
  return 0;
}

export function generateSyntheticChain(spot, expiry, indexName = 'NIFTY') {
  const meta = INDEX_META[indexName] || INDEX_META.NIFTY;
  const step = meta.step;
  const atm = Math.round(spot / step) * step;
  const strikes = simStrikes(indexName, spot);
  return strikes.map((strike, i) => {
    const distance = (strike - atm) / step;
    const callBase = 420000 - Math.abs(distance) * 52000 + (distance > 0 ? -15000 : 22000);
    const putBase = 410000 - Math.abs(distance) * 48000 + (distance < 0 ? -14000 : 18000);
    const callOI = Math.max(30000, Math.round(callBase + Math.sin(i * 1.7) * 90000));
    const putOI = Math.max(30000, Math.round(putBase + Math.sin(i * 1.35 + 2) * 85000));
    const ceItm = Math.max(0, spot - strike);
    const peItm = Math.max(0, strike - spot);
    const callLTP = Math.round((Math.max(6, ceItm + 95 - Math.abs(distance) * 18) + 4) * 20) / 20;
    const putLTP = Math.round((Math.max(6, peItm + 95 - Math.abs(distance) * 18) + 4) * 20) / 20;
    return {
      strike,
      callOI,
      putOI,
      callOIChange: Math.round(Math.sin(i * 0.9) * 42000 + (distance > 0 ? -8000 : 10000)),
      putOIChange: Math.round(Math.cos(i * 0.8) * 38000 + (distance < 0 ? -6000 : 9000)),
      callLTP,
      putLTP,
      callIV: 13.8 + Math.abs(distance) * 0.22,
      putIV: 14.2 + Math.abs(distance) * 0.24,
      callVolume: Math.max(100, 850000 - Math.abs(distance) * 70000),
      putVolume: Math.max(100, 820000 - Math.abs(distance) * 68000),
    };
  });
}

export function parseOptionChainText(text, spot) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const json = JSON.parse(trimmed);
    if (Array.isArray(json?.data) || Array.isArray(json?.option_chain)) return normalizeUpstoxChain(json, spot);
    const rows = Array.isArray(json) ? json : [json];
    return normalizeUploadRows(rows);
  }
  const lines = trimmed.split(/\r?\n/).filter(Boolean);
  const headers = lines.shift().split(/,(?![^"]*",)/).map((h) => h.replace(/^"|"$/g, '').trim());
  return normalizeUploadRows(lines.map((line) => {
    const values = line.match(/("([^"]|"")*"|[^,]*)/g)?.filter((v) => v !== undefined && v !== '').map((v) => v.replace(/^"|"$/g, '').replace(/""/g, '"')) || [];
    return Object.fromEntries(headers.map((h, i) => [h, values[i]?.trim()]));
  }));
}

function normalizeUploadRows(rows) {
  const get = (row, names) => {
    for (const name of names) {
      if (row[name] !== undefined) return row[name];
      const normalize = (value) => String(value).toLowerCase().replace(/[^a-z0-9]/g, '');
      const key = Object.keys(row).find((k) => normalize(k) === normalize(name));
      if (key) return row[key];
    }
  };
  return rows.map((row) => ({
    strike: num(get(row, ['strike', 'strikePrice', 'strike_price', 'Strike'])),
    callOI: num(get(row, ['callOI', 'callOi', 'call_oi', 'Call OI', 'CE OI'])),
    putOI: num(get(row, ['putOI', 'putOi', 'put_oi', 'Put OI', 'PE OI'])),
    callOIChange: num(get(row, ['callOIChange', 'callOiChange', 'call_oi_change', 'CE OI Change', 'Call OI Change'])),
    putOIChange: num(get(row, ['putOIChange', 'putOiChange', 'put_oi_change', 'PE OI Change', 'Put OI Change'])),
    callLTP: num(get(row, ['callLTP', 'callLtp', 'call_ltp', 'CE LTP', 'Call LTP'])),
    putLTP: num(get(row, ['putLTP', 'putLtp', 'put_ltp', 'PE LTP', 'Put LTP'])),
    callIV: num(get(row, ['callIV', 'callIv', 'call_iv', 'CE IV', 'Call IV'])),
    putIV: num(get(row, ['putIV', 'putIv', 'put_iv', 'PE IV', 'Put IV'])),
    callVolume: num(get(row, ['callVolume', 'call_volume', 'CE Volume', 'Call Volume'])),
    putVolume: num(get(row, ['putVolume', 'put_volume', 'PE Volume', 'Put Volume'])),
  })).filter((row) => row.strike > 0);
}

export function analyzeOptionChain(rows, spot, extra = {}) {
  const sorted = [...rows].sort((a, b) => a.strike - b.strike);
  if (!sorted.length) return null;
  const calls = sorted.filter((r) => r.strike > spot);
  const puts = sorted.filter((r) => r.strike < spot);
  const supportRow = puts.reduce((best, r) => (!best || r.putOI > best.putOI ? r : best), null);
  const resistanceRow = calls.reduce((best, r) => (!best || r.callOI > best.callOI ? r : best), null);
  const atmRow = sorted.reduce((best, r) => (!best || Math.abs(r.strike - spot) < Math.abs(best.strike - spot) ? r : best), sorted[0]);

  let maxPain = atmRow.strike;
  let minPain = Infinity;
  for (const candidate of sorted) {
    const pain = sorted.reduce((sum, r) =>
      sum + r.callOI * Math.max(candidate.strike - r.strike, 0)
          + r.putOI * Math.max(r.strike - candidate.strike, 0), 0);
    if (pain < minPain) { minPain = pain; maxPain = candidate.strike; }
  }

  const callOI = sorted.reduce((n, r) => n + r.callOI, 0);
  const putOI = sorted.reduce((n, r) => n + r.putOI, 0);
  const pcr = callOI ? putOI / callOI : 0;
  const atmIndex = sorted.indexOf(atmRow);
  const adjacent = sorted.slice(Math.max(0, atmIndex - 2), atmIndex + 3);
  const score = { bullish: 0, bearish: 0 };

  adjacent.forEach((r) => {
    score.bullish += r.putOIChange > 0 ? 1 : r.putOIChange < 0 ? -0.5 : 0;
    score.bearish += r.callOIChange > 0 ? 1 : r.callOIChange < 0 ? -0.5 : 0;
  });
  if (pcr > 1.25) score.bullish += 1;
  if (pcr < 0.75) score.bearish += 1;
  if (extra.vwap && spot > extra.vwap) score.bullish += 1;
  if (extra.vwap && spot < extra.vwap) score.bearish += 1;
  if (extra.ema && spot > extra.ema) score.bullish += 1;
  if (extra.ema && spot < extra.ema) score.bearish += 1;
  if (extra.breakout === 'bullish') score.bullish += 2;
  if (extra.breakout === 'bearish') score.bearish += 2;

  let bias = 'Sideways';
  let margin = score.bullish - score.bearish;
  if (margin >= 2) bias = 'Bullish';
  if (margin <= -2) bias = 'Bearish';
  const confidence = Math.min(92, Math.max(35, 45 + Math.abs(margin) * 9));

  const strike = atmRow.strike;
  let type = null;
  let entry = 'Wait for a confirmed breakout or keep the trade out.';
  let stop = 'No entry';
  let target = 'No trade';
  if (bias === 'Bullish') {
    type = 'CE';
    const breakLevel = resistanceRow?.strike || strike;
    entry = `Buy ATM / first OTM call (around ${fmtNum(strike)}) only above ${fmtNum(extra.entryLevel || breakLevel)} with VWAP and EMA alignment.`;
    stop = `Invalid below ${fmtNum(Math.min(supportRow?.strike || spot - 100, spot - 100))}`;
    target = `${fmtNum(extra.target1 || strike + 150)} to ${fmtNum(extra.target2 || strike + 300)}`;
  } else if (bias === 'Bearish') {
    type = 'PE';
    const breakLevel = supportRow?.strike || strike;
    entry = `Buy ATM / first OTM put (around ${fmtNum(strike)}) only below ${fmtNum(extra.entryLevel || breakLevel)} with VWAP and EMA alignment.`;
    stop = `Invalid above ${fmtNum(Math.max(resistanceRow?.strike || spot + 100, spot + 100))}`;
    target = `${fmtNum(extra.target1 || strike - 150)} to ${fmtNum(extra.target2 || strike - 300)}`;
  }

  const atmIV = ((atmRow.callIV + atmRow.putIV) / 2);
  const avgIV = sorted.reduce((sum, r) => sum + r.callIV + r.putIV, 0) / (sorted.length * 2);
  const ivRank = avgIV ? Math.round(Math.max(0, Math.min(100, ((atmIV - avgIV) / Math.max(avgIV, 1)) * 50 + 50))) : 50;
  const insights = [];
  adjacent.forEach((r) => {
    const ce = r.callOIChange > 0 && r.callLTP >= atmRow.callLTP ? 'Call long build-up / aggressive writing' : r.callOIChange > 0 ? 'Call short build-up / aggressive writing' : r.callOIChange < 0 ? 'Call short covering or unwinding' : 'Call OI stable';
    const pe = r.putOIChange > 0 && r.putLTP >= atmRow.putLTP ? 'Put long build-up / aggressive writing' : r.putOIChange > 0 ? 'Put short build-up / aggressive writing' : r.putOIChange < 0 ? 'Put unwinding' : 'Put OI stable';
    if (Math.abs(r.callOIChange) + Math.abs(r.putOIChange) > 0) insights.push({ strike: r.strike, text: `${ce}; ${pe}` });
  });
  if (!insights.length) insights.push({ strike: atmRow.strike, text: 'No strong intraday OI shift in ATM ±2 strikes' });

  return {
    support: supportRow?.strike ?? null,
    resistance: resistanceRow?.strike ?? null,
    maxPain,
    pcr,
    atmIV,
    ivRank,
    bias,
    confidence,
    strike,
    type,
    entry,
    stop,
    target,
    insights,
  };
}

export function initOptionChainAnalyzer({ client, getSpot }) {
  let rows = [];
  let source = 'Synthetic';
  let refreshTimer = null;
  const indexSelect = $('#oc-index');
  const expirySelect = $('#oc-expiry');
  const spotInput = $('#oc-spot');
  const refresh = $('#oc-refresh');
  const upload = $('#oc-upload');
  const status = $('#oc-status');

  const setStatus = (state, message) => {
    status.dataset.state = state;
    status.textContent = message;
  };

  const setSpot = () => {
    const liveSpot = num(getSpot?.(indexSelect.value));
    if (liveSpot > 0) spotInput.value = fmtNum(liveSpot, 2).replace(/,/g, '');
  };

  async function loadExpiries() {
    const indexName = indexSelect.value;
    expirySelect.innerHTML = '<option>Loading…</option>';
    try {
      const expiries = client.isSim ? simExpiries(indexName) : await client.expiries(indexName);
      const options = [...new Set(expiries)].sort();
      if (!options.length) throw new Error(`No live expiry contracts found for ${indexName}`);
      expirySelect.innerHTML = options.map((expiry) => `<option value="${esc(expiry)}">${esc(expiry)}</option>`).join('');
      expirySelect.value = options[0] || '';
    } catch (error) {
      const fallbackOptions = simExpiries(indexName);
      expirySelect.innerHTML = fallbackOptions.map((expiry) =>
        `<option value="${esc(expiry)}">${esc(expiry)}</option>`).join('');
      setStatus('warn', `${indexName} · ${error.message}`);
    }
  }

  async function refreshChain() {
    const indexName = indexSelect.value;
    setSpot();
    const spot = num(spotInput.value);
    refresh.disabled = true;
    refresh.textContent = 'Loading…';
    setStatus('info', `${indexName} · Loading option chain…`);
    try {
      if (client.isSim) {
        rows = generateSyntheticChain(spot || INDEX_META[indexName].base, expirySelect.value, indexName);
        source = 'Simulation';
        setStatus('warn', client.fallback
          ? 'Live mode was unavailable after an Upstox/auth failure. Showing simulation data until live mode is retried.'
          : 'Simulation mode is active. Turn LIVE ON and configure a valid Upstox access token to fetch live chain data.');
      } else {
        const payload = await client.optionChain(INDEX_META[indexName].key, expirySelect.value);
        rows = normalizeUpstoxChain(payload, spot);
        source = 'Live · Upstox';
        const responseSpot = getUpstoxSpot(payload);
        if (responseSpot > 0) spotInput.value = fmtNum(responseSpot, 2).replace(/,/g, '');
        setStatus(rows.length ? 'live' : 'error',
          rows.length ? `Live · Upstox · ${indexName} · expiry ${expirySelect.value} · ${rows.length} strikes`
            : `Live Upstox response contained no option-chain rows for ${indexName} (${expirySelect.value}). The expiry or instrument key may not match this API response.`);
      }
      render();
    } catch (error) {
      source = 'Unavailable';
      setStatus('error', `${indexName} · ${error.message}`);
      $('#oc-insights').innerHTML = `<p class="oc-error">${esc(error.message)}</p>`;
    } finally {
      refresh.disabled = false;
      refresh.textContent = 'Refresh live chain';
    }
  }

  function render() {
    const spot = num(spotInput.value);
    if (!rows.length || !spot) return;
    const extra = {
      vwap: num($('#oc-confirm-vwap')?.value),
      ema: num($('#oc-confirm-ema')?.value),
      breakout: $('#oc-confirm-bullish')?.checked ? 'bullish'
        : ($('#oc-confirm-bearish')?.checked ? 'bearish' : ''),
    };
    const analysis = analyzeOptionChain(rows, spot, extra);
    if (!analysis) return;

    $('#oc-bias').textContent = analysis.bias;
    $('#oc-bias').className = `oc-bias-${analysis.bias.toLowerCase()}`;
    $('#oc-confidence').textContent = `Confidence ${analysis.confidence}%`;
    $('#oc-support').textContent = analysis.support ? fmtNum(analysis.support, 0) : '-';
    $('#oc-resistance').textContent = analysis.resistance ? fmtNum(analysis.resistance, 0) : '-';
    $('#oc-maxpain').textContent = fmtNum(analysis.maxPain, 0);
    $('#oc-pcr').textContent = `PCR ${analysis.pcr.toFixed(2)}${analysis.pcr > 1.25 ? ' · High' : analysis.pcr < 0.75 ? ' · Low' : ''}`;
    $('#oc-iv').textContent = `ATM IV ${analysis.atmIV.toFixed(1)}%`;

    $('#oc-idea').textContent = analysis.type ? `${analysis.type} · ${analysis.strike} strike` : 'No clear directional trade';
    $('#oc-entry').textContent = analysis.entry;
    $('#oc-stop').textContent = analysis.stop;
    $('#oc-target').textContent = analysis.target;
    $('#oc-support-detail').textContent = `Highest put OI below spot · ${source}`;
    $('#oc-resistance-detail').textContent = `Highest call OI above spot · ${source}`;
    $('#oc-structure-text').textContent = `Support ${analysis.support ? fmtNum(analysis.support, 0) : '-'} / Resistance ${analysis.resistance ? fmtNum(analysis.resistance, 0) : '-'}`;
    $('#oc-shift-text').textContent = 'ATM ±2 strike intraday OI changes included';

    $('#oc-insights').innerHTML = analysis.insights.map((item) =>
      `<div><span>${fmtNum(item.strike, 0)}</span><b>${esc(item.text)}</b></div>`).join('');

    const ivElevated = analysis.atmIV >= 18 || analysis.ivRank >= 70;
    $('#oc-volatility').innerHTML = `
      <p><b>${analysis.atmIV.toFixed(1)}%</b> ATM IV</p>
      <p><b>${analysis.ivRank}</b> IV percentile / rank proxy</p>
      ${ivElevated
        ? '<p class="oc-warning">Elevated IV: pre-event premiums may be expensive. Plan for IV crush even if the index direction is correct.</p>'
        : '<p>IV is not unusually elevated. Still monitor event risk and IV crush.</p>'}
      <p>Focus: ATM and ±1–2 adjacent strikes. Far-OTM OI is low-signal noise.</p>`;

    const sorted = [...rows].sort((a, b) => a.strike - b.strike);
    const atm = sorted.reduce((best, r) => Math.abs(r.strike - spot) < Math.abs(best.strike - spot) ? r : best, sorted[0]);
    const index = sorted.indexOf(atm);
    const focus = sorted.slice(Math.max(0, index - 5), index + 6);
    $('#oc-table').innerHTML = `
      <thead><tr><th>Call OI Change</th><th>Call OI</th><th>CE LTP</th><th>CE IV</th><th>Strike</th><th>PE IV</th><th>PE LTP</th><th>Put OI</th><th>Put OI Change</th></tr></thead>
      <tbody>${focus.map((r) => `
        <tr class="${r.strike === atm.strike ? 'oc-atm-row' : ''}">
          <td class="num ${r.callOIChange >= 0 ? 'pos' : 'neg'}">${r.callOIChange >= 0 ? '+' : ''}${fmtNum(r.callOIChange, 0)}</td>
          <td class="num">${fmtNum(r.callOI, 0)}</td><td class="num">${fmtNum(r.callLTP, 2)}</td><td class="num">${r.callIV ? r.callIV.toFixed(1) + '%' : '-'}</td>
          <td class="num oc-strike">${fmtNum(r.strike, 0)}${r.strike === atm.strike ? ' <b>ATM</b>' : ''}</td>
          <td class="num">${r.putIV ? r.putIV.toFixed(1) + '%' : '-'}</td><td class="num">${fmtNum(r.putLTP, 2)}</td><td class="num">${fmtNum(r.putOI, 0)}</td>
          <td class="num ${r.putOIChange >= 0 ? 'pos' : 'neg'}">${r.putOIChange >= 0 ? '+' : ''}${fmtNum(r.putOIChange, 0)}</td>
        </tr>`).join('')}</tbody>`;
  }

  spotInput.addEventListener('input', render);
  refresh.addEventListener('click', refreshChain);
  expirySelect.addEventListener('change', refreshChain);
  indexSelect.addEventListener('change', async () => {
    setSpot();
    await loadExpiries();
    await refreshChain();
  });
  upload.addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      setSpot();
      rows = parseOptionChainText(await file.text(), num(spotInput.value));
      if (!rows.length) throw new Error('No valid option-chain rows found');
      source = `Uploaded · ${file.name}`;
      setStatus('live', `Uploaded · ${file.name} · ${rows.length} strikes`);
      render();
    } catch (error) {
      setStatus('error', `Upload failed · ${error.message}`);
      $('#oc-insights').innerHTML = `<p class="oc-error">${esc(error.message)}</p>`;
    } finally {
      event.target.value = '';
    }
  });
  refreshTimer = setInterval(() => {
    if (!$('#panel-optionchain')?.classList.contains('hidden')) refreshChain();
  }, 10000);
  loadExpiries().then(refreshChain);
}
