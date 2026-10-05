const MAX_DIMENSION = 20_000;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;
const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function dimensions(width: number, height: number): { width: number; height: number } | null {
  return Number.isInteger(width) && Number.isInteger(height) && width >= 1 && height >= 1 && width <= MAX_DIMENSION && height <= MAX_DIMENSION
    ? { width, height }
    : null;
}

function uint24le(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
}

function pngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24 || !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8, false) !== 13 || String.fromCharCode(...bytes.subarray(12, 16)) !== 'IHDR') return null;
  return dimensions(view.getUint32(16, false), view.getUint32(20, false));
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return null;
    const marker = bytes[offset++]!;
    // Markers without a length field, and the start-of-image marker, can be skipped.
    if (marker === 0x00 || marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) continue;
    if (offset + 2 > bytes.length) return null;
    const length = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (length < 2 || offset + length > bytes.length) return null;
    if (JPEG_SOF.has(marker)) {
      if (length < 7) return null;
      const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
      const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      return dimensions(width, height);
    }
    // Image data follows SOS; dimensions must have appeared in a frame header already.
    if (marker === 0xda) return null;
    offset += length;
  }
  return null;
}

function webpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 12 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'RIFF' || String.fromCharCode(...bytes.subarray(8, 12)) !== 'WEBP') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffEnd = 8 + view.getUint32(4, true);
  if (riffEnd < 12 || riffEnd > bytes.length) return null;
  let offset = 12;
  while (offset + 8 <= riffEnd) {
    const kind = String.fromCharCode(...bytes.subarray(offset, offset + 4));
    const size = view.getUint32(offset + 4, true);
    const data = offset + 8;
    const end = data + size;
    if (end > riffEnd) return null;
    if (kind === 'VP8X') {
      if (size < 10) return null;
      return dimensions(uint24le(bytes, data + 4) + 1, uint24le(bytes, data + 7) + 1);
    }
    if (kind === 'VP8L') {
      if (size < 5 || bytes[data] !== 0x2f) return null;
      const b1 = bytes[data + 1]!, b2 = bytes[data + 2]!, b3 = bytes[data + 3]!, b4 = bytes[data + 4]!;
      const width = 1 + b1 + ((b2 & 0x3f) << 8);
      const height = 1 + (b2 >> 6) + (b3 << 2) + ((b4 & 0x0f) << 10);
      return dimensions(width, height);
    }
    if (kind === 'VP8 ') {
      if (size < 10 || bytes[data + 3] !== 0x9d || bytes[data + 4] !== 0x01 || bytes[data + 5] !== 0x2a) return null;
      const width = ((bytes[data + 6]! | (bytes[data + 7]! << 8)) & 0x3fff);
      const height = ((bytes[data + 8]! | (bytes[data + 9]! << 8)) & 0x3fff);
      return dimensions(width, height);
    }
    offset = end + (size & 1);
  }
  return offset === riffEnd ? null : null;
}

/** Read raster dimensions from image headers without decoding or allocating pixel data. */
export function readImageDimensions(bytes: Uint8Array, mime: string): { width: number; height: number } | null {
  if (!(bytes instanceof Uint8Array)) return null;
  if (mime === 'image/png') return pngDimensions(bytes);
  if (mime === 'image/jpeg') return jpegDimensions(bytes);
  if (mime === 'image/webp') return webpDimensions(bytes);
  return null;
}
