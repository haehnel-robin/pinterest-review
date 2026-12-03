// Small persistence layer: localStorage for settings/progress, IndexedDB for (large) pin lists.

const LS_KEY = 'pinterest-review:v1';

export function loadState() {
  try {
    return JSON.parse(localStorage.getItem(LS_KEY)) || {};
  } catch {
    return {};
  }
}

export function saveState(state) {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(state));
  } catch (err) {
    console.warn('Could not save state', err);
  }
}

export function clearState() {
  try {
    localStorage.removeItem(LS_KEY);
  } catch { /* ignore */ }
}

const DB_NAME = 'pinterest-review';
const STORE = 'boards';
const memory = new Map(); // fallback if IndexedDB is unavailable
let dbPromise = null;

function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('no indexedDB'));
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch((err) => {
      console.warn('IndexedDB unavailable, using memory only', err);
      return null;
    });
  }
  return dbPromise;
}

function tx(mode, fn) {
  return db().then(
    (d) =>
      new Promise((resolve, reject) => {
        if (!d) return resolve(fn(null));
        const t = d.transaction(STORE, mode);
        const req = fn(t.objectStore(STORE));
        t.oncomplete = () => resolve(req && 'result' in req ? req.result : undefined);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      })
  );
}

export async function getBoardData(key) {
  if (memory.has(key)) return memory.get(key);
  try {
    const value = await tx('readonly', (s) => (s ? s.get(key) : null));
    if (value) memory.set(key, value);
    return value || null;
  } catch {
    return null;
  }
}

export async function setBoardData(key, value) {
  memory.set(key, value);
  try {
    await tx('readwrite', (s) => (s ? s.put(value, key) : null));
  } catch (err) {
    console.warn('Could not store board data', err);
  }
}

export async function deleteBoardData(key) {
  memory.delete(key);
  try {
    await tx('readwrite', (s) => (s ? s.delete(key) : null));
  } catch { /* ignore */ }
}

export async function clearAllBoardData() {
  memory.clear();
  try {
    await tx('readwrite', (s) => (s ? s.clear() : null));
  } catch { /* ignore */ }
}
