// Central state: settings, trades and market data, cached locally and mirrored to Firestore.

import { DEFAULT_SETTINGS } from './constants.js';
import { CloudDB, isFirebaseConfigured } from './firebase-config.js';
import { deepMerge, setPath, debounce } from './utils.js';

const LS_SETTINGS = 'ptp.settings.v1';
const LS_TRADES = 'ptp.trades.v1';
const LS_PRICES = 'ptp.prices.v1';
const LS_QUOTES = 'ptp.quotes.v1';
const LS_MARKET_UPDATED = 'ptp.market.updated.v1';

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

// Persist the first-run defaults so the generated workspace ID stays stable across reloads.
try {
  if (!localStorage.getItem(LS_SETTINGS)) writeLS(LS_SETTINGS, store.settings);
} catch { /* storage unavailable */ }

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
  emit('trades');
  if (cloud.ready) {
    try { await cloud.saveTrade(trade); } catch (e) { setCloudStatus('error', 'Sync error: ' + e.message); }
  }
}

export async function removeTrade(id) {
  store.trades = store.trades.filter((t) => t.id !== id);
  saveTradesLocal();
  emit('trades');
  if (cloud.ready) {
    try { await cloud.deleteTrade(id); } catch (e) { setCloudStatus('error', 'Sync error: ' + e.message); }
  }
}

function settingsCloudPayload() {
  const { firebase, ...rest } = store.settings;
  const payload = structuredClone(rest);
  if (!store.settings.prefs.syncSecrets) payload.upstox = { clientId: payload.upstox.clientId };
  return payload;
}

export async function syncAllData() {
  try {
    const connection = await connectCloud({ waitForServerSync: true });
    if (!connection.ok) return connection;

    clearTimeout(marketWriteTimer);
    marketWriteTimer = null;
    await cloud.saveSettings(settingsCloudPayload());
    await cloud.bulkSaveTrades(store.trades);
    await cloud.saveMarket({
      prices: Object.fromEntries(store.prices),
      quotes: Object.fromEntries(store.quotes),
      updatedAt: store.marketUpdatedAt,
    });
    lastMarketWrite = Date.now();
    setCloudStatus('on', 'All data synced with Firestore');
    return { ok: true };
  } catch (e) {
    setCloudStatus('error', 'Full sync failed: ' + e.message);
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

export async function connectCloud({ waitForServerSync = false } = {}) {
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

  let resolveServerSync;
  let rejectServerSync;
  const syncedCollections = new Set();
  const serverSync = waitForServerSync
    ? new Promise((resolve, reject) => {
      resolveServerSync = resolve;
      rejectServerSync = reject;
    })
    : null;
  serverSync?.catch(() => {});
  const noteServerSnapshot = (collection, meta) => {
    if (!waitForServerSync || meta.fromCache) return;
    syncedCollections.add(collection);
    if (syncedCollections.size === 3) resolveServerSync();
  };
  const failServerSync = (err) => {
    if (waitForServerSync) rejectServerSync(err);
  };

  // Settings: newest copy wins (Firebase config stays local).
  try {
    const remote = await cloud.loadSettings();
    if (remote && (remote.updatedAt || 0) > (store.settings.updatedAt || 0)) {
      store.settings = deepMerge(store.settings, { ...remote, firebase: store.settings.firebase });
      writeLS(LS_SETTINGS, store.settings);
      emit('settings:loaded');
    } else if (!remote) {
      syncSettingsToCloud();
    }
  } catch (e) { console.warn('Could not load cloud settings', e); }

  cloud.subscribeSettings(
    (remote, meta) => {
      if (!remote) {
        if (!meta.fromCache) syncSettingsToCloud();
      } else if ((remote.updatedAt || 0) > (store.settings.updatedAt || 0)) {
        store.settings = deepMerge(store.settings, { ...remote, firebase: store.settings.firebase });
        writeLS(LS_SETTINGS, store.settings);
        emit('settings:loaded');
      } else if (!meta.fromCache && (store.settings.updatedAt || 0) > (remote.updatedAt || 0)) {
        syncSettingsToCloud();
      }
      noteServerSnapshot('settings', meta);
    },
    (err) => {
      setCloudStatus('error', err.code === 'permission-denied' ? 'Permission denied – check Firestore rules' : err.message);
      failServerSync(err);
    },
  );

  cloud.subscribeTrades(
    async (remoteTrades, meta) => {
      if (firstSnapshot && remoteTrades.length === 0 && store.trades.length && !meta.fromCache) {
        // Brand-new workspace: upload what we already have locally.
        try { await cloud.bulkSaveTrades(store.trades); } catch (e) { setCloudStatus('error', e.message); }
      } else if (!(firstSnapshot && meta.fromCache && remoteTrades.length === 0)) {
        store.trades = remoteTrades;
        saveTradesLocal();
        emit('trades');
      }
      if (!meta.fromCache) firstSnapshot = false;
      setCloudStatus('on', meta.fromCache ? 'Firestore (offline cache)' : 'Firestore synced');
      noteServerSnapshot('trades', meta);
    },
    (err) => {
      setCloudStatus('error', err.code === 'permission-denied' ? 'Permission denied – check Firestore rules' : err.message);
      failServerSync(err);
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
      noteServerSnapshot('market', meta);
    },
    (err) => {
      setCloudStatus('error', err.code === 'permission-denied' ? 'Permission denied – check Firestore rules' : err.message);
      failServerSync(err);
    },
  );
  if (waitForServerSync) {
    const timeout = setTimeout(() => failServerSync(new Error('Timed out waiting for Firestore to sync all data. Check your connection and rules.')), 20_000);
    try {
      await serverSync;
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      clearTimeout(timeout);
    }
  }
  return { ok: true };
}

export const saveSnapshot = (dateKey, data) => {
  if (!cloud.ready) return Promise.resolve();
  return cloud.saveSnapshot(dateKey, data).catch((e) => {
    setCloudStatus('error', 'Snapshot sync failed: ' + e.message);
    throw e;
  });
};
