/** First-party only. A read/write IndexedDB transaction serializes simultaneous new tabs. */
export async function browserIdentity(domain: string): Promise<string | null> {
  if (
    typeof indexedDB === "undefined" ||
    typeof crypto?.randomUUID !== "function"
  )
    return null;
  return new Promise((resolve) => {
    let settled = false,
      db: IDBDatabase | undefined;
    const finish = (id: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      db?.close();
      resolve(id);
    };
    const timer = setTimeout(() => finish(null), 1500);
    try {
      const open = indexedDB.open("evumi-anonymous-visitors", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("visitors");
      open.onerror = () => finish(null);
      open.onblocked = () => finish(null);
      open.onsuccess = () => {
        db = open.result;
        if (settled) {
          db.close();
          return;
        }
        db.onversionchange = () => db?.close();
        const tx = db.transaction("visitors", "readwrite"),
          store = tx.objectStore("visitors");
        let id: string | null = null;
        const read = store.get(domain);
        read.onsuccess = () => {
          id =
            typeof read.result === "string" &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
              read.result,
            )
              ? read.result
              : crypto.randomUUID();
          if (read.result !== id) store.put(id, domain);
        };
        tx.oncomplete = () => finish(id);
        tx.onabort = tx.onerror = () => finish(null);
      };
    } catch {
      finish(null);
    }
  });
}
