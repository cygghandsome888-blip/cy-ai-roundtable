// Direct connection to the user's self-hosted Muse Hub
// (Mengv0320/muse-hub, FastAPI). The space backend talks to the Hub API
// itself — @-ing a Muse member posts straight into a Hub channel and
// the member's real reply is polled back — instead of relaying through
// the manager agent. Endpoints used here were verified against the
// open-source backend (routes/auth.py, channels.py, agents.py,
// interactions.py, tasks.py):
//   POST /api/auth/login {username,password} -> {data:{access_token}}
//   GET  /api/agents, GET /api/agents/muse-quotas
//   GET  /api/channels, POST /api/channels/dm/{agent_id}
//   GET|POST /api/channels/{id}/messages (after_id polling, @handle routing)
//   GET  /api/interactions, POST /api/interactions/{id}/respond
//   GET|POST|PATCH /api/tasks
//   GET|PUT /api/agents/{id}/workspace-files ({files:{"SOUL.md":...}})
//   GET  /api/health
// The admin password is entered once in the console, AES-GCM encrypted,
// and stored server-side only; it is never returned to the client. The
// JWT (Hub default expiry 12h) is cached and refreshed by re-login.

import type { Ctx } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { eq } from "drizzle-orm";
import * as schema from "./schema";

export type HubConfigRow = typeof schema.hubConfig.$inferSelect;

// The user's Hub, exposed through Tailscale Funnel (verified
// GET /api/health -> ok v1.1.17). Only a prefill for the settings form;
// the saved value in hub_config is what requests actually use.
export const HUB_DEFAULT_BASE_URL =
  "https://your-hub.example.com";

export interface HubAgent {
  id: number;
  handle: string;
  display_name: string;
  role: string;
  status: string;
  system_prompt?: string;
  quota_percent_used?: number | null;
  quota_status?: string | null;
}

export interface HubChannel {
  id: number;
  slug: string;
  name: string;
  channel_type: string;
  dm_agent_id: number | null;
  members?: { agent_id: number; handle: string; display_name: string }[];
}

export interface HubMessage {
  id: number;
  channel_id: number;
  sender_type: string;
  sender_id: number | null;
  sender_name: string;
  msg_type?: string;
  content: string;
  // Structured metadata; agent replies that generate images/files
  // carry meta.attachments: [{file_id, url: "/api/media/<file_id>",
  // filename, mime, kind, size}] (verified against muse-hub
  // media_service.attachment_meta). The space downloads each file and
  // re-stores it in its own blob storage — never just the Hub link.
  meta?: {
    attachments?: unknown;
    [key: string]: unknown;
  };
  created_at: string;
}

export class HubError extends Error {
  // ambiguous=true 表示请求可能已被 Hub 处理但结果没拿到
  // （网络断开/超时、5xx、408）：这类失败不能当「没发出去」
  // 直接重发副作用请求（如审批 respond），必须先对账。
  // 明确的 4xx 拒绝 ambiguous=false，Hub 没处理，可安全重试。
  readonly ambiguous: boolean;
  readonly status: number | null;
  constructor(message: string, opts?: { ambiguous?: boolean; status?: number | null }) {
    super(message);
    this.ambiguous = opts?.ambiguous ?? false;
    this.status = opts?.status ?? null;
  }
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!/^https:\/\//i.test(trimmed)) {
    throw new HubError("Hub 地址需要以 https:// 开头");
  }
  return trimmed;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function toB64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromB64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function importKey(rawB64: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", fromB64(rawB64), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

// AES-GCM secret storage shared by the Hub password and the external
// seats' API keys: encrypt once, store cipher+iv+key server-side only,
// decrypt only at call time. Plaintext never reaches the client or logs.
export async function encryptSecret(
  plain: string,
  existingKey: string | null,
): Promise<{ cipher: string; iv: string; key: string }> {
  const keyB64 =
    existingKey ?? toB64(crypto.getRandomValues(new Uint8Array(32)));
  const key = await importKey(keyB64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    enc.encode(plain),
  );
  return {
    cipher: toB64(new Uint8Array(cipher)),
    iv: toB64(iv),
    key: keyB64,
  };
}

export async function decryptSecret(
  cipher: string,
  iv: string,
  keyB64: string,
): Promise<string> {
  const key = await importKey(keyB64);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromB64(iv) },
    key,
    fromB64(cipher),
  );
  return dec.decode(plain);
}

// Marker stored in the enc-key column when the cipher was produced
// with the host-held master key (privileged.secretCrypto): the real
// key never enters app.db. Legacy rows carry a base64 key instead.
export const HOST_KEY_MARKER = "host:v1";

export async function encryptSecretSmart(
  ctx: Ctx,
  plain: string,
  existingKey: string | null,
): Promise<{ cipher: string; iv: string; key: string }> {
  // Host-held key encryption is deliberately NOT used for new ciphers.
  // Proven in production + sandbox (2026-12-19): the privileged
  // handler's home directory is not persistent across invocations, so
  // a cipher encrypted under the host master key in one call cannot
  // be decrypted in a later call — the Gemini seat's saved key was
  // orphaned exactly this way, and a round-trip verify inside one
  // action also fails, which is how we know. The DB-key scheme below
  // always round-trips; existing host:v1 rows still attempt host
  // decryption in decryptSecretSmart, and a seat whose cipher is
  // orphaned falls back to manager relay automatically instead of
  // erroring. Re-enable host encryption only if the runtime gains a
  // persistent secrets store.
  void ctx;
  return encryptSecret(
    plain,
    existingKey && existingKey !== HOST_KEY_MARKER ? existingKey : null,
  );
}

// A stored credential that cannot be decrypted right now (host key
// unavailable, or a cipher orphaned by the old key-overwrite race).
// Callers treat this as "route around it" — direct dispatches fall
// back to manager relay automatically — never as the seat's API
// failing; relay keeps the seat usable, and one re-entry through
// saveMemberApiKey (legacy + readback) restores direct.
export class SecretDecryptError extends HubError {}

export async function decryptSecretSmart(
  ctx: Ctx,
  cipher: string,
  iv: string,
  key: string,
): Promise<string> {
  if (key === HOST_KEY_MARKER) {
    let result: { ok: boolean; value: string; error: string | null };
    try {
      result = await ctx.executePrivileged(privileged.secretCrypto, {
        op: "decrypt",
        value: cipher,
        iv,
      });
    } catch {
      throw new SecretDecryptError(
        "宿主密钥密文解不开（孤儿凭据）；请在指挥台重新填一次 Key 恢复直连",
      );
    }
    if (!result.ok) {
      throw new SecretDecryptError(
        "宿主密钥密文解不开（孤儿凭据）；请在指挥台重新填一次 Key 恢复直连",
      );
    }
    return result.value;
  }
  try {
    return await decryptSecret(cipher, iv, key);
  } catch {
    throw new SecretDecryptError(
      "保存的凭据解不开；请在指挥台重新填一次 Key 恢复直连",
    );
  }
}


async function decryptPassword(
  ctx: Ctx,
  config: HubConfigRow,
): Promise<string> {
  if (!config.passwordCipher || !config.passwordIv || !config.encKey) {
    throw new HubError("还没有保存 Hub 管理员密码，请先在指挥台完成直连设置");
  }
  const plain = await decryptSecretSmart(
    ctx,
    config.passwordCipher,
    config.passwordIv,
    config.encKey,
  );
  // Never migrate to the host-held key: it is not persistent across
  // invocations (proven), so new ciphers stay on the DB-key scheme.
  return plain;
}

export async function loadHubConfig(ctx: Ctx): Promise<HubConfigRow | null> {
  const [row] = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.hubConfig)
    .where(eq(schema.hubConfig.id, 1))
    .limit(1);
  return row ?? null;
}

export function hubConfigured(config: HubConfigRow | null): boolean {
  return Boolean(config?.baseUrl && config.passwordCipher);
}

async function saveConfig(
  ctx: Ctx,
  patch: Partial<HubConfigRow>,
): Promise<HubConfigRow> {
  const db = ctx.db<typeof schema>();
  const values = { ...patch, updatedAt: new Date() };
  // 先更新后插入：hubCall 每次成功都要落 lastOkAt，旧实现先
  // select 再 update，一次 Hub 调用叠三次 DB 往返。配置行恒为
  // id=1，更新命中直接返回；没命中才走插入（并发插入靠主键
  // 冲突转更新兜底）。
  const [updated] = await db
    .update(schema.hubConfig)
    .set(values)
    .where(eq(schema.hubConfig.id, 1))
    .returning();
  if (updated) return updated;
  const [inserted] = await db
    .insert(schema.hubConfig)
    .values({ id: 1, baseUrl: "", username: "admin", ...values })
    .onConflictDoUpdate({ target: schema.hubConfig.id, set: values })
    .returning();
  if (!inserted) throw new HubError("Hub 设置没能保存");
  return inserted;
}

// Requests run through the privileged host handler: the action
// worker's own fetch refuses the Funnel hostname (SSRF guard), the
// host reaches it fine.
async function rawFetch(
  ctx: Ctx,
  baseUrl: string,
  path: string,
  init: { method?: string; body?: unknown; token?: string | null },
): Promise<{ status: number; data: unknown }> {
  let result: { status: number; bodyText: string };
  try {
    result = await ctx.executePrivileged(privileged.hubHttp, {
      url: `${baseUrl}${path}`,
      method: (init.method ?? "GET") as "GET" | "POST" | "PUT" | "PATCH",
      token: init.token ?? null,
      bodyJson: init.body === undefined ? null : JSON.stringify(init.body),
    });
  } catch (error) {
    const cause =
      error instanceof Error ? error.message.slice(0, 200) : "";
    throw new HubError(
      `连不上 Hub（服务器可能关机或 Funnel 没开），请确认 AWS 服务器和 Tailscale Funnel 都在运行${cause ? `（${cause}）` : ""}`,
      // 通道层失败：请求可能已到达 Hub 并被处理、只是响应
      // 没回来，结果未知。
      { ambiguous: true },
    );
  }
  const response = { status: result.status };
  const text = result.bodyText;
  if (result.status === 413) {
    // Hub 服务端 MAX_UPLOAD_BYTES 硬编码 10MB（media_service.py，
    // 无环境变量可调）：空间侧已放宽到 64MB，413 说明服务器上
    // 还没调大，如实告诉 Wang 卡在哪一层。
    throw new HubError(
      "Hub 拒绝了上传（413）：Hub 服务端上传上限目前是硬编码的 10MB，需要在 Hub 服务器上调大 MAX_UPLOAD_BYTES 后才能传更大的文件",
      { status: 413 },
    );
  }
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // 非空响应却解析不了（截断/网关 HTML 等）：记日志便于排查，
    // 不再静默变 null 让上层误判成「Hub 没数据」。
    console.error(
      `[hub] rawFetch ${path} 返回 ${response.status} 但 JSON 解析失败，响应长 ${text.length} 字符，开头：${text.slice(0, 120)}`,
    );
    parsed = null;
  }
  return { status: response.status, data: parsed };
}

function unwrap(status: number, payload: unknown, what: string): unknown {
  if (status >= 200 && status < 300) {
    if (payload && typeof payload === "object" && "data" in payload) {
      return (payload as { data: unknown }).data;
    }
    return payload;
  }
  const detail =
    payload && typeof payload === "object" && "detail" in payload
      ? String((payload as { detail: unknown }).detail)
      : "";
  if (status === 401 || status === 403) {
    throw new HubError(
      detail || "Hub 管理员密码不正确，请在指挥台重新输入",
      { status },
    );
  }
  throw new HubError(
    `${what}失败（Hub 返回 ${status}${detail ? `：${detail}` : ""}）`,
    // 5xx/408 可能已在 Hub 侧产生副作用后才失败，结果未知；
    // 其余 4xx 是明确拒绝，Hub 没处理。
    { status, ambiguous: status >= 500 || status === 408 },
  );
}

async function login(
  ctx: Ctx,
  config: HubConfigRow,
  passwordOverride?: string,
): Promise<string> {
  const password = passwordOverride ?? (await decryptPassword(ctx, config));
  const { status, data } = await rawFetch(ctx, config.baseUrl, "/api/auth/login", {
    method: "POST",
    body: { username: config.username, password },
  });
  const result = unwrap(status, data, "Hub 登录") as {
    access_token?: string;
  };
  if (!result.access_token) throw new HubError("Hub 登录没有返回令牌");
  // Hub JWT default lifetime is 12h; refresh a little early.
  await saveConfig(ctx, {
    jwt: result.access_token,
    jwtExpiresAt: new Date(Date.now() + 11 * 60 * 60 * 1000),
    lastOkAt: new Date(),
    lastError: null,
  });
  return result.access_token;
}

async function validToken(ctx: Ctx, config: HubConfigRow): Promise<string> {
  if (
    config.jwt &&
    config.jwtExpiresAt &&
    config.jwtExpiresAt.getTime() > Date.now() + 60_000
  ) {
    return config.jwt;
  }
  return login(ctx, config);
}

// Authenticated Hub API call with one automatic re-login on 401.
export async function hubCall<T>(
  ctx: Ctx,
  path: string,
  init: { method?: string; body?: unknown } = {},
  what = "Hub 请求",
): Promise<T> {
  const config = await loadHubConfig(ctx);
  if (!hubConfigured(config) || !config) {
    throw new HubError("还没有完成 Hub 直连设置，请先在指挥台输入管理员密码");
  }
  let token = await validToken(ctx, config);
  let result = await rawFetch(ctx, config.baseUrl, path, { ...init, token });
  if (result.status === 401) {
    token = await login(ctx, { ...config, jwt: null });
    result = await rawFetch(ctx, config.baseUrl, path, { ...init, token });
  }
  const data = unwrap(result.status, result.data, what) as T;
  // lastOkAt 落库节流：等待期每秒多次 hubCall（拉回复/派发），
  // 每次都写一行配置纯属叠延迟。30 秒内已记过成功且没有待清
  // 的错误就跳过；有错误记录时照常清，状态文案不陈旧。
  const lastOkMs = config.lastOkAt?.getTime() ?? 0;
  if (config.lastError || Date.now() - lastOkMs > 30_000) {
    await saveConfig(ctx, { lastOkAt: new Date(), lastError: null });
  }
  return data;
}

export async function noteHubError(ctx: Ctx, error: unknown): Promise<string> {
  const message =
    error instanceof HubError
      ? error.message
      : "Hub 直连出错，请稍后再试";
  const config = await loadHubConfig(ctx);
  if (config) {
    await saveConfig(ctx, { lastError: message }).catch(() => undefined);
  }
  return message;
}

// Save (or update) the connection and prove it works: health, login,
// agent list and channel list must all answer before anything is kept.
export async function connectHub(
  ctx: Ctx,
  args: { baseUrl: string; username: string; password: string },
): Promise<{ agents: HubAgent[]; generalChannelId: number | null }> {
  const baseUrl = normalizeBaseUrl(args.baseUrl);
  const existing = await loadHubConfig(ctx);
  // A stored credential is only ever sent back to the exact origin it
  // was saved for: changing the Hub address requires re-entering the
  // password, so it can never be exfiltrated to a different server.
  const sameOrigin =
    existing !== null &&
    existing.baseUrl.replace(/\/+$/, "") === baseUrl &&
    existing.username === (args.username.trim() || "admin");
  if (!args.password && existing && hubConfigured(existing) && !sameOrigin) {
    throw new HubError(
      "Hub 地址或用户名变了，请重新输入管理员密码（已保存的密码不会发往新地址）",
    );
  }
  const password =
    args.password ||
    (existing && hubConfigured(existing) && sameOrigin
      ? await decryptPassword(ctx, existing)
      : "");
  if (!password) {
    throw new HubError("请填写 Hub 管理员密码（只输入这一次，服务端加密保存）");
  }
  const health = await rawFetch(ctx, baseUrl, "/api/health", {});
  unwrap(health.status, health.data, "Hub 健康检查");

  // 先用候选配置在内存里完成登录+成员+频道验证，全部通过才
  // 原子保存；验证失败旧配置原样保留，不残留半成品凭据或旧
  // generalChannelId 指向新地址。
  const username = args.username.trim() || "admin";
  const loginResult = await rawFetch(ctx, baseUrl, "/api/auth/login", {
    method: "POST",
    body: { username, password },
  });
  const loginData = unwrap(loginResult.status, loginResult.data, "Hub 登录") as {
    access_token?: string;
  };
  if (!loginData.access_token) throw new HubError("Hub 登录没有返回令牌");
  const token = loginData.access_token;
  const agentsResult = await rawFetch(
    ctx,
    baseUrl,
    "/api/agents?page=1&page_size=100",
    { token },
  );
  const agentsPage = unwrap(agentsResult.status, agentsResult.data, "读取 Hub 成员") as {
    items?: HubAgent[];
  };
  const channelsResult = await rawFetch(
    ctx,
    baseUrl,
    "/api/channels?page=1&page_size=100&channel_type=group",
    { token },
  );
  const channelsPage = unwrap(
    channelsResult.status,
    channelsResult.data,
    "读取 Hub 频道",
  ) as { items?: HubChannel[] };
  const channelItems = channelsPage.items ?? [];
  const generalChannelId =
    channelItems.find((channel) => channel.slug === "general")?.id ??
    channelItems[0]?.id ??
    null;

  const encrypted = await encryptSecretSmart(
    ctx,
    password,
    existing?.encKey ?? null,
  );
  await saveConfig(ctx, {
    baseUrl,
    username,
    passwordCipher: encrypted.cipher,
    passwordIv: encrypted.iv,
    encKey: encrypted.key,
    jwt: token,
    jwtExpiresAt: new Date(Date.now() + 11 * 60 * 60 * 1000),
    generalChannelId,
    lastOkAt: new Date(),
    lastError: null,
  });
  await clearHubAgentsCache(ctx);
  return { agents: agentsPage.items ?? [], generalChannelId };
}

export async function disconnectHub(ctx: Ctx): Promise<void> {
  await clearHubAgentsCache(ctx);
  await saveConfig(ctx, {
    passwordCipher: null,
    passwordIv: null,
    jwt: null,
    jwtExpiresAt: null,
    generalChannelId: null,
    lastError: null,
  });
}

export async function listHubAgents(ctx: Ctx): Promise<HubAgent[]> {
  const page = await hubCall<{ items: HubAgent[] }>(
    ctx,
    "/api/agents?page=1&page_size=100",
    {},
    "读取 Hub 成员",
  );
  return page.items ?? [];
}

// 派发专用成员列表缓存（app_meta，默认 30 秒）：每次派发先拉
// 一遍成员列表是纯串行网络往返（Hub 在悉尼，一来一回几百毫秒
// 起）。缓存只供派发匹配座位/中和 @handle 用，指挥台额度/在线
// 状态仍走实时 listHubAgents；座位在缓存里找不到时调用方强制
// 刷新一次再匹配，新成员入座不被缓存挡住。连接/断开 Hub 时
// 清缓存，旧地址的成员列表永不串到新地址。
const HUB_AGENTS_CACHE_KEY = "hub-agents-cache:v1";

export async function listHubAgentsCached(
  ctx: Ctx,
  maxAgeMs = 30_000,
): Promise<HubAgent[]> {
  const db = ctx.db<typeof schema>();
  if (maxAgeMs > 0) {
    const [row] = await db
      .select()
      .from(schema.appMeta)
      .where(eq(schema.appMeta.key, HUB_AGENTS_CACHE_KEY))
      .limit(1)
      .catch(() => [undefined]);
    if (row) {
      try {
        const parsed = JSON.parse(row.value) as {
          at?: unknown;
          agents?: unknown;
        };
        if (
          typeof parsed.at === "number" &&
          Date.now() - parsed.at < maxAgeMs &&
          Array.isArray(parsed.agents)
        ) {
          return parsed.agents as HubAgent[];
        }
      } catch {
        // 缓存损坏当没有，实时拉取后覆盖。
      }
    }
  }
  const agents = await listHubAgents(ctx);
  await db
    .insert(schema.appMeta)
    .values({
      key: HUB_AGENTS_CACHE_KEY,
      value: JSON.stringify({ at: Date.now(), agents }),
    })
    .onConflictDoUpdate({
      target: schema.appMeta.key,
      set: { value: JSON.stringify({ at: Date.now(), agents }) },
    })
    .catch(() => undefined);
  return agents;
}

async function clearHubAgentsCache(ctx: Ctx): Promise<void> {
  await ctx
    .db<typeof schema>()
    .delete(schema.appMeta)
    .where(eq(schema.appMeta.key, HUB_AGENTS_CACHE_KEY))
    .catch(() => undefined);
}

export async function findGeneralChannelId(
  ctx: Ctx,
): Promise<number | null> {
  const page = await hubCall<{ items: HubChannel[] }>(
    ctx,
    "/api/channels?page=1&page_size=100&channel_type=group",
    {},
    "读取 Hub 频道",
  );
  const items = page.items ?? [];
  const general =
    items.find((channel) => channel.slug === "general") ?? items[0];
  return general?.id ?? null;
}

export async function ensureGeneralChannelId(ctx: Ctx): Promise<number> {
  const config = await loadHubConfig(ctx);
  if (config?.generalChannelId) return config.generalChannelId;
  const channelId = await findGeneralChannelId(ctx);
  if (channelId === null) {
    throw new HubError("Hub 里还没有群聊频道，请先在 Hub 网站建一个 #general");
  }
  await saveConfig(ctx, { generalChannelId: channelId });
  return channelId;
}

// Download one Hub media file (an agent reply's image/file
// attachment) with the cached login token and return its bytes.
// Range-chunked (2MB per privileged call): the old whole-file
// apiHttp path capped binary responses at 12MB, so a member's
// 11MB+ video reply could never sync into the space (2026-12-20
// xiaoli-d1-full-30s-silent.mp4 实证；成员侧 Hub 视频上限
// 150MB，大文件本来就合法存在）。Hub media is a FileResponse
// with Range/206 support (proven by the stream-test probe), and
// 2MB chunks keep each base64 payload (~2.7M chars) under the
// privileged transport's ~4M-char ceiling. Total cap 64MB matches
// the client's online-playback ceiling; anything larger is an
// honest error, never a truncated file. Throws HubError on a
// non-2xx so callers can note it honestly and retry via backfill.
export const HUB_MEDIA_MAX_BYTES = 64 * 1024 * 1024;
const HUB_MEDIA_CHUNK_BYTES = 2_000_000;

function base64ToBytesLocal(dataBase64: string): Uint8Array {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function fetchHubMedia(
  ctx: Ctx,
  fileId: string,
): Promise<{ contentType: string; bytes: Uint8Array }> {
  const config = await loadHubConfig(ctx);
  if (!hubConfigured(config) || !config) {
    throw new HubError("还没有完成 Hub 直连设置");
  }
  if (!/^[A-Za-z0-9._-]+$/.test(fileId)) {
    throw new HubError("Hub 附件引用不合法");
  }
  const url = `${config.baseUrl.replace(/\/+$/, "")}/api/media/${fileId}`;
  const allowedHost = new URL(config.baseUrl).hostname;
  let token = await validToken(ctx, config);
  let reloginPromise: Promise<string> | null = null;
  const relogin = (): Promise<string> => {
    if (!reloginPromise) {
      reloginPromise = login(ctx, { ...config, jwt: null }).then((fresh) => {
        token = fresh;
        return fresh;
      });
    }
    return reloginPromise;
  };
  type ChunkResult = {
    status: number;
    contentType: string;
    totalSize: number;
    bytes: Uint8Array;
  };
  const fetchChunk = async (offset: number): Promise<ChunkResult> => {
    let result = await ctx.executePrivileged(privileged.hubMediaDownload, {
      url,
      token,
      allowedHost,
      offset,
      length: HUB_MEDIA_CHUNK_BYTES,
    });
    if (result.status === 401) {
      await relogin();
      result = await ctx.executePrivileged(privileged.hubMediaDownload, {
        url,
        token,
        allowedHost,
        offset,
        length: HUB_MEDIA_CHUNK_BYTES,
      });
    }
    if (result.totalSize > HUB_MEDIA_MAX_BYTES) {
      throw new HubError(
        `附件 ${(result.totalSize / 1024 / 1024).toFixed(1)}MB，超过空间同步上限 64MB，没能同步进空间（原文件还在 Hub 里）`,
      );
    }
    if (result.status === 200 && !result.bodyBase64) {
      // Server ignored Range and the file is bigger than one
      // chunk: chunked assembly is impossible on this Hub build.
      throw new HubError(
        "Hub 没有按 Range 返回分块，大附件暂时同步不了（原文件还在 Hub 里）",
      );
    }
    if (result.status === 416) {
      return {
        status: 416,
        contentType: result.contentType,
        totalSize: result.totalSize,
        bytes: new Uint8Array(),
      };
    }
    if (result.status < 200 || result.status >= 300) {
      throw new HubError(`Hub 附件下载失败（返回 ${result.status}）`);
    }
    return {
      status: result.status,
      contentType: result.contentType,
      totalSize: result.totalSize,
      bytes: base64ToBytesLocal(result.bodyBase64),
    };
  };

  // 首块先行：拿到总量与类型；总量已知后剩余块 4 路并行
  // （顺序拉 30MB 经 Funnel 要约 2 分钟，syncHub 会被拖住；
  // 并行后约 30 秒量级）。总量未知（无 Content-Range）退回
  // 顺序拉到短块为止。
  const first = await fetchChunk(0);
  const contentType = first.contentType;
  const totalSize = first.totalSize;
  if (first.status === 416 || (totalSize === 0 && first.bytes.length === 0)) {
    return { contentType, bytes: new Uint8Array() };
  }
  if (first.bytes.length === 0) {
    throw new HubError("Hub 附件分块下载返回空块，已放弃拼装");
  }
  const byOffset = new Map<number, Uint8Array>([[0, first.bytes]]);
  if (totalSize > first.bytes.length) {
    const offsets: number[] = [];
    for (
      let offset = HUB_MEDIA_CHUNK_BYTES;
      offset < totalSize;
      offset += HUB_MEDIA_CHUNK_BYTES
    ) {
      offsets.push(offset);
    }
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        const offset = offsets[index];
        if (offset === undefined) return;
        const chunk = await fetchChunk(offset);
        const expected = Math.min(
          HUB_MEDIA_CHUNK_BYTES,
          totalSize - offset,
        );
        if (chunk.bytes.length !== expected) {
          throw new HubError(
            `Hub 附件分块下载不完整（偏移 ${offset} 拿到 ${chunk.bytes.length} / ${expected} 字节），已放弃保存，稍后自动补拉`,
          );
        }
        byOffset.set(offset, chunk.bytes);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(4, offsets.length) }, () => worker()),
    );
  } else if (totalSize < 0 && first.bytes.length === HUB_MEDIA_CHUNK_BYTES) {
    let offset = first.bytes.length;
    for (;;) {
      const chunk = await fetchChunk(offset);
      if (chunk.status === 416 || chunk.bytes.length === 0) break;
      byOffset.set(offset, chunk.bytes);
      offset += chunk.bytes.length;
      if (offset > HUB_MEDIA_MAX_BYTES) {
        throw new HubError(
          "附件超过空间同步上限 64MB，没能同步进空间（原文件还在 Hub 里）",
        );
      }
      if (chunk.bytes.length < HUB_MEDIA_CHUNK_BYTES) break;
    }
  }
  const sorted = [...byOffset.entries()].sort((a, b) => a[0] - b[0]);
  const assembled = sorted.reduce((sum, [, bytes]) => sum + bytes.length, 0);
  if (totalSize > 0 && assembled !== totalSize) {
    throw new HubError(
      `Hub 附件下载不完整（拿到 ${assembled} / ${totalSize} 字节），已放弃保存，稍后自动补拉`,
    );
  }
  const out = new Uint8Array(assembled);
  for (const [offset, bytes] of sorted) out.set(bytes, offset);
  return { contentType, bytes: out };
}

// Hub 直链流式播放测试（2026-12-20 小范围实测）：Hub 自带短时效
// 下载票据——POST /api/auth/ticket {purpose:"download"}（管理员
// JWT 鉴权）签发 60 秒、多用、purpose 绑定的高熵票据（内存存储，
// Hub 重启即失效；不绑单个文件，窗口内可下载任意媒体文件，
// file_id 本身是 UUID 不可枚举）。GET /api/media/<file_id>?ticket=
// 走 FileResponse，天然支持 Range（206/416），mp4 在
// INLINE_SAFE_EXTENSIONS 里内联播放、Cache-Control private 1 小时。
// <video> 标签带不了 Authorization 头，票据是唯一能用的鉴权方式；
// 管理员 JWT 绝不进 URL、绝不下发前端（?token= 旧路也不用）。
// agent-bridge 媒体端点只认 Bearer scoped 凭证、无票据参数，
// 浏览器播放器用不了，只供成员 hubctl 下载。
export async function mintHubDownloadTicket(
  ctx: Ctx,
): Promise<{ ticket: string; expiresInSeconds: number }> {
  const data = await hubCall<{ ticket?: string; expires_in_seconds?: number }>(
    ctx,
    "/api/auth/ticket",
    { method: "POST", body: { purpose: "download" } },
    "向 Hub 签发下载票据",
  );
  if (!data.ticket) throw new HubError("Hub 没有返回下载票据");
  return {
    ticket: data.ticket,
    expiresInSeconds:
      typeof data.expires_in_seconds === "number" && data.expires_in_seconds > 0
        ? data.expires_in_seconds
        : 60,
  };
}

export function hubMediaTicketUrl(
  config: HubConfigRow,
  fileId: string,
  ticket: string,
): string {
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  return `${baseUrl}/api/media/${encodeURIComponent(fileId)}?ticket=${encodeURIComponent(ticket)}`;
}

// Upload one file to the Hub media store (POST /api/media/upload,
// multipart, admin auth; Hub server caps uploads at a hardcoded
// 10MB unless Wang patches MAX_UPLOAD_BYTES on the server — the
// space allows up to 64MB and surfaces Hub's 413 honestly) so it
// can ride along with a dispatch
// message via attachment_ids — executor seats then receive the actual
// picture instead of only its filename. Returns the Hub file_id.
export async function uploadHubMedia(
  ctx: Ctx,
  args: {
    filename: string;
    mimeType: string;
    dataBase64?: string;
    // 大文件（视频/>2MB 图片）走 blob 引用：特权调用传输层
    // base64 载荷 ~4M 字符上限会 ECONNRESET，handler 按
    // blobKey 直接读空间文件上传。
    blobRef?: {
      spaceDir: string;
      blobKey: string;
      expectedSize: number;
      expectedMtimeMs: number;
    };
  },
): Promise<string> {
  const config = await loadHubConfig(ctx);
  if (!hubConfigured(config) || !config) {
    throw new HubError("还没有完成 Hub 直连设置");
  }
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const attempt = async (token: string) =>
    ctx.executePrivileged(privileged.hubUpload, {
      url: `${baseUrl}/api/media/upload`,
      token,
      filename: args.filename,
      mimeType: args.mimeType,
      dataBase64: args.blobRef ? "" : (args.dataBase64 ?? ""),
      allowedHost: new URL(baseUrl).hostname,
      spaceDir: args.blobRef?.spaceDir ?? "",
      blobKey: args.blobRef?.blobKey ?? "",
      expectedSize: args.blobRef?.expectedSize ?? 0,
      expectedMtimeMs: args.blobRef?.expectedMtimeMs ?? 0,
    });
  let token = await validToken(ctx, config);
  let result = await attempt(token);
  if (result.status === 401) {
    token = await login(ctx, { ...config, jwt: null });
    result = await attempt(token);
  }
  let parsed: unknown = null;
  try {
    parsed = result.bodyText ? JSON.parse(result.bodyText) : null;
  } catch {
    parsed = null;
  }
  const data = unwrap(result.status, parsed, "向 Hub 上传文件") as {
    file_id?: string;
  };
  if (!data.file_id) throw new HubError("Hub 上传文件没有返回 file_id");
  return data.file_id;
}


// 诊断用：上传一张 1px 测试图，报告 Hub 上传响应的字段形态
// （有没有公开/签名 url 字段），不回传 token。成员文件交付
// 可靠性判断靠它：只有 file_id 且下载要登录 = 成员下不了。
export async function probeHubMediaUpload(
  ctx: Ctx,
  padBytes = 0,
): Promise<{ fileId: string; responseKeys: string[]; urlShape: string }> {
  const config = await loadHubConfig(ctx);
  if (!hubConfigured(config) || !config) {
    throw new HubError("还没有完成 Hub 直连设置");
  }
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const png1px =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
  // padBytes>0 时上传同尺寸零填充 .mp4 探针，测大文件上传
  // 阈值（2026-12-20：5.5MB 视频上传 ECONNRESET 定位用）。
  const probeData =
    padBytes > 0
      ? (() => {
          const zeros = new Uint8Array(padBytes);
          let binary = "";
          for (let i = 0; i < zeros.length; i += 0x8000) {
            binary += String.fromCharCode(...zeros.subarray(i, i + 0x8000));
          }
          return btoa(binary);
        })()
      : png1px;
  const attempt = async (token: string) =>
    ctx.executePrivileged(privileged.hubUpload, {
      url: `${baseUrl}/api/media/upload`,
      token,
      filename:
        padBytes > 0
          ? `roundtable-probe-${Math.round(padBytes / 1024)}kb.mp4`
          : "roundtable-probe-1px.png",
      mimeType: padBytes > 0 ? "video/mp4" : "image/png",
      dataBase64: probeData,
      allowedHost: new URL(baseUrl).hostname,
      spaceDir: "",
      blobKey: "",
      expectedSize: 0,
      expectedMtimeMs: 0,
    });
  let token = await validToken(ctx, config);
  let result = await attempt(token);
  if (result.status === 401) {
    token = await login(ctx, { ...config, jwt: null });
    result = await attempt(token);
  }
  let parsed: unknown = null;
  try {
    parsed = result.bodyText ? JSON.parse(result.bodyText) : null;
  } catch {
    parsed = null;
  }
  const data = unwrap(result.status, parsed, "向 Hub 上传测试图片") as Record<
    string,
    unknown
  >;
  const urlValue =
    typeof data.url === "string"
      ? data.url
      : typeof data.download_url === "string"
        ? data.download_url
        : "";
  return {
    fileId: typeof data.file_id === "string" ? data.file_id : "",
    responseKeys: Object.keys(data),
    urlShape: urlValue
      ? urlValue.startsWith("http")
        ? `absolute url, host=${safeHost(urlValue)}, hasQuery=${urlValue.includes("?")}`
        : `relative: ${urlValue.slice(0, 60)}`
      : "no url field",
  };
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "?";
  }
}

export async function touchHubSync(ctx: Ctx): Promise<void> {
  await saveConfig(ctx, { lastSyncAt: new Date() });
}

// 原图文件端到端交付（2026-12-20）：Hub 媒体下载 /api/media 要
// 管理员登录，成员 VM 里 curl 下不了；但 Hub 自带 agent-bridge
// 通道——成员 VM 里装有 hubctl.py（scoped token 配置在
// your_files/.hub/），运行 hubctl.py fetch <file_id> <dest> 即可
// 凭自己的成员凭证从 Hub 下载「自己所在频道消息引用过的附件」
// （GET /api/agent-bridge/media/{file_id}，部署版 1.1.17 已实证
// 端点存在）。全程只经 Hub，不经任何第三方文件托管。派发前
// 确认 hubctl 已装：没装就调 Hub 的 hubctl-repair 管理端点
// 自动安装；失败如实返回，派发文本里标注成员可能取不到文件。
export async function ensureHubctlInstalled(
  ctx: Ctx,
  agentId: number,
): Promise<{ installed: boolean; repaired: boolean; error: string }> {
  // 正向缓存 10 分钟：hubctl 装好后不会自己消失，每次带文件
  // 本体的派发都查一遍状态是纯串行往返。只缓存「已装」；未装/
  // 检查失败不缓存，下次派发照常检查+自动安装。真取不到文件
  // 时成员按派发文本报告卡点，不会假装拿到。
  const cacheKey = `hubctl-installed:${agentId}`;
  const db = ctx.db<typeof schema>();
  const [cached] = await db
    .select()
    .from(schema.appMeta)
    .where(eq(schema.appMeta.key, cacheKey))
    .limit(1)
    .catch(() => [undefined]);
  const cachedAt = Number(cached?.value ?? 0) || 0;
  if (Date.now() - cachedAt < 10 * 60_000) {
    return { installed: true, repaired: false, error: "" };
  }
  const rememberInstalled = async () => {
    await db
      .insert(schema.appMeta)
      .values({ key: cacheKey, value: String(Date.now()) })
      .onConflictDoUpdate({
        target: schema.appMeta.key,
        set: { value: String(Date.now()) },
      })
      .catch(() => undefined);
  };
  try {
    const status = await hubCall<{ installed?: boolean }>(
      ctx,
      `/api/agents/${agentId}/hubctl-status`,
      {},
      "检查成员 hubctl 状态",
    );
    if (status.installed) {
      await rememberInstalled();
      return { installed: true, repaired: false, error: "" };
    }
    const repaired = await hubCall<{ installed?: boolean }>(
      ctx,
      `/api/agents/${agentId}/hubctl-repair`,
      { method: "POST" },
      "为成员安装 hubctl",
    );
    if (repaired.installed) await rememberInstalled();
    return {
      installed: Boolean(repaired.installed),
      repaired: true,
      error: repaired.installed ? "" : "hubctl 安装后仍未就绪",
    };
  } catch (error) {
    return {
      installed: false,
      repaired: false,
      error: error instanceof Error ? error.message : "hubctl 状态检查失败",
    };
  }
}
