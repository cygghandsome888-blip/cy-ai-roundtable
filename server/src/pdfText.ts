// Minimal PDF text extraction for context assembly: inflate
// FlateDecode streams, collect ToUnicode CMaps (bfchar/bfrange, needed
// for CID-keyed Chinese fonts), then read Tj/TJ/'/" text operators in
// content streams. This covers text-based PDFs produced by common
// tools; scanned/image PDFs honestly yield little or nothing and the
// caller labels them 未能提取 instead of pretending to have read them.

const MAX_INFLATED_BYTES = 8 * 1024 * 1024;

async function inflate(bytes: Uint8Array): Promise<Uint8Array | null> {
  for (const format of ["deflate", "deflate-raw"] as const) {
    try {
      const stream = new DecompressionStream(format);
      const writer = stream.writable.getWriter();
      // 错误的 deflate 格式会让 write/close reject：必须 catch，
      // 否则 unhandled rejection 可能拖垮整个 action。
      void (writer as WritableStreamDefaultWriter<Uint8Array>)
        .write(bytes)
        .catch(() => undefined);
      void writer.close().catch(() => undefined);
      // 流式限大小：压缩流膨胀（zip bomb 式）超上限即放弃该流。
      const reader = stream.readable.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      let overflow = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > MAX_INFLATED_BYTES) {
          overflow = true;
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(value);
      }
      if (overflow || total === 0) continue;
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
      }
      return out;
    } catch {
      // Try the next framing.
    }
  }
  return null;
}

function latin1(bytes: Uint8Array): string {
  let text = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    text += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return text;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/[^0-9a-fA-F]/g, "");
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function utf16be(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    text += String.fromCharCode(((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0));
  }
  return text;
}

// ToUnicode CMap: map 2-byte codes to Unicode strings.
function parseCMap(text: string, into: Map<number, string>): void {
  const bfchar = /beginbfchar([\s\S]*?)endbfchar/g;
  let match: RegExpExecArray | null;
  while ((match = bfchar.exec(text)) !== null) {
    const pair = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let entry: RegExpExecArray | null;
    while ((entry = pair.exec(match[1] ?? "")) !== null) {
      const code = Number.parseInt(entry[1] ?? "0", 16);
      into.set(code, utf16be(hexToBytes(entry[2] ?? "")));
    }
  }
  const bfrange = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((match = bfrange.exec(text)) !== null) {
    const range =
      /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([^\]]*)\])/g;
    let entry: RegExpExecArray | null;
    while ((entry = range.exec(match[1] ?? "")) !== null) {
      const start = Number.parseInt(entry[1] ?? "0", 16);
      const end = Number.parseInt(entry[2] ?? "0", 16);
      if (entry[3]) {
        const base = utf16be(hexToBytes(entry[3]));
        const baseCode = base.codePointAt(0) ?? 0;
        for (let code = start; code <= end && code - start < 4096; code += 1) {
          into.set(code, String.fromCodePoint(baseCode + (code - start)));
        }
      } else if (entry[4]) {
        const targets = [...entry[4].matchAll(/<([0-9a-fA-F]+)>/g)];
        targets.forEach((target, index) => {
          into.set(start + index, utf16be(hexToBytes(target[1] ?? "")));
        });
      }
    }
  }
}

function decodePdfString(raw: string, cmaps: Map<number, string>[]): string {
  // raw is latin1 bytes of a literal ( ) string, escapes already kept.
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i] ?? "";
    if (char === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1] ?? "";
      const escapes: Record<string, number> = {
        n: 10, r: 13, t: 9, b: 8, f: 12, "(": 40, ")": 41, "\\": 92,
      };
      if (next in escapes) {
        bytes.push(escapes[next] ?? 0);
        i += 1;
      } else if (/[0-7]/.test(next)) {
        let octal = next;
        while (octal.length < 3 && /[0-7]/.test(raw[i + 1 + octal.length] ?? "")) {
          octal += raw[i + 1 + octal.length];
        }
        bytes.push(Number.parseInt(octal, 8) & 0xff);
        i += octal.length;
      } else if (next === "\n" || next === "\r") {
        i += 1;
      } else {
        bytes.push(next.charCodeAt(0) & 0xff);
        i += 1;
      }
    } else {
      bytes.push(char.charCodeAt(0) & 0xff);
    }
  }
  return decodeBytes(new Uint8Array(bytes), cmaps);
}

function decodeBytes(
  bytes: Uint8Array,
  cmaps: Map<number, string>[],
): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return utf16be(bytes.subarray(2));
  }
  // CID fonts encode glyphs as 2-byte codes. Each font has its own
  // ToUnicode CMap; merging them lets one font's codes shadow
  // another's （多字体串字）. Keep maps separate and decode with the
  // map that knows the most codes in this run.
  if (bytes.length >= 2 && bytes.length % 2 === 0) {
    const pairs = bytes.length / 2;
    let best: Map<number, string> | null = null;
    let bestKnown = 0;
    for (const cmap of cmaps) {
      if (cmap.size === 0) continue;
      let known = 0;
      for (let i = 0; i < pairs; i += 1) {
        if (cmap.has(((bytes[i * 2] ?? 0) << 8) | (bytes[i * 2 + 1] ?? 0))) {
          known += 1;
        }
      }
      if (known > bestKnown) {
        bestKnown = known;
        best = cmap;
      }
    }
    if (best && bestKnown >= Math.max(1, pairs * 0.6)) {
      let text = "";
      for (let i = 0; i < pairs; i += 1) {
        const code = ((bytes[i * 2] ?? 0) << 8) | (bytes[i * 2 + 1] ?? 0);
        text += best.get(code) ?? "";
      }
      return text;
    }
  }
  return latin1(bytes);
}

function extractFromContentStream(
  text: string,
  cmaps: Map<number, string>[],
): string {
  const parts: string[] = [];
  // Tokenize the operators we care about, in order.
  const token =
    /\((?:\\.|[^\\()])*\)\s*(?:Tj|'|")|<([0-9a-fA-F\s]+)>\s*(?:Tj|'|")|\[(?:[^\]]|\](?!\s*TJ))*\]\s*TJ|\bT\*|\bTd\b|\bTD\b|\bET\b/g;
  let match: RegExpExecArray | null;
  while ((match = token.exec(text)) !== null) {
    const whole = match[0];
    if (whole === "T*" || whole === "Td" || whole === "TD" || whole === "ET") {
      parts.push("\n");
      continue;
    }
    if (whole.endsWith("TJ")) {
      const inner = whole.slice(1, whole.lastIndexOf("]"));
      const pieces =
        /\((?:\\.|[^\\()])*\)|<([0-9a-fA-F\s]+)>|(-?\d+(?:\.\d+)?)/g;
      let piece: RegExpExecArray | null;
      while ((piece = pieces.exec(inner)) !== null) {
        if (piece[0].startsWith("(")) {
          parts.push(decodePdfString(piece[0].slice(1, -1), cmaps));
        } else if (piece[1] !== undefined) {
          parts.push(decodeBytes(hexToBytes(piece[1]), cmaps));
        } else if (piece[2] !== undefined) {
          // Large negative kern = word gap.
          if (Number(piece[2]) < -250) parts.push(" ");
        }
      }
      continue;
    }
    if (whole.startsWith("(")) {
      const end = whole.lastIndexOf(")");
      parts.push(decodePdfString(whole.slice(1, end), cmaps));
    } else if (match[1] !== undefined) {
      parts.push(decodeBytes(hexToBytes(match[1]), cmaps));
    }
    if (whole.endsWith("'") || whole.endsWith('"')) parts.push("\n");
  }
  return parts.join("");
}

export async function extractPdfText(
  bytes: Uint8Array,
  maxChars: number,
): Promise<string> {
  const raw = latin1(bytes);
  if (!raw.startsWith("%PDF")) return "";
  const cmaps: Map<number, string>[] = [];
  const contentStreams: string[] = [];
  const streamPattern = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  // 按文档顺序串行处理：多页内容不因并行完成顺序乱序。
  let streamCount = 0;
  while ((match = streamPattern.exec(raw)) !== null) {
    streamCount += 1;
    if (streamCount > 400) break;
    const data = match[1] ?? "";
    const dataBytes = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i += 1) {
      dataBytes[i] = data.charCodeAt(i) & 0xff;
    }
    const inflated = await inflate(dataBytes);
    const text = inflated ? latin1(inflated) : data;
    if (text.includes("beginbfchar") || text.includes("beginbfrange")) {
      const cmap = new Map<number, string>();
      parseCMap(text, cmap);
      if (cmap.size > 0) cmaps.push(cmap);
    } else if (/\bTj\b|\bTJ\b/.test(text)) {
      contentStreams.push(text);
    }
  }
  const extracted = contentStreams
    .map((stream) => extractFromContentStream(stream, cmaps))
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // Garbage guard: mostly replacement/control chars means failure.
  if (extracted.length < 8) return "";
  const printable = [...extracted].filter(
    (char) => char === "\n" || char === "\t" || (char.codePointAt(0) ?? 0) >= 32,
  ).length;
  if (printable / extracted.length < 0.85) return "";
  return extracted.slice(0, maxChars);
}
