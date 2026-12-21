// 专项断言：大附件分块上传（2026-12-21，单文件上限 8MB→64MB）。
// 零付费、不真实派发：内存 SQLite + 内存 blob 存储，Actions 直调。
// 运行：bun tests/check-upload-chunks.mjs
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { Actions } from "../server/src/actions.ts";

let passed = 0;
const assert = (cond, msg) => {
  if (!cond) throw new Error(`断言失败：${msg}`);
  passed += 1;
  console.log(`ok ${passed} - ${msg}`);
};
const assertRejects = async (fn, pattern, msg) => {
  try {
    await fn();
  } catch (error) {
    assert(
      pattern.test(error instanceof Error ? error.message : String(error)),
      `${msg}（实际：${error?.message}）`,
    );
    return;
  }
  throw new Error(`断言失败：${msg}（没有抛错）`);
};

const sqlite = new Database(":memory:");
for (const file of readdirSync(new URL("../drizzle", import.meta.url))
  .filter((f) => f.endsWith(".sql"))
  .sort()) {
  const sqlText = readFileSync(new URL(`../drizzle/${file}`, import.meta.url), "utf8");
  for (const stmt of sqlText.split("--> statement-breakpoint")) {
    if (stmt.trim()) sqlite.exec(stmt);
  }
}
const rawDb = drizzle(sqlite);
const db = new Proxy(rawDb, {
  get(target, prop) {
    if (prop === "batch") {
      return async (stmts) => {
        let result;
        for (const stmt of stmts) result = await stmt;
        return result;
      };
    }
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  },
});
const row = (sqlText, ...params) => sqlite.query(sqlText).get(...params);
const now = Date.now();

// 内存 blob 存储 + blobRead 特权 mock（按 key 读字节，支持 offset/length）。
const blobStore = new Map();
const ctx = {
  db: () => db,
  invalidateQueries: () => undefined,
  agent: { spawnTask: async () => ({ ok: true }) },
  blobs: {
    getUrl: async (key) => `./blobs/${key}`,
    put: async (key, data) => {
      blobStore.set(key, {
        bytes: new Uint8Array(data),
        updatedAtMs: Date.now(),
      });
    },
    delete: async (key) => void blobStore.delete(key),
    head: async (key) => {
      const entry = blobStore.get(key);
      return entry
        ? { key, sizeBytes: entry.bytes.length, updatedAtMs: entry.updatedAtMs }
        : null;
    },
    list: async (prefix = "") =>
      [...blobStore.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, entry]) => ({
          key,
          sizeBytes: entry.bytes.length,
          updatedAtMs: entry.updatedAtMs,
        })),
  },
  executePrivileged: async (_descriptor, args) => {
    const entry = blobStore.get(args.blobKey);
    if (!entry) {
      return { ok: false, dataBase64: "", sizeBytes: 0, totalSizeBytes: 0, error: "not found", debug: "" };
    }
    const offset = args.offset ?? 0;
    const length = args.length ? args.length : entry.bytes.length - offset;
    const slice = entry.bytes.subarray(offset, offset + length);
    return {
      ok: true,
      dataBase64: Buffer.from(slice).toString("base64"),
      sizeBytes: slice.length,
      totalSizeBytes: entry.bytes.length,
      error: null,
      debug: "",
    };
  },
  spaceDir: "/tmp",
};

sqlite.exec(`INSERT INTO sessions (title, created_at, updated_at) VALUES ('上传测试', ${now}, ${now})`);
const sessionId = row("SELECT id FROM sessions WHERE title='上传测试'").id;

const CHUNK = 2 * 1024 * 1024;
async function uploadChunked(filename, mimeType, bytes, uploadId) {
  const chunkCount = Math.ceil(bytes.length / CHUNK);
  let last;
  for (let index = 0; index < chunkCount; index += 1) {
    last = await Actions.uploadAttachmentChunk.handler(ctx, {
      sessionId,
      uploadId,
      filename,
      mimeType,
      totalBytes: bytes.length,
      chunkIndex: index,
      chunkCount,
      dataBase64: Buffer.from(
        bytes.subarray(index * CHUNK, Math.min(bytes.length, (index + 1) * CHUNK)),
      ).toString("base64"),
    });
    if (index < chunkCount - 1) {
      assert(last.done === false && last.attachment === null, `${filename} 第 ${index + 1} 块未完成`);
    }
  }
  return last;
}

// 1) >8MB 的 ogg 音频分块上传成功、落库、字节完整、临时块清理。
const ogg = new Uint8Array(10 * 1024 * 1024 + 12345);
ogg.set([0x4f, 0x67, 0x67, 0x53]); // OggS
for (let i = 4; i < ogg.length; i += 4096) ogg[i] = i % 251;
const r1 = await uploadChunked("藤柒吖-一笑倾城 (女声版).ogg", "audio/ogg", ogg, "test-upload-ogg-1");
assert(r1.done === true && r1.attachment, "10MB ogg 分块上传完成");
assert(r1.attachment.sizeBytes === ogg.length, "附件大小与原文件一致");
assert(r1.attachment.mimeType === "audio/ogg", "ogg mime 正确（可播放）");
const stored1 = blobStore.get(row("SELECT blob_key FROM attachments WHERE id=?", r1.attachment.id).blob_key);
assert(stored1 && stored1.bytes.length === ogg.length, "blob 字节完整落库");
assert(
  row("SELECT COUNT(*) AS n FROM attachment_upload_chunks").n === 0,
  "临时分块已清理",
);

// 2) 重发最后一块（响应丢失重试）返回同一附件，不重复建行。
const chunkCount1 = Math.ceil(ogg.length / CHUNK);
const retry = await Actions.uploadAttachmentChunk.handler(ctx, {
  sessionId,
  uploadId: "test-upload-ogg-1",
  filename: "藤柒吖-一笑倾城 (女声版).ogg",
  mimeType: "audio/ogg",
  totalBytes: ogg.length,
  chunkIndex: chunkCount1 - 1,
  chunkCount: chunkCount1,
  dataBase64: Buffer.from(ogg.subarray((chunkCount1 - 1) * CHUNK)).toString("base64"),
});
assert(retry.done === true && retry.attachment.id === r1.attachment.id, "重发最后一块幂等返回原附件");

// 3) 接近 64MB 上限可传。
const big = new Uint8Array(63 * 1024 * 1024 + 999);
big.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]); // mp4 ftyp
const r3 = await uploadChunked("big.mp4", "video/mp4", big, "test-upload-big-1");
assert(r3.done === true && r3.attachment.sizeBytes === big.length, "63MB 视频分块上传完成");

// 4) 超 64MB 被服务端拦截（totalBytes 超上限时 schema/校验拒绝）。
await assertRejects(
  () =>
    Actions.uploadAttachmentChunk.handler(ctx, {
      sessionId,
      uploadId: "test-upload-over-1",
      filename: "huge.mp4",
      mimeType: "video/mp4",
      totalBytes: 65 * 1024 * 1024,
      chunkIndex: 0,
      chunkCount: 33,
      dataBase64: Buffer.from(new Uint8Array(CHUNK)).toString("base64"),
    }),
  /分块参数对不上|64MB/,
  "超 64MB 分块上传被拦截",
);

// 5) 块大小对不上被拦截，不落半成品附件。
await assertRejects(
  () =>
    Actions.uploadAttachmentChunk.handler(ctx, {
      sessionId,
      uploadId: "test-upload-bad-1",
      filename: "bad.ogg",
      mimeType: "audio/ogg",
      totalBytes: 5 * 1024 * 1024,
      chunkIndex: 0,
      chunkCount: 3,
      dataBase64: Buffer.from(new Uint8Array(1024)).toString("base64"),
    }),
  /大小对不上/,
  "块大小不对被拦截",
);

// 6) 单请求小文件路径不变（uploadAttachment 仍可用，mime 补齐）。
const small = await Actions.uploadAttachment.handler(ctx, {
  sessionId,
  filename: "voice.ogg",
  mimeType: "application/octet-stream",
  dataBase64: Buffer.from(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3])).toString("base64"),
});
assert(small.attachment.mimeType === "audio/ogg", "单请求 ogg 按扩展名补 mime");

console.log(`\n全部 ${passed} 条断言通过`);
