// Central state: settings, trades and market data, cached locally and mirrored to Firestore.

import { DEFAULT_SETTINGS } from './constants.js';
import { CloudDB, isFirebaseConfigured } from './firebase-config.js';
import { deepMerge, setPath, debounce } from './utils.js';

const LS_SETTINGS = 'ptp.settings.v1';
const LS_TRADES = 'ptp.trades.v1';
const LS_PRICES = 'ptp.prices.v1';
const LS_QUOTES = 'ptp.quotes.v1';
const LS_MARKET_UPDATED = 'ptp.market.updated.v1';
const LS_LAST_TAB = 'ptp.lastTab.v1';
const LS_LEGACY_LAST_TAB = 'tp.lastTab.v1';
const LS_PENDING_TRADES = 'ptp.pending-trades.v1';
const MAIN_TABS = ['intraday', 'delivery', 'analytics'];

/* ---------- tiny event bus ---------- */
const listeners = {};
export const on = (evt, fn) => ((listeners[evt] ||= []).push(fn), fn);
export const emit = (evt, detail) => (listeners[evt] || []).forEach((fn) => fn(detail));

const readLS = (key, fallback) => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch { return fallback; }
};
const writeLS = (key, val) => {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* quota / private mode */ }
};
const readRawLS = (key, fallback) => {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
};
const savedPrices = readLS(LS_PRICES, {});
const cachedPrices = savedPrices && typeof savedPrices === 'object' && !Array.isArray(savedPrices)
  ? Object.entries(savedPrices).filter(([, price]) => Number.isFinite(price) && price >= 0)
  : [];
const savedQuotes = readLS(LS_QUOTES, {});
const cachedQuotes = savedQuotes && typeof savedQuotes === 'object' && !Array.isArray(savedQuotes)
  ? Object.entries(savedQuotes).filter(([, quote]) =>
    quote && Number.isFinite(quote.ltp) && quote.ltp >= 0 &&
    Number.isFinite(quote.change) && Number.isFinite(quote.pct))
  : [];

export const cloud = new CloudDB();

export const store = {
  settings: deepMerge(DEFAULT_SETTINGS, readLS(LS_SETTINGS, {})),
  trades: readLS(LS_TRADES, []),
  prices: new Map(cachedPrices),
  quotes: new Map(cachedQuotes),
  marketUpdatedAt: Number(readLS(LS_MARKET_UPDATED, 0)) || 0,
  cloud: { status: 'off', text: 'Local only' },
};

const savedPendingTrades = readLS(LS_PENDING_TRADES, {});
const pendingTradeWrites = new Map(
  savedPendingTrades && typeof savedPendingTrades === 'object' && !Array.isArray(savedPendingTrades)
    ? Object.entries(savedPendingTrades).filter(([id, operation]) =>
      operation && (
        operation.type === 'delete' ||
        (operation.type === 'upsert' && operation.trade?.id === id)
      ))
    : [],
);

// Persist first-run defaults so settings remain stable across reloads.
try {
  if (!localStorage.getItem(LS_SETTINGS)) writeLS(LS_SETTINGS, store.settings);
} catch { /* storage unavailable */ }
if (store.settings.prefs.syncSecrets !== undefined) {
  delete store.settings.prefs.syncSecrets;
  writeLS(LS_SETTINGS, store.settings);
}

/* ---------- settings ---------- */
const syncSettingsToCloud = debounce(async () => {
  if (!cloud.ready) return;
  try { await cloud.saveSettings(settingsCloudPayload()); }
  catch (e) { console.warn('Settings sync failed', e); }
}, 800);

export function setSetting(path, value) {
  setPath(store.settings, path, value);
  store.settings.updatedAt = Date.now();
  writeLS(LS_SETTINGS, store.settings);
  syncSettingsToCloud();
  emit('settings:saved', { path, value });
}

/* ---------- trades ---------- */
const saveTradesLocal = () => writeLS(LS_TRADES, store.trades);

function persistPendingTradeWrites() {
  writeLS(LS_PENDING_TRADES, Object.fromEntries(pendingTradeWrites));
}

function queueTradeWrite(id, operation) {
  pendingTradeWrites.set(id, {
    ...operation,
    workspaceId: store.settings.prefs.workspaceId,
  });
  persistPendingTradeWrites();
}

let flushingTradeWrites = false;
async function flushPendingTradeWrites() {
  if (!cloud.ready || flushingTradeWrites) return;
  flushingTradeWrites = true;
  let failed = false;
  try {
    for (const [id, savedOperation] of Array.from(pendingTradeWrites)) {
      let operation = savedOperation;
      if (!operation.workspaceId) {
        operation = { ...operation, workspaceId: cloud.ws };
        pendingTradeWrites.set(id, operation);
        persistPendingTradeWrites();
      }
      if (operation.workspaceId !== cloud.ws) continue;

      if (operation.type === 'upsert') await cloud.saveTrade(operation.trade);
      else await cloud.deleteTrade(id);

      if (pendingTradeWrites.get(id) === operation) {
        pendingTradeWrites.delete(id);
        persistPendingTradeWrites();
      }
    }
  } catch (e) {
    failed = true;
    setCloudStatus('error', 'Trade sync failed: ' + e.message);
  } finally {
    flushingTradeWrites = false;
    if (!failed && cloud.ready && Array.from(pendingTradeWrites.values()).some((operation) =>
      !operation.workspaceId || operation.workspaceId === cloud.ws)) {
      setTimeout(() => flushPendingTradeWrites(), 0);
    }
  }
}

let lastMarketWrite = 0;
let marketWriteTimer = null;
const MARKET_SYNC_INTERVAL = 15_000;

function queueMarketSync() {
  if (!cloud.ready || marketWriteTimer) return;
  const delay = Math.max(0, MARKET_SYNC_INTERVAL - (Date.now() - lastMarketWrite));
  marketWriteTimer = setTimeout(async () => {
    marketWriteTimer = null;
    if (!cloud.ready) return;
    try {
      await cloud.saveMarket({
        prices: Object.fromEntries(store.prices),
        quotes: Object.fromEntries(store.quotes),
        updatedAt: store.marketUpdatedAt,
      });
      lastMarketWrite = Date.now();
    } catch (e) {
      setCloudStatus('error', 'Market data sync failed: ' + e.message);
    }
  }, delay);
}

function persistMarketLocally() {
  writeLS(LS_PRICES, Object.fromEntries(store.prices));
  writeLS(LS_QUOTES, Object.fromEntries(store.quotes));
  writeLS(LS_MARKET_UPDATED, store.marketUpdatedAt);
}

function markMarketChanged() {
  store.marketUpdatedAt = Date.now();
  persistMarketLocally();
  queueMarketSync();
}

export function setPrices(prices) {
  let changed = false;
  for (const [key, price] of prices) {
    if (typeof key !== 'string' || !Number.isFinite(price) || price < 0) continue;
    store.prices.set(key, price);
    changed = true;
  }
  if (changed) markMarketChanged();
}

export function setQuotes(quotes) {
  let changed = false;
  for (const [key, quote] of quotes) {
    if (
      typeof key !== 'string' ||
      !quote ||
      !Number.isFinite(quote.ltp) || quote.ltp < 0 ||
      !Number.isFinite(quote.change) ||
      !Number.isFinite(quote.pct)
    ) continue;
    const saved = { ltp: quote.ltp, change: quote.change, pct: quote.pct };
    store.quotes.set(key, saved);
    store.prices.set(key, saved.ltp);
    changed = true;
  }
  if (!changed) return;
  markMarketChanged();
}

export async function upsertTrade(trade) {
  const i = store.trades.findIndex((t) => t.id === trade.id);
  if (i >= 0) store.trades[i] = trade; else store.trades.push(trade);
  saveTradesLocal();
  queueTradeWrite(trade.id, { type: 'upsert', trade: structuredClone(trade) });
  emit('trades');
  await flushPendingTradeWrites();
}

export async function removeTrade(id) {
  store.trades = store.trades.filter((t) => t.id !== id);
  saveTradesLocal();
  queueTradeWrite(id, { type: 'delete' });
  emit('trades');
  await flushPendingTradeWrites();
}

function settingsCloudPayload() {
  const { firebase, ...rest } = store.settings;
  const payload = structuredClone(rest);
  delete payload.upstox;
  delete payload.prefs.syncSecrets;
  delete payload.prefs.workspaceId;
  return payload;
}

function mergeCloudSettings(remote) {
  const settings = deepMerge(store.settings, { ...remote, firebase: store.settings.firebase });
  settings.upstox = structuredClone(store.settings.upstox);
  settings.prefs.workspaceId = store.settings.prefs.workspaceId;
  delete settings.prefs.syncSecrets;
  return settings;
}

function readLastTab() {
  const current = readRawLS(LS_LAST_TAB, null);
  const legacy = readRawLS(LS_LEGACY_LAST_TAB, 'intraday');
  return MAIN_TABS.includes(current) ? current : MAIN_TABS.includes(legacy) ? legacy : 'intraday';
}

function hasLegacyCloudSettings(settings) {
  return settings && (
    Object.prototype.hasOwnProperty.call(settings, 'upstox') ||
    settings.prefs?.syncSecrets !== undefined ||
    settings.prefs?.workspaceId !== undefined
  );
}

async function initializeTransferConnection() {
  const { firebase, prefs } = store.settings;
  setCloudStatus('connecting', 'Connecting to Firebase…');
  const result = await cloud.init(firebase, prefs.workspaceId);
  if (!result.ok) {
    setCloudStatus('error', result.error);
    throw new Error(result.error);
  }
}

function marketData(remote) {
  const prices = remote?.prices && typeof remote.prices === 'object' && !Array.isArray(remote.prices)
    ? Object.entries(remote.prices).filter(([, price]) => Number.isFinite(price) && price >= 0)
    : [];
  const quotes = remote?.quotes && typeof remote.quotes === 'object' && !Array.isArray(remote.quotes)
    ? Object.entries(remote.quotes).filter(([, quote]) =>
      quote && Number.isFinite(quote.ltp) && quote.ltp >= 0 &&
      Number.isFinite(quote.change) && Number.isFinite(quote.pct))
    : [];
  return {
    prices: new Map(prices),
    quotes: new Map(quotes),
    updatedAt: Number(remote?.updatedAt) || 0,
  };
}

function rawLocalStorageValue(key) {
  try { return localStorage.getItem(key); }
  catch (e) { throw new Error('Could not read this browser’s local data: ' + e.message); }
}

function readLocalJson(key, fallback) {
  const raw = rawLocalStorageValue(key);
  if (raw === null) return fallback;
  try { return JSON.parse(raw); }
  catch { throw new Error(`Local data for ${key} is not valid JSON.`); }
}

function refreshStoreFromLocalStorage() {
  const localSettings = readLocalJson(LS_SETTINGS, store.settings);
  if (!localSettings || typeof localSettings !== 'object' || Array.isArray(localSettings)) {
    throw new Error('Local settings data is not an object.');
  }
  const settings = deepMerge(DEFAULT_SETTINGS, localSettings);
  delete settings.prefs.syncSecrets;
  if (!Object.prototype.hasOwnProperty.call(localSettings, 'firebase')) {
    settings.firebase = store.settings.firebase;
  }
  if (!localSettings.prefs?.workspaceId) {
    settings.prefs.workspaceId = store.settings.prefs.workspaceId;
  }
  const trades = readLocalJson(LS_TRADES, store.trades);
  if (!Array.isArray(trades)) throw new Error('Local trades data is not a list.');
  const market = marketData({
    prices: readLocalJson(LS_PRICES, Object.fromEntries(store.prices)),
    quotes: readLocalJson(LS_QUOTES, Object.fromEntries(store.quotes)),
    updatedAt: readLocalJson(LS_MARKET_UPDATED, store.marketUpdatedAt),
  });
  const lastTab = readLastTab();

  store.settings = settings;
  store.trades = trades;
  store.prices = market.prices;
  store.quotes = market.quotes;
  store.marketUpdatedAt = market.updatedAt;
  emit('settings:loaded');
  emit('trades');
  emit('market:loaded');
  if (MAIN_TABS.includes(lastTab)) emit('ui:loaded', lastTab);
}

function writeDownloadedState(entries) {
  const previous = entries.map(([key]) => [key, rawLocalStorageValue(key)]);
  try {
    entries.forEach(([key, value]) => localStorage.setItem(key, value));
  } catch (e) {
    previous.forEach(([key, value]) => {
      try {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      } catch { /* Preserve the original storage error. */ }
    });
    throw new Error('Could not save Firebase data in this browser: ' + e.message);
  }
}

export async function uploadAllToFirebase(snapshot) {
  try {
    refreshStoreFromLocalStorage();
    await initializeTransferConnection();
    clearTimeout(marketWriteTimer);
    marketWriteTimer = null;
    await cloud.saveSettings(settingsCloudPayload());
    await cloud.replaceTrades(store.trades);
    await cloud.saveMarket({
      prices: Object.fromEntries(store.prices),
      quotes: Object.fromEntries(store.quotes),
      updatedAt: store.marketUpdatedAt,
    });
    await cloud.saveUiState({ lastTab: readLastTab() });
    if (snapshot) await cloud.saveSnapshot(snapshot.dateKey, snapshot.data);
    lastMarketWrite = Date.now();
    const connection = await connectCloud();
    if (!connection.ok) throw new Error(connection.error);
    setCloudStatus('on', 'All local data uploaded to Firebase');
    return { ok: true };
  } catch (e) {
    setCloudStatus('error', 'Upload failed: ' + e.message);
    return { ok: false, error: e.message };
  }
}

export async function downloadAllFromFirebase() {
  try {
    await initializeTransferConnection();
    const [remoteSettings, remoteTrades, remoteMarket, remoteUiState] = await Promise.all([
      cloud.loadSettingsFromServer(),
      cloud.loadTradesFromServer(),
      cloud.loadMarketFromServer(),
      cloud.loadUiStateFromServer(),
    ]);

    const settings = deepMerge(DEFAULT_SETTINGS, remoteSettings || {});
    settings.firebase = store.settings.firebase;
    settings.upstox = structuredClone(store.settings.upstox);
    settings.prefs.workspaceId = store.settings.prefs.workspaceId;
    delete settings.prefs.syncSecrets;
    if (!Array.isArray(remoteTrades)) throw new Error('Firebase returned an invalid trades list.');
    const market = marketData(remoteMarket);
    const lastTab = MAIN_TABS.includes(remoteUiState?.lastTab) ? remoteUiState.lastTab : 'intraday';
    const localEntries = [
      [LS_SETTINGS, JSON.stringify(settings)],
      [LS_TRADES, JSON.stringify(remoteTrades)],
      [LS_PRICES, JSON.stringify(Object.fromEntries(market.prices))],
      [LS_QUOTES, JSON.stringify(Object.fromEntries(market.quotes))],
      [LS_MARKET_UPDATED, JSON.stringify(market.updatedAt)],
      [LS_LAST_TAB, lastTab],
    ];
    writeDownloadedState(localEntries);

    store.settings = settings;
    store.trades = remoteTrades;
    store.prices = market.prices;
    store.quotes = market.quotes;
    store.marketUpdatedAt = market.updatedAt;
    emit('settings:loaded');
    emit('trades');
    emit('market:loaded');
    emit('ui:loaded', lastTab);

    const connection = await connectCloud();
    if (!connection.ok) throw new Error(connection.error);
    setCloudStatus('on', 'All Firebase data synchronized');
    return { ok: true };
  } catch (e) {
    setCloudStatus('error', 'Sync failed: ' + e.message);
    return { ok: false, error: e.message };
  }
}

export function clearLocalData() {
  store.trades = [];
  saveTradesLocal();
  emit('trades');
}

/* ---------- cloud ---------- */
function setCloudStatus(status, text) {
  store.cloud = { status, text };
  emit('cloud:status', store.cloud);
}

let firstSnapshot = true;

function applyRemoteMarket(remote) {
  const prices = remote?.prices && typeof remote.prices === 'object' && !Array.isArray(remote.prices)
    ? Object.entries(remote.prices).filter(([, price]) => Number.isFinite(price) && price >= 0)
    : [];
  const quotes = remote?.quotes && typeof remote.quotes === 'object' && !Array.isArray(remote.quotes)
    ? Object.entries(remote.quotes).filter(([, quote]) =>
      quote && Number.isFinite(quote.ltp) && quote.ltp >= 0 &&
      Number.isFinite(quote.change) && Number.isFinite(quote.pct))
    : [];
  store.prices = new Map(prices);
  store.quotes = new Map(quotes);
  store.marketUpdatedAt = Number(remote?.updatedAt) || 0;
  persistMarketLocally();
  emit('market:loaded');
}

const hasMarketData = () => store.prices.size > 0 || store.quotes.size > 0;

export async function connectCloud() {
  clearTimeout(marketWriteTimer);
  marketWriteTimer = null;
  const { firebase, prefs } = store.settings;
  if (!isFirebaseConfigured(firebase)) {
    cloud.teardown();
    setCloudStatus('off', 'Local only');
    return { ok: false, error: 'not configured' };
  }
  setCloudStatus('connecting', 'Connecting…');
  const res = await cloud.init(firebase, prefs.workspaceId);
  if (!res.ok) {
    setCloudStatus('error', res.error);
    return res;
  }
  firstSnapshot = true;

  // Settings: newest copy wins (Firebase config stays local).
  try {
    const remote = await cloud.loadSettings();
    if (remote && (remote.updatedAt || 0) > (store.settings.updatedAt || 0)) {
      store.settings = mergeCloudSettings(remote);
      writeLS(LS_SETTINGS, store.settings);
      emit('settings:loaded');
    }
    if (hasLegacyCloudSettings(remote)) {
      await cloud.saveSettings(settingsCloudPayload());
    } else if (!remote) {
      syncSettingsToCloud();
    }
  } catch (e) { console.warn('Could not load cloud settings', e); }

  cloud.subscribeSettings(
    (remote, meta) => {
      if (!remote) {
        if (!meta.fromCache) syncSettingsToCloud();
      } else {
        if ((remote.updatedAt || 0) > (store.settings.updatedAt || 0)) {
          store.settings = mergeCloudSettings(remote);
          writeLS(LS_SETTINGS, store.settings);
          emit('settings:loaded');
        } else if (!meta.fromCache && (store.settings.updatedAt || 0) > (remote.updatedAt || 0)) {
          syncSettingsToCloud();
        }
        if (!meta.fromCache && hasLegacyCloudSettings(remote)) syncSettingsToCloud();
      }
    },
    (err) => {
      setCloudStatus('error', err.code === 'permission-denied' ? 'Permission denied – check Firestore rules' : err.message);
    },
  );

  cloud.subscribeTrades(
    async (remoteTrades, meta) => {
      if (firstSnapshot && remoteTrades.length === 0 && store.trades.length && !meta.fromCache) {
        // Seed an empty workspace from local trades without dropping queued deletes.
        store.trades.forEach((trade) => {
          if (!pendingTradeWrites.has(trade.id)) {
            queueTradeWrite(trade.id, { type: 'upsert', trade: structuredClone(trade) });
          }
        });
        await flushPendingTradeWrites();
      } else if (!(firstSnapshot && meta.fromCache && remoteTrades.length === 0)) {
        const merged = new Map(remoteTrades.map((trade) => [trade.id, trade]));
        for (const [id, operation] of pendingTradeWrites) {
          if (operation.workspaceId && operation.workspaceId !== cloud.ws) continue;
          if (operation.type === 'upsert') merged.set(id, operation.trade);
          else merged.delete(id);
        }
        store.trades = Array.from(merged.values());
        saveTradesLocal();
        emit('trades');
        if (!meta.fromCache) await flushPendingTradeWrites();
      }
      if (!meta.fromCache) firstSnapshot = false;
      setCloudStatus('on', meta.fromCache ? 'Firestore (offline cache)' : 'Firestore synced');
    },
    (err) => {
      setCloudStatus('error', err.code === 'permission-denied' ? 'Permission denied – check Firestore rules' : err.message);
    },
  );
  cloud.subscribeMarket(
    (remote, meta) => {
      if (!remote) {
        if (!meta.fromCache && hasMarketData()) queueMarketSync();
      } else if ((remote.updatedAt || 0) > store.marketUpdatedAt) {
        applyRemoteMarket(remote);
      } else if (!meta.fromCache && store.marketUpdatedAt > (remote.updatedAt || 0)) {
        queueMarketSync();
      }
      if (!meta.fromCache) setCloudStatus('on', 'Firestore synced');
    },
    (err) => {
      setCloudStatus('error', err.code === 'permission-denied' ? 'Permission denied – check Firestore rules' : err.message);
    },
  );
  return { ok: true };
}

export const saveSnapshot = (dateKey, data) => {
  if (!cloud.ready) return Promise.resolve();
  return cloud.saveSnapshot(dateKey, data).catch((e) => {
    setCloudStatus('error', 'Snapshot sync failed: ' + e.message);
    throw e;
  });
};
