// 音轨片段抽取（纯函数，可零付费断言）：客户端 WebAudio 解码
// 音视频后，把前 60 秒混成单声道、重采样到 16kHz、编码成
// 16-bit PCM WAV 回存空间；Astra 派发时以 input_audio 原生块
// 发送，模型能真听配乐/人声（中转 Files API 未启用，官方
// video_read 托管路径走不通，这是客户端模式的等价执行）。

export const AUDIO_CLIP_SAMPLE_RATE = 16000;
export const AUDIO_CLIP_MAX_SECONDS = 60;

// 多声道混单声道 + 线性插值重采样 + 截前 maxSeconds 秒。
export function mixdownResample(
  channels: Float32Array[],
  sampleRate: number,
  targetRate: number = AUDIO_CLIP_SAMPLE_RATE,
  maxSeconds: number = AUDIO_CLIP_MAX_SECONDS,
): Float32Array {
  if (channels.length === 0 || sampleRate <= 0 || targetRate <= 0) {
    return new Float32Array(0);
  }
  const sourceLength = Math.min(
    channels[0]?.length ?? 0,
    Math.floor(sampleRate * maxSeconds),
  );
  if (sourceLength === 0) return new Float32Array(0);
  const outLength = Math.max(1, Math.floor((sourceLength / sampleRate) * targetRate));
  const out = new Float32Array(outLength);
  const ratio = sampleRate / targetRate;
  for (let i = 0; i < outLength; i += 1) {
    const position = i * ratio;
    const base = Math.floor(position);
    const fraction = position - base;
    let sum = 0;
    for (const channel of channels) {
      const current = channel[base] ?? 0;
      const next = channel[Math.min(base + 1, sourceLength - 1)] ?? current;
      sum += current + (next - current) * fraction;
    }
    out[i] = Math.max(-1, Math.min(1, sum / channels.length));
  }
  return out;
}

// 16-bit PCM WAV 编码（44 字节头，单声道）。
export function encodeWavPcm16(
  samples: Float32Array,
  sampleRate: number = AUDIO_CLIP_SAMPLE_RATE,
): Uint8Array {
  const dataBytes = samples.length * 2;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  const writeText = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      bytes[offset + i] = text.charCodeAt(i);
    }
  };
  writeText(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // 单声道
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byteRate
  view.setUint16(32, 2, true); // blockAlign
  view.setUint16(34, 16, true); // bitsPerSample
  writeText(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
  }
  return bytes;
}
