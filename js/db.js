// IndexedDB storage, on this device only. Every change to a transaction and
// the savings balance it moves happens in one database transaction.
import { balanceChanges } from './logic.js';

// Its own database: Uangku at /keuangan/ shares this origin, and so would share a database of the same name.
const DB_NAME = 'uangku-2';
// Version 2 added 'goals'. An upgrade only ever adds stores, so nothing saved is touched.
const DB_VERSION = 2;
export const STORES = ['assets', 'transactions', 'recurring', 'snapshots', 'settings', 'goals'];

let dbPromise;

export function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const s of ['assets', 'transactions', 'recurring', 'goals']) {
          if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('snapshots')) db.createObjectStore('snapshots', { keyPath: 'date' });
        if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'key' });
      };
      req.onsuccess = () => {
        const db = req.result;
        // A newer version of the app wants to upgrade: let it, then load it.
        db.onversionchange = () => { db.close(); location.reload(); };
        resolve(db);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('Tutup tab aplikasi yang lain lalu buka lagi'));
    });
  }
  return dbPromise;
}

function wait(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Runs fn with the named object stores in one readwrite transaction and
// resolves once it has committed. fn may await only requests of that transaction.
async function run(names, fn) {
  const db = await openDB();
  const tx = db.transaction(names, 'readwrite');
  const stores = Object.fromEntries(names.map((n) => [n, tx.objectStore(n)]));
  const done = new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('Transaksi database dibatalkan'));
  });
  done.catch(() => {}); // a failure in fn is reported below, not here
  let result;
  try {
    result = await fn(stores);
  } catch (e) {
    try { tx.abort(); } catch { /* already finished */ }
    throw e;
  }
  await done;
  return result;
}

export async function getAll(store) {
  const db = await openDB();
  return wait(db.transaction(store).objectStore(store).getAll());
}

export function put(store, value) {
  return run([store], (s) => wait(s[store].put(value)));
}

export function remove(store, key) {
  return run([store], (s) => wait(s[store].delete(key)));
}

export function setSetting(key, value) {
  return put('settings', { key, value });
}

async function applyTx(stores, oldTx, newTx, now) {
  const changes = balanceChanges(oldTx, newTx);
  for (const [assetId, delta] of Object.entries(changes)) {
    const asset = await wait(stores.assets.get(assetId));
    if (!asset || asset.type !== 'tabungan') continue;
    asset.balance = (asset.balance || 0) + delta;
    asset.updatedAt = now;
    await wait(stores.assets.put(asset));
  }
  if (newTx) await wait(stores.transactions.put(newTx));
  else if (oldTx) await wait(stores.transactions.delete(oldTx.id));
}

export function saveTransaction(tx) {
  return run(['transactions', 'assets'], async (s) => {
    const old = await wait(s.transactions.get(tx.id));
    await applyTx(s, old ?? null, tx, Date.now());
  });
}

export function deleteTransaction(id) {
  return run(['transactions', 'assets'], async (s) => {
    const old = await wait(s.transactions.get(id));
    if (old) await applyTx(s, old, null, Date.now());
  });
}

// Records a recurring rule's due transactions and moves its lastGenerated, together.
export function recordRecurring(rule, txs) {
  return run(['transactions', 'assets', 'recurring'], async (s) => {
    const now = Date.now();
    for (const tx of txs) await applyTx(s, null, tx, now);
    await wait(s.recurring.put(rule));
  });
}

// Saves a savings account with its admin fee rule: feeRule to keep, or
// removeRuleId to drop the old one (its recorded fees stay).
export function saveAssetWithFee(asset, feeRule, removeRuleId) {
  return run(['assets', 'recurring'], async (s) => {
    await wait(s.assets.put(asset));
    if (feeRule) await wait(s.recurring.put(feeRule));
    else if (removeRuleId) await wait(s.recurring.delete(removeRuleId));
  });
}

// Deletes an asset and the fee rules that belong to it.
export function deleteAsset(id, ruleIds) {
  return run(['assets', 'recurring'], async (s) => {
    await wait(s.assets.delete(id));
    for (const r of ruleIds) await wait(s.recurring.delete(r));
  });
}

// Saves several goals together (auto deposits of one app start).
export function putGoals(goals) {
  return run(['goals'], async (s) => {
    for (const g of goals) await wait(s.goals.put(g));
  });
}

export async function exportAll() {
  const data = {};
  for (const s of STORES) data[s] = await getAll(s);
  return data;
}

// Replaces everything with a backup's contents, or with nothing.
export function replaceAll(data) {
  return run(STORES, async (s) => {
    for (const name of STORES) {
      await wait(s[name].clear());
      for (const row of data?.[name] ?? []) await wait(s[name].put(row));
    }
  });
}
