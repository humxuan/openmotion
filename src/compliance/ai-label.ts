import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';

/**
 * Explicit watermark + implicit metadata for AI-generated content
 * (《人工智能生成合成内容标识办法》: visible mark + metadata AIGC label).
 */
export interface AiLabelMetadata {
  AIGC: {
    Label: '1';
    ContentProducer: string;
    ProduceID: string;
    ReservedCode1: string;
    ContentPropagator: string;
    PropagateID: string;
    ReservedCode2: string;
  };
}

export interface AiLabelRecord {
  version: 1;
  metadata: AiLabelMetadata;
  explicit: {
    visibleWatermark: boolean;
    watermarkText: string;
    siteName?: string;
  };
  implicit: {
    formats: string[];
  };
}

export const DEFAULT_AI_LABEL_TEXT = 'AI生成';
export const DEFAULT_AI_PRODUCER = 'OpenMotion';
const AIGC_RESERVED_CODE = 'openmotion-ai-label-v1';

export function buildAiLabelMetadata(input: {
  producer?: string;
  produceId: string;
  propagator?: string;
  propagateId?: string;
}): AiLabelMetadata {
  const producer = input.producer?.trim() || DEFAULT_AI_PRODUCER;
  return {
    AIGC: {
      Label: '1',
      ContentProducer: producer,
      ProduceID: input.produceId,
      ReservedCode1: AIGC_RESERVED_CODE,
      ContentPropagator: input.propagator?.trim() || producer,
      PropagateID: input.propagateId?.trim() || input.produceId,
      ReservedCode2: 'ai-generated',
    },
  };
}

export function xmlEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function buildXmpPacket(metadata: AiLabelMetadata): string {
  const json = xmlEscape(JSON.stringify(metadata));
  return `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"
    xmlns:aigc="https://openmotion.local/ns/aigc/1.0/"
    Iptc4xmpExt:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"
    aigc:AIGC="${json}"/>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;
}

/** Full-canvas SVG overlay with a bottom-right visible AI watermark label. */
export function buildWatermarkSvg(input: {
  width: number;
  height: number;
  text: string;
  siteName?: string;
}): string {
  const width = Math.max(1, Math.round(input.width));
  const height = Math.max(1, Math.round(input.height));
  const label = [input.text, input.siteName].filter(Boolean).join(' · ');
  const fontSize = Math.max(11, Math.round(Math.min(width, height) * 0.035));
  const padX = Math.round(fontSize * 0.7);
  const padY = Math.round(fontSize * 0.45);
  const approxTextWidth = [...label].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e80 ? fontSize : fontSize * 0.58), 0);
  const boxWidth = Math.min(width - 8, Math.ceil(approxTextWidth + padX * 2));
  const boxHeight = Math.ceil(fontSize + padY * 2);
  const x = Math.max(4, width - boxWidth - Math.max(8, Math.round(width * 0.018)));
  const y = Math.max(4, height - boxHeight - Math.max(8, Math.round(height * 0.018)));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect x="${x}" y="${y}" width="${boxWidth}" height="${boxHeight}" rx="${Math.round(boxHeight / 2)}" fill="#000000" fill-opacity="0.48"/>
  <text x="${x + boxWidth / 2}" y="${y + boxHeight / 2 + fontSize * 0.34}" text-anchor="middle" font-family="sans-serif" font-size="${fontSize}" font-weight="600" fill="#ffffff" fill-opacity="0.92">${xmlEscape(label)}</text>
</svg>`;
}

// ---------------------------------------------------------------------------
// PNG text chunk injection
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

function pngTextChunk(keyword: string, value: string, utf8: boolean): Buffer {
  if (!utf8) {
    const data = Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0]), Buffer.from(value, 'latin1')]);
    return pngChunk('tEXt', data);
  }
  // iTXt: keyword\0 compressionFlag(0) compressionMethod(0) language\0 translated\0 text
  const data = Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0, 0, 0, 0, 0]),
    Buffer.from(value, 'utf8'),
  ]);
  return pngChunk('iTXt', data);
}

export function injectPngMetadata(bytes: Buffer, entries: Array<{ keyword: string; value: string }>): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(signature)) return bytes;
  const chunks: Buffer[] = [];
  let offset = 8;
  const insertBeforeIend: Buffer[] = [];
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    const end = offset + 12 + length;
    if (end > bytes.length) break;
    const chunk = bytes.subarray(offset, end);
    if (type === 'IEND') {
      for (const entry of entries) {
        // AIGC / XMP use UTF-8 iTXt; Software stays a compact tEXt entry.
        insertBeforeIend.push(pngTextChunk(entry.keyword, entry.value, entry.keyword !== 'Software'));
      }
      chunks.push(...insertBeforeIend, chunk);
    } else if (type === 'iTXt' || type === 'tEXt') {
      // Drop stale copies of the same keyword so labels do not accumulate.
      const dataStart = offset + 8;
      const data = bytes.subarray(dataStart, dataStart + length);
      const zero = data.indexOf(0);
      const keyword = zero > 0 ? data.subarray(0, zero).toString('latin1') : '';
      if (entries.some(entry => entry.keyword === keyword)) {
        offset = end;
        continue;
      }
      chunks.push(chunk);
    } else {
      chunks.push(chunk);
    }
    offset = end;
  }
  return Buffer.concat([signature, ...chunks]);
}

// ---------------------------------------------------------------------------
// JPEG segment injection (APP1 XMP + COM AIGC)
// ---------------------------------------------------------------------------

function jpegSegment(marker: number, payload: Buffer): Buffer {
  const length = payload.length + 2;
  if (length > 0xffff) throw new Error('JPEG metadata segment too large');
  const header = Buffer.from([0xff, marker, (length >> 8) & 0xff, length & 0xff]);
  return Buffer.concat([header, payload]);
}

export function injectJpegMetadata(bytes: Buffer, xmp: string, comment: string): Buffer {
  if (bytes.length < 2 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return bytes;
  const segments: Buffer[] = [];
  const xmpPayload = Buffer.concat([
    Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'),
    Buffer.from(xmp, 'utf8'),
  ]);
  if (xmpPayload.length + 2 < 0xffff) segments.push(jpegSegment(0xe1, xmpPayload));
  const commentBytes = Buffer.from(comment, 'utf8');
  for (let i = 0; i < commentBytes.length; i += 60000) {
    segments.push(jpegSegment(0xfe, commentBytes.subarray(i, i + 60000)));
  }
  return Buffer.concat([bytes.subarray(0, 2), ...segments, bytes.subarray(2)]);
}

// ---------------------------------------------------------------------------
// WebP RIFF XMP chunk
// ---------------------------------------------------------------------------

export function injectWebpXmp(bytes: Buffer, xmp: string): Buffer {
  if (bytes.length < 12) return bytes;
  if (bytes.subarray(0, 4).toString('ascii') !== 'RIFF' || bytes.subarray(8, 12).toString('ascii') !== 'WEBP') return bytes;
  const data = Buffer.from(xmp, 'utf8');
  const header = Buffer.alloc(8);
  header.write('XMP ', 0, 'ascii');
  header.writeUInt32LE(data.length, 4);
  const pad = data.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);
  const chunk = Buffer.concat([header, data, pad]);
  const out = Buffer.concat([bytes, chunk]);
  out.writeUInt32LE(out.length - 8, 4);
  return out;
}

// ---------------------------------------------------------------------------
// GIF comment extension
// ---------------------------------------------------------------------------

export function injectGifComment(bytes: Buffer, comment: string): Buffer {
  if (bytes.length < 6) return bytes;
  const head = bytes.subarray(0, 6).toString('ascii');
  if (head !== 'GIF87a' && head !== 'GIF89a') return bytes;
  const payload = Buffer.from(comment, 'utf8');
  const blocks: Buffer[] = [Buffer.from([0x21, 0xfe])];
  for (let i = 0; i < payload.length; i += 255) {
    const slice = payload.subarray(i, i + 255);
    blocks.push(Buffer.from([slice.length]), slice);
  }
  blocks.push(Buffer.from([0]));
  const trailerIndex = bytes.lastIndexOf(0x3b);
  const insertAt = trailerIndex > 0 ? trailerIndex : bytes.length;
  return Buffer.concat([bytes.subarray(0, insertAt), ...blocks, bytes.subarray(insertAt)]);
}

// ---------------------------------------------------------------------------
// MP4 / MOV udta metadata box
// ---------------------------------------------------------------------------

function mp4Box(type: string | Buffer, payload: Buffer): Buffer {
  const typeBuf = typeof type === 'string' ? Buffer.from(type, 'ascii') : type;
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length + 8, 0);
  typeBuf.copy(header, 4, 0, 4);
  return Buffer.concat([header, payload]);
}

function mp4TextBox(type: Buffer, text: string): Buffer {
  return mp4Box(type, Buffer.from(text, 'utf8'));
}

export function injectMp4AigcMetadata(bytes: Buffer, metadataJson: string): Buffer {
  if (bytes.length < 12) return bytes;
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    let size = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString('latin1');
    let headerSize = 8;
    if (size === 1 && offset + 16 <= bytes.length) {
      size = Number(bytes.readBigUInt64BE(offset + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = bytes.length - offset;
    }
    if (size < headerSize || offset + size > bytes.length) break;
    if (type === 'moov') {
      const moovContent = bytes.subarray(offset + headerSize, offset + size);
      const udta = mp4Box('udta', Buffer.concat([
        mp4TextBox(Buffer.from([0xa9, 0x63, 0x6d, 0x74]), `AIGC:${metadataJson}`), // ©cmt
        mp4TextBox(Buffer.from([0xa9, 0x74, 0x6f, 0x6f]), 'OpenMotion AI Label'), // ©too
      ]));
      const newMoov = mp4Box('moov', Buffer.concat([moovContent, udta]));
      return Buffer.concat([bytes.subarray(0, offset), newMoov, bytes.subarray(offset + size)]);
    }
    offset += size;
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// High-level buffer/file labeling
// ---------------------------------------------------------------------------

export interface LabelBufferInput {
  bytes: Buffer;
  mimeType: string;
  format?: string;
  metadata: AiLabelMetadata;
  visibleWatermark: boolean;
  watermarkText: string;
  siteName?: string;
  videoWatermark?: boolean;
  ffmpegPath?: string;
  videoFfmpeg?: boolean;
}

export interface LabelBufferResult {
  bytes: Buffer;
  explicitVisible: boolean;
  metadataFormats: string[];
}

function resolveKind(mimeType: string, format?: string): 'png' | 'jpeg' | 'webp' | 'gif' | 'mp4' | 'mov' | 'other' {
  const lowerMime = mimeType.toLowerCase();
  const lowerFormat = format?.toLowerCase();
  if (lowerMime.includes('png') || lowerFormat === 'png') return 'png';
  if (lowerMime.includes('jpeg') || lowerMime.includes('jpg') || lowerFormat === 'jpg' || lowerFormat === 'jpeg') return 'jpeg';
  if (lowerMime.includes('webp') || lowerFormat === 'webp') return 'webp';
  if (lowerMime.includes('gif') || lowerFormat === 'gif') return 'gif';
  if (lowerMime.includes('mp4') || lowerFormat === 'mp4') return 'mp4';
  if (lowerMime.includes('quicktime') || lowerFormat === 'mov') return 'mov';
  return 'other';
}

/** Apply visible watermark and/or implicit metadata to an in-memory media buffer. */
export async function labelMediaBuffer(input: LabelBufferInput): Promise<LabelBufferResult> {
  const kind = resolveKind(input.mimeType, input.format);
  const json = JSON.stringify(input.metadata);
  const xmp = buildXmpPacket(input.metadata);
  const metadataFormats: string[] = [];

  if (kind === 'png' || kind === 'jpeg' || kind === 'webp') {
    let working = input.bytes;
    let explicitVisible = false;
    const sharpFormat = kind === 'jpeg' ? 'jpeg' : kind;
    if (input.visibleWatermark) {
      try {
        const image = sharp(working, { failOn: 'none' });
        const meta = await image.metadata();
        if (meta.width && meta.height) {
          const svg = Buffer.from(buildWatermarkSvg({
            width: meta.width,
            height: meta.height,
            text: input.watermarkText,
            ...(input.siteName ? { siteName: input.siteName } : {}),
          }), 'utf8');
          const pipeline = sharp(working, { failOn: 'none' }).composite([{ input: svg }]);
          working = await (sharpFormat === 'jpeg'
            ? pipeline.jpeg({ quality: 90 })
            : sharpFormat === 'webp'
              ? pipeline.webp({ quality: 90 })
              : pipeline.png()).toBuffer();
          explicitVisible = true;
        }
      } catch {
        explicitVisible = false;
      }
    }
    if (kind === 'png') {
      working = injectPngMetadata(working, [
        { keyword: 'AIGC', value: json },
        { keyword: 'XML:com.adobe.xmp', value: xmp },
        { keyword: 'Software', value: 'OpenMotion AI Label' },
      ]);
      metadataFormats.push('png:iTXt:AIGC', 'png:iTXt:XML:com.adobe.xmp');
    } else if (kind === 'jpeg') {
      working = injectJpegMetadata(working, xmp, `AIGC:${json}`);
      metadataFormats.push('jpeg:APP1:XMP', 'jpeg:COM:AIGC');
    } else {
      working = injectWebpXmp(working, xmp);
      metadataFormats.push('webp:XMP');
    }
    return { bytes: working, explicitVisible, metadataFormats };
  }

  if (kind === 'gif') {
    const working = injectGifComment(input.bytes, `AIGC:${json}`);
    metadataFormats.push('gif:COMMENT:AIGC');
    return { bytes: working, explicitVisible: false, metadataFormats };
  }

  if (kind === 'mp4' || kind === 'mov') {
    let working = injectMp4AigcMetadata(input.bytes, json);
    const explicitVisible = false;
    if (working !== input.bytes) metadataFormats.push('mp4:udta:©cmt:AIGC', 'mp4:udta:©too');
    return { bytes: working, explicitVisible, metadataFormats };
  }

  return { bytes: input.bytes, explicitVisible: false, metadataFormats };
}

async function ffmpegVideoWatermark(input: {
  filePath: string;
  format: string;
  metadataJson: string;
  text: string;
  ffmpegPath?: string;
  timeoutMs?: number;
}): Promise<boolean> {
  const binary = input.ffmpegPath || process.env.HYPERFRAMES_FFMPEG_PATH || 'ffmpeg';
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'om-ai-label-'));
  const outputPath = path.join(workDir, `labeled.${input.format}`);
  try {
    const escapedText = input.text.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
    const args = [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', input.filePath,
      '-vf', `drawtext=text='${escapedText}':x=w-tw-20:y=h-th-20:fontsize=h/28:fontcolor=white@0.85:box=1:boxcolor=black@0.45:boxborderw=10`,
      '-c:a', 'copy',
      '-metadata', `comment=AIGC:${input.metadataJson}`,
      '-movflags', '+faststart',
      outputPath,
    ];
    await new Promise<void>((resolve, reject) => {
      execFile(binary, args, { timeout: input.timeoutMs ?? 120_000, maxBuffer: 4 * 1024 * 1024 }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    await rename(outputPath, input.filePath);
    return true;
  } catch {
    return false;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Label a rendered/exported file in place (video watermark uses ffmpeg when available). */
export async function labelExportFile(input: {
  filePath: string;
  format: string;
  mimeType: string;
  metadata: AiLabelMetadata;
  visibleWatermark: boolean;
  watermarkText: string;
  siteName?: string;
  videoWatermark?: boolean;
  ffmpegPath?: string;
}): Promise<{ explicitVisible: boolean; metadataFormats: string[]; sha256: string }> {
  const original = await readFile(input.filePath);
  const json = JSON.stringify(input.metadata);
  const kind = resolveKind(input.mimeType, input.format);
  let explicitVisible = false;
  let metadataFormats: string[] = [];
  let working: Buffer = original;

  if ((kind === 'mp4' || kind === 'mov') && input.videoWatermark !== false) {
    // Optional visible overlay via ffmpeg (falls back to metadata-only when ffmpeg is unavailable).
    explicitVisible = await ffmpegVideoWatermark({
      filePath: input.filePath,
      format: input.format,
      metadataJson: json,
      text: [input.watermarkText, input.siteName].filter(Boolean).join(' '),
      ffmpegPath: input.ffmpegPath,
    });
    if (explicitVisible) {
      metadataFormats.push('mp4:metadata:comment:AIGC');
      const tagged = await readFile(input.filePath);
      const withBox = injectMp4AigcMetadata(tagged, json);
      if (withBox !== tagged) {
        await writeFile(input.filePath, withBox);
        metadataFormats.push('mp4:udta:©cmt:AIGC');
      } else if (!metadataFormats.some(item => item.includes('udta'))) {
        metadataFormats.push('mp4:metadata:comment:AIGC');
      }
      const finalBytes = await readFile(input.filePath);
      return {
        explicitVisible,
        metadataFormats,
        sha256: createHash('sha256').update(finalBytes).digest('hex'),
      };
    }
  }

  const result = await labelMediaBuffer({
    bytes: original,
    mimeType: input.mimeType,
    format: input.format,
    metadata: input.metadata,
    visibleWatermark: input.visibleWatermark && kind !== 'mp4' && kind !== 'mov',
    watermarkText: input.watermarkText,
    ...(input.siteName ? { siteName: input.siteName } : {}),
  });
  working = result.bytes;
  explicitVisible = explicitVisible || result.explicitVisible;
  metadataFormats = result.metadataFormats;
  if (working !== original) await writeFile(input.filePath, working);
  const finalBytes = working === original ? original : working;
  return {
    explicitVisible,
    metadataFormats,
    sha256: createHash('sha256').update(finalBytes).digest('hex'),
  };
}
