// Run with:  node tests/run-tests.mjs   (or: npm test)
import assert from 'node:assert/strict';
import { legCharges, tradePnl, grossPnl, directionalPriceChange, deliveryPriceHighlight, marginRequired, previewCharges, intradayReferenceLevels } from '../js/brokerage-calc.js';
import { Simulator, simExpiries, simStrikes, blackScholes } from '../js/simulator.js';
import { CloudDB, parseFirebaseSnippet, isFirebaseConfigured } from '../js/firebase-config.js';
import { UpstoxClient, LiveFeed } from '../js/upstox-api.js';
import { DEFAULT_SETTINGS, TICKER_ITEMS } from '../js/constants.js';
import { shortExpiry, fmtINR, fmtSignedINR, round2, calendarDaysBetween } from '../js/utils.js';
import { analyzeOptionChain, classifyBuildup, generateSyntheticChain, getUpstoxSpot, normalizeUpstoxChain, parseOptionChainText, pcrZone } from '../js/option-chain.js';

let passed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log('  ok  ', name); }
  catch (e) { console.error('  FAIL', name, '\n      ', e.message); process.exitCode = 1; }
};
const near = (a, b, eps = 0.011) => assert.ok(Math.abs(a - b) <= eps, `${a} !~ ${b}`);

await test('delivery buy-leg charges', () => {
  const c = legCharges({ segment: 'delivery', exchange: 'NSE', side: 'BUY', price: 1000, qty: 10 });
  assert.equal(c.turnover, 10000);
  assert.equal(c.brokerage, 20);
  assert.equal(c.stt, 10);
  near(c.exchange, 0.3);
  assert.equal(c.stamp, 1.5);
  near(c.gst, 3.66);
  near(c.total, 35.47, 0.02);
});

await test('delivery brokerage capped at 2.5% for tiny orders', () => {
  const c = legCharges({ segment: 'delivery', side: 'BUY', price: 10, qty: 10 }); // Rs 100 -> 2.5% = 2.5
  assert.equal(c.brokerage, 2.5);
});

await test('delivery sell leg has STT but no stamp duty', () => {
  const c = legCharges({ segment: 'delivery', side: 'SELL', price: 1000, qty: 10 });
  assert.equal(c.stt, 10);
  assert.equal(c.stamp, 0);
});

await test('options sell-leg charges (STT 0.15% of premium)', () => {
  const c = legCharges({ segment: 'intraday', exchange: 'NSE', side: 'SELL', price: 100, qty: 65 });
  assert.equal(c.turnover, 6500);
  assert.equal(c.brokerage, 20);
  near(c.stt, 9.75);
  near(c.exchange, 2.28);
  assert.equal(c.stamp, 0);
  near(c.total, 36.05, 0.03);
});

await test('options buy leg: no STT, stamp duty applies', () => {
  const c = legCharges({ segment: 'intraday', exchange: 'BSE', side: 'BUY', price: 200, qty: 20 });
  assert.equal(c.stt, 0);
  near(c.stamp, 0.12);
  near(c.exchange, 1.3);
});

await test('long option P&L and net', () => {
  const t = { segment: 'intraday', side: 'BUY', entryPrice: 100, qty: 65, exchange: 'NSE', status: 'OPEN' };
  const p = tradePnl(t, 120);
  assert.equal(p.gross, 1300);
  near(p.net, 1300 - p.charges.total.total, 0.011);
  assert.ok(p.charges.exit.stt > 0 && p.charges.entry.stt === 0);
});

await test('short option P&L sign', () => {
  const t = { segment: 'intraday', side: 'SELL', entryPrice: 100, qty: 65, exchange: 'NSE', status: 'OPEN' };
  assert.equal(grossPnl(t, 80), 1300);
  assert.equal(grossPnl(t, 120), -1300);
  assert.equal(directionalPriceChange(t, 80), 20);
  assert.equal(directionalPriceChange(t, 120), -20);
  const p = tradePnl(t, 80);
  assert.ok(p.charges.entry.stt > 0 && p.charges.exit.stt === 0);
});

await test('intraday target and stop levels are entry-relative and side-aware', () => {
  assert.deepEqual(intradayReferenceLevels({ side: 'BUY', entryPrice: 100 }), { target: 132, sl: 78 });
  assert.deepEqual(intradayReferenceLevels({ side: 'SELL', entryPrice: 100 }), { target: 68, sl: 122 });
});

await test('closed trade ignores the live price', () => {
  const t = { segment: 'delivery', side: 'BUY', entryPrice: 100, qty: 10, status: 'CLOSED', exitPrice: 110 };
  assert.equal(tradePnl(t, 9999).gross, 100);
});

await test('delivery sell P&L and price change are direction-aware', () => {
  const t = { segment: 'delivery', side: 'SELL', entryPrice: 1074.90, qty: 20, exchange: 'NSE', status: 'OPEN' };
  assert.equal(directionalPriceChange(t, 1072.70), 2.20);
  assert.equal(grossPnl(t, 1072.70), 44);
});

await test('delivery rows highlight at directional thresholds', () => {
  const buy = { segment: 'delivery', side: 'BUY', entryPrice: 1000 };
  const sell = { segment: 'delivery', side: 'SELL', entryPrice: 1000 };
  assert.equal(deliveryPriceHighlight(buy, 950), 'negative');
  assert.equal(deliveryPriceHighlight(buy, 1100), 'positive');
  assert.equal(deliveryPriceHighlight(sell, 1050), 'negative');
  assert.equal(deliveryPriceHighlight(sell, 900), 'positive');
  assert.equal(deliveryPriceHighlight(buy, 999), null);
  assert.equal(deliveryPriceHighlight({ segment: 'intraday', side: 'BUY', entryPrice: 1000 }, 1100), null);
});

await test('margin requirement', () => {
  assert.equal(marginRequired({ segment: 'delivery', side: 'BUY', entryPrice: 50, qty: 10 }), 500);
  assert.equal(marginRequired({ segment: 'intraday', side: 'BUY', entryPrice: 100, qty: 65 }), 6500);
  assert.equal(marginRequired({ segment: 'intraday', side: 'SELL', entryPrice: 100, qty: 65, strike: 26000 }, 10), 169000);
});

await test('previewCharges round trip = entry + exit', () => {
  const p = previewCharges({ segment: 'intraday', exchange: 'NSE', side: 'BUY', price: 100, qty: 65 });
  near(p.roundTrip.total, p.entry.total + p.exit.total, 0.011);
});

await test('black-scholes sanity', () => {
  const call = blackScholes(26000, 26000, 7 / 365, 0.14, 'CE');
  const put = blackScholes(26000, 26000, 7 / 365, 0.14, 'PE');
  assert.ok(call > 100 && call < 400, `ATM call ${call}`);
  assert.ok(blackScholes(26000, 25000, 7 / 365, 0.14, 'CE') > call);
  assert.ok(Math.abs(call - put) < 200);
});

await test('simulator expiries & strikes', () => {
  const nifty = simExpiries('NIFTY', new Date('2026-11-25T05:00:00Z'));
  assert.equal(nifty[0], '2026-12-01'); // Tuesday
  assert.equal(nifty.length, 5);
  const sensex = simExpiries('SENSEX', new Date('2026-11-25T05:00:00Z'));
  assert.equal(sensex[0], '2026-11-26'); // Thursday
  const bn = simExpiries('BANKNIFTY', new Date('2026-11-25T05:00:00Z'));
  assert.equal(bn[0], '2026-11-24' >= '2026-11-25' ? '2026-11-24' : '2026-12-29'); // last Tuesday of Nov has passed
  const k = simStrikes('NIFTY', 26012);
  assert.equal(k.length, 51);
  assert.ok(k.includes(26000));
});

await test('simulator prices: index, equity, option, unknown key', () => {
  const sim = new Simulator();
  sim.tick();
  assert.ok(sim.ltp('NSE_INDEX|Nifty 50') > 20000);
  assert.ok(sim.ltp('SIM_EQ|RELIANCE') > 0);
  const exp = simExpiries('NIFTY')[0];
  const ce = sim.ltp(`SIM_OPT|NIFTY|${exp}|26000|CE`);
  const pe = sim.ltp(`SIM_OPT|NIFTY|${exp}|26000|PE`);
  assert.ok(ce >= 0.05 && pe >= 0.05);
  assert.equal(sim.ltp('NSE_FO|12345', 88), 88);
  sim.tick();
  assert.ok(sim.ltp('NSE_FO|12345', 88) > 0);
  const q = sim.quote('NSE_INDEX|India VIX');
  assert.ok(Number.isFinite(q.pct));
});

await test('firebase snippet parser', () => {
  const cfg = parseFirebaseSnippet(`const firebaseConfig = {
    apiKey: "AIzaXYZ", authDomain: "demo.firebaseapp.com", "projectId": 'demo',
    storageBucket: "demo.appspot.com", messagingSenderId: "123", appId: "1:123:web:abc" };`);
  assert.equal(cfg.apiKey, 'AIzaXYZ');
  assert.equal(cfg.projectId, 'demo');
  assert.equal(cfg.appId, '1:123:web:abc');
  assert.ok(isFirebaseConfigured(cfg));
  assert.ok(!isFirebaseConfigured({ apiKey: 'x' }));
});

await test('Firestore market document stores quotes and supports live data subscriptions', async () => {
  const docs = new Map();
  const subscribers = new Map();
  const fs = {
    doc: (_db, ...parts) => parts.join('/'),
    setDoc: async (path, value) => docs.set(path, value),
    onSnapshot: (path, callback) => {
      subscribers.set(path, callback);
      return () => subscribers.delete(path);
    },
  };
  const cloud = new CloudDB();
  cloud.fs = fs;
  cloud.db = {};
  cloud.ws = 'shared-workspace';
  cloud.ready = true;

  const market = {
    prices: { 'NSE_INDEX|Nifty 50': 26000 },
    quotes: { 'NSE_INDEX|Nifty 50': { ltp: 26000, change: 125, pct: 0.48 } },
    updatedAt: 123,
  };
  await cloud.saveMarket(market);
  assert.deepEqual(docs.get('workspaces/shared-workspace/market/main'), market);

  let receivedMarket;
  let receivedSettings;
  cloud.subscribeMarket((value) => { receivedMarket = value; });
  cloud.subscribeSettings((value) => { receivedSettings = value; });
  const snapshot = (path) => ({
    exists: () => docs.has(path),
    data: () => docs.get(path),
    metadata: { fromCache: false },
  });
  subscribers.get('workspaces/shared-workspace/market/main')(snapshot('workspaces/shared-workspace/market/main'));
  subscribers.get('workspaces/shared-workspace/settings/main')(snapshot('workspaces/shared-workspace/settings/main'));
  assert.deepEqual(receivedMarket, market);
  assert.equal(receivedSettings, null);
  cloud.teardown();
});

await test('Firestore replaceTrades removes records absent from the uploaded browser state', async () => {
  const documents = new Map([
    ['workspaces/shared-workspace/trades/old-trade', { id: 'old-trade' }],
  ]);
  const fs = {
    collection: (_db, ...parts) => parts.join('/'),
    doc: (_db, ...parts) => parts.join('/'),
    getDocsFromServer: async (collection) => ({
      docs: [...documents.entries()]
        .filter(([path]) => path.startsWith(collection + '/'))
        .map(([path, value]) => ({ id: path.split('/').at(-1), ref: path, data: () => value })),
    }),
    writeBatch: () => {
      const operations = [];
      return {
        set: (ref, value) => operations.push({ type: 'set', ref, value }),
        delete: (ref) => operations.push({ type: 'delete', ref }),
        commit: async () => operations.forEach((op) => {
          if (op.type === 'delete') documents.delete(op.ref);
          else documents.set(op.ref, op.value);
        }),
      };
    },
  };
  const cloud = new CloudDB();
  cloud.fs = fs;
  cloud.db = {};
  cloud.ws = 'shared-workspace';
  await cloud.replaceTrades([{ id: 'kept-trade', status: 'OPEN' }]);
  assert.equal(documents.has('workspaces/shared-workspace/trades/old-trade'), false);
  assert.deepEqual(documents.get('workspaces/shared-workspace/trades/kept-trade'), { id: 'kept-trade', status: 'OPEN' });
});

await test('upload sends local app data and download replaces it with Firebase state', async () => {
  const previousStorage = globalThis.localStorage;
  const data = new Map();
  globalThis.localStorage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => data.delete(key),
  };
  try {
    const { cloud, store, uploadAllToFirebase, downloadAllFromFirebase } =
      await import('../js/store.js?directed-transfer-test');
    const firebase = { apiKey: 'key', projectId: 'project', appId: 'app' };
    store.settings.firebase = firebase;
    store.settings.prefs.workspaceId = 'shared-workspace';
    const localSettings = structuredClone(store.settings);
    localSettings.capital.intraday = 760000;
    localSettings.updatedAt = 120;
    localSettings.upstox = {
      accessToken: 'local-access-token',
      apiKey: 'local-api-key',
      apiSecret: 'local-api-secret',
      clientId: 'local-client',
      redirectUri: 'https://localhost/callback',
      authCode: 'local-auth-code',
    };
    localSettings.prefs.syncSecrets = true;
    const localTrades = [{ id: 'local-trade', segment: 'delivery', status: 'OPEN' }];
    const localMarket = {
      prices: { 'NSE_INDEX|Nifty 50': 26100 },
      quotes: { 'NSE_INDEX|Nifty 50': { ltp: 26100, change: 100, pct: 0.38 } },
      updatedAt: 121,
    };
    data.set('ptp.settings.v1', JSON.stringify(localSettings));
    data.set('ptp.trades.v1', JSON.stringify(localTrades));
    data.set('ptp.prices.v1', JSON.stringify(localMarket.prices));
    data.set('ptp.quotes.v1', JSON.stringify(localMarket.quotes));
    data.set('ptp.market.updated.v1', JSON.stringify(localMarket.updatedAt));
    data.set('tp.lastTab.v1', 'delivery');

    const uploaded = {};
    cloud.init = async () => { cloud.ready = true; return { ok: true }; };
    cloud.saveSettings = async (value) => { uploaded.settings = value; };
    cloud.replaceTrades = async (value) => { uploaded.trades = value; };
    cloud.saveMarket = async (value) => { uploaded.market = value; };
    cloud.saveUiState = async (value) => { uploaded.ui = value; };
    cloud.loadSettings = async () => uploaded.settings;
    cloud.subscribeSettings = (cb) => (cb(uploaded.settings, { fromCache: false }), () => {});
    cloud.subscribeTrades = (cb) => (cb(uploaded.trades, { fromCache: false }), () => {});
    cloud.subscribeMarket = (cb) => (cb(uploaded.market, { fromCache: false }), () => {});

    assert.deepEqual(await uploadAllToFirebase(), { ok: true });
    assert.equal(uploaded.settings.capital.intraday, 760000);
    assert.equal(uploaded.settings.firebase.apiKey, localSettings.firebase.apiKey);
    assert.equal(uploaded.settings.firebase.projectId, localSettings.firebase.projectId);
    assert.equal(uploaded.settings.firebase.appId, localSettings.firebase.appId);
    assert.deepEqual(uploaded.settings.upstox, localSettings.upstox);
    assert.equal(uploaded.settings.prefs.syncSecrets, undefined);
    assert.equal(uploaded.settings.prefs.workspaceId, undefined);
    assert.deepEqual(uploaded.trades, localTrades);
    assert.deepEqual(uploaded.market, localMarket);
    assert.deepEqual(uploaded.ui, { lastTab: 'delivery' });

    const remoteSettings = {
      ...uploaded.settings,
      capital: { ...uploaded.settings.capital, delivery: 2400000 },
      upstox: { accessToken: 'remote-access-token' },
      prefs: { ...uploaded.settings.prefs, syncSecrets: true },
      updatedAt: 200,
    };
    const remoteTrades = [{ id: 'remote-trade', segment: 'intraday', status: 'CLOSED' }];
    const remoteMarket = {
      prices: { 'NSE_INDEX|Nifty 50': 26300 },
      quotes: { 'NSE_INDEX|Nifty 50': { ltp: 26300, change: 300, pct: 1.15 } },
      updatedAt: 201,
    };
    cloud.loadSettingsFromServer = async () => remoteSettings;
    cloud.loadTradesFromServer = async () => remoteTrades;
    cloud.loadMarketFromServer = async () => remoteMarket;
    cloud.loadUiStateFromServer = async () => ({ lastTab: 'analytics' });
    cloud.loadSettings = async () => remoteSettings;
    cloud.subscribeSettings = (cb) => (cb(remoteSettings, { fromCache: false }), () => {});
    cloud.subscribeTrades = (cb) => (cb(remoteTrades, { fromCache: false }), () => {});
    cloud.subscribeMarket = (cb) => (cb(remoteMarket, { fromCache: false }), () => {});

    assert.deepEqual(await downloadAllFromFirebase(), { ok: true });
    assert.equal(store.settings.capital.delivery, 2400000);
    assert.equal(store.settings.firebase.apiKey, firebase.apiKey);
    assert.equal(store.settings.firebase.projectId, firebase.projectId);
    assert.equal(store.settings.firebase.appId, firebase.appId);
    assert.equal(store.settings.prefs.workspaceId, 'shared-workspace');
    assert.deepEqual(store.settings.upstox, localSettings.upstox);
    assert.equal(store.settings.prefs.syncSecrets, undefined);
    assert.deepEqual(store.trades, remoteTrades);
    assert.equal(store.prices.get('NSE_INDEX|Nifty 50'), 26300);
    assert.equal(store.quotes.get('NSE_INDEX|Nifty 50').pct, 1.15);
    assert.equal(data.get('ptp.lastTab.v1'), 'analytics');
    assert.deepEqual(JSON.parse(data.get('ptp.trades.v1')), remoteTrades);
  } finally {
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});

await test('Firestore refuses connections without an explicit shared workspace ID', async () => {
  const cloud = new CloudDB();
  const result = await cloud.init({ apiKey: 'key', projectId: 'project', appId: 'app' }, '');
  assert.deepEqual(result, { ok: false, error: 'Enter the same Workspace ID in Settings on every device' });
});

await test('new and closed trades sync immediately and queued trades survive reconnect', async () => {
  const previousStorage = globalThis.localStorage;
  const data = new Map();
  globalThis.localStorage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => data.delete(key),
  };
  try {
    const { cloud, store, upsertTrade, connectCloud } =
      await import('../js/store.js?automatic-trade-sync-test');
    store.settings.firebase = { apiKey: 'key', projectId: 'project', appId: 'app' };
    store.settings.prefs.workspaceId = 'shared-workspace';
    cloud.ws = 'shared-workspace';
    cloud.ready = true;
    const uploaded = [];
    cloud.saveTrade = async (trade) => uploaded.push(structuredClone(trade));
    cloud.saveSettings = async () => {};

    const openTrade = { id: 'local-trade', segment: 'intraday', status: 'OPEN', entryPrice: 70 };
    await upsertTrade(openTrade);
    const closedTrade = { ...openTrade, status: 'CLOSED', exitPrice: 75 };
    await upsertTrade(closedTrade);
    assert.deepEqual(uploaded, [openTrade, closedTrade]);

    cloud.ready = false;
    const offlineTrade = { ...closedTrade, exitPrice: 76 };
    await upsertTrade(offlineTrade);
    assert.equal(JSON.parse(data.get('ptp.pending-trades.v1'))['local-trade'].type, 'upsert');

    let receiveTrades;
    cloud.init = async (_config, workspaceId) => {
      cloud.ws = workspaceId;
      cloud.ready = true;
      return { ok: true };
    };
    cloud.loadSettings = async () => ({ updatedAt: store.settings.updatedAt });
    cloud.subscribeSettings = () => {};
    cloud.subscribeTrades = (callback) => { receiveTrades = callback; };
    cloud.subscribeMarket = () => {};
    assert.deepEqual(await connectCloud(), { ok: true });
    await receiveTrades([{ id: 'remote-trade', segment: 'delivery', status: 'OPEN' }], { fromCache: false });

    assert.deepEqual(uploaded[uploaded.length - 1], offlineTrade);
    assert.deepEqual(store.trades.map((trade) => trade.id).sort(), ['local-trade', 'remote-trade']);
    assert.deepEqual(JSON.parse(data.get('ptp.pending-trades.v1')), {});
    cloud.teardown();
  } finally {
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});

await test('cloud settings migration keeps legacy Upstox credentials local', async () => {
  const previousStorage = globalThis.localStorage;
  const data = new Map();
  globalThis.localStorage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
  };
  try {
    const { cloud, store, connectCloud } = await import('../js/store.js?legacy-secret-migration-test');
    const localUpstox = { accessToken: 'local-token', apiSecret: 'local-secret' };
    store.settings.firebase = { apiKey: 'key', projectId: 'project', appId: 'app' };
    store.settings.upstox = localUpstox;
    store.settings.prefs.workspaceId = 'shared-workspace';
    store.settings.updatedAt = 100;
    const remoteSettings = {
      updatedAt: 200,
      upstox: { accessToken: 'remote-token', apiSecret: 'remote-secret' },
      prefs: { workspaceId: 'shared-workspace', syncSecrets: true },
    };
    let savedSettings;
    cloud.init = async () => { cloud.ready = true; return { ok: true }; };
    cloud.loadSettings = async () => remoteSettings;
    cloud.saveSettings = async (value) => { savedSettings = value; };
    cloud.subscribeSettings = () => {};
    cloud.subscribeTrades = () => {};
    cloud.subscribeMarket = () => {};

    assert.deepEqual(await connectCloud(), { ok: true });
    assert.deepEqual(store.settings.upstox, localUpstox);
    assert.equal(savedSettings, undefined);
    cloud.teardown();
  } finally {
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});

await test('option-chain CSV parsing and support resistance analysis', () => {
  const text = 'Strike,Call OI,Put OI,CE OI Change,PE OI Change,CE LTP,PE LTP,CE IV,PE IV\n25800,100000,700000,-10000,50000,250,60,14,15\n25900,180000,900000,-20000,70000,190,90,14,15\n26000,950000,850000,60000,-30000,120,120,14,15\n26100,1300000,300000,80000,-25000,90,180,15,16';
  const rows = parseOptionChainText(text, 26000);
  assert.equal(rows.length, 4);
  const analysis = analyzeOptionChain(rows, 26000, { vwap: 25980, ema: 25970, breakout: 'bullish' });
  assert.equal(analysis.support, 25900);
  assert.equal(analysis.resistance, 26100);
  assert.equal(analysis.bias, 'Bullish');
  assert.equal(analysis.type, 'CE');
  assert.equal(analysis.pcr > 1, true);
});

await test('option-chain parses JSON and identifies max pain', () => {
  const rows = parseOptionChainText(JSON.stringify([
    { strike: 25900, callOI: 100, putOI: 1000, callIV: 14, putIV: 16 },
    { strike: 26000, callOI: 500, putOI: 500, callIV: 14, putIV: 16 },
    { strike: 26100, callOI: 1000, putOI: 100, callIV: 14, putIV: 16 },
  ]), 26000);
  const analysis = analyzeOptionChain(rows, 26000);
  assert.equal(rows.length, 3);
  assert.equal(analysis.maxPain, 26000);
});

await test('option-chain buildup classification and PCR zones', () => {
  assert.equal(classifyBuildup(5000, 7000).key, 'long-buildup');
  assert.equal(classifyBuildup(-5000, 7000).key, 'short-buildup');
  assert.equal(classifyBuildup(5000, -7000).key, 'short-covering');
  assert.equal(classifyBuildup(-5000, -7000).key, 'long-unwinding');
  assert.equal(classifyBuildup(0, 0).key, 'neutral');
  assert.equal(pcrZone(0.6).tone, 'low');
  assert.equal(pcrZone(1.0).tone, 'balanced');
  assert.equal(pcrZone(1.2).tone, 'mild');
  assert.equal(pcrZone(1.4).tone, 'high');
});

await test('option-chain R1/R2/S1/S2 strike levels', () => {
  const rows = parseOptionChainText(JSON.stringify([
    { strike: 25700, callOI: 1000, putOI: 100000 },
    { strike: 25800, callOI: 1000, putOI: 500000 },
    { strike: 25900, callOI: 1000, putOI: 900000 },
    { strike: 26000, callOI: 1000, putOI: 1000 },
    { strike: 26100, callOI: 900000, putOI: 1000 },
    { strike: 26200, callOI: 500000, putOI: 1000 },
    { strike: 26300, callOI: 100000, putOI: 1000 },
  ]), 26000);
  const analysis = analyzeOptionChain(rows, 26000);
  assert.equal(analysis.support, 25900);
  assert.equal(analysis.support2, 25800);
  assert.equal(analysis.resistance, 26100);
  assert.equal(analysis.resistance2, 26200);
});

await test('option-chain synthetic data supports all indices and index-specific strikes', () => {
  const nifty = generateSyntheticChain(26012, '2026-12-01', 'NIFTY');
  const bank = generateSyntheticChain(59050, '2026-12-01', 'BANKNIFTY');
  const sensex = generateSyntheticChain(85025, '2026-12-01', 'SENSEX');
  assert.ok(nifty.some((row) => row.strike === 26000));
  assert.ok(bank.some((row) => row.strike === 59000));
  assert.ok(sensex.some((row) => row.strike === 85000));
  assert.ok(nifty.every((row) => (row.strike - 26000) % 50 === 0));
  assert.ok(bank.every((row) => (row.strike - 59000) % 100 === 0));
  assert.ok(sensex.every((row) => (row.strike - 85000) % 100 === 0));
});

await test('option-chain normalizes realistic nested Upstox response', () => {
  const payload = {
    status: 'success',
    data: {
      underlying_spot_price: 26012.35,
      option_chain: [{
        strike_price: 26000,
        call_options: {
          market_data: { oi: 125000, oi_day_change: 7500, ltp: 132.5, iv: 13.8 },
          option_greeks: { iv: 14.1 },
        },
        put_options: {
          market_data: { oi: 180000, oi_day_change: 9000, ltp: 118.2, iv: 14.5 },
          option_greeks: { iv: 14.7 },
        },
      }],
    },
  };
  const rows = normalizeUpstoxChain(payload, 26012);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].strike, 26000);
  assert.equal(rows[0].callOI, 125000);
  assert.equal(rows[0].callOIChange, 7500);
  assert.equal(rows[0].callIV, 14.1);
  assert.equal(getUpstoxSpot(payload), 26012.35);
});

await test('utils formatting', () => {
  assert.equal(shortExpiry('2026-12-01'), '01DEC26');
  assert.equal(fmtINR(-1234567.5), '-12,34,567.50');
  assert.equal(fmtSignedINR(250), '+250.00');
  assert.equal(round2(1.005 + 1e-9), 1.01);
});

await test('calendar holding days count calendar dates and handle invalid dates', () => {
  assert.equal(calendarDaysBetween('2026-11-25T10:00:00', '2026-11-25T23:00:00'), 0);
  assert.equal(calendarDaysBetween('2026-11-25T15:00:00', '2026-11-27T09:00:00'), 2);
  assert.equal(calendarDaysBetween('2026-11-27', '2026-11-25'), 0);
  assert.equal(calendarDaysBetween('invalid', '2026-11-25'), null);
});

await test('last received prices persist when live mode is turned off and across reloads', async () => {
  const previousStorage = globalThis.localStorage;
  const data = new Map();
  globalThis.localStorage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
  };
  try {
    const first = await import('../js/store.js?price-cache-first');
    first.store.settings.prefs.simMode = false;
    first.setPrices(new Map([['NSE_EQ|RELIANCE', 1234.5], ['NSE_FO|123', 87.25]]));
    first.setQuotes(new Map([['NSE_INDEX|Nifty 50', { ltp: 26000, change: 125, pct: 0.48 }]]));
    first.store.settings.prefs.simMode = true;
    assert.equal(first.store.prices.get('NSE_EQ|RELIANCE'), 1234.5);
    assert.ok(first.store.marketUpdatedAt > 0);
    const reloaded = await import('../js/store.js?price-cache-reloaded');
    assert.equal(reloaded.store.prices.get('NSE_EQ|RELIANCE'), 1234.5);
    assert.equal(reloaded.store.prices.get('NSE_FO|123'), 87.25);
    assert.deepEqual(reloaded.store.quotes.get('NSE_INDEX|Nifty 50'), { ltp: 26000, change: 125, pct: 0.48 });
    assert.equal(reloaded.store.marketUpdatedAt, first.store.marketUpdatedAt);
    reloaded.setPrices(new Map([['NSE_EQ|RELIANCE', Number.NaN], ['NSE_FO|123', -1]]));
    reloaded.setQuotes(new Map([['NSE_INDEX|Nifty 50', { ltp: Number.NaN, change: 125, pct: 0.48 }]]));
    assert.equal(reloaded.store.prices.get('NSE_EQ|RELIANCE'), 1234.5);
    assert.equal(reloaded.store.prices.get('NSE_FO|123'), 87.25);
    assert.deepEqual(reloaded.store.quotes.get('NSE_INDEX|Nifty 50'), { ltp: 26000, change: 125, pct: 0.48 });
  } finally {
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});

await test('UpstoxClient (sim mode) lookups', async () => {
  const settings = structuredClone(DEFAULT_SETTINGS); // simMode defaults to true
  const sim = new Simulator();
  const client = new UpstoxClient(() => settings, sim);
  assert.ok(client.isSim);
  for (const name of ['NIFTY', 'BANKNIFTY', 'SENSEX']) {
    const ex = await client.expiries(name);
    assert.ok(ex.length >= 4, `${name} should expose expiry dates`);
    assert.deepEqual(ex, [...ex].sort(), `${name} expiries should be sorted`);
  }
  const niftyExpiry = await client.expiries('NIFTY');
  const opt = await client.findOption('NIFTY', niftyExpiry[0], 26000, 'CE');
  assert.equal(opt.key, `SIM_OPT|NIFTY|${niftyExpiry[0]}|26000|CE`);
  assert.deepEqual(await client.resolveEquity('tcs'), { key: 'SIM_EQ|TCS', symbol: 'TCS' });
  assert.deepEqual(await client.resolveEquity('NSE_EQ|INE002A01018'), { key: 'NSE_EQ|INE002A01018', symbol: 'INE002A01018' });
  assert.ok((await client.searchEquity('rel')).some((m) => m.symbol === 'RELIANCE'));
  const bankExpiry = await client.expiries('BANKNIFTY');
  assert.ok((await client.strikes('BANKNIFTY', bankExpiry[0], 59000)).includes(59000));
});

await test('LiveFeed does not update dummy prices when live is off', async () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  const sim = new Simulator();
  const client = new UpstoxClient(() => settings, sim);
  const got = { prices: null, quotes: null, status: null };
  const feed = new LiveFeed(client, {
    getKeys: () => new Map([['SIM_EQ|INFY', 1500], ['NSE_FO|999', 42.5]]),
    onPrices: (m) => (got.prices = m),
    onQuotes: (m) => (got.quotes = m),
    onStatus: (s) => (got.status = s),
  });
  await feed.poll();
  assert.equal(got.prices, null);
  assert.equal(got.quotes, null);
  assert.equal(got.status.mode, 'off');
});

await test('LiveFeed only publishes live prices when live is on', async () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.prefs.simMode = false;
  const sim = new Simulator();
  const client = new UpstoxClient(() => settings, sim);
  const tickerKey = TICKER_ITEMS[0].key;
  const equityKey = 'NSE_EQ|INE002A01018';
  client.quotes = async () => new Map([[tickerKey, { ltp: 26000, change: 0, pct: 0 }]]);
  client.ltp = async (keys) => {
    assert.deepEqual(keys, [equityKey]);
    return new Map([[equityKey, 1234]]);
  };
  const got = { prices: null, quotes: null, status: null };
  const feed = new LiveFeed(client, {
    getKeys: () => new Map([['SIM_EQ|INFY', 1500], [equityKey, 1200]]),
    onPrices: (m) => (got.prices = m),
    onQuotes: (m) => (got.quotes = m),
    onStatus: (s) => (got.status = s),
  });
  await feed.poll();
  assert.equal(got.prices.get(tickerKey), 26000);
  assert.equal(got.prices.get(equityKey), 1234);
  assert.equal(got.prices.has('SIM_EQ|INFY'), false);
  assert.equal(got.quotes.get(tickerKey).ltp, 26000);
  assert.equal(got.status.mode, 'live');
});

await test('LiveFeed stops price updates after 401 when auto-fallback is enabled', async () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.prefs.simMode = false;
  settings.upstox.accessToken = 'expired';
  const sim = new Simulator();
  const client = new UpstoxClient(() => settings, sim);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ status: 401, ok: false, json: async () => ({}) });
  const notices = [];
  const got = { prices: null, quotes: null, status: null };
  const feed = new LiveFeed(client, {
    getKeys: () => new Map(),
    onPrices: (m) => (got.prices = m),
    onQuotes: (m) => (got.quotes = m),
    onStatus: (s) => (got.status = s),
    onNotice: (t, m) => notices.push(m),
  });
  try {
    await feed.poll();
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(client.fallback, true);
  assert.ok(client.isSim);
  assert.ok(notices[0].includes('expired'));
  assert.equal(got.prices, null);
  assert.equal(got.quotes, null);
  assert.equal(got.status.mode, 'fallback');
});

await test('Upstox LTP response mapping', async () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.prefs.simMode = false;
  settings.upstox.accessToken = 'tok';
  const client = new UpstoxClient(() => settings, new Simulator());
  const realFetch = globalThis.fetch;
  let seen;
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), auth: init.headers.Authorization };
    return { status: 200, ok: true, json: async () => ({ data: { 'NSE_EQ:RELIANCE': { last_price: 1234.5, instrument_token: 'NSE_EQ|INE002A01018' } } }) };
  };
  try {
    const m = await client.ltp(['NSE_EQ|INE002A01018']);
    assert.equal(m.get('NSE_EQ|INE002A01018'), 1234.5);
    assert.equal(seen.auth, 'Bearer tok');
    assert.ok(seen.url.startsWith('https://api.upstox.com/v2/market-quote/ltp?instrument_key='));
    settings.prefs.proxyUrl = 'https://x.vercel.app/api/upstox/';
    await client.ltp(['NSE_EQ|INE002A01018']);
    assert.ok(seen.url.startsWith('https://x.vercel.app/api/upstox?url=https%3A%2F%2Fapi.upstox.com'));
  } finally {
    globalThis.fetch = realFetch;
  }
});

console.log(`\n${passed} tests passed${process.exitCode ? ' (with failures)' : ''}`);
