// Hub 附件分块下载专项断言（零付费、mock Hub）：
// 1) fetchHubMedia 按 2MB Range 分块拼装 11MB+ 文件（旧整段
//    apiHttp 12MB 上限会放弃读取，2026-12-20 实证）；
// 2) 超 64MB 总量在第一块就如实报错，不拼半成品；
// 3) Hub 不按 Range 返回（200 无字节）如实报错；
// 4) 特权 handler：206 区间校验、200 大文件不吞整段、host 钉住。
import { fetchHubMedia, HUB_MEDIA_MAX_BYTES } from "../server/src/hub.ts";
import { privilegedHandlers } from "../server/src/privileged.ts";

const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const b64 = (bytes) => Buffer.from(bytes).toString("base64");

function mockCtx(serveChunk) {
  const config = {
    id: 1,
    baseUrl: "https://hub.example.com",
    username: "admin",
    passwordCipher: "x",
    jwt: "tok",
    jwtExpiresAt: new Date(Date.now() + 3600_000),
  };
  return {
    db: () => ({
      select: () => ({
        from: () => ({
          where: () => ({ limit: async () => [config] }),
        }),
      }),
    }),
    executePrivileged: async (_contract, args) => serveChunk(args),
  };
}

// ---- 1) 11.5MB 文件分块拼装保序完整 ----
{
  const total = 11_500_000;
  const source = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) source[i] = i % 251;
  const offsets = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const ctx = mockCtx(async ({ offset, length }) => {
    offsets.push(offset);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 10));
    inFlight -= 1;
    const slice = source.subarray(offset, Math.min(total, offset + length));
    return {
      status: 206,
      contentType: "video/mp4",
      contentRange: `bytes ${offset}-${offset + slice.length - 1}/${total}`,
      totalSize: total,
      bodyBase64: b64(slice),
    };
  });
  const { contentType, bytes } = await fetchHubMedia(ctx, "abc123.mp4");
  assert(contentType === "video/mp4", "content type");
  assert(bytes.length === total, `assembled length ${bytes.length}`);
  assert(bytes.every((v, i) => v === source[i]), "assembled bytes in order");
  assert(offsets.length === 6, `chunk count ${offsets.length}`);
  assert(
    [...offsets].sort((a, b) => a - b).every((o, i) => o === i * 2_000_000),
    `chunk offsets ${offsets}`,
  );
  assert(maxInFlight > 1, `remaining chunks parallel: ${maxInFlight}`);
}

// ---- 2) 超 64MB：第一块声明总量即报错 ----
{
  const ctx = mockCtx(() => ({
    status: 206,
    contentType: "video/mp4",
    contentRange: `bytes 0-1999999/${HUB_MEDIA_MAX_BYTES + 1}`,
    totalSize: HUB_MEDIA_MAX_BYTES + 1,
    bodyBase64: b64(new Uint8Array(10)),
  }));
  let error = null;
  try {
    await fetchHubMedia(ctx, "big.mp4");
  } catch (e) {
    error = e;
  }
  assert(error && /64MB/.test(error.message), `oversize error: ${error}`);
}

// ---- 3) Range 被忽略（200 无字节）：如实报错不拼半成品 ----
{
  const ctx = mockCtx(() => ({
    status: 200,
    contentType: "video/mp4",
    contentRange: "",
    totalSize: 20_000_000,
    bodyBase64: "",
  }));
  let error = null;
  try {
    await fetchHubMedia(ctx, "norange.mp4");
  } catch (e) {
    error = e;
  }
  assert(error && /Range/.test(error.message), `no-range error: ${error}`);
}

// ---- 4) 特权 handler 区间校验 / host 钉住 ----
{
  const entry = privilegedHandlers.entries.find(
    (e) => e.contract.name === "hubMediaDownload",
  );
  assert(entry, "hubMediaDownload handler registered");
  const handler = entry.handler;
  const realFetch = globalThis.fetch;
  try {
    // 206 正常块
    globalThis.fetch = async (url, init) => {
      assert(init.headers.range === "bytes=2000000-3999999", "range header");
      assert(
        init.headers.authorization === "Bearer tok",
        "auth header only to Hub",
      );
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": "bytes 2000000-2000002/11500000",
        },
      });
    };
    const ok = await handler({
      url: "https://example.com/api/media/abc.mp4",
      token: "tok",
      allowedHost: "example.com",
      offset: 2_000_000,
      length: 2_000_000,
    });
    assert(ok.status === 206 && ok.totalSize === 11_500_000, "206 total");
    assert(ok.bodyBase64 === b64(new Uint8Array([1, 2, 3])), "206 bytes");

    // 区间起点不一致必须放弃拼装
    globalThis.fetch = async () =>
      new Response(new Uint8Array([9]), {
        status: 206,
        headers: { "content-range": "bytes 0-0/11500000" },
      });
    let error = null;
    try {
      await handler({
        url: "https://example.com/api/media/abc.mp4",
        token: "tok",
        allowedHost: "example.com",
        offset: 2_000_000,
        length: 2_000_000,
      });
    } catch (e) {
      error = e;
    }
    assert(error && /不一致/.test(error.message), `range mismatch: ${error}`);

    // 200 且文件大于一块：不吞整段，返回空字节让调用方报错
    globalThis.fetch = async () =>
      new Response(new Uint8Array(10), {
        status: 200,
        headers: { "content-length": "20000000" },
      });
    const ignored = await handler({
      url: "https://example.com/api/media/abc.mp4",
      token: "tok",
      allowedHost: "example.com",
      offset: 0,
      length: 2_000_000,
    });
    assert(
      ignored.status === 200 && ignored.bodyBase64 === "",
      "range ignored returns empty",
    );

    // host 钉住：令牌不去别的域名
    error = null;
    try {
      await handler({
        url: "https://evil.example.com/api/media/abc.mp4",
        token: "tok",
        allowedHost: "example.com",
        offset: 0,
        length: 100,
      });
    } catch (e) {
      error = e;
    }
    assert(error && /拒绝/.test(error.message), `host pin: ${error}`);
  } finally {
    globalThis.fetch = realFetch;
  }
}

console.log("check-hub-media-download: all assertions passed");
