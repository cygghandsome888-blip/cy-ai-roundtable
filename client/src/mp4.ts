// MP4（普通 moov+mdat）→ fragmented MP4 转封装，供
// MediaSource / ManagedMediaSource 喂流播放。
//
// 为什么需要它：iOS WKWebView 里 <video> 播 blob: objectURL 与
// 空间 blob 直链都会被 AVFoundation 拒绝（2026-12-20 Wang 真机
// 实证：黑屏 +「在线解码不了」，而同一文件字节完好、H.264/AAC、
// Muse 原生播放流畅）。iOS 17.1+ 的 ManagedMediaSource 是网页
// 里喂内存字节给系统解码器的正规通道，但它只吃 fragmented MP4
// （init segment + moof/mdat），成员交付的普通 MP4 必须先转封装。
// 这里只重排容器、不重编码：样本字节原样拷贝，画质零损失。
//
// 只支持单视频轨（avc1/H.264）+ 可选单音频轨（mp4a/AAC）的
// 普通 MP4；结构不合规时返回 null，调用方降级到 blob/直链。

export type Fmp4Stream = {
  mimeType: string;
  init: Uint8Array;
  segments: Uint8Array[];
  durationSeconds: number;
};

type Box = { type: string; start: number; size: number; header: number };

// 样本数硬上限：文件里的 count 都是不可信 u32，没有边界校验时
// 合成 stts count=1、n=0xFFFFFFFF 能让展开循环卡死主线程并
// 打爆内存。每个变长表另按盒子物理剩余字节校验条目数上限。
const MAX_SAMPLES = 2_000_000;

function tableCountFits(box: Box, count: number, entryBytes: number, prefixBytes = 8): boolean {
  const boxEnd = box.start + box.size;
  const capacity = Math.floor((boxEnd - box.start - box.header - prefixBytes) / entryBytes);
  return count <= capacity;
}

function readBoxes(
  data: Uint8Array,
  start: number,
  end: number,
): Box[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const boxes: Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = view.getUint32(offset);
    const type = String.fromCharCode(
      data[offset + 4] ?? 0,
      data[offset + 5] ?? 0,
      data[offset + 6] ?? 0,
      data[offset + 7] ?? 0,
    );
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) break;
      size = Number(view.getBigUint64(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end + 8) break;
    boxes.push({ type, start: offset, size: Math.min(size, end - offset), header });
    offset += size;
  }
  return boxes;
}

function findBox(
  data: Uint8Array,
  start: number,
  end: number,
  type: string,
): Box | null {
  return readBoxes(data, start, end).find((box) => box.type === type) ?? null;
}

function u32(data: Uint8Array, offset: number): number {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(
    offset,
  );
}

type Sample = {
  offset: number;
  size: number;
  duration: number;
  decodeTime: number;
  cto: number;
  sync: boolean;
};

type Track = {
  id: number;
  handler: string;
  timescale: number;
  duration: number;
  width: number;
  height: number;
  stsd: Uint8Array;
  hdlr: Uint8Array;
  mediaHeader: Uint8Array | null;
  codec: string;
  samples: Sample[];
};

function parseTrack(data: Uint8Array, trak: Box, totalSize: number = data.length): Track | null {
  const end = trak.start + trak.size;
  const tkhd = findBox(data, trak.start + trak.header, end, "tkhd");
  const mdia = findBox(data, trak.start + trak.header, end, "mdia");
  if (!tkhd || !mdia) return null;
  const tkhdVersion = data[tkhd.start + tkhd.header] ?? 0;
  const trackId = u32(
    data,
    tkhd.start + tkhd.header + 4 + (tkhdVersion === 1 ? 16 : 8),
  );
  const width = u32(data, tkhd.start + tkhd.size - 8) / 65536;
  const height = u32(data, tkhd.start + tkhd.size - 4) / 65536;

  const mdiaEnd = mdia.start + mdia.size;
  const mdhd = findBox(data, mdia.start + mdia.header, mdiaEnd, "mdhd");
  const hdlr = findBox(data, mdia.start + mdia.header, mdiaEnd, "hdlr");
  const minf = findBox(data, mdia.start + mdia.header, mdiaEnd, "minf");
  if (!mdhd || !hdlr || !minf) return null;
  const mdhdVersion = data[mdhd.start + mdhd.header] ?? 0;
  const mdhdBody = mdhd.start + mdhd.header + 4;
  const timescale = u32(data, mdhdBody + (mdhdVersion === 1 ? 16 : 8));
  const duration =
    mdhdVersion === 1
      ? Number(
          new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(
            mdhdBody + 20,
          ),
        )
      : u32(data, mdhdBody + 12);
  const handler = String.fromCharCode(
    data[hdlr.start + hdlr.header + 8] ?? 0,
    data[hdlr.start + hdlr.header + 9] ?? 0,
    data[hdlr.start + hdlr.header + 10] ?? 0,
    data[hdlr.start + hdlr.header + 11] ?? 0,
  );
  // 字幕/时间码/元数据等附加轨直接跳过（主循环 continue），
  // 不因一条不支持的轨放弃整个转封装。
  if (handler !== "vide" && handler !== "soun") return null;

  const minfEnd = minf.start + minf.size;
  const stbl = findBox(data, minf.start + minf.header, minfEnd, "stbl");
  if (!stbl) return null;
  const mediaHeaderBox =
    findBox(data, minf.start + minf.header, minfEnd, "vmhd") ??
    findBox(data, minf.start + minf.header, minfEnd, "smhd");
  const stblEnd = stbl.start + stbl.size;
  const stsd = findBox(data, stbl.start + stbl.header, stblEnd, "stsd");
  const stts = findBox(data, stbl.start + stbl.header, stblEnd, "stts");
  const ctts = findBox(data, stbl.start + stbl.header, stblEnd, "ctts");
  const stsc = findBox(data, stbl.start + stbl.header, stblEnd, "stsc");
  const stsz = findBox(data, stbl.start + stbl.header, stblEnd, "stsz");
  const stco =
    findBox(data, stbl.start + stbl.header, stblEnd, "stco") ??
    findBox(data, stbl.start + stbl.header, stblEnd, "co64");
  const stss = findBox(data, stbl.start + stbl.header, stblEnd, "stss");
  if (!stsd || !stts || !stsc || !stsz || !stco) return null;

  // 先预读 stsz 头定样本数上限：后续每个表的展开都不能超过它。
  if (stsz.start + stsz.header + 12 > stsz.start + stsz.size) return null;
  const stszSampleSize = u32(data, stsz.start + stsz.header + 4);
  const stszCount = u32(data, stsz.start + stsz.header + 8);
  if (stszCount === 0 || stszCount > MAX_SAMPLES) return null;
  if (stszSampleSize === 0 && !tableCountFits(stsz, stszCount, 4, 12)) return null;

  // stsd 第一条 entry 决定 codec 字符串。
  if (stsd.start + stsd.header + 8 > stsd.start + stsd.size) return null;
  const entryCount = u32(data, stsd.start + stsd.header + 4);
  if (entryCount < 1) return null;
  const entryStart = stsd.start + stsd.header + 8;
  if (entryStart + 8 > stsd.start + stsd.size || entryStart + 8 > data.length) return null;
  const entryType = String.fromCharCode(
    data[entryStart + 4] ?? 0,
    data[entryStart + 5] ?? 0,
    data[entryStart + 6] ?? 0,
    data[entryStart + 7] ?? 0,
  );
  let codec = "";
  const entrySize = u32(data, entryStart);
  if (entrySize < 8) return null;
  const entryEnd = Math.min(entryStart + entrySize, stsd.start + stsd.size, data.length);
  if (entryType === "avc1" || entryType === "avc3") {
    for (let i = entryStart; i + 8 <= entryEnd; i += 1) {
      if (
        data[i + 4] === 0x61 && // a
        data[i + 5] === 0x76 && // v
        data[i + 6] === 0x63 && // c
        data[i + 7] === 0x43 // C
      ) {
        const hex = (v: number) => v.toString(16).padStart(2, "0").toUpperCase();
        // avcC body: configurationVersion(1) profile compat level。
        codec = `avc1.${hex(data[i + 9] ?? 0)}${hex(data[i + 10] ?? 0)}${hex(data[i + 11] ?? 0)}`;
        break;
      }
    }
    if (!codec) return null;
  } else if (entryType === "mp4a") {
    // esds 里找 DecoderConfigDescriptor(0x04) 的 objectTypeIndication
    // 与 DecSpecificInfo(0x05) 的 AudioSpecificConfig 首字节。
    let objectType = 0x40;
    let audioObjectType = 2;
    for (let i = entryStart; i + 8 <= entryEnd; i += 1) {
      if (
        data[i + 4] === 0x65 && // e
        data[i + 5] === 0x73 && // s
        data[i + 6] === 0x64 && // d
        data[i + 7] === 0x73 // s
      ) {
        let p = i + 8 + 4; // 跳过 version/flags
        const readDescriptor = (): { tag: number; size: number; body: number } | null => {
          if (p >= entryEnd) return null;
          const tag = data[p] ?? 0;
          p += 1;
          let size = 0;
          for (let n = 0; n < 4; n += 1) {
            const byte = data[p] ?? 0;
            p += 1;
            size = (size << 7) | (byte & 0x7f);
            if ((byte & 0x80) === 0) break;
          }
          return { tag, size, body: p };
        };
        const es = readDescriptor();
        if (es && es.tag === 0x03) {
          p = es.body + 3; // ES_ID(2) + flags(1)，无可选字段时成立
          const decoderConfig = readDescriptor();
          if (decoderConfig && decoderConfig.tag === 0x04) {
            objectType = data[decoderConfig.body] ?? 0x40;
            p = decoderConfig.body + 13;
            const specific = readDescriptor();
            if (specific && specific.tag === 0x05) {
              audioObjectType = (data[specific.body] ?? 0x10) >> 3;
            }
          }
        }
        break;
      }
    }
    codec = `mp4a.${objectType.toString(16)}.${audioObjectType}`;
  } else {
    return null;
  }

  // 样本表展开。
  const durations: number[] = [];
  {
    const count = u32(data, stts.start + stts.header + 4);
    if (!tableCountFits(stts, count, 8)) return null;
    const boxEnd = stts.start + stts.size;
    let p = stts.start + stts.header + 8;
    for (let i = 0; i < count; i += 1) {
      if (p + 8 > boxEnd) return null;
      const n = u32(data, p);
      const delta = u32(data, p + 4);
      if (durations.length + n > stszCount) return null;
      for (let j = 0; j < n; j += 1) durations.push(delta);
      p += 8;
    }
  }
  const ctos: number[] = new Array(durations.length).fill(0);
  if (ctts) {
    const version = data[ctts.start + ctts.header] ?? 0;
    const count = u32(data, ctts.start + ctts.header + 4);
    if (!tableCountFits(ctts, count, 8)) return null;
    const boxEnd = ctts.start + ctts.size;
    let p = ctts.start + ctts.header + 8;
    let index = 0;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    for (let i = 0; i < count; i += 1) {
      if (p + 8 > boxEnd) return null;
      const n = u32(data, p);
      if (index + n > stszCount && index < ctos.length) {
        // cto 展开同样不能超过样本数；超出部分截断前先判畸形。
        if (n > stszCount) return null;
      }
      const offset =
        version === 1 ? view.getInt32(p + 4) : u32(data, p + 4);
      for (let j = 0; j < n && index < ctos.length; j += 1) {
        ctos[index] = offset;
        index += 1;
      }
      p += 8;
    }
  }
  const sizes: number[] = [];
  {
    if (stszSampleSize > 0) {
      for (let i = 0; i < stszCount; i += 1) sizes.push(stszSampleSize);
    } else {
      const boxEnd = stsz.start + stsz.size;
      let p = stsz.start + stsz.header + 12;
      for (let i = 0; i < stszCount; i += 1) {
        if (p + 4 > boxEnd) return null;
        sizes.push(u32(data, p));
        p += 4;
      }
    }
  }
  const chunkOffsets: number[] = [];
  {
    const count = u32(data, stco.start + stco.header + 4);
    const entryBytes = stco.type === "co64" ? 8 : 4;
    if (count > MAX_SAMPLES || !tableCountFits(stco, count, entryBytes)) return null;
    const boxEnd = stco.start + stco.size;
    let p = stco.start + stco.header + 8;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    for (let i = 0; i < count; i += 1) {
      if (p + entryBytes > boxEnd) return null;
      if (stco.type === "co64") {
        chunkOffsets.push(Number(view.getBigUint64(p)));
        p += 8;
      } else {
        chunkOffsets.push(u32(data, p));
        p += 4;
      }
    }
  }
  const stscEntries: { firstChunk: number; samplesPerChunk: number }[] = [];
  {
    const count = u32(data, stsc.start + stsc.header + 4);
    if (count > MAX_SAMPLES || !tableCountFits(stsc, count, 12)) return null;
    const boxEnd = stsc.start + stsc.size;
    let p = stsc.start + stsc.header + 8;
    for (let i = 0; i < count; i += 1) {
      if (p + 12 > boxEnd) return null;
      stscEntries.push({
        firstChunk: u32(data, p),
        samplesPerChunk: u32(data, p + 4),
      });
      p += 12;
    }
  }
  const syncSet = new Set<number>();
  if (stss) {
    const count = u32(data, stss.start + stss.header + 4);
    if (count > stszCount || !tableCountFits(stss, count, 4)) return null;
    const boxEnd = stss.start + stss.size;
    let p = stss.start + stss.header + 8;
    for (let i = 0; i < count; i += 1) {
      if (p + 4 > boxEnd) return null;
      syncSet.add(u32(data, p));
      p += 4;
    }
  }

  const sampleCount = Math.min(durations.length, sizes.length);
  if (sampleCount === 0 || timescale === 0) return null;
  const samples: Sample[] = [];
  let sampleIndex = 0;
  let decodeTime = 0;
  for (let chunk = 0; chunk < chunkOffsets.length && sampleIndex < sampleCount; chunk += 1) {
    let samplesPerChunk = 0;
    for (const entry of stscEntries) {
      if (entry.firstChunk <= chunk + 1) samplesPerChunk = entry.samplesPerChunk;
    }
    let offset = chunkOffsets[chunk] ?? 0;
    for (let s = 0; s < samplesPerChunk && sampleIndex < sampleCount; s += 1) {
      const size = sizes[sampleIndex] ?? 0;
      const sampleDuration = durations[sampleIndex] ?? 0;
      if (offset + size > totalSize) return null;
      samples.push({
        offset,
        size,
        duration: sampleDuration,
        decodeTime,
        cto: ctos[sampleIndex] ?? 0,
        sync: syncSet.size === 0 || syncSet.has(sampleIndex + 1),
      });
      offset += size;
      decodeTime += sampleDuration;
      sampleIndex += 1;
    }
  }
  if (samples.length !== sampleCount) return null;

  return {
    id: trackId,
    handler,
    timescale,
    duration,
    width,
    height,
    stsd: data.slice(stsd.start, stsd.start + stsd.size),
    hdlr: data.slice(hdlr.start, hdlr.start + hdlr.size),
    mediaHeader: mediaHeaderBox
      ? data.slice(mediaHeaderBox.start, mediaHeaderBox.start + mediaHeaderBox.size)
      : null,
    codec,
    samples,
  };
}

// ---- box 写入小工具 ----
class BoxWriter {
  private parts: Uint8Array[] = [];
  private length = 0;
  raw(bytes: Uint8Array): this {
    this.parts.push(bytes);
    this.length += bytes.length;
    return this;
  }
  u8(v: number): this {
    return this.raw(new Uint8Array([v & 0xff]));
  }
  u16(v: number): this {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v);
    return this.raw(b);
  }
  u32(v: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0);
    return this.raw(b);
  }
  i32(v: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setInt32(0, v);
    return this.raw(b);
  }
  u64(v: number): this {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(Math.round(v)));
    return this.raw(b);
  }
  fourcc(s: string): this {
    return this.raw(
      new Uint8Array([s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2), s.charCodeAt(3)]),
    );
  }
  box(type: string, body: Uint8Array): this {
    this.u32(body.length + 8).fourcc(type).raw(body);
    return this;
  }
  build(): Uint8Array {
    const out = new Uint8Array(this.length);
    let at = 0;
    for (const part of this.parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  }
}

function fullBox(type: string, version: number, flags: number, body: Uint8Array): Uint8Array {
  return new BoxWriter()
    .box(
      type,
      new BoxWriter().u8(version).u8((flags >> 16) & 0xff).u16(flags & 0xffff).raw(body).build(),
    )
    .build();
}

function buildInitSegment(
  tracks: Track[],
  movieTimescale: number,
  movieDuration: number,
): Uint8Array {
  const ftyp = new BoxWriter()
    .box(
      "ftyp",
      new BoxWriter()
        .fourcc("isom")
        .u32(512)
        .fourcc("isom")
        .fourcc("iso6")
        .fourcc("avc1")
        .fourcc("mp41")
        .build(),
    )
    .build();

  const mvhd = fullBox(
    "mvhd",
    0,
    0,
    new BoxWriter()
      .u32(0) // creation
      .u32(0) // modification
      .u32(movieTimescale)
      .u32(movieDuration)
      .u32(0x00010000) // rate 1.0
      .u16(0x0100) // volume 1.0
      .u16(0)
      .u32(0)
      .u32(0)
      // matrix (identity)
      .u32(0x00010000).u32(0).u32(0)
      .u32(0).u32(0x00010000).u32(0)
      .u32(0).u32(0).u32(0x40000000)
      .u32(0).u32(0).u32(0).u32(0).u32(0).u32(0) // predefined
      .u32(Math.max(...tracks.map((t) => t.id)) + 1)
      .build(),
  );

  const trakBoxes = tracks.map((track) => {
    const tkhdFixed = fullBox(
      "tkhd",
      0,
      0x000007,
      new BoxWriter()
        .u32(0)
        .u32(0)
        .u32(track.id)
        .u32(0)
        .u32(Math.round((track.duration / track.timescale) * movieTimescale))
        .u32(0)
        .u32(0)
        .u16(0) // layer
        .u16(0) // alternate_group
        .u16(track.handler === "soun" ? 0x0100 : 0) // volume
        .u16(0) // reserved
        .u32(0x00010000).u32(0).u32(0)
        .u32(0).u32(0x00010000).u32(0)
        .u32(0).u32(0).u32(0x40000000)
        .u32(Math.round(track.width * 65536))
        .u32(Math.round(track.height * 65536))
        .build(),
    );

    const mdhd = fullBox(
      "mdhd",
      0,
      0,
      new BoxWriter()
        .u32(0)
        .u32(0)
        .u32(track.timescale)
        .u32(track.duration)
        .u16(0x55c4) // language 'und'
        .u16(0)
        .build(),
    );
    const dinf = new BoxWriter()
      .box(
        "dinf",
        fullBox(
          "dref",
          0,
          0,
          new BoxWriter()
            .u32(1)
            .raw(fullBox("url ", 0, 0x000001, new Uint8Array(0)))
            .build(),
        ),
      )
      .build();
    const emptyStts = fullBox("stts", 0, 0, new BoxWriter().u32(0).build());
    const emptyStsc = fullBox("stsc", 0, 0, new BoxWriter().u32(0).build());
    const emptyStsz = fullBox(
      "stsz",
      0,
      0,
      new BoxWriter().u32(0).u32(0).build(),
    );
    const emptyStco = fullBox("stco", 0, 0, new BoxWriter().u32(0).build());
    const stbl = new BoxWriter()
      .box(
        "stbl",
        new BoxWriter()
          .raw(track.stsd)
          .raw(emptyStts)
          .raw(emptyStsc)
          .raw(emptyStsz)
          .raw(emptyStco)
          .build(),
      )
      .build();
    const minf = new BoxWriter()
      .box(
        "minf",
        new BoxWriter()
          .raw(
            track.mediaHeader ??
              fullBox(
                track.handler === "soun" ? "smhd" : "vmhd",
                0,
                track.handler === "soun" ? 0 : 1,
                track.handler === "soun"
                  ? new BoxWriter().u16(0).u16(0).build()
                  : new BoxWriter().u16(0).u16(0).u16(0).u16(0).build(),
              ),
          )
          .raw(dinf)
          .raw(stbl)
          .build(),
      )
      .build();
    const mdia = new BoxWriter()
      .box(
        "mdia",
        new BoxWriter().raw(mdhd).raw(track.hdlr).raw(minf).build(),
      )
      .build();
    return new BoxWriter()
      .box("trak", new BoxWriter().raw(tkhdFixed).raw(mdia).build())
      .build();
  });

  const mehd = fullBox(
    "mehd",
    0,
    0,
    new BoxWriter().u32(movieDuration).build(),
  );
  const trexBoxes = tracks.map((track) =>
    fullBox(
      "trex",
      0,
      0,
      new BoxWriter().u32(track.id).u32(1).u32(0).u32(0).u32(0).build(),
    ),
  );
  const mvex = new BoxWriter()
    .box(
      "mvex",
      new BoxWriter().raw(mehd).raw(concatBytes(trexBoxes)).build(),
    )
    .build();

  const moov = new BoxWriter()
    .box(
      "moov",
      new BoxWriter()
        .raw(mvhd)
        .raw(concatBytes(trakBoxes))
        .raw(mvex)
        .build(),
    )
    .build();
  return concatBytes([ftyp, moov]);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function buildSegment(
  data: Uint8Array,
  sequence: number,
  slices: { track: Track; samples: Sample[] }[],
): Uint8Array {
  // 先算 moof 大小以确定 trun data-offset（default-base-is-moof：
  // offset 从 moof 起始算到该 traf 样本数据在 mdat 中的位置）。
  const trafSizes = slices.map(({ samples }) => {
    const tfhd = 8 + 4 + 4; // box头 + version/flags + trackId
    const tfdt = 8 + 4 + 8;
    const trun = 8 + 4 + 4 + 4 + samples.length * 16;
    return 8 + tfhd + tfdt + trun;
  });
  const moofSize = 8 + (8 + 4 + 4) + trafSizes.reduce((a, b) => a + b, 0);
  let dataOffset = moofSize + 8; // + mdat box 头

  const trafBoxes = slices.map(({ track, samples }) => {
    const tfhd = fullBox(
      "tfhd",
      0,
      0x020000, // default-base-is-moof
      new BoxWriter().u32(track.id).build(),
    );
    const tfdt = fullBox(
      "tfdt",
      1,
      0,
      new BoxWriter().u64(samples[0]?.decodeTime ?? 0).build(),
    );
    const trunBody = new BoxWriter()
      .u32(samples.length)
      .i32(dataOffset);
    for (const sample of samples) {
      trunBody
        .u32(sample.duration)
        .u32(sample.size)
        .u32(sample.sync ? 0x02000000 : 0x01010000)
        .i32(sample.cto);
    }
    const trun = fullBox(
      "trun",
      1, // version 1：cto 有符号
      0x000001 | 0x000100 | 0x000200 | 0x000400 | 0x000800,
      trunBody.build(),
    );
    dataOffset += samples.reduce((sum, s) => sum + s.size, 0);
    return new BoxWriter()
      .box("traf", new BoxWriter().raw(tfhd).raw(tfdt).raw(trun).build())
      .build();
  });

  const mfhd = fullBox("mfhd", 0, 0, new BoxWriter().u32(sequence).build());
  const moof = new BoxWriter()
    .box("moof", new BoxWriter().raw(mfhd).raw(concatBytes(trafBoxes)).build())
    .build();

  const mdatBody = concatBytes(
    slices.flatMap(({ samples }) =>
      samples.map((sample) => data.subarray(sample.offset, sample.offset + sample.size)),
    ),
  );
  const mdat = new BoxWriter().box("mdat", mdatBody).build();
  return concatBytes([moof, mdat]);
}

// ---- 渐进转封装计划（边下边播） --------------------------------
// moov 前置（faststart，成员交付的视频实证如此）时，只凭已下
// 载的连续前缀就能定下 init 段与每段媒体的样本表；每段标注
// requiredBytes（该段样本在源文件中的最大结束偏移），连续
// 前缀涨过它即可 build 并 append，不等整段下完。moov 在文件
// 尾部时前缀里没有完整 moov，返回 null，调用方等下完走整段
// transmux。build 读的样本字节必须已在连续前缀内，调用方以
// requiredBytes 把关。
export type Fmp4SegmentPlan = {
  requiredBytes: number;
  // 段在时间线上的起止秒（ManagedMediaSource 窗口喂流靠它算
  // 已缓冲到哪、seek 后从哪段补喂；经典 MSE 不用）。
  startSeconds: number;
  endSeconds: number;
  build: (data: Uint8Array) => Uint8Array;
};
export type Fmp4Plan = {
  mimeType: string;
  init: Uint8Array;
  durationSeconds: number;
  segments: Fmp4SegmentPlan[];
};

export function planFmp4Stream(
  data: Uint8Array,
  totalSize: number = data.length,
): Fmp4Plan | null {
  try {
    // 顶层盒子按原始 size 扫描：readBoxes 会把 size 夹到前缀
    // 末尾，截断的 moov 看起来像完整的，必须自己判。
    let moov: Box | null = null;
    {
      let offset = 0;
      while (offset + 8 <= data.length) {
        let size = u32(data, offset);
        const type = String.fromCharCode(
          data[offset + 4] ?? 0,
          data[offset + 5] ?? 0,
          data[offset + 6] ?? 0,
          data[offset + 7] ?? 0,
        );
        let header = 8;
        if (size === 1) {
          if (offset + 16 > data.length) break;
          size = Number(
            new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(offset + 8),
          );
          header = 16;
        } else if (size === 0) {
          size = totalSize - offset;
        }
        if (size < header) break;
        if (type === "moov") {
          moov = { type, start: offset, size, header };
          break;
        }
        offset += size;
      }
    }
    if (!moov) return null;
    // moov 必须完整落在已下载前缀内，否则样本表不全（moov
    // 在文件尾部时等整段下完走 transmux）。
    if (moov.start + moov.size > data.length) return null;
    const moovEnd = moov.start + moov.size;
    const mvhd = findBox(data, moov.start + moov.header, moovEnd, "mvhd");
    if (!mvhd) return null;
    const mvhdVersion = data[mvhd.start + mvhd.header] ?? 0;
    const mvhdBody = mvhd.start + mvhd.header + 4;
    const movieTimescale = u32(data, mvhdBody + (mvhdVersion === 1 ? 16 : 8));
    const movieDuration =
      mvhdVersion === 1
        ? Number(
            new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(
              mvhdBody + 20,
            ),
          )
        : u32(data, mvhdBody + 12);
    if (movieTimescale === 0) return null;

    const tracks: Track[] = [];
    for (const box of readBoxes(data, moov.start + moov.header, moovEnd)) {
      if (box.type !== "trak") continue;
      const track = parseTrack(data, box, totalSize);
      // 不支持/附加轨（字幕、时间码、HEVC 等）跳过：只要有一条
      // 受支持的 H.264 视频轨（和可选 AAC）就能拼 fMP4；主轨
      // 不受支持时下面 video 为空仍返回 null 走降级。
      if (!track) continue;
      if (track.handler === "vide" || track.handler === "soun") {
        tracks.push(track);
      }
    }
    const video = tracks.find((t) => t.handler === "vide");
    if (!video) return null;
    const ordered = [
      video,
      ...tracks.filter((t) => t !== video && t.handler === "soun"),
    ].slice(0, 2);

    // 按 ~1 秒切段（优先落在同步帧上，单 GOP 长片则按时间硬切，
    // 顺序 append 不受影响）；音频按解码时间归段。切段避免一次
    // appendBuffer 塞十几 MB 撞 ManagedMediaSource 缓冲上限。
    const boundaries: number[] = [0];
    let lastBoundaryTime = 0;
    for (let i = 1; i < video.samples.length; i += 1) {
      const sample = video.samples[i];
      if (!sample) continue;
      const time = sample.decodeTime / video.timescale;
      if (time - lastBoundaryTime >= 1) {
        boundaries.push(i);
        lastBoundaryTime = time;
      }
    }
    boundaries.push(video.samples.length);

    const segments: Fmp4SegmentPlan[] = [];
    for (let seg = 0; seg + 1 < boundaries.length; seg += 1) {
      const startIndex = boundaries[seg] ?? 0;
      const endIndex = boundaries[seg + 1] ?? video.samples.length;
      const startTime =
        (video.samples[startIndex]?.decodeTime ?? 0) / video.timescale;
      const endTime =
        endIndex < video.samples.length
          ? (video.samples[endIndex]?.decodeTime ?? 0) / video.timescale
          : Number.POSITIVE_INFINITY;
      const slices = ordered.map((track) => ({
        track,
        samples:
          track === video
            ? video.samples.slice(startIndex, endIndex)
            : track.samples.filter((sample) => {
                const time = sample.decodeTime / track.timescale;
                return time >= startTime && time < endTime;
              }),
      })).filter((slice) => slice.samples.length > 0);
      let requiredBytes = 0;
      for (const slice of slices) {
        for (const sample of slice.samples) {
          requiredBytes = Math.max(requiredBytes, sample.offset + sample.size);
        }
      }
      const sequence = seg + 1;
      segments.push({
        requiredBytes,
        startSeconds: startTime,
        endSeconds:
          endTime === Number.POSITIVE_INFINITY
            ? movieDuration / movieTimescale
            : endTime,
        build: (bytes) => buildSegment(bytes, sequence, slices),
      });
    }

    return {
      mimeType: `video/mp4; codecs="${ordered.map((t) => t.codec).join(",")}"`,
      init: buildInitSegment(ordered, movieTimescale, movieDuration),
      durationSeconds: movieDuration / movieTimescale,
      segments,
    };
  } catch {
    return null;
  }
}

export function transmuxMp4ToFmp4(data: Uint8Array): Fmp4Stream | null {
  const plan = planFmp4Stream(data, data.length);
  if (!plan) return null;
  return {
    mimeType: plan.mimeType,
    init: plan.init,
    segments: plan.segments.map((segment) => segment.build(data)),
    durationSeconds: plan.durationSeconds,
  };
}

// 渐进喂段器：按序吐出连续前缀已覆盖的段，绝不跳段、绝不
// 重复。MSE append 顺序纪律集中在这里，专项断言直接测它。
export class ProgressiveSegmentFeeder {
  private nextIndex = 0;
  constructor(private readonly plan: Fmp4Plan) {}
  get fedCount(): number {
    return this.nextIndex;
  }
  get totalSegments(): number {
    return this.plan.segments.length;
  }
  get done(): boolean {
    return this.nextIndex >= this.plan.segments.length;
  }
  // 返回本次新可喂的段（可能为空）；data 为整段预分配缓冲，
  // contiguous 为已下载连续前缀长度。
  ready(data: Uint8Array, contiguous: number): Uint8Array[] {
    const out: Uint8Array[] = [];
    while (this.nextIndex < this.plan.segments.length) {
      const segment = this.plan.segments[this.nextIndex];
      if (!segment || segment.requiredBytes > contiguous) break;
      out.push(segment.build(data));
      this.nextIndex += 1;
    }
    return out;
  }
}
