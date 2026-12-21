// 音视频降级材料零付费验证：容器元数据解析、波形摘要、
// 降级文案口径（明示抽帧/非原片/无转写）、关键帧桶去重。
import assert from "node:assert/strict";
import {
  chooseAudioNativeSource,
  formatMediaProfile,
  isAstraModel,
  keyframeBucket,
  mediaDegradeBlock,
  mediaTokenEstimate,
  parseAudioMetadata,
  parseMediaProfile,
  parseMp4Metadata,
  waveformSummary,
} from "../server/src/mediaProfile.ts";
import {
  encodeWavPcm16,
  mixdownResample,
} from "../client/src/audioClip.ts";

function box(type, ...payloads) {
  const body = Buffer.concat(payloads.map((p) => Buffer.from(p)));
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, "ascii");
  return Buffer.concat([header, body]);
}
function mvhd(timescale, duration) {
  const body = Buffer.alloc(100);
  body.writeUInt32BE(timescale, 12);
  body.writeUInt32BE(duration, 16);
  return box("mvhd", body);
}
function tkhd(width, height) {
  const body = Buffer.alloc(84);
  body.writeUInt32BE(width * 65536, 76);
  body.writeUInt32BE(height * 65536, 80);
  return box("tkhd", body);
}
function hdlr(handler) {
  const body = Buffer.alloc(24);
  body.write(handler, 8, "ascii");
  return box("hdlr", body);
}
const moov = box(
  "moov",
  mvhd(1000, 16300),
  box("trak", tkhd(720, 1280), box("mdia", hdlr("vide"))),
  box("trak", box("mdia", hdlr("soun"))),
);
const ftyp = box("ftyp", Buffer.from("isom0000isom"));
const mdat = box("mdat", Buffer.alloc(64));

// moov 在头部（faststart）
let profile = parseMp4Metadata(new Uint8Array(Buffer.concat([ftyp, moov, mdat])));
assert.equal(profile.durationSeconds, 16.3);
assert.equal(profile.width, 720);
assert.equal(profile.height, 1280);
assert.equal(profile.hasVideo, true);
assert.equal(profile.hasAudio, true);

// moov 在尾部（D1 成片形态）：只传尾段也能解析
profile = parseMp4Metadata(new Uint8Array(Buffer.concat([mdat, moov])));
assert.equal(profile.durationSeconds, 16.3);
assert.equal(profile.hasAudio, true);

// 无音轨视频：hasAudio=false 明示静音
const silentMoov = box(
  "moov",
  mvhd(600, 18000),
  box("trak", tkhd(1080, 1920), box("mdia", hdlr("vide"))),
);
profile = parseMp4Metadata(new Uint8Array(Buffer.concat([ftyp, silentMoov])));
assert.equal(profile.durationSeconds, 30);
assert.equal(profile.hasAudio, false);

// 非 mp4 返回 null，不编造
assert.equal(parseMp4Metadata(new Uint8Array(Buffer.from("not a video at all"))), null);

// WAV 时长精确
const wav = Buffer.alloc(44);
wav.write("RIFF", 0); wav.writeUInt32LE(36 + 16000, 4); wav.write("WAVE", 8);
wav.write("fmt ", 12); wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
wav.write("data", 36); wav.writeUInt32LE(16000, 40);
profile = parseAudioMetadata(new Uint8Array(wav), 44 + 16000);
assert.equal(profile.durationSeconds, 1);

// MP3 首帧码率估算（128kbps，16000 字节约 1 秒）
const mp3 = Buffer.from([0xff, 0xfb, 0x90, 0x00, ...new Array(100).fill(0)]);
profile = parseAudioMetadata(new Uint8Array(mp3), 16000);
assert.ok(Math.abs(profile.durationSeconds - 1) < 0.01);

// 波形摘要：最响时刻与静音占比
const summary = waveformSummary([0, 0, 50, 100, 40, 0]);
assert.match(summary, /最响在约3秒/);
assert.match(summary, /静音约占50%/);
assert.equal(waveformSummary([]), "");

// 档案格式化
assert.match(
  formatMediaProfile({ durationSeconds: 95, width: 720, height: 1280, hasAudio: true }),
  /时长约1分35秒；画幅720×1280；含音轨/,
);
assert.deepEqual(parseMediaProfile(""), {});
assert.deepEqual(parseMediaProfile("{bad json"), {});

// 降级文案：vision=yes 有帧 → 明示抽帧+时间戳+非原片+无转写
let block = mediaDegradeBlock({
  filename: "d1.mp4", mimeType: "video/mp4", vision: "yes", route: "api",
  profile: { durationSeconds: 16.3, width: 720, height: 1280, hasAudio: true, waveform: [10, 80, 20] },
  frameTimes: [4, 8, 12], hasPoster: true,
});
assert.match(block, /以抽帧\+元数据形式发送/);
assert.match(block, /共4张抽帧/);
assert.match(block, /首帧约0秒、4秒、8秒、12秒/);
assert.match(block, /不是原片/);
assert.match(block, /没有转写/);
assert.match(block, /波形/);

// vision=yes 无帧 → 明示看不到 + 播放一次自动截帧
block = mediaDegradeBlock({
  filename: "d1.mp4", mimeType: "video/mp4", vision: "yes", route: "api",
  profile: {}, frameTimes: [], hasPoster: false,
});
assert.match(block, /还没有抽帧材料/);
assert.match(block, /看不到画面/);

// vision=no → 抽帧不发送，明示看不到
block = mediaDegradeBlock({
  filename: "d1.mp4", mimeType: "video/mp4", vision: "no", route: "api",
  profile: { durationSeconds: 30 }, frameTimes: [4, 8], hasPoster: true,
});
assert.match(block, /不支持视觉输入/);
assert.match(block, /抽帧图片也没有发给你/);

// 音频 → 波形+时长、无转写、听不到歌词
block = mediaDegradeBlock({
  filename: "song.mp3", mimeType: "audio/mpeg", vision: "yes", route: "api",
  profile: { durationSeconds: 60, waveform: [5, 90, 5] },
  frameTimes: [], hasPoster: false,
});
assert.match(block, /以波形\+时长形式发送/);
assert.match(block, /没有语音\/歌词转写/);

// Hub 路线 → 原件交付说明，不说抽帧
block = mediaDegradeBlock({
  filename: "d1.mp4", mimeType: "video/mp4", vision: "yes", route: "hub",
  profile: { durationSeconds: 16 }, frameTimes: [], hasPoster: true,
});
assert.match(block, /原件经 Hub 文件通道交付/);
assert.doesNotMatch(block, /抽帧/);

// 关键帧桶：2 秒去重
assert.equal(keyframeBucket(0.4), 0);
assert.equal(keyframeBucket(3.9), 2);
assert.equal(keyframeBucket(4.1), 2);
assert.equal(keyframeBucket(12), 6);

// Astra 音轨片段文案：明示 input_audio 真听 + 只发最近一个限定
block = mediaDegradeBlock({
  filename: "d1.mp4", mimeType: "video/mp4", vision: "yes", route: "api",
  profile: { durationSeconds: 16.3, audioClipSeconds: 16.3, waveform: [10, 80] },
  frameTimes: [4, 8], hasPoster: true, audioNative: true,
});
assert.match(block, /音轨片段（前16秒）另以 input_audio/);
assert.match(block, /真听这段音乐/);
assert.doesNotMatch(block, /听不到旋律歌词/);

block = mediaDegradeBlock({
  filename: "song.ogg", mimeType: "audio/ogg", vision: "yes", route: "api",
  profile: { durationSeconds: 60, audioClipSeconds: 60 },
  frameTimes: [], hasPoster: false, audioNative: true,
});
assert.match(block, /以 input_audio 原生音频块随本次请求发送/);
assert.match(block, /真听这段音频/);

// chooseAudioNativeSource：非 Astra 不发；视频认片段；音频优先原件
assert.equal(isAstraModel("gpt-6.3-astra"), true);
assert.equal(isAstraModel("gpt-6.2-sol"), false);
const videoClip = { filename: "d1.mp4", mimeType: "video/mp4", sizeBytes: 30_000_000, audioClipBlobKey: "clip1" };
const videoNoClip = { filename: "d2.mp4", mimeType: "video/mp4", sizeBytes: 30_000_000, audioClipBlobKey: "" };
const mp3File = { filename: "song.mp3", mimeType: "audio/mpeg", sizeBytes: 5_000_000, audioClipBlobKey: "clip2" };
const oggClip = { filename: "song.ogg", mimeType: "audio/ogg", sizeBytes: 5_000_000, audioClipBlobKey: "clip3" };
assert.equal(chooseAudioNativeSource([videoClip], "gpt-6.2-sol"), null);
assert.deepEqual(chooseAudioNativeSource([videoClip], "gpt-6.3-astra"),
  { index: 0, source: "video-clip", format: "wav" });
assert.equal(chooseAudioNativeSource([videoNoClip], "gpt-6.3-astra"), null);
// 最近一个优先：后面的 mp3 原件胜过前面的视频片段
assert.deepEqual(chooseAudioNativeSource([videoClip, mp3File], "gpt-6.3-astra"),
  { index: 1, source: "audio-original", format: "mp3" });
// ogg 无原件通道 → 用片段
assert.deepEqual(chooseAudioNativeSource([oggClip], "gpt-6.3-astra"),
  { index: 0, source: "audio-clip", format: "wav" });
// 超 8MB 的 mp3 原件不用，退片段
assert.deepEqual(
  chooseAudioNativeSource([{ ...mp3File, sizeBytes: 9_000_000 }], "gpt-6.3-astra"),
  { index: 0, source: "audio-clip", format: "wav" });

// token 估算：抽帧 1000/张封顶 8 + 音频 25/秒
assert.equal(mediaTokenEstimate({ label: "视频", frameCount: 4, durationSeconds: 16, audioNativeSeconds: 16 }), 4400);
assert.equal(mediaTokenEstimate({ label: "视频", frameCount: 20, durationSeconds: 60, audioNativeSeconds: 0 }), 8000);
assert.equal(mediaTokenEstimate({ label: "音频", frameCount: 0, durationSeconds: 60, audioNativeSeconds: 60 }), 1500);
assert.equal(mediaTokenEstimate({ label: "音频", frameCount: 0, durationSeconds: 60, audioNativeSeconds: 0 }), 1500);

// 音轨片段抽取纯函数：混音/重采样/截断/WAV 头
const left = new Float32Array(48000).fill(0.5);
const right = new Float32Array(48000).fill(-0.5);
const mono = mixdownResample([left, right], 48000, 16000, 60);
assert.equal(mono.length, 16000);
assert.ok(Math.abs(mono[100]) < 0.001); // 正负相消
const loud = mixdownResample([new Float32Array(48000 * 90).fill(0.25)], 48000, 16000, 60);
assert.equal(loud.length, 16000 * 60); // 截前 60 秒
const wavBytes = encodeWavPcm16(new Float32Array([0, 0.5, -0.5, 1]), 16000);
assert.equal(String.fromCharCode(...wavBytes.subarray(0, 4)), "RIFF");
assert.equal(String.fromCharCode(...wavBytes.subarray(8, 12)), "WAVE");
assert.equal(wavBytes.length, 44 + 8);
const wavView = new DataView(wavBytes.buffer);
assert.equal(wavView.getUint32(24, true), 16000);
assert.equal(wavView.getInt16(44 + 2, true), Math.round(0.5 * 32767));

// 接线断言（静态）：字节到齐即后台抽帧/抽音轨不等播放；
// 服务端派发带 input_audio 与抽帧图片块，预览明示形式。
import { readFileSync } from "node:fs";
const appSource = readFileSync(new URL("../client/src/App.tsx", import.meta.url), "utf8");
assert.ok(appSource.includes("extractMediaMaterials(url)"), "字节到齐触发后台抽取");
assert.ok(appSource.includes("extractMediaMaterials(objectUrl)"), "缓存命中也触发后台抽取");
assert.ok(appSource.includes("mediaExtractChain"), "后台抽取全局串行");
const actionsSource = readFileSync(new URL("../server/src/actions.ts", import.meta.url), "utf8");
assert.ok(actionsSource.includes('type: "input_audio"'), "Astra 派发带 input_audio 块");
assert.ok(actionsSource.includes("chooseAudioNativeSource(mediaAttachments"), "派发选最近音视频原生音频");
assert.ok(appSource.includes("音轨片段以 input_audio 发送可真听"), "发送预览明示 input_audio");

console.log("check-media-profile: all assertions passed");
