// Zero-cost synthetic MP4 checks: malformed table counts must fail fast,
// unsupported extra tracks are skipped, HEVC-only still returns null.
import { transmuxMp4ToFmp4 } from "../client/src/mp4.ts";

const u32b = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0); return b; };
const cat = (...parts) => { const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
const box = (type, body) => cat(u32b(body.length + 8), new TextEncoder().encode(type), body);
const zeros = (n) => new Uint8Array(n);
const full = (body) => cat(zeros(4), body); // version/flags

function entry(codec, entrySizeOverride) {
  if (codec === "mp4a") {
    const body = zeros(28);
    const size = entrySizeOverride ?? body.length + 8;
    return cat(u32b(size), new TextEncoder().encode(codec), body);
  }
  const avcC = box("avcC", new Uint8Array([1, 0x64, 0x00, 0x1f, 0xff]));
  const body = cat(zeros(78), codec === "avc1" ? avcC : zeros(13));
  const size = entrySizeOverride ?? body.length + 8;
  return cat(u32b(size), new TextEncoder().encode(codec), body);
}

function trak({ id = 1, handler = "vide", codec = "avc1", ...ov } = {}) {
  const tkhd = box("tkhd", cat(full(cat(zeros(8), u32b(id), zeros(52))), u32b(320 << 16), u32b(180 << 16)));
  const mdhd = box("mdhd", full(cat(zeros(8), u32b(1000), u32b(2000), zeros(4))));
  const hdlr = box("hdlr", full(cat(zeros(4), new TextEncoder().encode(handler), zeros(12))));
  const stsd = box("stsd", full(cat(u32b(1), entry(codec, ov.entrySize))));
  const stts = box("stts", full(cat(u32b(ov.sttsCount ?? 1), u32b(ov.sttsN ?? 2), u32b(1000))));
  const stsc = box("stsc", full(cat(u32b(ov.stscCount ?? 1), u32b(1), u32b(2), u32b(1))));
  const stsz = box("stsz", full(cat(u32b(0), u32b(ov.stszCount ?? 2), u32b(4), u32b(4))));
  const stco = box("stco", full(cat(u32b(ov.stcoCount ?? 1), u32b(32))));
  const stss = box("stss", full(cat(u32b(ov.stssCount ?? 1), u32b(1))));
  const stbl = box("stbl", cat(stsd, stts, stsc, stsz, stco, stss));
  const minf = box("minf", stbl);
  const mdia = box("mdia", cat(mdhd, hdlr, minf));
  return box("trak", cat(tkhd, mdia));
}

function mp4(tracks) {
  const ftyp = box("ftyp", cat(new TextEncoder().encode("isom"), u32b(512), new TextEncoder().encode("isomiso2")));
  const mdat = box("mdat", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])); // samples at 32
  const mvhd = box("mvhd", full(cat(zeros(8), u32b(1000), u32b(2000), zeros(80))));
  return cat(ftyp, mdat, box("moov", cat(mvhd, ...tracks)));
}

const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const timed = (data) => { const t = performance.now(); const r = transmuxMp4ToFmp4(data); return { r, ms: performance.now() - t }; };

// Normal avc1 + mp4a
{
  const { r } = timed(mp4([trak(), trak({ id: 2, handler: "soun", codec: "mp4a" })]));
  assert(r && r.mimeType.includes("avc1.64001F") && r.mimeType.includes("mp4a"), `normal mime ${r?.mimeType}`);
}
// Subtitle track skipped
{
  const { r } = timed(mp4([trak(), trak({ id: 2, handler: "soun", codec: "mp4a" }), trak({ id: 3, handler: "text", codec: "tx3g" })]));
  assert(r && !r.mimeType.includes("tx3g"), "subtitle track must be skipped");
}
// HEVC only -> null; valid avc1 + malformed extra vide track -> non-null
assert(timed(mp4([trak({ codec: "hvc1" })])).r === null, "hvc1 only must be null");
{
  const { r } = timed(mp4([trak(), trak({ id: 2, sttsN: 0xffffffff })]));
  assert(r, "bad extra track must not kill transmux");
}
// Malformed counts fail fast
for (const [name, ov] of Object.entries({
  sttsN: { sttsN: 0xffffffff }, sttsCount: { sttsCount: 0xffffffff },
  stszCount: { stszCount: 0xffffffff }, stcoCount: { stcoCount: 0xffffffff },
  stscCount: { stscCount: 0xffffffff }, stssCount: { stssCount: 0xffffffff },
  entrySize: { entrySize: 0xffffffff },
})) {
  const { r, ms } = timed(mp4([trak(ov)]));
  if (name !== "entrySize") assert(r === null, `${name} must return null`);
  assert(ms < 100, `${name} took ${ms}ms`);
}
// Fuzz: truncations + byte flips never hang
{
  const base = mp4([trak(), trak({ id: 2, handler: "soun", codec: "mp4a" })]);
  let seed = 42; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const t = performance.now();
  for (let i = 0; i < 100; i += 1) {
    const copy = base.slice(0, Math.floor(rnd() * base.length));
    for (let j = 0; j < 8 && copy.length; j += 1) copy[Math.floor(rnd() * copy.length)] = Math.floor(rnd() * 256);
    transmuxMp4ToFmp4(copy);
  }
  assert(performance.now() - t < 2000, "fuzz too slow");
}
console.log("check-mp4 ok: normal/subtitle/hvc1/bad-track/malformed-counts/fuzz pass");
