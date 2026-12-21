import { strFromU8, strToU8, Unzip, UnzipInflate, UnzipPassThrough, zipSync } from 'fflate';
import type { MapBundle, MapManifest, MapObject, Scene, Token } from '@coc/shared';
import { MAX_MAP_FONT_SIZE, MAX_MAP_STROKE_WIDTH, MAX_MAP_ZOOM, MIN_MAP_ZOOM } from '@coc/shared';
export { readImageDimensions } from './image-size.ts';

const MAX_ARCHIVE = 25 * 1024 * 1024;
const MAX_EXPANDED = 50 * 1024 * 1024;
const MAX_ASSETS = 100;
const MAX_IMAGE = 20 * 1024 * 1024;
const MAX_MANIFEST = 20 * 1024 * 1024;
export const MAX_MAP_IMPORT_ARCHIVE = 100 * 1024 * 1024;
export const MAX_MAP_IMPORT_EXPANDED = 250 * 1024 * 1024;
export const MAX_MAP_IMPORT_SCENES = 100;
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const encoder = new TextEncoder();

function fail(message: string): never { throw new Error(message); }
function isRecord(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function boundedNumber(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) fail(`${label} 범위를 벗어났습니다.`);
  return value;
}
function boundedInteger(value: unknown, min: number, max: number, label: string): number {
  const result = boundedNumber(value, min, max, label);
  if (!Number.isInteger(result)) fail(`${label}은(는) 정수여야 합니다.`);
  return result;
}
function boundedString(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || value.length > max) fail(`${label}이 올바르지 않습니다.`);
  return value;
}
const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
function validId(value: unknown): value is string { return typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value) && !RESERVED_IDS.has(value); }

export function validateScene(input: unknown): Scene {
  if (!isRecord(input)) fail('장면 데이터가 객체가 아닙니다.');
  const grid = input.grid;
  if (!isRecord(grid)) fail('그리드 설정이 올바르지 않습니다.');
  if (typeof grid.enabled !== 'boolean') fail('그리드 사용 여부가 올바르지 않습니다.');
  if (grid.snap !== undefined && typeof grid.snap !== 'boolean') fail('그리드 스냅 설정이 올바르지 않습니다.');
  const safeGrid = { enabled: grid.enabled, size: boundedNumber(grid.size, 4, 512, '그리드 크기'), color: boundedString(grid.color, 32, '그리드 색상'), ...(grid.snap !== undefined ? { snap: grid.snap } : {}) };
  if (!/^#[0-9a-f]{3,8}$/i.test(safeGrid.color)) fail('그리드 색상은 HEX 형식이어야 합니다.');
  if (!validId(input.id)) fail('장면 ID가 올바르지 않습니다.');
  const id = input.id;
  const name = boundedString(input.name, 120, '장면 이름');
  const width = boundedNumber(input.width, 1, 20000, '장면 너비');
  const height = boundedNumber(input.height, 1, 20000, '장면 높이');
  const version = boundedInteger(input.version, 0, 1_000_000, '장면 버전');
  const defaultZoom = input.defaultZoom === undefined ? undefined : boundedNumber(input.defaultZoom, MIN_MAP_ZOOM, MAX_MAP_ZOOM, '기본 배율');
  const bg = input.backgroundAssetId;
  if (bg !== null && bg !== undefined && !validId(bg)) fail('배경 이미지 참조가 올바르지 않습니다.');
  const rawObjects = input.objects;
  const rawTokens = input.tokens;
  if (!Array.isArray(rawObjects) || rawObjects.length > 2000) fail('오브젝트는 2,000개 이하여야 합니다.');
  if (!Array.isArray(rawTokens) || rawTokens.length > 1000) fail('토큰은 1,000개 이하여야 합니다.');
  const objects: MapObject[] = rawObjects.map((entry, index) => {
    if (!isRecord(entry)) fail(`오브젝트 ${index + 1}이 올바르지 않습니다.`);
    if (!['rect', 'line', 'text', 'image', 'path'].includes(String(entry.type))) fail(`오브젝트 ${index + 1} 유형이 올바르지 않습니다.`);
    if (entry.layer !== 'public' && entry.layer !== 'gm') fail(`오브젝트 ${index + 1} 레이어가 올바르지 않습니다.`);
    const color = boundedString(entry.color, 32, '오브젝트 색상');
    if (!/^#[0-9a-f]{3,8}$/i.test(color)) fail('오브젝트 색상은 HEX 형식이어야 합니다.');
    const assetId = entry.assetId;
    if (assetId !== undefined && !validId(assetId)) fail('오브젝트 이미지 참조가 올바르지 않습니다.');
    const opacity = entry.opacity === undefined ? undefined : boundedNumber(entry.opacity, 0, 1, '오브젝트 불투명도');
    const strokeWidth = entry.strokeWidth === undefined ? undefined : boundedNumber(entry.strokeWidth, 1, MAX_MAP_STROKE_WIDTH, '오브젝트 선 너비');
    const fontSize = entry.fontSize === undefined ? undefined : boundedNumber(entry.fontSize, 1, MAX_MAP_FONT_SIZE, '오브젝트 글자 크기');
    if (!validId(entry.id)) fail(`오브젝트 ${index + 1} ID가 올바르지 않습니다.`);
    let points: MapObject['points'];
    if (entry.points !== undefined) {
      if (!Array.isArray(entry.points) || entry.points.length < 2 || entry.points.length > 10000) fail('선 포인트는 2개 이상 10,000개 이하여야 합니다.');
      points = entry.points.map((point, pointIndex) => {
        if (!isRecord(point)) fail(`선 포인트 ${pointIndex + 1}이 올바르지 않습니다.`);
        return { x: boundedNumber(point.x, -100000, 100000, '선 포인트 X'), y: boundedNumber(point.y, -100000, 100000, '선 포인트 Y') };
      });
    }
    if ((entry.type === 'line' || entry.type === 'path') && !points && (entry.width === 0 && entry.height === 0)) fail('선의 길이가 0일 수 없습니다.');
    return { id: entry.id, type: entry.type as MapObject['type'], layer: entry.layer,
      x: boundedNumber(entry.x, -100000, 100000, '오브젝트 X'), y: boundedNumber(entry.y, -100000, 100000, '오브젝트 Y'),
      width: boundedNumber(entry.width, 0, 20000, '오브젝트 너비'), height: boundedNumber(entry.height, 0, 20000, '오브젝트 높이'),
      rotation: boundedNumber(entry.rotation, -36000, 36000, '오브젝트 회전'), color, text: boundedString(entry.text, 10000, '오브젝트 텍스트'), ...(assetId ? { assetId: assetId as string } : {}), ...(points ? { points } : {}), ...(opacity !== undefined ? { opacity } : {}), ...(strokeWidth !== undefined ? { strokeWidth } : {}), ...(fontSize !== undefined ? { fontSize } : {}) };
  });
  const tokens: Token[] = rawTokens.map((entry, index) => {
    if (!isRecord(entry)) fail(`토큰 ${index + 1}이 올바르지 않습니다.`);
    if (entry.layer !== 'public' && entry.layer !== 'gm') fail(`토큰 ${index + 1} 레이어가 올바르지 않습니다.`);
    const color = boundedString(entry.color, 32, '토큰 색상');
    if (!/^#[0-9a-f]{3,8}$/i.test(color)) fail('토큰 색상은 HEX 형식이어야 합니다.');
    const assetId = entry.assetId;
    if (assetId !== undefined && !validId(assetId)) fail('토큰 이미지 참조가 올바르지 않습니다.');
    if (!validId(entry.id)) fail(`토큰 ${index + 1} ID가 올바르지 않습니다.`);
    return { id: entry.id, name: boundedString(entry.name, 120, '토큰 이름'),
      x: boundedNumber(entry.x, -100000, 100000, '토큰 X'), y: boundedNumber(entry.y, -100000, 100000, '토큰 Y'),
      size: boundedNumber(entry.size, 1, 1000, '토큰 크기'), color,
      characterId: entry.characterId === null || entry.characterId === undefined ? null : boundedString(entry.characterId, 100, '캐릭터 참조'),
      ownerId: entry.ownerId === null || entry.ownerId === undefined ? null : boundedString(entry.ownerId, 100, '소유자 참조'),
      layer: entry.layer, version: boundedInteger(entry.version, 0, 1_000_000, '토큰 버전'), ...(assetId ? { assetId: assetId as string } : {}) };
  });
  const ids = new Set<string>();
  for (const entity of [...objects, ...tokens]) {
    if (ids.has(entity.id)) fail(`오브젝트 또는 토큰 ID ${entity.id}가 중복되었습니다.`);
    ids.add(entity.id);
  }
  const gmNotes = input.gmNotes === undefined ? undefined : boundedString(input.gmNotes, 50000, 'GM 메모');
  return { id, name, width, height, grid: safeGrid, backgroundAssetId: (bg ?? null) as string | null, objects, tokens,
    ...(gmNotes !== undefined ? { gmNotes } : {}), ...(defaultZoom !== undefined ? { defaultZoom } : {}), version };
}

function signature(bytes: Uint8Array, mime: string): boolean {
  if (mime === 'image/png') return bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((v,i) => bytes[i] === v);
  if (mime === 'image/jpeg') return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  return mime === 'image/webp' && bytes.length >= 12 && strFromU8(bytes.subarray(0,4)) === 'RIFF' && strFromU8(bytes.subarray(8,12)) === 'WEBP';
}

function safePath(path: string): boolean {
  return path.startsWith('assets/') && !path.startsWith('/') && !path.startsWith('\\') && !/^[A-Za-z]:/.test(path) &&
    !path.includes('\\') && !path.split('/').some(part => !part || part === '.' || part === '..') && !path.includes(':');
}

interface ZipLimits {
  archive: number; expanded: number; entry: number; count: number;
  path: (name: string) => boolean; required?: string; archiveError: string; expandedError: string;
}
const MAP_ZIP_LIMITS: ZipLimits = { archive: MAX_ARCHIVE, expanded: MAX_EXPANDED, entry: MAX_IMAGE + 1_000_000, count: MAX_ASSETS + 1,
  path: name => name === 'manifest.json' || safePath(name), required: 'manifest.json', archiveError: '맵 ZIP은 25MB 이하여야 합니다.', expandedError: '압축 해제 후 맵 파일은 50MB 이하여야 합니다.' };
const safeMapName = (name: string) => /\.cocmap\.zip$/i.test(name) && !/[\\/:\u0000-\u001f]/.test(name);
const IMPORT_ZIP_LIMITS: ZipLimits = { archive: MAX_MAP_IMPORT_ARCHIVE, expanded: MAX_MAP_IMPORT_ARCHIVE, entry: MAX_ARCHIVE, count: MAX_MAP_IMPORT_SCENES + 1,
  path: name => name === 'README.txt' || safeMapName(name), archiveError: '전체 맵 ZIP은 100MB 이하여야 합니다.', expandedError: '전체 맵 ZIP의 내부 파일 합계는 100MB 이하여야 합니다.' };

function checkZipCentralDirectory(bytes: Uint8Array, limits = MAP_ZIP_LIMITS): Map<string, number> {
  if (bytes.length > limits.archive) fail(limits.archiveError);
  if (bytes.length < 22) fail('맵 ZIP 파일이 잘렸거나 올바르지 않습니다.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let p = bytes.length - 22, min = Math.max(0, bytes.length - 65557); p >= min; p--) {
    if (view.getUint32(p, true) === 0x06054b50) { eocd = p; break; }
  }
  if (eocd < 0) fail('맵 ZIP의 디렉터리를 찾을 수 없습니다.');
  const disk = view.getUint16(eocd + 4, true), dirDisk = view.getUint16(eocd + 6, true);
  const diskCount = view.getUint16(eocd + 8, true), count = view.getUint16(eocd + 10, true);
  const dirSize = view.getUint32(eocd + 12, true), dirOffset = view.getUint32(eocd + 16, true);
  const commentLen = view.getUint16(eocd + 20, true);
  if (disk || dirDisk || diskCount !== count || count > limits.count || eocd + 22 + commentLen !== bytes.length || dirOffset + dirSize > eocd) fail('분할 또는 비정상 ZIP은 지원하지 않습니다.');
  let cursor = dirOffset, total = 0;
  const names = new Map<string, number>();
  const localRanges: { start: number; end: number }[] = [];
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > dirOffset + dirSize || view.getUint32(cursor, true) !== 0x02014b50) fail('ZIP 파일 목록이 손상되었습니다.');
    const flags = view.getUint16(cursor + 8, true), method = view.getUint16(cursor + 10, true);
    const compressed = view.getUint32(cursor + 20, true), expanded = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true), extraLen = view.getUint16(cursor + 30, true), commentLength = view.getUint16(cursor + 32, true);
    const diskStart = view.getUint16(cursor + 34, true), external = view.getUint32(cursor + 38, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const end = cursor + 46 + nameLen + extraLen + commentLength;
    if (end > dirOffset + dirSize || diskStart !== 0 || (flags & ~0x800) !== 0 || ![0,8].includes(method)) fail('암호화되었거나 지원하지 않는 ZIP 항목입니다.');
    const name = strFromU8(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    if (!name || name.endsWith('/') || !limits.path(name) || names.has(name)) fail('ZIP 경로가 안전하지 않거나 중복되었습니다.');
    names.set(name, expanded);
    const unixMode = external >>> 16;
    if ((unixMode & 0xf000) === 0xa000) fail('심볼릭 링크 ZIP 항목은 허용되지 않습니다.');
    if (localOffset + 30 > dirOffset || view.getUint32(localOffset, true) !== 0x04034b50) fail('ZIP 로컬 파일 헤더가 손상되었습니다.');
    const localFlags = view.getUint16(localOffset + 6, true), localMethod = view.getUint16(localOffset + 8, true);
    const localCompressed = view.getUint32(localOffset + 18, true), localExpanded = view.getUint32(localOffset + 22, true);
    const localNameLen = view.getUint16(localOffset + 26, true), localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const localName = strFromU8(bytes.subarray(localOffset + 30, localOffset + 30 + localNameLen));
    if (localFlags !== flags || localMethod !== method || localName !== name || dataStart + compressed > dirOffset ||
        ((flags & 8) === 0 && (localCompressed !== compressed || localExpanded !== expanded)) ||
        ((flags & 8) !== 0 && ((localCompressed !== 0 && localCompressed !== compressed) || (localExpanded !== 0 && localExpanded !== expanded)))) {
      fail('ZIP 로컬 헤더와 중앙 디렉터리 정보가 일치하지 않습니다.');
    }
    localRanges.push({ start: localOffset, end: dataStart + compressed });
    total += expanded;
    if (total > limits.expanded || expanded > limits.entry || compressed > limits.archive) fail(limits.expandedError);
    cursor = end;
  }
  if (cursor !== dirOffset + dirSize || limits.required && !names.has(limits.required)) fail('맵 ZIP에 manifest.json이 없거나 목록이 잘못되었습니다.');
  localRanges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < localRanges.length; i++) if (localRanges[i]!.start < localRanges[i - 1]!.end) fail('ZIP 로컬 파일 데이터가 서로 겹칩니다.');
  return names;
}

function unzipBounded(bytes: Uint8Array, central: Map<string, number>, limits = MAP_ZIP_LIMITS): Record<string, Uint8Array> {
  const chunks: Record<string, Uint8Array[]> = {};
  const sizes: Record<string, number> = {};
  let count = 0, expanded = 0, streamError: unknown;
  const unzip = new Unzip(file => {
    count++;
    if (count > limits.count || !central.has(file.name) || Object.hasOwn(chunks, file.name)) { streamError = new Error('ZIP의 파일 목록이 디렉터리와 일치하지 않습니다.'); return; }
    if ((file.size !== undefined && file.size > limits.archive) || (file.originalSize !== undefined && file.originalSize > limits.expanded)) { streamError = new Error(limits.expandedError); return; }
    chunks[file.name] = [];
    sizes[file.name] = 0;
    file.ondata = (error, chunk) => {
      if (error) { streamError = error; return; }
      const nextFile = sizes[file.name] + chunk.byteLength;
      expanded += chunk.byteLength;
      if (nextFile > limits.entry || expanded > limits.expanded || nextFile > (central.get(file.name) ?? -1)) {
        streamError = new Error('압축 해제 데이터가 사전 검사한 크기를 초과했습니다.');
        return;
      }
      sizes[file.name] = nextFile;
      chunks[file.name].push(chunk);
    };
    try { file.start(); } catch (error) { streamError = error; }
  });
  unzip.register(UnzipPassThrough);
  unzip.register(UnzipInflate);
  try {
    for (let offset = 0; offset < bytes.length; offset += 16 * 1024) {
      unzip.push(bytes.subarray(offset, Math.min(bytes.length, offset + 16 * 1024)), offset + 16 * 1024 >= bytes.length);
      if (streamError) throw streamError;
    }
  } catch (error) {
    return fail(error instanceof Error && error.message === limits.expandedError ? error.message : '맵 ZIP 압축 데이터가 손상되었거나 안전하지 않습니다.');
  }
  if (count !== central.size || Object.keys(chunks).length !== central.size) fail('맵 ZIP의 항목 목록이 완전하지 않습니다.');
  const output: Record<string, Uint8Array> = {};
  for (const [name, parts] of Object.entries(chunks)) {
    if (sizes[name] !== central.get(name)) fail('ZIP 항목의 실제 크기와 디렉터리 정보가 다릅니다.');
    const file = new Uint8Array(sizes[name]);
    let offset = 0;
    for (const part of parts) { file.set(part, offset); offset += part.byteLength; }
    output[name] = file;
  }
  return output;
}

function prepareBundle(bundle: MapBundle): { manifest: MapManifest; files: Record<string, Uint8Array> } {
  if (!isRecord(bundle) || !isRecord(bundle.manifest) || !isRecord(bundle.assets)) fail('맵 묶음 형식이 올바르지 않습니다.');
  const incoming = bundle.manifest;
  if (incoming.format !== 'coc-map' || incoming.schemaVersion !== 1) fail('지원하지 않는 맵 파일 형식 또는 버전입니다.');
  const scene = validateScene(incoming.scene);
  const entries = Object.entries(incoming.assets);
  if (entries.length > MAX_ASSETS || Object.keys(bundle.assets).length > MAX_ASSETS) fail('맵 이미지 수가 허용 범위를 벗어났습니다.');
  const files: Record<string, Uint8Array> = {};
  const assets: MapManifest['assets'] = {};
  let total = 0;
  for (const [id, descriptor] of entries) {
    if (!validId(id) || !isRecord(descriptor)) fail('이미지 참조가 올바르지 않습니다.');
    const path = boundedString(descriptor.path, 240, '이미지 경로');
    if (!safePath(path) || Object.values(assets).some(item => item.path === path)) fail('이미지 경로가 안전하지 않거나 중복되었습니다.');
    const mime = descriptor.mime;
    if (typeof mime !== 'string' || !IMAGE_MIMES.has(mime)) fail('PNG, JPEG, WebP 이미지만 사용할 수 있습니다.');
    const bytes = bundle.assets[id];
    if (!(bytes instanceof Uint8Array)) fail(`이미지 ${id} 파일이 없습니다.`);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE || !signature(bytes, mime)) fail('이미지 서명이 올바르지 않거나 파일이 너무 큽니다.');
    total += bytes.byteLength;
    if (total > MAX_EXPANDED) fail('맵 이미지 합계가 50MB를 초과합니다.');
    files[path] = bytes;
    assets[id] = { path, mime };
  }
  const referenced = [scene.backgroundAssetId, ...scene.objects.map(o => o.assetId ?? null), ...scene.tokens.map(t => t.assetId ?? null)].filter((v): v is string => !!v);
  for (const ref of referenced) if (!assets[ref]) fail(`참조된 이미지 ${ref} 파일이 없습니다.`);
  // A map file is portable: token appearance and placement survive, but ownership never does.
  scene.tokens = scene.tokens.map(token => ({ ...token, characterId: null, ownerId: null }));
  return { manifest: { format: 'coc-map', schemaVersion: 1, scene, assets }, files };
}

export function encodeMapBundle(bundle: MapBundle): Uint8Array {
  const { manifest, files } = prepareBundle(bundle);
  const manifestBytes = strToU8(JSON.stringify(manifest));
  if (manifestBytes.byteLength > MAX_MANIFEST) fail('manifest.json은 20MB 이하여야 합니다.');
  const expanded = Object.values(files).reduce((total, file) => total + file.byteLength, manifestBytes.byteLength);
  if (expanded > MAX_EXPANDED) fail(MAP_ZIP_LIMITS.expandedError);
  const result = zipSync({ 'manifest.json': manifestBytes, ...files }, { level: 6 });
  if (result.byteLength > MAX_ARCHIVE) fail('생성된 맵 ZIP은 25MB 이하여야 합니다.');
  return result;
}

export function decodeMapBundle(bytes: Uint8Array): MapBundle {
  if (!(bytes instanceof Uint8Array)) fail('맵 ZIP은 Uint8Array여야 합니다.');
  const central = checkZipCentralDirectory(bytes);
  const files = unzipBounded(bytes, central);
  const names = Object.keys(files);
  if (names.length > MAX_ASSETS + 1 || names.some(name => name !== 'manifest.json' && !safePath(name))) fail('맵 ZIP 경로 또는 파일 수가 올바르지 않습니다.');
  const rawManifest = files['manifest.json'];
  if (!rawManifest || rawManifest.byteLength > MAX_MANIFEST) fail('manifest.json이 없거나 20MB를 초과합니다.');
  let raw: unknown;
  try { raw = JSON.parse(strFromU8(rawManifest)); } catch { return fail('manifest.json 형식이 올바르지 않습니다.'); }
  if (!isRecord(raw) || raw.format !== 'coc-map' || raw.schemaVersion !== 1 || !isRecord(raw.assets)) fail('지원하지 않는 맵 파일 형식 또는 버전입니다.');
  const descriptorEntries = Object.entries(raw.assets);
  if (descriptorEntries.length > MAX_ASSETS) fail('맵 이미지 수가 100개를 초과합니다.');
  const assets: Record<string, Uint8Array> = {};
  const descriptors: MapManifest['assets'] = {};
  const expected = new Set<string>(['manifest.json']);
  for (const [id, descriptor] of descriptorEntries) {
    if (!validId(id) || !isRecord(descriptor)) fail('맵 이미지 참조가 올바르지 않습니다.');
    const path = boundedString(descriptor.path, 240, '이미지 경로');
    const mime = descriptor.mime;
    if (!safePath(path) || expected.has(path)) fail('맵 이미지 경로가 안전하지 않거나 중복되었습니다.');
    if (typeof mime !== 'string' || !IMAGE_MIMES.has(mime)) fail('지원하지 않는 이미지 형식입니다.');
    const bytesForAsset = files[path];
    if (!bytesForAsset || bytesForAsset.byteLength > MAX_IMAGE || !signature(bytesForAsset, mime)) fail(`이미지 ${path}이 누락되었거나 형식이 올바르지 않습니다.`);
    expected.add(path); assets[id] = bytesForAsset; descriptors[id] = { path, mime };
  }
  if (names.some(name => !expected.has(name)) || names.length !== expected.size) fail('목록에 등록되지 않은 ZIP 파일이 있습니다.');
  const scene = validateScene(raw.scene);
  const referenced = [scene.backgroundAssetId, ...scene.objects.map(o => o.assetId ?? null), ...scene.tokens.map(t => t.assetId ?? null)].filter((v): v is string => !!v);
  for (const ref of referenced) if (!assets[ref]) fail(`참조된 이미지 ${ref} 파일이 없습니다.`);
  // Limit total decoded bytes even if the archive was built with unusual central-directory metadata.
  let expanded = encoder.encode(JSON.stringify(raw)).byteLength;
  for (const bytesForAsset of Object.values(assets)) expanded += bytesForAsset.byteLength;
  if (expanded > MAX_EXPANDED) fail('압축 해제 후 맵 파일은 50MB 이하여야 합니다.');
  return { manifest: { format: 'coc-map', schemaVersion: 1, scene: { ...scene, tokens: scene.tokens.map(t => ({ ...t, characterId: null, ownerId: null })) }, assets: descriptors }, assets };
}

/** Collect maps already validated by encodeMapBundle or decodeMapBundle. */
export function encodeMapCollection(maps: Record<string, Uint8Array>, readme?: string): Uint8Array {
  const entries = Object.entries(maps);
  if (!entries.length || entries.length > MAX_MAP_IMPORT_SCENES) fail('한 ZIP에 최대 100개의 맵을 담을 수 있습니다.');
  const readmeBytes = readme === undefined ? undefined : strToU8(readme);
  if (readmeBytes && readmeBytes.byteLength > 65536) fail('전체 맵 ZIP의 안내 파일이 너무 큽니다.');
  let stored = readmeBytes?.byteLength ?? 0;
  let expanded = 0;
  for (const [name, map] of entries) {
    if (!safeMapName(name)) fail('묶음에 포함할 맵 파일 이름이 올바르지 않습니다.');
    stored += map.byteLength;
    if (stored > MAX_MAP_IMPORT_ARCHIVE) fail(IMPORT_ZIP_LIMITS.archiveError);
    for (const size of checkZipCentralDirectory(map).values()) expanded += size;
    if (expanded > MAX_MAP_IMPORT_EXPANDED) fail('불러올 맵의 압축 해제 크기 합계는 250MB 이하여야 합니다.');
  }
  const result = zipSync(readmeBytes ? { ...maps, 'README.txt': readmeBytes } : maps, { level: 0 });
  if (result.byteLength > MAX_MAP_IMPORT_ARCHIVE) fail(IMPORT_ZIP_LIMITS.archiveError);
  return result;
}

/** Accept both a single map and the existing .maps.zip download, without recursive ZIPs. */
export function decodeMapImports(archives: readonly Uint8Array[]): MapBundle[] {
  if (!archives.length || archives.length > MAX_MAP_IMPORT_SCENES) fail('불러올 맵 파일은 1–100개를 선택하세요.');
  let archiveSize = 0, expanded = 0;
  const bundles: MapBundle[] = [];
  const addMap = (bytes: Uint8Array) => {
    if (bundles.length >= MAX_MAP_IMPORT_SCENES) fail('한 번에 최대 100개의 맵을 불러올 수 있습니다.');
    const bundle = decodeMapBundle(bytes);
    expanded += encoder.encode(JSON.stringify(bundle.manifest)).byteLength;
    for (const asset of Object.values(bundle.assets)) expanded += asset.byteLength;
    if (expanded > MAX_MAP_IMPORT_EXPANDED) fail('불러올 맵의 압축 해제 크기 합계는 250MB 이하여야 합니다.');
    bundles.push(bundle);
  };
  for (const bytes of archives) {
    if (!(bytes instanceof Uint8Array)) fail('맵 ZIP은 Uint8Array여야 합니다.');
    archiveSize += bytes.byteLength;
    if (archiveSize > MAX_MAP_IMPORT_ARCHIVE) fail('불러올 ZIP 파일의 합계는 100MB 이하여야 합니다.');
    // Inspect names before selecting the stricter single-map or collection policy.
    const central = checkZipCentralDirectory(bytes, { ...IMPORT_ZIP_LIMITS, entry: MAX_ARCHIVE, path: name => MAP_ZIP_LIMITS.path(name) || IMPORT_ZIP_LIMITS.path(name) });
    if (central.has('manifest.json')) { addMap(bytes); continue; }
    if ([...central.keys()].some(name => !IMPORT_ZIP_LIMITS.path(name))) fail('전체 맵 ZIP에는 .cocmap.zip과 README.txt만 넣을 수 있습니다.');
    const mapNames = [...central.keys()].filter(safeMapName);
    if (!mapNames.length) fail('전체 맵 ZIP에 불러올 .cocmap.zip 파일이 없습니다.');
    if ((central.get('README.txt') ?? 0) > 65536) fail('전체 맵 ZIP의 안내 파일이 너무 큽니다.');
    if (bundles.length + mapNames.length > MAX_MAP_IMPORT_SCENES) fail('한 번에 최대 100개의 맵을 불러올 수 있습니다.');
    const files = unzipBounded(bytes, central, IMPORT_ZIP_LIMITS);
    for (const name of mapNames) addMap(files[name]);
  }
  return bundles;
}
