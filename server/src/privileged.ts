// Host-side HTTP (Hub + external-API direct) and host-held secret
// encryption.
//
// Hub requests run on the host because the action worker's fetch is
// SSRF-guarded against the Tailscale Funnel hostname. apiHttp carries
// a seat's API key only to that seat's saved endpoint host
// (allowedHost pin), refuses redirects to other hosts, and requires
// the host to resolve to public DNS addresses only (private /
// loopback / link-local / CGNAT ranges refused), so a saved key can
// never be steered at an internal service. Fake-IP proxy mapping
// ranges (198.18.0.0/15 benchmark, fdfe:dcba:9876::/64 fake-ip6)
// are allowed only when the caller passes allowFakeIpDns, which
// every API-direct path does (save-key probe, text whole-response
// fallback, both image seats, generated-image fetch): Clash-style
// proxies map public hosts like codexauv.com into those ranges, and
// refusing them killed first the save-key probe and then a Gemini
// image dispatch in an existing session even though the host pin
// already limits where the key can go. True private ranges
// (RFC1918, loopback, link-local, CGNAT, other ULA) stay refused on
// every path. Keyless generated-image fetches skip the host pin but
// keep the DNS check.
//
// secretCrypto was meant to move the encryption master key out of
// app.db into a 0600 file under the host user's data directory, but
// that home is not persistent across privileged invocations in this
// runtime (proven 2026-12-19: host-encrypted ciphers cannot be
// decrypted by later calls, orphaning the Gemini seat's key). New
// ciphers therefore use the DB-key scheme (see hub.ts); this handler
// remains only to attempt decryption of existing host:v1 rows.

import {
definePrivilegedContracts,
definePrivilegedHandlers,
z,
} from "@hatch/space-sdk";

export const privileged = definePrivilegedContracts({
  hubHttp: {
    request: z.object({
      url: z.string().max(2000),
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
      token: z.string().max(4000).nullable(),
      bodyJson: z.string().max(200_000).nullable(),
    }),
    response: z.object({ status: z.number(), bodyText: z.string() }),
    capabilities: ["network.https"],
    timeoutMs: 30_000,
  },
  apiHttp: {
    request: z.object({
      url: z.string().max(2000),
      method: z.enum(["GET", "POST"]),
      apiKey: z.string().max(4000).nullable(),
      bodyJson: z.string().max(16_000_000).nullable(),
      timeoutMs: z.number().int().min(1_000).max(280_000),
      allowedHost: z.string().max(300).nullable().default(null),
      // Only for Hub media downloads: the Funnel hostname legitimately
      // resolves into the benchmark range; host pin still applies.
      allowPrivateDns: z.boolean().default(false),
      // API-direct paths only: allow fake-IP proxy mapping ranges
      // (198.18.0.0/15, fdfe:dcba:9876::/64) in DNS answers. True
      // private ranges stay refused; host pin unchanged.
      allowFakeIpDns: z.boolean().default(false),
      // 工具层专用：搜索服务需要非 Bearer 的鉴权头（Brave 的
      // X-Subscription-Token）。只放行白名单头名，值长度受限；
      // 调用方仍受 allowedHost 钉住，Key 只去搜索服务域名。
      headersJson: z.string().max(4000).nullable().default(null),
      // 读网页工具专用：跟随跨域重定向（公开网页常见），逐跳
      // 重新做 https + DNS 私网校验。只在无 Key 时放行——带 Key
      // 的请求永远不跨域，防 Key 外泄的原纪律不变。
      allowCrossHostRedirect: z.boolean().default(false),
      // OpenAI 生图 images/edits 的 multipart 表单：fields 为文本
      // 字段，files 以 blob 引用传（handler 直读空间文件，不走
      // base64 传输层上限）。与 bodyJson 二选一；域名钉住不变。
      formJson: z.string().max(20000).nullable().default(null),
    }),
    response: z.object({
      status: z.number(),
      contentType: z.string(),
      bodyText: z.string(),
      bodyBase64: z.string().nullable(),
    }),
    capabilities: ["network.https", "storage.blobs"],
    timeoutMs: 300_000,
  },
  secretCrypto: {
    request: z.object({
      op: z.enum(["encrypt", "decrypt", "status"]),
      value: z.string().max(8000).default(""),
      iv: z.string().max(200).default(""),
    }),
    response: z.object({
      ok: z.boolean(),
      value: z.string(),
      iv: z.string(),
      error: z.string().nullable(),
    }),
    capabilities: ["storage.secrets"],
    timeoutMs: 15_000,
  },
  // Multipart upload to the user's own Muse Hub (POST /api/media/upload):
  // image attachments ride along with Hub dispatch messages via
  // attachment_ids so executor seats actually receive the picture.
  // Host-pinned to the saved Hub origin; the admin JWT only goes there.
  hubUpload: {
    request: z.object({
      url: z.string().max(2000),
      token: z.string().max(4000),
      filename: z.string().max(300),
      mimeType: z.string().max(200),
      dataBase64: z.string().max(14_000_000).default(""),
      allowedHost: z.string().max(300),
      // 大文件走 blob 引用：特权调用传输层对 base64 载荷有
      // ~4M 字符上限（3MB 文件必现 ECONNRESET，2026-12-20
      // 实证），handler 按 blobKey 直接读空间文件上传，载荷
      // 只传引用。blobKey 非空时忽略 dataBase64。
      spaceDir: z.string().max(1000).default(""),
      blobKey: z.string().max(1000).default(""),
      expectedSize: z.number().int().min(0).max(256_000_000).default(0),
      expectedMtimeMs: z.number().int().min(0).default(0),
    }),
    response: z.object({ status: z.number(), bodyText: z.string() }),
    capabilities: ["network.https", "storage.blobs"],
    timeoutMs: 180_000,
  },
  // Read-only probe of one Hub media URL exactly as a browser
  // <video> would fetch it: no Authorization header ever (a short-
  // lived download ticket may ride in the query string), optional
  // Range/Origin headers, response headers + a capped byte count
  // back. Host-pinned to the saved Hub origin, /api/media/ paths
  // only — this can never be steered at another service, and the
  // admin JWT is never involved.
  hubMediaProbe: {
    request: z.object({
      url: z.string().max(2000),
      allowedHost: z.string().max(300),
      range: z.string().max(100).nullable().default(null),
      origin: z.string().max(300).nullable().default(null),
    }),
    response: z.object({
      status: z.number(),
      contentType: z.string(),
      contentRange: z.string(),
      acceptRanges: z.string(),
      contentLength: z.string(),
      cacheControl: z.string(),
      accessControlAllowOrigin: z.string(),
      bytesRead: z.number(),
    }),
    capabilities: ["network.https"],
    timeoutMs: 30_000,
  },
  // Download one Range chunk of a Hub media file with the admin
  // JWT (member reply attachments syncing into the space). The
  // whole-file apiHttp path caps binary responses at 12MB and the
  // privileged transport itself chokes on multi-MB base64 payloads
  // (~4M chars, proven 2026-12-20), so an 11MB+ member video could
  // never sync. Hub media is a FastAPI FileResponse with proven
  // Range/206 support, so the caller pulls 2MB chunks and
  // reassembles. Host-pinned to the saved Hub origin, /api/media/
  // paths only; the JWT only ever goes there.
  hubMediaDownload: {
    request: z.object({
      url: z.string().max(2000),
      token: z.string().max(4000),
      allowedHost: z.string().max(300),
      offset: z.number().int().min(0).max(256_000_000),
      length: z.number().int().min(1).max(2_000_000),
    }),
    response: z.object({
      status: z.number(),
      contentType: z.string(),
      contentRange: z.string(),
      // Full file size from Content-Range; -1 when the server did
      // not declare one (Range ignored and no Content-Length).
      totalSize: z.number(),
      bodyBase64: z.string(),
    }),
    capabilities: ["network.https"],
    timeoutMs: 60_000,
  },
  // Read one of this space's own blob objects back as bytes.
  // ctx.blobs has no byte-read API and getUrl returns a document-
  // relative "./blobs/<key>" URL the action worker cannot fetch
  // (proven 2026-12-19: fetch throws "URL is invalid"), so direct
  // multimodal calls silently carried no image and members honestly
  // said they could not see it. The host handler resolves the key
  // through blobs/index.sqlite (falling back to a unique-size match
  // under blobs/objects) inside the space's own directory only.
  // offset/length read one slice (video playback fetches chunks
  // through an action because Mac WKWebView cannot fetch the blob
  // URL itself — proven 2026-12-20: only direct:4 ever logged);
  // length 0 keeps the original whole-object read.
  blobRead: {
    request: z.object({
      spaceDir: z.string().max(1000),
      blobKey: z.string().max(1000),
      expectedSize: z.number().int().min(0).max(256_000_000),
      expectedMtimeMs: z.number().int().min(0).default(0),
      maxBytes: z.number().int().min(1).max(16_000_000),
      offset: z.number().int().min(0).max(256_000_000).default(0),
      length: z.number().int().min(0).max(16_000_000).default(0),
    }),
    response: z.object({
      ok: z.boolean(),
      dataBase64: z.string(),
      sizeBytes: z.number(),
      totalSizeBytes: z.number(),
      error: z.string().nullable(),
      debug: z.string(),
    }),
    capabilities: ["storage.blobs"],
    timeoutMs: 30_000,
  },
});

function assertPublicHttps(url: URL, what: string): void {
  if (url.protocol !== "https:") throw new Error(`${what}必须使用 https`);
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    host.includes(":")
  ) {
    throw new Error(`${what}不能是本机或 IP 地址`);
  }
}

function isRefusedIpv4(ip: string, allowFakeIpDns: boolean): boolean {
  const parts = ip.split(".").map(Number);
  const [a = 0, b = 0, c = 0] = parts;
  if (
    parts.length !== 4 ||
    parts.some((part) => Number.isNaN(part) || part < 0 || part > 255)
  ) {
    return true;
  }
  // Fake-IP proxy mapping of public hosts (see header): allowed on
  // API-direct paths, refused elsewhere.
  if (a === 198 && (b === 18 || b === 19)) return !allowFakeIpDns;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  // Documentation / benchmarking-adjacent special ranges that never
  // host a real public API.
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 192 && b === 31 && c === 196) return true;
  if (a === 192 && b === 52 && c === 193) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 192 && b === 175 && c === 48) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

// Expand an IPv6 literal to 8 hextets, handling "::" compression,
// zero-padded / fully expanded spellings and an embedded IPv4 tail.
// Returns null for anything unparseable (caller refuses it).
function expandIpv6(ip: string): number[] | null {
  let text = ip.toLowerCase().trim();
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  // Embedded IPv4 tail (e.g. ::ffff:127.0.0.1) -> two hextets.
  const v4Match = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4Match) {
    const octets = v4Match.slice(1).map(Number);
    if (octets.some((o) => o > 255)) return null;
    const hi = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0);
    const lo = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0);
    text =
      text.slice(0, v4Match.index) +
      hi.toString(16) +
      ":" +
      lo.toString(16);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    for (const piece of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
      out.push(Number.parseInt(piece, 16));
    }
    return out;
  };
  const head = parsePart(halves[0] ?? "");
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = parsePart(halves[1] ?? "");
  if (!tail || head.length + tail.length > 7) return null;
  return [
    ...head,
    ...Array.from({ length: 8 - head.length - tail.length }, () => 0),
    ...tail,
  ];
}

function isRefusedIpv6(ip: string, allowFakeIpDns: boolean): boolean {
  // Judge the expanded hextets, never string prefixes: expanded
  // spellings (0:0:0:0:0:0:0:1, 0:0:0:0:0:ffff:7f00:1) must not
  // slip past checks written for the compressed form.
  const h = expandIpv6(ip);
  if (!h) return true;
  const [h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0, h6 = 0, h7 = 0] = h;
  const embeddedV4 = `${h6 >> 8}.${h6 & 0xff}.${h7 >> 8}.${h7 & 0xff}`;
  // :: and ::1
  if (h.every((v) => v === 0)) return true;
  if (h.slice(0, 7).every((v) => v === 0) && h7 === 1) return true;
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
  if (
    h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 &&
    (h5 === 0xffff || h5 === 0)
  ) {
    return isRefusedIpv4(embeddedV4, allowFakeIpDns);
  }
  // NAT64 64:ff9b::/96, 6to4 2002::/16, Teredo 2001:0000::/32:
  // translation/tunnel forms embedding an IPv4; never a real API.
  if (h0 === 0x0064 && h1 === 0xff9b) return true;
  if (h0 === 0x2002) return true;
  if (h0 === 0x2001 && h1 === 0x0000) return true;
  // Discard-only 100::/64, benchmarking 2001:2::/48,
  // documentation 2001:db8::/32.
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
  if (h0 === 0x2001 && h1 === 0x0002) return true;
  if (h0 === 0x2001 && h1 === 0x0db8) return true;
  // Clash-style fake-ip6 mapping range, same allowance as 198.18/15.
  if (h0 === 0xfdfe && h1 === 0xdcba && h2 === 0x9876) {
    return !allowFakeIpDns;
  }
  if ((h0 & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((h0 & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((h0 & 0xff00) === 0xff00) return true; // multicast
  return false;
}

async function assertPublicDns(
  hostname: string,
  allowFakeIpDns: boolean,
): Promise<void> {
  try {
    const dns = await import("node:dns/promises");
    const records = await dns.lookup(hostname, { all: true });
    if (records.length === 0) {
      throw new Error(`接口域名 ${hostname} 解析不到地址，已拒绝发送`);
    }
    for (const record of records) {
      const bad =
        record.family === 6
          ? isRefusedIpv6(record.address, allowFakeIpDns)
          : isRefusedIpv4(record.address, allowFakeIpDns);
      if (bad) {
        throw new Error(
          `接口域名 ${hostname} 解析到内网地址 ${record.address}，已拒绝发送（防 SSRF）`,
        );
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("已拒绝")) throw error;
    // Fail-closed: DNS 校验做不了就不发（防 rebinding/内网 steering），
    // 宁可这次调用失败并如实报错，也不带 Key 裸奔。
    throw new Error(
      `接口域名 ${hostname} 的 DNS 安全校验没能完成，已拒绝发送（防 SSRF）`,
    );
  }
}

// The master key file is create-once and never overwritten. The old
// read-or-regenerate shape had two fatal races: parallel first uses
// (several seats migrating at once) each generated a different key
// and overwrote each other, so ciphers from the losers could never be
// decrypted again (the Gemini seat hit exactly this); and a transient
// read failure silently replaced a good key with a fresh one. Now:
// one in-process promise serializes callers, creation uses the
// exclusive "wx" flag so a cross-process race keeps the winner's key
// (the loser re-reads it), and an existing-but-invalid file is an
// honest error instead of a silent key rotation that would orphan
// every stored credential.
let masterKeyPromise: Promise<CryptoKey> | null = null;

function masterKey(): Promise<CryptoKey> {
  if (!masterKeyPromise) {
    masterKeyPromise = loadMasterKey().catch((error: unknown) => {
      // Don't cache failures: a later call may succeed once the host
      // storage is back.
      masterKeyPromise = null;
      throw error;
    });
  }
  return masterKeyPromise;
}

async function loadMasterKey(): Promise<CryptoKey> {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = path.join(os.homedir(), ".local", "share", "ai-roundtable-space");
  const file = path.join(dir, "master.key");
  const readExisting = async (): Promise<Uint8Array | null> => {
    try {
      return new Uint8Array(await fs.readFile(file));
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error as { code?: string }).code === "ENOENT"
      ) {
        return null;
      }
      throw error;
    }
  };
  let raw = await readExisting();
  if (!raw) {
    const fresh = crypto.getRandomValues(new Uint8Array(32));
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(file, fresh, { mode: 0o600, flag: "wx" });
      raw = fresh;
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error as { code?: string }).code === "EEXIST"
      ) {
        // Another process created it first: use the winner's key.
        raw = await readExisting();
      } else {
        throw error;
      }
    }
  }
  if (!raw || raw.length !== 32) {
    throw new Error(
      "宿主密钥文件存在但内容不完整，已拒绝覆盖（覆盖会让已保存的凭据全部解不开）",
    );
  }
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

function toB64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

// Chunked base64 for multi-MB payloads: the per-char concat in
// toB64 is quadratic-ish on a 2MB media chunk.
function bytesToB64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function fromB64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// 流式限大小读响应：超限立刻取消，不把超大响应先读进内存。
async function readLimited(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`响应超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限，已放弃读取`);
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`响应超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限，已放弃读取`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

// Read bytes from this space's own blob storage (shared by the
// blobRead contract and hubUpload's blob-reference mode). Only
// attachment blobs under the space's own directory; resolution via
// blobs/index.sqlite with a unique-size fallback.
async function readSpaceBlobBytes(args: {
  spaceDir: string;
  blobKey: string;
  expectedSize: number;
  expectedMtimeMs: number;
  maxBytes: number;
  offset: number;
  length: number;
}): Promise<{
  ok: boolean;
  bytes: Uint8Array;
  totalSizeBytes: number;
  error: string | null;
  debug: string;
}> {
  const debug: string[] = [];
  const fail = (error: string) => ({
    ok: false,
    bytes: new Uint8Array(),
    totalSizeBytes: 0,
    error,
    debug: debug.join("; ").slice(0, 900),
  });
  try {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const spaceDir = path.resolve(args.spaceDir);
    // Only this space's own directory shape, only attachment blobs.
    if (
      !spaceDir.includes(`${path.sep}ts-spaces${path.sep}`) &&
      !spaceDir.includes(`${path.sep}data-workspaces${path.sep}`)
    ) {
      return fail("spaceDir 不在预期的空间目录下，已拒绝读取");
    }
    if (
      args.blobKey.includes("..") ||
      args.blobKey.startsWith("/") ||
      !args.blobKey.startsWith("attachments/")
    ) {
      return fail("blobKey 不合法，已拒绝读取");
    }
    const blobsDir = path.join(spaceDir, "blobs");
    const objectsDir = path.join(blobsDir, "objects");

    const blobsReal = await fs.realpath(blobsDir).catch(() => blobsDir);
    const readCandidate = async (
      candidate: string,
    ): Promise<{ bytes: Uint8Array; totalSizeBytes: number } | null> => {
      const resolved = path.resolve(candidate);
      if (!resolved.startsWith(blobsDir + path.sep)) return null;
      try {
        const linkStat = await fs.lstat(resolved);
        if (linkStat.isSymbolicLink()) return null;
        const real = await fs.realpath(resolved);
        if (!real.startsWith(blobsReal + path.sep)) return null;
        const stat = await fs.stat(real);
        if (!stat.isFile() || stat.size === 0) return null;
        if (args.expectedSize > 0 && stat.size !== args.expectedSize) {
          debug.push(
            `candidate size ${stat.size} != expected ${args.expectedSize}`,
          );
          return null;
        }
        if (args.length === 0) {
          if (stat.size > args.maxBytes) {
            debug.push(`candidate too large: ${stat.size}`);
            return null;
          }
          return {
            bytes: new Uint8Array(await fs.readFile(real)),
            totalSizeBytes: stat.size,
          };
        }
        // Slice read for chunked media playback: never pull the
        // whole object into memory for one chunk.
        if (args.offset >= stat.size) {
          debug.push(`offset ${args.offset} beyond size ${stat.size}`);
          return null;
        }
        const sliceLength = Math.min(
          args.length,
          stat.size - args.offset,
        );
        if (sliceLength > args.maxBytes) {
          debug.push(`slice too large: ${sliceLength}`);
          return null;
        }
        const handle = await fs.open(real, "r");
        try {
          const buffer = new Uint8Array(sliceLength);
          const { bytesRead } = await handle.read(
            buffer,
            0,
            sliceLength,
            args.offset,
          );
          return {
            bytes: buffer.subarray(0, bytesRead),
            totalSizeBytes: stat.size,
          };
        } finally {
          await handle.close();
        }
      } catch {
        return null;
      }
    };

    let found: { bytes: Uint8Array; totalSizeBytes: number } | null =
      null;

    // 1) Resolve key -> object through blobs/index.sqlite.
    try {
      const sqlite = (await import("node:sqlite")) as {
        DatabaseSync: new (
          filename: string,
          options?: { readOnly?: boolean },
        ) => {
          prepare: (sql: string) => {
            all: (...params: unknown[]) => Record<string, unknown>[];
            get: (...params: unknown[]) => Record<string, unknown> | undefined;
          };
          close: () => void;
        };
      };
      const db = new sqlite.DatabaseSync(path.join(blobsDir, "index.sqlite"), {
        readOnly: true,
      });
      try {
        const tables = db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
          )
          .all()
          .map((row) => String(row.name));
        debug.push(`index tables: ${tables.join(",")}`);
        for (const table of tables) {
          if (found) break;
          const columns = db
            .prepare(`PRAGMA table_info("${table.replace(/"/g, "")}")`)
            .all()
            .map((row) => String(row.name));
          const keyColumn = columns.find((column) =>
            /key|name|path/i.test(column),
          );
          if (!keyColumn) continue;
          const row = db
            .prepare(
              `SELECT * FROM "${table.replace(/"/g, "")}" WHERE "${keyColumn}" = ? LIMIT 1`,
            )
            .get(args.blobKey);
          if (!row) {
            debug.push(`${table}: no row for key`);
            continue;
          }
          debug.push(`${table} columns: ${columns.join(",")}`);
          const values = Object.values(row)
            .filter(
              (value): value is string =>
                typeof value === "string" && value.length > 0,
            )
            .filter((value) => value !== args.blobKey);
          for (const value of values) {
            if (found) break;
            const candidates = [
              path.join(blobsDir, value),
              path.join(objectsDir, value),
              path.join(objectsDir, value.slice(0, 2), value),
              path.join(objectsDir, value.slice(0, 2), value.slice(2)),
            ];
            for (const candidate of candidates) {
              found = await readCandidate(candidate);
              if (found) {
                debug.push(`resolved via index value shape ${value.length} chars`);
                break;
              }
            }
          }
        }
      } finally {
        db.close();
      }
    } catch (error) {
      debug.push(
        `index lookup failed: ${error instanceof Error ? error.message.slice(0, 160) : "unknown"}`,
      );
    }

    // 2) Fallback: unique exact-size object under blobs/objects.
    if (!found && args.expectedSize > 0) {
      const matches: string[] = [];
      const walk = async (dir: string, depth: number): Promise<void> => {
        if (depth > 3 || matches.length > 4) return;
        let entries: { name: string; isDirectory: () => boolean; isFile: () => boolean }[];
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) await walk(full, depth + 1);
          else if (entry.isFile()) {
            try {
              const stat = await fs.stat(full);
              if (stat.size === args.expectedSize) matches.push(full);
            } catch {
              // Unreadable entries are skipped, never fatal.
            }
          }
        }
      };
      await walk(objectsDir, 0);
      debug.push(`size-match candidates: ${matches.length}`);
      if (matches.length === 1 && args.expectedMtimeMs === 0) {
        // 唯一精确尺寸匹配且没有 mtime 可比：就是它，不必放弃。
        found = await readCandidate(matches[0] ?? "");
        if (found) debug.push("resolved via unique size match");
      } else if (matches.length >= 1 && args.expectedMtimeMs > 0) {
        // 同尺寸多候选：按附件落库时间与文件 mtime 最近消歧，
        // 差太远（>10 分钟）不猜，诚实失败。
        let best: { file: string; delta: number } | null = null;
        for (const file of matches) {
          try {
            const stat = await fs.stat(file);
            const delta = Math.abs(stat.mtimeMs - args.expectedMtimeMs);
            if (!best || delta < best.delta) best = { file, delta };
          } catch {
            // Skip unreadable candidates.
          }
        }
        if (best && best.delta <= 10 * 60_000) {
          found = await readCandidate(best.file);
          if (found) {
            debug.push(
              `resolved via size+mtime match (delta ${Math.round(best.delta / 1000)}s)`,
            );
          }
        } else {
          debug.push("size matches ambiguous and mtime too far; not guessing");
        }
      }
    }

    if (!found) {
      return fail("没能从空间存储里读到这份附件的字节");
    }
    return {
      ok: true,
      bytes: found.bytes,
      totalSizeBytes: found.totalSizeBytes,
      error: null,
      debug: debug.join("; ").slice(0, 900),
    };
  } catch (error) {
    return fail(
      error instanceof Error ? error.message.slice(0, 200) : "读取图片失败",
    );
  }
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async hubHttp(args) {
    let url = new URL(args.url);
    assertPublicHttps(url, "Hub 地址");
    // Hub 经 Tailscale Funnel 解析进 fake-ip 段放行，真私网仍拒；
    // 重定向只跟同域名，令牌永不跨域。
    await assertPublicDns(url.hostname, true);
    let response: Response | null = null;
    for (let hop = 0; hop <= 3; hop += 1) {
      response = await fetch(url, {
        method: args.method,
        headers: {
          ...(args.bodyJson
            ? { "content-type": "application/json" }
            : {}),
          ...(args.token ? { authorization: `Bearer ${args.token}` } : {}),
        },
        body: args.bodyJson ?? undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
      if (response.status < 300 || response.status >= 400) break;
      const location = response.headers.get("location");
      if (!location || hop === 3) break;
      const next = new URL(location, url);
      assertPublicHttps(next, "Hub 地址");
      if (next.hostname.toLowerCase() !== url.hostname.toLowerCase()) {
        throw new Error("Hub 重定向到其他域名，已拒绝跟随（防令牌外泄）");
      }
      await assertPublicDns(next.hostname, true);
      url = next;
    }
    if (!response) throw new Error("Hub 没有响应");
    const bytes = await readLimited(response, 2_000_000);
    return {
      status: response.status,
      // 不再截断到 50 万字符：readLimited 已限 2MB，截断会让
      // 大 JSON 解析失败静默变 null。
      bodyText: new TextDecoder().decode(bytes),
    };
  },

  async apiHttp(args) {
    let url = new URL(args.url);
    assertPublicHttps(url, "API 接口地址");
    if (
      args.allowedHost &&
      url.hostname.toLowerCase() !== args.allowedHost.toLowerCase()
    ) {
      throw new Error(
        `请求地址不在该座位保存的接口域名 ${args.allowedHost} 上，已拒绝发送 Key`,
      );
    }
    if (!args.allowPrivateDns)
      await assertPublicDns(url.hostname, args.allowFakeIpDns);
    const extraHeaders: Record<string, string> = {};
    if (args.headersJson) {
      try {
        const parsed: unknown = JSON.parse(args.headersJson);
        if (parsed && typeof parsed === "object") {
          for (const [name, value] of Object.entries(
            parsed as Record<string, unknown>,
          )) {
            const lower = name.toLowerCase();
            if (
              ["x-subscription-token", "accept", "accept-language"].includes(
                lower,
              ) &&
              typeof value === "string" &&
              value.length <= 2000
            ) {
              extraHeaders[lower] = value;
            }
          }
        }
      } catch {
        // 坏的 headersJson 直接忽略，不放大请求面。
      }
    }
    // multipart（images/edits 参考图）：手动拼 body 并带
    // Content-Length，与 hubUpload 同一纪律（chunked 大 body
    // 在本运行时易被重置）。文件只从空间自己的 blob 读，上限
    // 4 个、每个 6MB；字段名/文件名清洗防注入。
    let formBody: Uint8Array | null = null;
    let formContentType = "";
    if (args.formJson) {
      const parsed = JSON.parse(args.formJson) as {
        fields?: Record<string, string>;
        files?: {
          field: string;
          filename: string;
          mimeType: string;
          spaceDir: string;
          blobKey: string;
          expectedSize: number;
          expectedMtimeMs: number;
        }[];
      };
      const files = (parsed.files ?? []).slice(0, 4);
      if (files.length === 0) throw new Error("multipart 请求没有文件，已拒绝发送");
      const boundary = `----roundtable-${crypto.randomUUID()}`;
      const chunks: Uint8Array[] = [];
      const encoder = new TextEncoder();
      for (const [name, value] of Object.entries(parsed.fields ?? {})) {
        const safeName = name.replace(/[^a-zA-Z0-9_\[\]-]/g, "_");
        chunks.push(
          encoder.encode(
            `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n${String(value)}\r\n`,
          ),
        );
      }
      for (const file of files) {
        const read = await readSpaceBlobBytes({
          spaceDir: file.spaceDir,
          blobKey: file.blobKey,
          expectedSize: file.expectedSize,
          expectedMtimeMs: file.expectedMtimeMs,
          maxBytes: 6 * 1024 * 1024,
          offset: 0,
          length: 0,
        });
        if (!read.ok || read.bytes.length === 0) {
          throw new Error(read.error ?? "没能读到参考图字节，已拒绝发送");
        }
        const safeField = file.field.replace(/[^a-zA-Z0-9_\[\]-]/g, "_");
        const safeFilename = (file.filename || "reference.png").replace(
          /["\r\n]/g,
          "_",
        );
        chunks.push(
          encoder.encode(
            `--${boundary}\r\nContent-Disposition: form-data; name="${safeField}"; filename="${safeFilename}"\r\nContent-Type: ${file.mimeType || "image/png"}\r\n\r\n`,
          ),
          read.bytes,
          encoder.encode("\r\n"),
        );
      }
      chunks.push(encoder.encode(`--${boundary}--\r\n`));
      formBody = new Uint8Array(
        chunks.reduce((sum, chunk) => sum + chunk.length, 0),
      );
      let offset = 0;
      for (const chunk of chunks) {
        formBody.set(chunk, offset);
        offset += chunk.length;
      }
      formContentType = `multipart/form-data; boundary=${boundary}`;
    }
    let response: Response | null = null;
    for (let hop = 0; hop <= 5; hop += 1) {
      response = await fetch(url, {
        method: args.method,
        headers: {
          ...(formBody
            ? {
                "content-type": formContentType,
                "content-length": String(formBody.length),
              }
            : args.bodyJson
              ? { "content-type": "application/json" }
              : {}),
          accept: "application/json, text/html;q=0.9, text/plain;q=0.8, */*;q=0.5",
          ...extraHeaders,
          ...(args.apiKey ? { authorization: `Bearer ${args.apiKey}` } : {}),
        },
        body: formBody ?? args.bodyJson ?? undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(args.timeoutMs),
      });
      if (response.status < 300 || response.status >= 400) break;
      const location = response.headers.get("location");
      if (!location || hop === 5) break;
      const next = new URL(location, url);
      assertPublicHttps(next, "API 接口地址");
      if (next.hostname.toLowerCase() !== url.hostname.toLowerCase()) {
        // 跨域重定向只对无 Key 的读网页放行（逐跳验 DNS 在下）；
        // 带 Key 或带自定义鉴权头的请求一律拒绝，防凭据外泄。
        const keyless =
          !args.apiKey && !extraHeaders["x-subscription-token"];
        if (!args.allowCrossHostRedirect || !keyless) {
          throw new Error("接口重定向到其他域名，已拒绝跟随（防 Key 外泄）");
        }
      }
      if (!args.allowPrivateDns)
        await assertPublicDns(next.hostname, args.allowFakeIpDns);
      url = next;
    }
    if (!response) throw new Error("接口没有响应");
    const contentType = response.headers.get("content-type") ?? "";
    // 二进制安全：只有明确的文本类型才按文本解码，其余（图片/
    // 视频/音频/PDF/压缩包等）一律 base64 回传。旧实现只认
    // image/* 与 octet-stream，video/mp4 被 TextDecoder 解码，
    // 无效字节全变 U+FFFD，存下来的视频彻底损坏、播不了也
    // 下载不了（2026-12-20 xiaoli-dynamic-test.mp4 实证）。
    const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    const textLike =
      mime === "" ||
      mime.startsWith("text/") ||
      mime === "application/json" ||
      mime.endsWith("+json") ||
      mime === "application/xml" ||
      mime.endsWith("+xml") ||
      mime === "application/javascript" ||
      mime === "application/x-javascript" ||
      mime === "application/x-ndjson" ||
      mime === "application/x-www-form-urlencoded";
    if (!textLike) {
      const bytes = await readLimited(response, 12_000_000);
      let binary = "";
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      return {
        status: response.status,
        contentType,
        bodyText: "",
        bodyBase64: btoa(binary),
      };
    }
    const bodyBytes = await readLimited(response, 16_000_000);
    const bodyText = new TextDecoder().decode(bodyBytes);
    return { status: response.status, contentType, bodyText, bodyBase64: null };
  },

  async secretCrypto(args) {
    try {
      const key = await masterKey();
      if (args.op === "status") {
        return { ok: true, value: "", iv: "", error: null };
      }
      if (args.op === "encrypt") {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const cipher = await crypto.subtle.encrypt(
          { name: "AES-GCM", iv },
          key,
          new TextEncoder().encode(args.value),
        );
        return {
          ok: true,
          value: toB64(new Uint8Array(cipher)),
          iv: toB64(iv),
          error: null,
        };
      }
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fromB64(args.iv) },
        key,
        fromB64(args.value),
      );
      return {
        ok: true,
        value: new TextDecoder().decode(plain),
        iv: "",
        error: null,
      };
    } catch (error) {
      return {
        ok: false,
        value: "",
        iv: "",
        error:
          error instanceof Error ? error.message.slice(0, 200) : "宿主密钥不可用",
      };
    }
  },

  async hubUpload(args) {
    const url = new URL(args.url);
    assertPublicHttps(url, "Hub 地址");
    if (url.hostname.toLowerCase() !== args.allowedHost.toLowerCase()) {
      throw new Error("上传地址不在保存的 Hub 域名上，已拒绝发送登录令牌");
    }
    // 与 hubHttp 一致的 DNS 私网校验（fake-ip 段放行、真私网拒绝），
    // 上传带登录令牌，不能比普通 Hub 请求少一层。
    await assertPublicDns(url.hostname, true);
    let bytes: Uint8Array;
    if (args.blobKey) {
      const read = await readSpaceBlobBytes({
        spaceDir: args.spaceDir,
        blobKey: args.blobKey,
        expectedSize: args.expectedSize,
        expectedMtimeMs: args.expectedMtimeMs,
        maxBytes: 64 * 1024 * 1024,
        offset: 0,
        length: 0,
      });
      if (!read.ok) {
        throw new Error(read.error ?? "没能读到要上传的文件字节");
      }
      bytes = read.bytes;
    } else {
      bytes = fromB64(args.dataBase64);
    }
    // 空间侧放宽到 64MB：Hub 服务端 MAX_UPLOAD_BYTES 目前硬编码
    // 10MB（开源源码 media_service.py，无环境变量），未改的 Hub
    // 会回 413 如实报错；Wang 在服务器上调大后这里不用再改。
    if (bytes.length === 0 || bytes.length > 64 * 1024 * 1024) {
      throw new Error("文件大小不合上传限制（64MB 内）");
    }
    // 手动拼 multipart 并带 Content-Length：FormData/Blob 在
    // 本运行时走 chunked 编码，5.5MB 视频经 Tailscale Funnel
    // 上传必现 ECONNRESET（2026-12-20 实证；同尺寸带
    // Content-Length 的请求 Hub 正常接收）。小图此前能通是
    // chunked 小 body 没触发重置。
    const boundary = `----roundtable-${crypto.randomUUID()}`;
    const safeFilename = (args.filename || "file.bin").replace(
      /["\r\n]/g,
      "_",
    );
    const head = new TextEncoder().encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeFilename}"\r\nContent-Type: ${args.mimeType || "application/octet-stream"}\r\n\r\n`,
    );
    const tail = new TextEncoder().encode(`\r\n--${boundary}--\r\n`);
    const body = new Uint8Array(head.length + bytes.length + tail.length);
    body.set(head, 0);
    body.set(bytes, head.length);
    body.set(tail, head.length + bytes.length);
    const uploadStartedMs = Date.now();
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${args.token}`,
          "content-type": `multipart/form-data; boundary=${boundary}`,
          "content-length": String(body.length),
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(170_000),
      });
    } catch (error) {
      // 带大小与耗时：大文件上传 ECONNRESET 定位靠它区分
      // 硬上限（快失败）与慢速超时（慢失败）。
      throw new Error(
        `Hub 上传失败（${body.length} 字节，${Date.now() - uploadStartedMs}ms）：${error instanceof Error ? error.message : "未知错误"}`,
      );
    }
    const bodyBytes = await readLimited(response, 500_000);
    return {
      status: response.status,
      bodyText: new TextDecoder().decode(bodyBytes).slice(0, 100_000),
    };
  },
  async hubMediaProbe(args) {
    const url = new URL(args.url);
    assertPublicHttps(url, "Hub 地址");
    if (url.hostname.toLowerCase() !== args.allowedHost.toLowerCase()) {
      throw new Error("探针地址不在保存的 Hub 域名上，已拒绝");
    }
    if (!url.pathname.startsWith("/api/media/")) {
      throw new Error("探针只允许 Hub 媒体路径，已拒绝");
    }
    await assertPublicDns(url.hostname, true);
    const response = await fetch(url, {
      method: "GET",
      headers: {
        ...(args.range ? { range: args.range } : {}),
        ...(args.origin ? { origin: args.origin } : {}),
      },
      redirect: "error",
      signal: AbortSignal.timeout(25_000),
    });
    // 只读前 128KB 证明字节真的在流，随后取消——探针不下载整段视频。
    let bytesRead = 0;
    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (bytesRead < 128 * 1024) {
          const { done, value } = await reader.read();
          if (done) break;
          bytesRead += value?.length ?? 0;
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    }
    const header = (name: string) =>
      (response.headers.get(name) ?? "").slice(0, 300);
    return {
      status: response.status,
      contentType: header("content-type"),
      contentRange: header("content-range"),
      acceptRanges: header("accept-ranges"),
      contentLength: header("content-length"),
      cacheControl: header("cache-control"),
      accessControlAllowOrigin: header("access-control-allow-origin"),
      bytesRead,
    };
  },
  async hubMediaDownload(args) {
    const url = new URL(args.url);
    assertPublicHttps(url, "Hub 地址");
    if (url.hostname.toLowerCase() !== args.allowedHost.toLowerCase()) {
      throw new Error("下载地址不在保存的 Hub 域名上，已拒绝发送登录令牌");
    }
    if (!url.pathname.startsWith("/api/media/")) {
      throw new Error("分块下载只允许 Hub 媒体路径，已拒绝");
    }
    await assertPublicDns(url.hostname, true);
    const response = await fetch(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${args.token}`,
        range: `bytes=${args.offset}-${args.offset + args.length - 1}`,
      },
      redirect: "error",
      signal: AbortSignal.timeout(50_000),
    });
    const contentType = response.headers.get("content-type") ?? "";
    const contentRange = (response.headers.get("content-range") ?? "").slice(
      0,
      200,
    );
    const rangeMatch = /^bytes (?:(\d+)-(\d+)|\*)\/(\d+|\*)$/.exec(
      contentRange.trim(),
    );
    const totalSize =
      rangeMatch && rangeMatch[3] !== "*"
        ? Number(rangeMatch[3])
        : Number(response.headers.get("content-length") ?? "-1");
    const empty = {
      status: response.status,
      contentType,
      contentRange,
      totalSize: Number.isFinite(totalSize) ? totalSize : -1,
      bodyBase64: "",
    };
    if (response.status === 206) {
      const start = rangeMatch?.[1] ? Number(rangeMatch[1]) : -1;
      if (start !== args.offset) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(
          `Hub 分块下载返回的区间起点 ${start} 与请求的 ${args.offset} 不一致，已放弃拼装`,
        );
      }
      const bytes = await readLimited(response, args.length);
      return { ...empty, bodyBase64: bytesToB64(bytes) };
    }
    if (response.status === 200 && args.offset === 0) {
      // Range ignored: only accept the whole body when it fits in
      // this one chunk; a larger file must come back as 206 chunks
      // (the caller falls back / reports honestly on empty body).
      const declared = Number(response.headers.get("content-length") ?? "-1");
      if (declared >= 0 && declared <= args.length) {
        const bytes = await readLimited(response, args.length);
        return {
          ...empty,
          totalSize: bytes.length,
          bodyBase64: bytesToB64(bytes),
        };
      }
      await response.body?.cancel().catch(() => undefined);
      return empty;
    }
    // 401 (caller re-logins and retries), 416 (offset past EOF),
    // anything else: no bytes, status tells the story.
    await response.body?.cancel().catch(() => undefined);
    return empty;
  },
  async blobRead(args) {
    const result = await readSpaceBlobBytes(args);
    if (!result.ok) {
      return {
        ok: false,
        dataBase64: "",
        sizeBytes: 0,
        totalSizeBytes: 0,
        error: result.error,
        debug: result.debug,
      };
    }
    const bytes = result.bytes;
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return {
      ok: true,
      dataBase64: btoa(binary),
      sizeBytes: bytes.length,
      totalSizeBytes: result.totalSizeBytes,
      error: null,
      debug: result.debug,
    };
  },

});
