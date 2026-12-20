// 媒体取字节的 in-flight 注册表与缓存淘汰预算。
//
// 取消语义（2026-12-20 残余修复）：最后一个订阅者离开时，
// 必须先把 entry 从注册表同步删除、再 abort。旧实现只
// abort 不删，未完成的旧 Promise 还留在表里；组件快速
// 重开会复用它，最终收到 AbortError 直接返回，界面卡在
// 加载中不再重试。删除后重开必然新建请求。
// settle 清理只删「还是自己」的那条 entry，不误删重开后
// 新建的 entry。

export type MediaProgressListener = (ratio: number) => void;

export interface MediaInflightEntry {
  promise: Promise<string>;
  listeners: Set<MediaProgressListener>;
  controller: AbortController;
}

export class MediaInflightRegistry {
  private entries = new Map<number, MediaInflightEntry>();

  // 已 aborted 的 entry 视为不存在（防御：任何路径 abort 后
  // 都不许再被新订阅者复用）。
  get(id: number): MediaInflightEntry | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (entry.controller.signal.aborted) {
      this.entries.delete(id);
      return undefined;
    }
    return entry;
  }

  register(id: number, entry: MediaInflightEntry): void {
    this.entries.set(id, entry);
    entry.promise
      .catch(() => undefined)
      .finally(() => {
        if (this.entries.get(id) === entry) this.entries.delete(id);
      });
  }

  // 订阅者离开：没人订阅就同步删 entry 并 abort 取字节，
  // 快速重开的组件不会复用到将以 AbortError 结束的旧请求。
  release(id: number, listener: MediaProgressListener): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0) {
      this.entries.delete(id);
      entry.controller.abort();
    }
  }

  has(id: number): boolean {
    return this.get(id) !== undefined;
  }
}

// LRU 淘汰：超字节或超项数时，从最旧开始淘汰不在屏幕上
// （active 计数为 0）且不是 keepId 的项。keepId 传 -1 表示
// 没有要保留的当前项（组件卸载释放活跃标记后调用，让超
// 预算缓存当场被淘汰，而不是等下一次加载才检查）。
export function enforceLruBudget(opts: {
  lru: Map<number, true>;
  active: Map<number, number>;
  totalBytes: () => number;
  maxBytes: number;
  maxItems: number;
  keepId: number;
  drop: (id: number) => void;
}): void {
  while (opts.totalBytes() > opts.maxBytes || opts.lru.size > opts.maxItems) {
    let victim: number | null = null;
    for (const id of opts.lru.keys()) {
      if (id === opts.keepId) continue;
      if ((opts.active.get(id) ?? 0) > 0) continue;
      victim = id;
      break;
    }
    if (victim === null) break;
    opts.drop(victim);
  }
}
