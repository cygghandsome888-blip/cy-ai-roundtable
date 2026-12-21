// 音视频附件的降级材料（2026-12-21 Wang：OpenAI 座位说只收到
// 附件信息、没收到音视频本体）。外部 API 座位走 OpenAI 兼容
// chat 接口，只有图片内容块，没有音视频本体通道；旧组装只给
// 一句「本体没有发给你」的占位，模型只能拒绝评价。
//
// 降级材料 = 抽帧图片（首帧海报 + 客户端播放时截的关键帧，
// 带时间戳，随请求以图片内容块发送）+ 容器元数据（时长/画幅/
// 音轨，服务端解析 moov/音频头）+ 波形摘要（客户端 WebAudio
// 解码算每秒 RMS 回存）。没有语音转写通道，如实标注无转写；
// 绝不假装模型看过/听过原片。Hub 的 Muse 成员走原件交付，
// 不用这套降级文案。

export type MediaProfile = {
durationSeconds?: number;
width?: number;
height?: number;
hasVideo?: boolean;
hasAudio?: boolean;
// 每秒 RMS 响度 0-100（客户端解码算出；视频指音轨）。
waveform?: number[];
// 音轨片段时长（秒）：客户端解码抽出的 16kHz 单声道 WAV
// （前 60 秒）存 attachments.audio_clip_blob_key，Astra 派发
// 以 input_audio 原生块发送——这是它真听音乐/人声的通道。
audioClipSeconds?: number;
source?: string;
};

export function parseMediaProfile(json: string): MediaProfile {
if (!json) return {};
try {
const parsed = JSON.parse(json) as Record<string, unknown>;
const profile: MediaProfile = {};
if (typeof parsed.durationSeconds === "number" && parsed.durationSeconds > 0) {
profile.durationSeconds = parsed.durationSeconds;
}
if (typeof parsed.width === "number" && parsed.width > 0) profile.width = parsed.width;
if (typeof parsed.height === "number" && parsed.height > 0) profile.height = parsed.height;
if (typeof parsed.hasVideo === "boolean") profile.hasVideo = parsed.hasVideo;
if (typeof parsed.hasAudio === "boolean") profile.hasAudio = parsed.hasAudio;
if (Array.isArray(parsed.waveform)) {
profile.waveform = parsed.waveform
.filter((v): v is number => typeof v === "number" && Number.isFinite(v))
.slice(0, 600)
.map((v) => Math.max(0, Math.min(100, Math.round(v))));
}
if (typeof parsed.audioClipSeconds === "number" && parsed.audioClipSeconds > 0) {
profile.audioClipSeconds = Math.min(61, parsed.audioClipSeconds);
}
if (typeof parsed.source === "string") profile.source = parsed.source;
return profile;
} catch {
return {};
}
}

export function mergeMediaProfile(
existing: MediaProfile,
incoming: MediaProfile,
): MediaProfile {
return {
...existing,
...Object.fromEntries(
Object.entries(incoming).filter(([, v]) => v!== undefined),
),
};
}

export function formatMediaDuration(seconds: number): string {
const total = Math.round(seconds);
const minutes = Math.floor(total / 60);
const rest = total % 60;
return minutes > 0? `${minutes}分${rest}秒`: `${rest}秒`;
}

const WAVEFORM_BARS = "▁▂▃▄▅▆▇█";

// 波形摘要：每秒一条响度柱（超长音频按比例抽样到 60 柱）+
// 最响时刻 + 静音占比。给模型判断节奏/卡点/静音段用，不冒充
// 转写——听不到旋律歌词就明说。
export function waveformSummary(waveform: number[]): string {
if (waveform.length === 0) return "";
const maxBars = 60;
const step = Math.max(1, Math.ceil(waveform.length / maxBars));
let bars = "";
for (let i = 0; i < waveform.length; i += step) {
const slice = waveform.slice(i, i + step);
const peak = Math.max(...slice);
const level = Math.min(
WAVEFORM_BARS.length - 1,
Math.floor((peak / 100) * WAVEFORM_BARS.length),
);
bars += WAVEFORM_BARS[level];
}
let loudestSecond = 0;
waveform.forEach((v, i) => {
if (v > (waveform[loudestSecond]?? 0)) loudestSecond = i;
});
const silent = waveform.filter((v) => v <= 2).length;
const silentPct = Math.round((silent / waveform.length) * 100);
return `波形（每柱约${step}秒响度）：${bars}；最响在约${loudestSecond}秒，静音约占${silentPct}%`;
}

export function formatMediaProfile(profile: MediaProfile): string {
const parts: string[] = [];
if (profile.durationSeconds) {
parts.push(`时长约${formatMediaDuration(profile.durationSeconds)}`);
}
if (profile.width && profile.height) {
parts.push(`画幅${profile.width}×${profile.height}`);
}
if (profile.hasAudio === true) parts.push("含音轨");
if (profile.hasAudio === false) parts.push("无音轨（静音）");
if (profile.waveform && profile.waveform.length > 0) {
parts.push(waveformSummary(profile.waveform));
}
return parts.join("；");
}

// ---- 容器元数据解析（服务端，只读文件头/尾，不解码） ----------

function boxTypeAt(data: Uint8Array, offset: number): string {
return String.fromCharCode(
data[offset + 4]?? 0,
data[offset + 5]?? 0,
data[offset + 6]?? 0,
data[offset + 7]?? 0,
);
}

// 在一段字节里找 moov 并解析 mvhd 时长 / tkhd 画幅 / hdlr 轨道。
// moov 在头部（faststart）时传文件头，在尾部时传文件尾，任一
// 段命中即可；两段都试由调用方负责。
export function parseMp4Metadata(data: Uint8Array): MediaProfile | null {
const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
const u32 = (offset: number) =>
offset + 4 <= data.length? view.getUint32(offset): 0;
// 顶层找 moov（段内偏移扫描，盒子大小不可信时逐字节找签名
// 兜底：尾段截取时 moov 起点不在段首对齐位置也可能）。
let moovStart = -1;
let moovSize = 0;
let offset = 0;
while (offset + 8 <= data.length) {
let size = u32(offset);
const type = boxTypeAt(data, offset);
let header = 8;
if (size === 1) {
if (offset + 16 > data.length) break;
size = Number(view.getBigUint64(offset + 8));
header = 16;
} else if (size === 0) {
size = data.length - offset;
}
if (size < header) break;
if (type === "moov") {
moovStart = offset;
moovSize = Math.min(size, data.length - offset);
break;
}
offset += size;
}
if (moovStart < 0) {
// 尾段可能从 moov 中间截起：找 "moov" 签名且前面 4 字节
// 是合理盒子大小。
for (let i = 4; i + 4 <= data.length; i += 1) {
if (
data[i] === 0x6d && data[i + 1] === 0x6f &&
data[i + 2] === 0x6f && data[i + 3] === 0x76
) {
const size = u32(i - 4);
if (size >= 8 && size <= 64 * 1024 * 1024) {
moovStart = i - 4;
moovSize = Math.min(size, data.length - moovStart);
break;
}
}
}
}
if (moovStart < 0) return null;
const profile: MediaProfile = { source: "container"};
const moovEnd = moovStart + moovSize;
const containers = new Set(["moov", "trak", "mdia"]);
const walk = (start: number, end: number, depth: number): void => {
let at = start;
while (at + 8 <= end && depth < 5) {
let size = u32(at);
const type = boxTypeAt(data, at);
let header = 8;
if (size === 1) {
if (at + 16 > end) return;
size = Number(view.getBigUint64(at + 8));
header = 16;
} else if (size === 0) {
size = end - at;
}
if (size < header) return;
const boxEnd = Math.min(at + size, end);
if (type === "mvhd") {
const version = data[at + header]?? 0;
const body = at + header + 4;
if (version === 1 && body + 28 <= boxEnd) {
const timescale = u32(body + 16);
const duration = Number(view.getBigUint64(body + 20));
if (timescale > 0 && duration > 0) {
profile.durationSeconds = duration / timescale;
}
} else if (version === 0 && body + 16 <= boxEnd) {
const timescale = u32(body + 8);
const duration = u32(body + 12);
if (timescale > 0 && duration > 0) {
profile.durationSeconds = duration / timescale;
}
}
} else if (type === "tkhd" && boxEnd - at >= 16) {
const width = u32(boxEnd - 8) / 65536;
const height = u32(boxEnd - 4) / 65536;
if (width > 0 && height > 0 &&!profile.width) {
profile.width = Math.round(width);
profile.height = Math.round(height);
}
} else if (type === "hdlr" && at + header + 12 <= boxEnd) {
const handler = String.fromCharCode(
data[at + header + 8]?? 0,
data[at + header + 9]?? 0,
data[at + header + 10]?? 0,
data[at + header + 11]?? 0,
);
if (handler === "vide") profile.hasVideo = true;
if (handler === "soun") profile.hasAudio = true;
} else if (containers.has(type)) {
walk(at + header, boxEnd, depth + 1);
}
at += size;
}
};
walk(moovStart, moovEnd, 0);
if (
!profile.durationSeconds &&
!profile.width &&
profile.hasVideo === undefined &&
profile.hasAudio === undefined
) {
return null;
}
if (profile.hasVideo && profile.hasAudio === undefined) {
profile.hasAudio = false;
}
return profile;
}

// 音频头解析：WAV 精确时长；MP3 按首帧码率估算；其余（ogg/
// flac/aac）返回 null，时长由客户端解码回存补齐。
export function parseAudioMetadata(
head: Uint8Array,
totalBytes: number,
): MediaProfile | null {
const text = (start: number, length: number) =>
String.fromCharCode(...head.subarray(start, start + length));
if (head.length >= 44 && text(0, 4) === "RIFF" && text(8, 4) === "WAVE") {
const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
// 找 fmt 块的 byteRate 与 data 块大小。
let byteRate = 0;
let dataBytes = 0;
let at = 12;
while (at + 8 <= head.length) {
const type = text(at, 4);
const size = view.getUint32(at + 4, true);
if (type === "fmt " && at + 8 + 12 <= head.length) {
byteRate = view.getUint32(at + 8 + 8, true);
}
if (type === "data") {
dataBytes = size === 0xffffffff? totalBytes - at - 8: size;
break;
}
if (size < 0) break;
at += 8 + size + (size % 2);
}
if (byteRate > 0 && dataBytes > 0) {
return {
durationSeconds: dataBytes / byteRate,
hasAudio: true,
source: "container",
};
}
return null;
}
// MP3：跳过 ID3v2，找首个帧头估码率。
let at = 0;
if (head.length >= 10 && text(0, 3) === "ID3") {
const size =
((head[6]?? 0) & 0x7f) * 0x200000 +
((head[7]?? 0) & 0x7f) * 0x4000 +
((head[8]?? 0) & 0x7f) * 0x80 +
((head[9]?? 0) & 0x7f);
at = 10 + size;
}
const bitratesV1L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
for (let i = at; i + 4 <= head.length && i < at + 4096; i += 1) {
if (head[i] === 0xff && ((head[i + 1]?? 0) & 0xe0) === 0xe0) {
const bitrateIndex = ((head[i + 2]?? 0) >> 4) & 0x0f;
const kbps = bitratesV1L3[bitrateIndex]?? 0;
if (kbps > 0 && totalBytes > i) {
return {
durationSeconds: ((totalBytes - i) * 8) / (kbps * 1000),
hasAudio: true,
source: "container-estimate",
};
}
}
}
return null;
}

// ---- 降级文案（组装文本与预览同一口径） -----------------------

export type MediaDegradeInfo = {
filename: string;
mimeType: string;
vision: "yes" | "no" | "unknown";
route: "api" | "hub";
profile: MediaProfile;
// 已保存关键帧的时间戳（秒，升序，不含首帧海报）。
frameTimes: number[];
hasPoster: boolean;
// Astra 系型号且有可发的原生音频（视频音轨片段 / 音频片段 /
// wav·mp3 原件）：派发带 input_audio 块，模型能真听。多个
// 音视频时只发最近一个，文案须带这个限定。
audioNative?: boolean;
};

// Astra 系型号判定（原生音频 input_audio 通道；原生视频
// video_read 需托管文件，中转 Files API 未启用走不通，
// 2026-12-21 零付费探针实证，见 DATA-PLAN）。
export function isAstraModel(modelName: string): boolean {
return /astra/i.test(modelName);
}

export type AudioNativeCandidate = {
filename: string;
mimeType: string;
sizeBytes: number;
audioClipBlobKey: string;
};

export type AudioNativeChoice = {
index: number;
source: "video-clip" | "audio-clip" | "audio-original";
format: "wav" | "mp3";
};

// 选本次派发要发的原生音频（只发最近一个音视频，控成本）：
// 视频只认抽出的音轨片段；音频优先 wav/mp3 原件（≤8MB、
// 全长），否则用抽出的片段。非 Astra 不发（其他座位接口
// 未登记 input_audio，硬发会被拒并连累抽帧一起被剥）。
export function chooseAudioNativeSource(
candidates: AudioNativeCandidate[],
modelName: string,
): AudioNativeChoice | null {
if (!isAstraModel(modelName)) return null;
for (let index = candidates.length - 1; index >= 0; index -= 1) {
const candidate = candidates[index];
if (!candidate) continue;
const label = mediaKindLabel(candidate.mimeType, candidate.filename);
if (label === "视频" && candidate.audioClipBlobKey) {
return { index, source: "video-clip", format: "wav" };
}
if (label === "音频") {
if (
candidate.sizeBytes > 0 &&
candidate.sizeBytes <= 8 * 1024 * 1024 &&
/\.(wav|mp3)$/i.test(candidate.filename)
) {
return {
index,
source: "audio-original",
format: candidate.filename.toLowerCase().endsWith(".wav") ? "wav" : "mp3",
};
}
if (candidate.audioClipBlobKey) {
return { index, source: "audio-clip", format: "wav" };
}
}
}
return null;
}

// 音视频材料 token 粗估（发送预览/预算同一口径）：抽帧按
// 图片约 1000/张（至多 8 张/视频），原生音频按约 25/秒。
export function mediaTokenEstimate(info: {
label: "视频" | "音频";
frameCount: number;
durationSeconds: number;
audioNativeSeconds: number;
}): number {
if (info.label === "视频") {
return (
Math.min(8, Math.max(0, info.frameCount)) * 1000 +
Math.min(1500, Math.round(Math.max(0, info.audioNativeSeconds) * 25))
);
}
const seconds = info.audioNativeSeconds > 0 ? info.audioNativeSeconds : info.durationSeconds;
return Math.min(15000, Math.round(Math.max(0, seconds) * 25));
}

export function mediaKindLabel(mimeType: string, filename: string): "视频" | "音频" | null {
const mime = mimeType.toLowerCase();
if (mime.startsWith("video/")) return "视频";
if (mime.startsWith("audio/")) return "音频";
const ext = filename.split(".").pop()?.toLowerCase()?? "";
if (["mp4", "mov", "webm", "m4v"].includes(ext)) return "视频";
if (["mp3", "wav", "m4a", "ogg", "aac", "flac"].includes(ext)) return "音频";
return null;
}

export function mediaDegradeBlock(info: MediaDegradeInfo): string {
  const label = mediaKindLabel(info.mimeType, info.filename) ?? "媒体";
  const profileText = formatMediaProfile(info.profile);
  const profilePart = profileText ? `${profileText}。` : "";
  if (info.route === "hub") {
    return `【${label}附件：${info.filename}（${info.mimeType}。${profilePart}原件经 Hub 文件通道交付，见派发说明里的 file_id 与 hubctl fetch 命令，取到工作区后校验 sha256 再看/听；没取到原件前不要根据文件名猜测内容）】`;
  }
  if (label === "视频") {
    const frameCount = info.frameTimes.length + (info.hasPoster ? 1 : 0);
    const clipSeconds = Math.round(info.profile.audioClipSeconds ?? 0);
    const audioPart = info.audioNative
      ? `音轨片段（前${clipSeconds > 0 ? clipSeconds : 60}秒）另以 input_audio 原生音频块随请求发送（多个音视频时只发最近一个，以请求开头的材料说明为准），你可以真听这段音乐/人声、评价配乐与卡点；片段之外的部分听不到`
      : "音轨没有转写、也没有音频块，听不到旋律歌词，只能依据波形文字判断节奏强弱";
    if (info.vision === "yes" && frameCount > 0) {
      const times = [
        ...(info.hasPoster ? ["首帧约0秒"] : []),
        ...info.frameTimes.map((t) => `${Math.round(t)}秒`),
      ].join("、");
      return `【视频附件：${info.filename}（${info.mimeType}。${profilePart}视频本体无法经 API 发送，以抽帧+元数据形式发送：共${frameCount}张抽帧图片随本次请求以图片内容块一同发送（${times}，顺序见请求开头的图片送达说明）。你看到的是抽帧不是原片：可以评价构图/人物/姿势/封面，动作连贯性只能依据抽帧间隔推断并明说不确定，不要假装看过原片。${audioPart}）】`;
    }
    if (info.vision === "yes") {
      return `【视频附件：${info.filename}（${info.mimeType}。${profilePart}视频本体无法经 API 发送，且这个视频还没有抽帧材料（在空间里播放一次会自动截取关键帧，之后派发会带上）；这次你看不到画面，请明确说明，不要根据文件名猜测内容。${audioPart}）】`;
    }
    return `【视频附件：${info.filename}（${info.mimeType}。${profilePart}视频本体无法经 API 发送，你这个型号${info.vision === "no" ? "不支持视觉输入" : "未登记视觉能力"}，抽帧图片也没有发给你，你看不到画面；只能依据上面的时长/画幅/波形文字信息判断，请明确说明看不到，不要假装看过。${audioPart}）】`;
  }
  const hasWaveform = (info.profile.waveform?.length ?? 0) > 0;
  if (info.audioNative) {
    return `【音频附件：${info.filename}（${info.mimeType}。${profilePart}以 input_audio 原生音频块随本次请求发送（多个音视频时只发最近一个，以请求开头的材料说明为准），你可以真听这段音频、评价旋律/演唱/歌词；${hasWaveform ? "波形文字是辅助材料。" : ""}若你那边确实没收到音频块，请明确说明没收到，不要假装听过）】`;
  }
  return `【音频附件：${info.filename}（${info.mimeType}。${profilePart}音频本体无法经 API 发送，以${hasWaveform ? "波形+时长" : "时长等元数据"}形式发送，没有语音/歌词转写，你听不到旋律与歌词；可以依据波形判断节奏强弱与静音段，评价音色/演唱/歌词时请明确说明听不到，不要假装听过）】`;
}

// 关键帧时间桶：2 秒一桶去重，同一位置不重复存。
export function keyframeBucket(timeSeconds: number): number {
return Math.max(0, Math.round(timeSeconds / 2));
}
