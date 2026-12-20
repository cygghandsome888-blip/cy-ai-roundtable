// 媒体持久缓存（2026-12-20 媒体加载优化）：看过的视频/音频/
// 图片/海报存进本机 IndexedDB，刷新、切会话后命中秒开，不再
// 每次重新拉字节。总上限约 200MB，按 lastAccess LRU 淘汰。
//
// 键 = 内容标识：附件 blobKey（服务端每份内容唯一）+ 字节数，
// 同一附件内容不变键不变；海报用附件 id（海报 blobKey 不下发
// 客户端，海报内容以附件为单位只生成一次）。
//
// 降级纪律：空间跑在 iframe/WebView 里，IndexedDB 可能不存在、
// 被禁用、配额为 0 或 open 挂起。所有入口 try/catch + 超时，
// 失败一律当作未命中/不存，退回现有内存 LRU，绝不报错、
// 绝不卡加载。

export const PERSISTENT_MEDIA_MAX_BYTES = 200 * 1024 * 1024;
// 单项上限：超过不进持久缓存（在线播放本身上限 64MB，图片
// 更小；留余量防一份文件挤掉全部）。
export const PERSISTENT_MEDIA_MAX_ITEM_BYTES = 64 * 1024 * 1024;

export function persistentMediaKey(blobKey: string, sizeBytes: number): string {
  return `media:${blobKey}:${sizeBytes}`;
}
export function persistentPosterKey(attachmentId: number): string {
  return `poster:${attachmentId}`;
}

export type PersistentEntryMeta = {
  key: string;
  size: number;
  lastAccess: number;
};

// 纯函数：给定现有条目与将写入的条目，算出要淘汰的键
// （最旧优先；keepKey 永不淘汰；写入项本身超上限时返回
// null 表示不存）。专项断言直接测它。
export function planPersistentEvictions(
  existing: PersistentEntryMeta[],
  incoming: { key: string; size: number },
  maxBytes: number = PERSISTENT_MEDIA_MAX_BYTES,
  maxItemBytes: number = PERSISTENT_MEDIA_MAX_ITEM_BYTES,
): string[] | null {
  if (incoming.size <= 0 || incoming.size > maxItemBytes) return null;
  if (incoming.size > maxBytes) return null;
  const others = existing
    .filter((entry) => entry.key !== incoming.key)
    .sort((a, b) => a.lastAccess - b.lastAccess);
  let total = incoming.size + others.reduce((sum, e) => sum + e.size, 0);
  const evict: string[] = [];
  for (const entry of others) {
    if (total <= maxBytes) break;
    evict.push(entry.key);
    total -= entry.size;
  }
  return evict;
}

type StoredMeta = {
  key: string;
  size: number;
  mime: string;
  lastAccess: number;
};

const DB_NAME = "cy-media-cache";
const META_STORE = "meta";
const BYTES_STORE = "bytes";
const OPEN_TIMEOUT_MS = 2500;

let dbPromise: Promise<IDBDatabase | null> | null = null;
let unavailable = false;

function openDb(): Promise<IDBDatabase | null> {
  if (unavailable) return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      if (!db) unavailable = true;
      resolve(db);
    };
    try {
      if (typeof indexedDB === "undefined") {
        finish(null);
        return;
      }
      const timer = setTimeout(() => finish(null), OPEN_TIMEOUT_MS);
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        try {
          const db = request.result;
          if (!db.objectStoreNames.contains(META_STORE)) {
            db.createObjectStore(META_STORE, { keyPath: "key" });
          }
          if (!db.objectStoreNames.contains(BYTES_STORE)) {
            db.createObjectStore(BYTES_STORE);
          }
        } catch {
          // 建表失败走 onerror 降级。
        }
      };
      request.onsuccess = () => {
        clearTimeout(timer);
        const db = request.result;
        // 其它标签页升级/删除时主动关闭，避免句柄僵死。
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // 忽略。
          }
          dbPromise = null;
        };
        finish(db);
      };
      request.onerror = () => {
        clearTimeout(timer);
        finish(null);
      };
      request.onblocked = () => {
        clearTimeout(timer);
        finish(null);
      };
    } catch {
      finish(null);
    }
  });
  return dbPromise;
}

function tx<T>(
  mode: IDBTransactionMode,
  stores: string[],
  run: (stores: Record<string, IDBObjectStore>) => IDBRequest<T>,
): Promise<T | null> {
  return openDb().then(
    (db) =>
      new Promise<T | null>((resolve) => {
        if (!db) {
          resolve(null);
          return;
        }
        try {
          const transaction = db.transaction(stores, mode);
          const byName: Record<string, IDBObjectStore> = {};
          for (const name of stores) {
            byName[name] = transaction.objectStore(name);
          }
          const request = run(byName);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => resolve(null);
          transaction.onerror = () => resolve(null);
          transaction.onabort = () => resolve(null);
        } catch {
          resolve(null);
        }
      }),
  );
}

export type PersistentMediaHit = { bytes: Uint8Array; mime: string };

// 命中返回字节并刷新 lastAccess（LRU）；未命中/不可用返回
// null。expectedSize>0 时校验字节数一致，不一致当未命中并
// 删掉坏条目（内容标识对不上绝不播错文件）。
export async function getPersistentMedia(
  key: string,
  expectedSize = 0,
): Promise<PersistentMediaHit | null> {
  try {
    const db = await openDb();
    if (!db) return null;
    const found = await new Promise<{
      meta: StoredMeta | undefined;
      bytes: ArrayBuffer | undefined;
    } | null>((resolve) => {
      try {
        const transaction = db.transaction(
          [META_STORE, BYTES_STORE],
          "readonly",
        );
        const metaRequest = transaction.objectStore(META_STORE).get(key);
        const bytesRequest = transaction.objectStore(BYTES_STORE).get(key);
        let meta: StoredMeta | undefined;
        let bytes: ArrayBuffer | undefined;
        let pending = 2;
        const done = () => {
          pending -= 1;
          if (pending === 0) resolve({ meta, bytes });
        };
        metaRequest.onsuccess = () => {
          meta = metaRequest.result as StoredMeta | undefined;
          done();
        };
        bytesRequest.onsuccess = () => {
          bytes = bytesRequest.result as ArrayBuffer | undefined;
          done();
        };
        transaction.onerror = () => resolve(null);
        transaction.onabort = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    if (!found?.meta || !(found.bytes instanceof ArrayBuffer)) return null;
    if (expectedSize > 0 && found.bytes.byteLength !== expectedSize) {
      void deletePersistentMedia(key);
      return null;
    }
    // 只刷新 meta 的访问时间，不重写整段字节。
    void tx("readwrite", [META_STORE], (stores) =>
      (stores[META_STORE] as IDBObjectStore).put({
        ...found.meta,
        lastAccess: Date.now(),
      }),
    );
    return { bytes: new Uint8Array(found.bytes), mime: found.meta.mime };
  } catch {
    return null;
  }
}

async function deletePersistentMedia(key: string): Promise<void> {
  await tx("readwrite", [META_STORE, BYTES_STORE], (stores) => {
    (stores[BYTES_STORE] as IDBObjectStore).delete(key);
    return (stores[META_STORE] as IDBObjectStore).delete(key);
  }).catch(() => null);
}

// 写入并按 200MB 上限 LRU 淘汰。任何失败静默（配额满、
// 私密模式等），不影响播放。返回是否真的存下了。
export async function putPersistentMedia(
  key: string,
  bytes: Uint8Array,
  mime: string,
): Promise<boolean> {
  try {
    if (bytes.length === 0 || bytes.length > PERSISTENT_MEDIA_MAX_ITEM_BYTES) {
      return false;
    }
    const metas = await listPersistentMetas();
    if (metas === null) return false;
    const evict = planPersistentEvictions(metas, {
      key,
      size: bytes.length,
    });
    if (evict === null) return false;
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    const meta: StoredMeta = {
      key,
      size: bytes.length,
      mime,
      lastAccess: Date.now(),
    };
    const ok = await new Promise<boolean>((resolve) => {
      void openDb().then((db) => {
        if (!db) {
          resolve(false);
          return;
        }
        try {
          const transaction = db.transaction(
            [META_STORE, BYTES_STORE],
            "readwrite",
          );
          const metaStore = transaction.objectStore(META_STORE);
          const bytesStore = transaction.objectStore(BYTES_STORE);
          for (const victim of evict) {
            metaStore.delete(victim);
            bytesStore.delete(victim);
          }
          metaStore.put(meta);
          bytesStore.put(copy.buffer, key);
          transaction.oncomplete = () => resolve(true);
          transaction.onerror = () => resolve(false);
          transaction.onabort = () => resolve(false);
        } catch {
          resolve(false);
        }
      });
    });
    return ok;
  } catch {
    return false;
  }
}

async function listPersistentMetas(): Promise<PersistentEntryMeta[] | null> {
  const records = await tx<StoredMeta[]>(
    "readonly",
    [META_STORE],
    (stores) => (stores[META_STORE] as IDBObjectStore).getAll(),
  );
  if (!records) return null;
  return records.map((r) => ({
    key: r.key,
    size: r.size ?? 0,
    lastAccess: r.lastAccess ?? 0,
  }));
}

export type PersistentCacheStats = {
  available: boolean;
  count: number;
  totalBytes: number;
  maxBytes: number;
};

export async function persistentCacheStats(): Promise<PersistentCacheStats> {
  const metas = await listPersistentMetas().catch(() => null);
  if (metas === null) {
    return {
      available: false,
      count: 0,
      totalBytes: 0,
      maxBytes: PERSISTENT_MEDIA_MAX_BYTES,
    };
  }
  return {
    available: true,
    count: metas.length,
    totalBytes: metas.reduce((sum, e) => sum + e.size, 0),
    maxBytes: PERSISTENT_MEDIA_MAX_BYTES,
  };
}

export async function clearPersistentMedia(): Promise<boolean> {
  const db = await openDb();
  if (!db) return false;
  return new Promise<boolean>((resolve) => {
    try {
      const transaction = db.transaction(
        [META_STORE, BYTES_STORE],
        "readwrite",
      );
      transaction.objectStore(META_STORE).clear();
      transaction.objectStore(BYTES_STORE).clear();
      transaction.oncomplete = () => resolve(true);
      transaction.onerror = () => resolve(false);
      transaction.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}
