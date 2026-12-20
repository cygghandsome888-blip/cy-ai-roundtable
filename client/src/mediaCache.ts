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

// 边下边播的部分字节状态（定义在文件尾部并行取字节处，
// 这里前置声明供注册表引用）。
export type MediaPartialState = {
  bytes: Uint8Array;
  contiguous: number;
  total: number;
};
export type MediaPartialListener = (partial: MediaPartialState) => void;

export interface MediaInflightEntry {
  promise: Promise<string>;
  listeners: Set<MediaProgressListener>;
  // 部分字节订阅者与最新连续前缀：中途加入的组件（弹窗与
  // 消息内同一附件）立即拿到当前前缀，不必等下一块。
  partialListeners: Set<MediaPartialListener>;
  partial: MediaPartialState | null;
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
  release(
    id: number,
    listener: MediaProgressListener,
    partialListener?: MediaPartialListener,
  ): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.listeners.delete(listener);
    if (partialListener) entry.partialListeners.delete(partialListener);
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

// ---- 边下边播：部分字节通知 ------------------------------------
// 下载过程中每当「连续前缀」变长就通知订阅者：bytes 是整段
// 预分配缓冲（只有前 contiguous 字节有效），MSE 渐进喂段只
// 读连续前缀，绝不读还没下载到的洞。

// ---- 并行分块取字节 --------------------------------------------
// action 分块改有限并发（默认 4 路）：worker 按 offset 顺序
// 认领分块、保序拼装进预分配缓冲；连续前缀随分块完成推进
// 并回调 onContiguous（边下边播靠它）。取消语义与串行版
// 一致：abort 后不再认领新块、在途块返回后抛 AbortError，
// 整个 promise 以 AbortError 结束。任一分块失败即整体失败
// （调用方退 fetch 通道），不拼半份字节假装成功。
export async function fetchChunksParallel(opts: {
  total: number;
  chunkSize: number;
  concurrency: number;
  signal?: AbortSignal;
  fetchChunk: (
    offset: number,
    length: number,
    signal?: AbortSignal,
  ) => Promise<Uint8Array>;
  onProgress?: (ratio: number) => void;
  onContiguous?: (partial: MediaPartialState) => void;
}): Promise<Uint8Array> {
  const { total, chunkSize, signal } = opts;
  const bytes = new Uint8Array(total);
  const chunkCount = Math.ceil(total / chunkSize);
  const done = new Array<boolean>(chunkCount).fill(false);
  let nextChunk = 0;
  let received = 0;
  let contiguousChunks = 0;
  let failure: Error | null = null;

  const abortError = (): Error => {
    const error = new Error("AbortError");
    error.name = "AbortError";
    return error;
  };
  const throwIfAborted = () => {
    if (signal?.aborted) throw abortError();
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      if (failure) return;
      throwIfAborted();
      const index = nextChunk;
      nextChunk += 1;
      if (index >= chunkCount) return;
      const offset = index * chunkSize;
      const length = Math.min(chunkSize, total - offset);
      let chunk: Uint8Array;
      try {
        chunk = await opts.fetchChunk(offset, length, signal);
      } catch (error) {
        if (signal?.aborted) throw abortError();
        if (!failure) {
          failure =
            error instanceof Error ? error : new Error("分块读取失败");
        }
        return;
      }
      throwIfAborted();
      if (chunk.length === 0) {
        if (!failure) failure = new Error("服务端返回空分块");
        return;
      }
      const usable = Math.min(chunk.length, length);
      bytes.set(chunk.subarray(0, usable), offset);
      // 分块短读（服务端提前 EOF）视为失败：拼出的洞不能播。
      if (usable < length) {
        if (!failure) failure = new Error("分块字节不足");
        return;
      }
      done[index] = true;
      received += usable;
      opts.onProgress?.(Math.min(received / total, 1));
      let advanced = false;
      while (
        contiguousChunks < chunkCount &&
        done[contiguousChunks]
      ) {
        contiguousChunks += 1;
        advanced = true;
      }
      if (advanced && opts.onContiguous) {
        opts.onContiguous({
          bytes,
          contiguous: Math.min(contiguousChunks * chunkSize, total),
          total,
        });
      }
    }
  };

  const workers = Math.max(
    1,
    Math.min(opts.concurrency, chunkCount),
  );
  await Promise.all(
    Array.from({ length: workers }, () => worker()),
  );
  throwIfAborted();
  if (failure) throw failure;
  if (received < total) throw new Error("媒体字节没下完整");
  return bytes;
}
