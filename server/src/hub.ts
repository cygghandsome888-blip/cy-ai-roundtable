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
  const existing = await loadHubConfig(ctx);
  const values = { ...patch, updatedAt: new Date() };
  if (existing) {
    const [updated] = await db
      .update(schema.hubConfig)
      .set(values)
      .where(eq(schema.hubConfig.id, 1))
      .returning();
    if (!updated) throw new HubError("Hub 设置没能保存");
    return updated;
  }
  const [inserted] = await db
    .insert(schema.hubConfig)
    .values({ id: 1, baseUrl: "", username: "admin", ...values })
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
  await saveConfig(ctx, { lastOkAt: new Date(), lastError: null });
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
  return { agents: agentsPage.items ?? [], generalChannelId };
}

export async function disconnectHub(ctx: Ctx): Promise<void> {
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
// attachment) with the cached login token, binary-safe via the
// apiHttp privileged handler. Returns base64 bytes + content type;
// throws HubError on a non-2xx so callers can note it honestly.
export async function fetchHubMedia(
  ctx: Ctx,
  fileId: string,
): Promise<{ contentType: string; bodyBase64: string }> {
  const config = await loadHubConfig(ctx);
  if (!hubConfigured(config) || !config) {
    throw new HubError("还没有完成 Hub 直连设置");
  }
  if (!/^[A-Za-z0-9._-]+$/.test(fileId)) {
    throw new HubError("Hub 附件引用不合法");
  }
  const url = `${config.baseUrl.replace(/\/+$/, "")}/api/media/${fileId}`;
  let token = await validToken(ctx, config);
  let result = await ctx.executePrivileged(privileged.apiHttp, {
    url,
    method: "GET",
    apiKey: token,
    bodyJson: null,
    timeoutMs: 60_000,
    allowedHost: new URL(config.baseUrl).hostname,
    allowPrivateDns: false,
    allowFakeIpDns: true,
        headersJson: null,
        allowCrossHostRedirect: false,
  });
  if (result.status === 401) {
    token = await login(ctx, { ...config, jwt: null });
    result = await ctx.executePrivileged(privileged.apiHttp, {
      url,
      method: "GET",
      apiKey: token,
      bodyJson: null,
      timeoutMs: 60_000,
      allowedHost: new URL(config.baseUrl).hostname,
      allowPrivateDns: false,
    allowFakeIpDns: true,
        headersJson: null,
        allowCrossHostRedirect: false,
    });
  }
  if (result.status < 200 || result.status >= 300) {
    throw new HubError(`Hub 附件下载失败（返回 ${result.status}）`);
  }
  if (result.bodyBase64) {
    return { contentType: result.contentType, bodyBase64: result.bodyBase64 };
  }
  // 二进制类型却只拿到文本：字节已被解码损坏，宁可报错重试，
  // 也不能把坏文件存进空间冒充附件。
  const mediaMime = result.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    mediaMime.startsWith("video/") ||
    mediaMime.startsWith("audio/") ||
    mediaMime.startsWith("image/") ||
    mediaMime === "application/pdf" ||
    mediaMime === "application/octet-stream"
  ) {
    throw new HubError("Hub 附件下载通道返回了损坏的字节，已拒绝保存，请稍后重试同步");
  }
  // Text-ish files come back as bodyText; re-encode to base64 bytes.
  const bytes = enc.encode(result.bodyText);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return { contentType: result.contentType, bodyBase64: btoa(binary) };
}

// Upload one image to the Hub media store (POST /api/media/upload,
// multipart, admin auth, ≤10MB) so it can ride along with a dispatch
// message via attachment_ids — executor seats then receive the actual
// picture instead of only its filename. Returns the Hub file_id.
export async function uploadHubMedia(
  ctx: Ctx,
  args: { filename: string; mimeType: string; dataBase64: string },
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
      dataBase64: args.dataBase64,
      allowedHost: new URL(baseUrl).hostname,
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
  const data = unwrap(result.status, parsed, "向 Hub 上传图片") as {
    file_id?: string;
  };
  if (!data.file_id) throw new HubError("Hub 上传图片没有返回 file_id");
  return data.file_id;
}


// 诊断用：上传一张 1px 测试图，报告 Hub 上传响应的字段形态
// （有没有公开/签名 url 字段），不回传 token。成员文件交付
// 可靠性判断靠它：只有 file_id 且下载要登录 = 成员下不了。
export async function probeHubMediaUpload(
  ctx: Ctx,
): Promise<{ fileId: string; responseKeys: string[]; urlShape: string }> {
  const config = await loadHubConfig(ctx);
  if (!hubConfigured(config) || !config) {
    throw new HubError("还没有完成 Hub 直连设置");
  }
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const png1px =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
  const attempt = async (token: string) =>
    ctx.executePrivileged(privileged.hubUpload, {
      url: `${baseUrl}/api/media/upload`,
      token,
      filename: "roundtable-probe-1px.png",
      mimeType: "image/png",
      dataBase64: png1px,
      allowedHost: new URL(baseUrl).hostname,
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
