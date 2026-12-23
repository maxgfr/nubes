/** A minimal promise wrapper over one IndexedDB object store (key → structured value). */

const DB = "nubes";
const STORE = "kv";

let dbp: Promise<IDBDatabase> | undefined;

function db(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => {
      // The browser closed it (Safari does after a while in the background): opened again when needed.
      req.result.onclose = () => (dbp = undefined);
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  });
  dbp.catch(() => (dbp = undefined));
  return dbp;
}

function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const req = fn(d.transaction(STORE, mode).objectStore(STORE));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }),
  );
}

export const idbGet = <T>(key: string) => tx<T | undefined>("readonly", (s) => s.get(key));
export const idbSet = (key: string, value: unknown) => tx("readwrite", (s) => s.put(value, key));
/** The keys stored that start with `prefix`. */
export const idbKeys = (prefix: string) =>
  tx("readonly", (s) => s.getAllKeys()).then((keys) =>
    keys.map(String).filter((k) => k.startsWith(prefix)),
  );
export const idbDel = (key: string) => tx("readwrite", (s) => s.delete(key));

/**
 * Reads, changes and writes back one value in a single transaction: no other
 * write (from this tab or another) lands in between, and a failed read
 * writes nothing. Resolves once the new value is stored.
 */
export const idbUpdate = <T>(key: string, fn: (value: T | undefined) => T) =>
  db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const t = d.transaction(STORE, "readwrite");
        const s = t.objectStore(STORE);
        const get = s.get(key);
        let next: T;
        get.onsuccess = () => {
          next = fn(get.result);
          s.put(next, key);
        };
        t.oncomplete = () => resolve(next);
        // A failed request aborts the whole transaction: nothing is written.
        t.onabort = () => reject(t.error);
      }),
  );
