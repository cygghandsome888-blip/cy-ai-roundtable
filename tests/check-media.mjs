// 媒体加载优化专项断言（零付费、纯本地）：
// 1) 并行分块保序拼装 + 连续前缀推进 + 取消语义；
// 2) 持久缓存 LRU 淘汰计划 + IndexedDB 不可用降级；
// 3) MSE 渐进计划：moov 前置只凭前缀定段、喂段严格按序、
//    moov 在尾部时前缀计划为 null（退整段）。
import { fetchChunksParallel, MediaInflightRegistry } from "../client/src/mediaCache.ts";
import {
  planPersistentEvictions,
  getPersistentMedia,
  putPersistentMedia,
  persistentCacheStats,
  clearPersistentMedia,
  PERSISTENT_MEDIA_MAX_BYTES,
} from "../client/src/mediaStore.ts";
import {
  planFmp4Stream,
  ProgressiveSegmentFeeder,
  transmuxMp4ToFmp4,
} from "../client/src/mp4.ts";

const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 1) 并行分块：乱序完成仍保序拼装，前缀单调推进 ----
{
  const total = 10_000;
  const source = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) source[i] = i % 251;
  const prefixes = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const bytes = await fetchChunksParallel({
    total,
    chunkSize: 1000,
    concurrency: 4,
    onContiguous: (p) => prefixes.push(p.contiguous),
    fetchChunk: async (offset, length) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // 后面的块先完成，制造乱序。
      await sleep(Math.max(0, 30 - offset / 100));
      inFlight -= 1;
      return source.subarray(offset, offset + length);
    },
  });
  assert(bytes.length === total, "parallel length");
  assert(bytes.every((v, i) => v === source[i]), "parallel bytes in order");
  assert(maxInFlight > 1 && maxInFlight <= 4, `concurrency bounded: ${maxInFlight}`);
  assert(prefixes.length > 0, "contiguous callbacks fired");
  for (let i = 1; i < prefixes.length; i += 1) {
    assert(prefixes[i] > prefixes[i - 1], "contiguous monotonic");
  }
  assert(prefixes[prefixes.length - 1] === total, "contiguous reaches total");
}

// ---- 1b) 取消：abort 后不再认领新块，promise 以 AbortError 结束 ----
{
  const controller = new AbortController();
  let started = 0;
  const promise = fetchChunksParallel({
    total: 100_000,
    chunkSize: 1000,
    concurrency: 4,
    signal: controller.signal,
    fetchChunk: async (offset, length) => {
      started += 1;
      await sleep(20);
      return new Uint8Array(length).fill(7);
    },
  });
  await sleep(5);
  controller.abort();
  let error = null;
  try {
    await promise;
  } catch (e) {
    error = e;
  }
  assert(error && error.name === "AbortError", `abort error: ${error}`);
  const startedAtAbort = started;
  await sleep(60);
  assert(started === startedAtAbort, "no new chunks after abort");
  assert(started <= 8, `only in-flight chunks started: ${started}`);
}

// ---- 1c) 分块失败整体失败，不拼半份 ----
{
  let error = null;
  try {
    await fetchChunksParallel({
      total: 5000,
      chunkSize: 1000,
      concurrency: 2,
      fetchChunk: async (offset, length) => {
        if (offset === 2000) throw new Error("boom");
        return new Uint8Array(length);
      },
    });
  } catch (e) {
    error = e;
  }
  assert(error && error.message === "boom", "chunk failure propagates");
}

// ---- 1d) inflight 注册表：取消删 entry、部分订阅随 release 清理 ----
{
  const registry = new MediaInflightRegistry();
  const controller = new AbortController();
  const listener = () => {};
  const partialListener = () => {};
  const entry = {
    promise: new Promise(() => {}),
    listeners: new Set([listener]),
    partialListeners: new Set([partialListener]),
    partial: null,
    controller,
  };
  registry.register(42, entry);
  registry.release(42, listener, partialListener);
  assert(registry.get(42) === undefined, "entry removed on last release");
  assert(controller.signal.aborted, "aborted on last release");
  assert(entry.partialListeners.size === 0, "partial listener removed");
}

// ---- 2) 持久缓存淘汰计划 ----
{
  const MB = 1024 * 1024;
  const existing = [
    { key: "old", size: 80 * MB, lastAccess: 1 },
    { key: "mid", size: 80 * MB, lastAccess: 2 },
    { key: "new", size: 30 * MB, lastAccess: 3 },
  ];
  // 写入 50MB：总量 240MB > 200MB，先淘汰最旧的 old。
  const evict = planPersistentEvictions(existing, { key: "incoming", size: 50 * MB });
  assert(JSON.stringify(evict) === JSON.stringify(["old"]), `evict oldest: ${evict}`);
  // 覆盖已有键不淘汰自己。
  const evict2 = planPersistentEvictions(existing, { key: "new", size: 30 * MB });
  assert(evict2.length === 0, "overwrite same key no evict");
  // 单项超上限不存。
  assert(planPersistentEvictions([], { key: "huge", size: 65 * MB }) === null, "oversize item rejected");
  assert(planPersistentEvictions([], { key: "zero", size: 0 }) === null, "zero rejected");
  assert(PERSISTENT_MEDIA_MAX_BYTES === 200 * MB, "200MB cap");
}

// ---- 2b) IndexedDB 不可用（Node 环境）优雅降级，绝不抛 ----
{
  assert((await getPersistentMedia("media:x:1", 1)) === null, "get degrades to miss");
  assert((await putPersistentMedia("media:x:1", new Uint8Array([1]), "video/mp4")) === false, "put degrades to no-store");
  const stats = await persistentCacheStats();
  assert(stats.available === false && stats.count === 0, "stats unavailable honest");
  assert((await clearPersistentMedia()) === false, "clear degrades");
}

// ---- 3) 渐进计划与喂段顺序 ----
// 合成 faststart MP4：ftyp + moov + mdat，样本在 mdat 内。
const u32b = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0); return b; };
const cat = (...parts) => { const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
const box = (type, body) => cat(u32b(body.length + 8), new TextEncoder().encode(type), body);
const zeros = (n) => new Uint8Array(n);
const full = (body) => cat(zeros(4), body);

function makeMp4({ moovFirst, sampleCount = 6, sampleSize = 100, mdatAt }) {
  const avcC = box("avcC", new Uint8Array([1, 0x64, 0x00, 0x1f, 0xff]));
  const entry = cat(u32b(86 + 8 + avcC.length), new TextEncoder().encode("avc1"), zeros(78), avcC);
  const tkhd = box("tkhd", cat(full(cat(zeros(8), u32b(1), zeros(52))), u32b(320 << 16), u32b(180 << 16)));
  const mdhd = box("mdhd", full(cat(zeros(8), u32b(1000), u32b(sampleCount * 500), zeros(4))));
  const hdlr = box("hdlr", full(cat(zeros(4), new TextEncoder().encode("vide"), zeros(12))));
  const stsd = box("stsd", full(cat(u32b(1), entry)));
  const stts = box("stts", full(cat(u32b(1), u32b(sampleCount), u32b(500))));
  const stsc = box("stsc", full(cat(u32b(1), u32b(1), u32b(sampleCount), u32b(1))));
  const stsz = box("stsz", full(cat(u32b(0), u32b(sampleCount), ...Array.from({ length: sampleCount }, () => u32b(sampleSize)))));
  const stco = box("stco", full(cat(u32b(1), u32b(mdatAt + 8))));
  const stss = box("stss", full(cat(u32b(1), u32b(1))));
  const stbl = box("stbl", cat(stsd, stts, stsc, stsz, stco, stss));
  const minf = box("minf", stbl);
  const mdia = box("mdia", cat(mdhd, hdlr, minf));
  const trak = box("trak", cat(tkhd, mdia));
  const mvhd = box("mvhd", full(cat(zeros(8), u32b(1000), u32b(sampleCount * 500), zeros(80))));
  const moov = box("moov", cat(mvhd, trak));
  const ftyp = box("ftyp", cat(new TextEncoder().encode("isom"), u32b(512), new TextEncoder().encode("isomiso2")));
  const mdatBody = new Uint8Array(sampleCount * sampleSize);
  for (let i = 0; i < mdatBody.length; i += 1) mdatBody[i] = i % 253;
  const mdat = box("mdat", mdatBody);
  return { data: moovFirst ? cat(ftyp, moov, mdat) : cat(ftyp, mdat, moov), moov, ftyp, mdat };
}

{
  // 先算 moov 长度定 mdat 偏移（moov 长度与 mdatAt 无关）。
  const probe = makeMp4({ moovFirst: true, mdatAt: 0 });
  const mdatAt = probe.ftyp.length + probe.moov.length;
  const { data } = makeMp4({ moovFirst: true, mdatAt });
  const whole = transmuxMp4ToFmp4(data);
  assert(whole && whole.segments.length >= 2, "whole transmux segments");

  // 只给 ftyp+moov 前缀就能定计划（样本还没下载）。
  const prefixLen = mdatAt;
  const plan = planFmp4Stream(data.subarray(0, prefixLen), data.length);
  assert(plan, "plan from moov-only prefix");
  assert(plan.segments.length === whole.segments.length, "plan segment count matches");
  for (let i = 1; i < plan.segments.length; i += 1) {
    assert(
      plan.segments[i].requiredBytes >= plan.segments[i - 1].requiredBytes,
      "requiredBytes monotonic",
    );
  }
  assert(
    plan.segments[plan.segments.length - 1].requiredBytes === data.length,
    "last segment requires full file",
  );

  // 喂段：前缀不足一段时不吐，涨过一段吐一段，严格按序且
  // 字节与整段转封装一致。
  const feeder = new ProgressiveSegmentFeeder(plan);
  assert(feeder.ready(data, prefixLen).length === 0, "no segment before samples arrive");
  const firstRequired = plan.segments[0].requiredBytes;
  const first = feeder.ready(data, firstRequired);
  assert(first.length === 1, "first segment when prefix covers it");
  assert(
    first[0].length === whole.segments[0].length &&
      first[0].every((v, i) => v === whole.segments[0][i]),
    "progressive segment bytes match whole transmux",
  );
  assert(feeder.ready(data, firstRequired).length === 0, "no duplicate segment");
  const rest = feeder.ready(data, data.length);
  assert(feeder.done, "feeder done at full prefix");
  assert(1 + rest.length === whole.segments.length, "all segments fed exactly once");
  for (let i = 0; i < rest.length; i += 1) {
    const expected = whole.segments[i + 1];
    assert(
      rest[i].length === expected.length &&
        rest[i].every((v, j) => v === expected[j]),
      `segment ${i + 1} bytes match`,
    );
  }

  // moov 在尾部：前缀计划为 null（退整段），整段仍可转。
  const tailProbe = makeMp4({ moovFirst: false, mdatAt: 0 });
  const tailMdatAt = tailProbe.ftyp.length;
  const tail = makeMp4({ moovFirst: false, mdatAt: tailMdatAt });
  assert(
    planFmp4Stream(tail.data.subarray(0, tail.data.length - 10), tail.data.length) === null,
    "moov-at-end prefix plan null",
  );
  assert(transmuxMp4ToFmp4(tail.data) !== null, "moov-at-end whole transmux ok");
}

console.log("check-media ok: parallel/cancel/eviction/degradation/progressive-feeder pass");

// ---- 4) ManagedMediaSource（iPhone）窗口喂流状态机 ----
// 模拟 30 秒大视频（D1 量级）：托管路线播放前只喂窗口内段，
// 绝不整段全喂（全喂撞托管缓冲 = 无限「准备播放」根源）；
// 播放推进后补喂；经典路线（桌面）不限窗口行为不变。
{
  const {
    shouldFeedManagedSegment,
    segmentIndexAtTime,
    withMediaTimeout,
    MANAGED_FEED_WINDOW_SECONDS,
  } = await import("../client/src/mediaCache.ts");
  assert(MANAGED_FEED_WINDOW_SECONDS === 8, "managed window 8s");

  // 30 段 × 1 秒，播放头在 0：托管只喂到窗口为止。
  let fedEnd = 0;
  let fed = 0;
  while (
    fed < 30 &&
    shouldFeedManagedSegment({
      managed: true,
      fedEndSeconds: fedEnd,
      currentTime: 0,
      fedSegmentCount: fed,
    })
  ) {
    fed += 1;
    fedEnd += 1;
  }
  assert(fed === 8 && fedEnd === 8, `managed pre-play feeds window only: ${fed}`);
  assert(fed < 30, "managed never feeds whole file before play");

  // 播放推进到 5 秒：再补喂到 13 秒，保持前方窗口。
  let currentTime = 5;
  while (
    fed < 30 &&
    shouldFeedManagedSegment({
      managed: true,
      fedEndSeconds: fedEnd,
      currentTime,
      fedSegmentCount: fed,
    })
  ) {
    fed += 1;
    fedEnd += 1;
  }
  assert(fedEnd === 13, `managed refills ahead of playhead: ${fedEnd}`);

  // 播到尾段：全部喂完且不越界。
  currentTime = 29;
  while (
    fed < 30 &&
    shouldFeedManagedSegment({
      managed: true,
      fedEndSeconds: fedEnd,
      currentTime,
      fedSegmentCount: fed,
    })
  ) {
    fed += 1;
    fedEnd += 1;
  }
  assert(fed === 30 && fedEnd === 30, "managed feeds all by the end");

  // 第一段永远喂（否则永远播不起来）；经典路线永远喂。
  assert(
    shouldFeedManagedSegment({
      managed: true,
      fedEndSeconds: 100,
      currentTime: 0,
      fedSegmentCount: 0,
    }),
    "first managed segment always feeds",
  );
  assert(
    shouldFeedManagedSegment({
      managed: false,
      fedEndSeconds: 100,
      currentTime: 0,
      fedSegmentCount: 99,
    }),
    "classic MSE feeding unlimited (desktop unchanged)",
  );

  // seek 补喂定位：包含目标时刻的段，边界夹紧。
  const segs = Array.from({ length: 30 }, (_, i) => ({
    startSeconds: i,
    endSeconds: i + 1,
  }));
  assert(segmentIndexAtTime(segs, 0) === 0, "seek index at 0");
  assert(segmentIndexAtTime(segs, 12.4) === 12, "seek index mid");
  assert(segmentIndexAtTime(segs, 29.9) === 29, "seek index near end");
  assert(segmentIndexAtTime(segs, 999) === 29, "seek index clamps to last");
  assert(segmentIndexAtTime([], 5) === 0, "seek index empty safe");

  // append 超时：永不 settle 的喂流必须超时拒绝（降级出口），
  // 正常完成的原样通过。
  let timeoutError = null;
  try {
    await withMediaTimeout(new Promise(() => {}), 20, "喂流超时");
  } catch (e) {
    timeoutError = e;
  }
  assert(timeoutError && timeoutError.message === "喂流超时", "append timeout rejects");
  assert((await withMediaTimeout(Promise.resolve(7), 1000, "x")) === 7, "timeout wrapper passes value");
}

// ---- 4b) 转封装段带起止时间（窗口喂流/seek 补喂依据） ----
{
  const probe = makeMp4({ moovFirst: true, mdatAt: 0 });
  const mdatAt = probe.ftyp.length + probe.moov.length;
  const { data } = makeMp4({ moovFirst: true, mdatAt });
  const plan = planFmp4Stream(data, data.length);
  assert(plan && plan.segments.length >= 2, "plan for segment times");
  assert(plan.segments[0].startSeconds === 0, "first segment starts at 0");
  for (let i = 1; i < plan.segments.length; i += 1) {
    assert(
      Math.abs(plan.segments[i].startSeconds - plan.segments[i - 1].endSeconds) < 0.001,
      "segment times contiguous",
    );
  }
  const last = plan.segments[plan.segments.length - 1];
  assert(
    Math.abs(last.endSeconds - plan.durationSeconds) < 0.001,
    `last segment ends at duration: ${last.endSeconds} vs ${plan.durationSeconds}`,
  );
}

console.log("check-media managed-window ok: iPhone window feeding/seek/timeout pass");

// ---- 4c) moov 在尾部（真机成片实证形态）：完整字节定计划 ----
// 2026-12-21 iPhone「准备播放」根源：成片 moov 在尾部，下载
// 中渐进计划为 null，旧代码 complete 后退整段全喂才播，托管
// 缓冲卡死。新会话 complete 时用完整字节定计划、窗口喂流，
// 首段到齐即可播。这里断言完整字节计划成立且窗口只喂一部分。
{
  const tailProbe = makeMp4({ moovFirst: false, mdatAt: 0, sampleCount: 40 });
  const tail = makeMp4({
    moovFirst: false,
    mdatAt: tailProbe.ftyp.length,
    sampleCount: 40,
  });
  assert(
    planFmp4Stream(tail.data.subarray(0, tail.data.length - 10), tail.data.length) === null,
    "moov-tail prefix still null during download",
  );
  const plan = planFmp4Stream(tail.data, tail.data.length);
  assert(plan && plan.segments.length >= 10, `moov-tail complete plan: ${plan?.segments.length}`);
  assert(plan.segments[0].startSeconds === 0, "moov-tail first segment at 0");
  const { shouldFeedManagedSegment } = await import("../client/src/mediaCache.ts");
  let fed = 0;
  let fedEnd = 0;
  while (
    fed < plan.segments.length &&
    shouldFeedManagedSegment({
      managed: true,
      fedEndSeconds: fedEnd,
      currentTime: 0,
      fedSegmentCount: fed,
    })
  ) {
    fedEnd = plan.segments[fed].endSeconds;
    fed += 1;
  }
  assert(fed >= 1 && fed < plan.segments.length, `moov-tail window feeds subset: ${fed}/${plan.segments.length}`);
}
console.log("check-media moov-tail ok: complete-bytes plan + window subset pass");
