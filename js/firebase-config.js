// Firebase Firestore persistence (modular SDK v10, loaded lazily from the CDN).
//
// Data layout (one "workspace" per Workspace ID, so several devices can share the same data):
//   workspaces/{workspaceId}/trades/{tradeId}
//   workspaces/{workspaceId}/settings/main
//   workspaces/{workspaceId}/market/main
//   workspaces/{workspaceId}/state/ui
//   workspaces/{workspaceId}/snapshots/{YYYY-MM-DD}

const SDK = 'https://www.gstatic.com/firebasejs/10.12.2';

export const REQUIRED = ['apiKey', 'projectId', 'appId'];

export const isFirebaseConfigured = (cfg) => REQUIRED.every((k) => cfg?.[k]?.trim?.());

/** Accepts JSON or the JS snippet Firebase shows ("const firebaseConfig = { apiKey: '...' }"). */
export function parseFirebaseSnippet(text) {
  const out = {};
  const re = /["']?(apiKey|authDomain|projectId|storageBucket|messagingSenderId|appId|measurementId)["']?\s*:\s*["']([^"']*)["']/g;
  let m;
  while ((m = re.exec(text))) out[m[1]] = m[2];
  return out;
}

const clean = (o) => JSON.parse(JSON.stringify(o));

export class CloudDB {
  constructor() {
    this.ready = false;
    this.fs = null;
    this.db = null;
    this.ws = 'default';
    this.unsubTrades = null;
    this.unsubSettings = null;
    this.unsubMarket = null;
    this.configKey = '';
  }

  /** Initialise (or re-initialise) the connection. Returns {ok, error?} */
  async init(config, workspaceId) {
    this.teardown();
    if (!isFirebaseConfigured(config)) return { ok: false, error: 'Firebase config incomplete (need apiKey, projectId, appId)' };
    const sharedWorkspaceId = workspaceId?.trim();
    if (!sharedWorkspaceId) return { ok: false, error: 'Enter the same Workspace ID in Settings on every device' };
    try {
      const [{ initializeApp, getApps, deleteApp }, fs] = await Promise.all([
        import(`${SDK}/firebase-app.js`),
        import(`${SDK}/firebase-firestore.js`),
      ]);
      // Re-use / replace a previously created app so config edits take effect.
      for (const a of getApps()) await deleteApp(a).catch(() => {});
      const app = initializeApp({ ...config });
      this.fs = fs;
      this.db = fs.initializeFirestore(app, { ignoreUndefinedProperties: true });
      this.ws = sharedWorkspaceId;
      this.ready = true;
      return { ok: true };
    } catch (e) {
      this.ready = false;
      return { ok: false, error: e.message };
    }
  }

  teardown() {
    this.unsubTrades?.();
    this.unsubSettings?.();
    this.unsubMarket?.();
    this.unsubTrades = null;
    this.unsubSettings = null;
    this.unsubMarket = null;
    this.ready = false;
  }

  _col(name) { return this.fs.collection(this.db, 'workspaces', this.ws, name); }
  _doc(name, id) { return this.fs.doc(this.db, 'workspaces', this.ws, name, id); }

  /** Round-trip check used by the "Test Firebase" button. */
  async verify() {
    if (!this.ready) throw new Error('Not connected');
    await this.fs.setDoc(this._doc('settings', 'ping'), { at: Date.now() });
    const snap = await this.fs.getDoc(this._doc('settings', 'ping'));
    if (!snap.exists()) throw new Error('Write succeeded but read-back failed');
    return true;
  }

  /** Live subscription to all trades. cb(tradesArray, {fromCache}) */
  subscribeTrades(cb, onError) {
    this.unsubTrades?.();
    this.unsubTrades = this.fs.onSnapshot(
      this._col('trades'),
      (snap) => cb(snap.docs.map((d) => d.data()), { fromCache: snap.metadata.fromCache }),
      (err) => onError?.(err),
    );
    return this.unsubTrades;
  }

  saveTrade(trade) { return this.fs.setDoc(this._doc('trades', trade.id), clean(trade)); }
  deleteTrade(id) { return this.fs.deleteDoc(this._doc('trades', id)); }

  saveSettings(obj) { return this.fs.setDoc(this._doc('settings', 'main'), clean(obj)); }
  async loadSettings() {
    const snap = await this.fs.getDoc(this._doc('settings', 'main'));
    return snap.exists() ? snap.data() : null;
  }

  async loadSettingsFromServer() {
    const snap = await this.fs.getDocFromServer(this._doc('settings', 'main'));
    return snap.exists() ? snap.data() : null;
  }

  subscribeSettings(cb, onError) {
    this.unsubSettings?.();
    this.unsubSettings = this.fs.onSnapshot(
      this._doc('settings', 'main'),
      (snap) => cb(snap.exists() ? snap.data() : null, { fromCache: snap.metadata.fromCache }),
      (err) => onError?.(err),
    );
    return this.unsubSettings;
  }

  saveMarket(data) { return this.fs.setDoc(this._doc('market', 'main'), clean(data)); }
  async loadMarketFromServer() {
    const snap = await this.fs.getDocFromServer(this._doc('market', 'main'));
    return snap.exists() ? snap.data() : null;
  }

  saveUiState(data) { return this.fs.setDoc(this._doc('state', 'ui'), clean(data)); }
  async loadUiStateFromServer() {
    const snap = await this.fs.getDocFromServer(this._doc('state', 'ui'));
    return snap.exists() ? snap.data() : null;
  }

  subscribeMarket(cb, onError) {
    this.unsubMarket?.();
    this.unsubMarket = this.fs.onSnapshot(
      this._doc('market', 'main'),
      (snap) => cb(snap.exists() ? snap.data() : null, { fromCache: snap.metadata.fromCache }),
      (err) => onError?.(err),
    );
    return this.unsubMarket;
  }

  saveSnapshot(dateKey, data) {
    return this.fs.setDoc(this._doc('snapshots', dateKey), clean({ ...data, at: Date.now() }), { merge: true });
  }

  async loadTradesFromServer() {
    const snap = await this.fs.getDocsFromServer(this._col('trades'));
    return snap.docs.map((d) => d.data());
  }

  async bulkSaveTrades(trades) {
    for (let i = 0; i < trades.length; i += 400) {
      const batch = this.fs.writeBatch(this.db);
      trades.slice(i, i + 400).forEach((t) => batch.set(this._doc('trades', t.id), clean(t)));
      await batch.commit();
    }
  }

  async replaceTrades(trades) {
    if (!Array.isArray(trades) || trades.some((trade) => !trade || typeof trade.id !== 'string' || !trade.id)) {
      throw new Error('Cannot upload trades: every trade must have an ID.');
    }
    const remote = await this.fs.getDocsFromServer(this._col('trades'));
    const localIds = new Set(trades.map((trade) => trade.id));
    const writes = [
      ...remote.docs.filter((doc) => !localIds.has(doc.id)).map((doc) => ({ type: 'delete', ref: doc.ref })),
      ...trades.map((trade) => ({ type: 'set', ref: this._doc('trades', trade.id), data: clean(trade) })),
    ];
    for (let i = 0; i < writes.length; i += 400) {
      const batch = this.fs.writeBatch(this.db);
      writes.slice(i, i + 400).forEach((write) => {
        if (write.type === 'delete') batch.delete(write.ref);
        else batch.set(write.ref, write.data);
      });
      await batch.commit();
    }
  }
}
