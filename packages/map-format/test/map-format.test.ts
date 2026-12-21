import test from 'node:test';
import assert from 'node:assert/strict';
import { strToU8, zipSync } from 'fflate';
import type { MapBundle } from '@coc/shared';
import { MAX_MAP_FONT_SIZE, MAX_MAP_STROKE_WIDTH } from '@coc/shared';
import { decodeMapBundle, decodeMapImports, encodeMapBundle, encodeMapCollection, readImageDimensions, validateScene } from '../src/index.ts';

const png = Uint8Array.from([137,80,78,71,13,10,26,10,0,0,0,0]);
function bundle(): MapBundle {
  return {
    manifest: { format: 'coc-map', schemaVersion: 1, assets: { backdrop: { path: 'assets/bg.png', mime: 'image/png' } },
      scene: { id: 'scene-old', name: '저택', width: 1200, height: 800, grid: { enabled: true, size: 64, color: '#777777' }, backgroundAssetId: 'backdrop',
        objects: [{ id: 'wall', type: 'rect', layer: 'gm', x: 2, y: 3, width: 100, height: 10, rotation: 0, color: '#ffffff', text: '비밀 벽', opacity: 0.42 }],
        tokens: [{ id: 'npc', name: '관리인', x: 50, y: 70, size: 48, color: '#ff0000', characterId: 'old-char', ownerId: 'old-owner', layer: 'gm', version: 5 }], gmNotes: 'GM에게만', version: 2 } },
    assets: { backdrop: png }
  };
}

test('map ZIP file round trip preserves GM-only content while clearing old player links', () => {
  const decoded = decodeMapBundle(encodeMapBundle(bundle()));
  assert.equal(decoded.manifest.scene.gmNotes, 'GM에게만');
  assert.equal(decoded.manifest.scene.objects[0].layer, 'gm');
  assert.equal(decoded.manifest.scene.objects[0].opacity, 0.42);
  assert.equal(decoded.manifest.scene.tokens[0].characterId, null);
  assert.equal(decoded.manifest.scene.tokens[0].ownerId, null);
  assert.deepEqual(decoded.assets.backdrop, png);
});

test('default map zoom survives ZIP round trips and is optional on older maps', () => {
  const source = bundle();
  assert.equal(decodeMapBundle(encodeMapBundle(source)).manifest.scene.defaultZoom, undefined);
  for (const zoom of [.05, .75, 4]) {
    source.manifest.scene.defaultZoom = zoom;
    assert.equal(decodeMapBundle(encodeMapBundle(source)).manifest.scene.defaultZoom, zoom);
  }
  for (const zoom of [.049, 4.01, Infinity]) {
    source.manifest.scene.defaultZoom = zoom;
    assert.throws(() => encodeMapBundle(source), /기본 배율/);
  }
});

test('a large editable map with Korean text can be exported and imported', () => {
  const source = bundle();
  const label = { ...source.manifest.scene.objects[0]!, type: 'text' as const, text: '안개'.repeat(4500) };
  source.manifest.scene.objects = Array.from({ length: 100 }, (_, index) => ({ ...label, id: `label-${index}` }));
  const result = decodeMapBundle(encodeMapBundle(source));
  assert.deepEqual(result.manifest.scene.objects, source.manifest.scene.objects);
});

test('whole-map downloads and selections of individual maps import in order with images and private layers', () => {
  const first = bundle(), second = bundle(); second.manifest.scene.name = '다음 장면';
  const map1 = encodeMapBundle(first), map2 = encodeMapBundle(second);
  const archive = encodeMapCollection({ '저택-1234.cocmap.zip': map1, '다음 장면-5678.cocmap.zip': map2 }, '전체 맵 다운로드');
  const decoded = decodeMapImports([archive]);
  assert.deepEqual(decoded.map(map => map.manifest.scene.name), ['저택', '다음 장면']);
  assert.deepEqual(decoded[0].assets.backdrop, png);
  assert.equal(decoded[0].manifest.scene.gmNotes, 'GM에게만');
  assert.equal(decoded[0].manifest.scene.tokens[0].ownerId, null);
  assert.equal(decoded[0].manifest.scene.tokens[0].characterId, null);
  assert.deepEqual(decodeMapImports([map2, archive]).map(map => map.manifest.scene.name), ['다음 장면', '저택', '다음 장면']);
});

test('batch imports reject unsafe collections, recursive archives, corrupt inner maps and excessive map counts', () => {
  const map = encodeMapBundle(bundle());
  for (const name of ['../escape.cocmap.zip', 'folder/map.cocmap.zip', 'C:map.cocmap.zip', 'extra.txt']) {
    assert.throws(() => decodeMapImports([zipSync({ [name]: map })]), /경로|전체 맵/);
  }
  assert.throws(() => decodeMapImports([zipSync({ 'README.txt': strToU8('empty') })]), /불러올/);
  assert.throws(() => decodeMapImports([zipSync({ 'good.cocmap.zip': map, 'bad.cocmap.zip': new Uint8Array(10) })]), /ZIP/);
  const collection = zipSync({ 'map.cocmap.zip': map });
  assert.throws(() => decodeMapImports([zipSync({ 'nested.cocmap.zip': collection })]), /경로|manifest/);
  assert.throws(() => decodeMapImports(Array.from({ length: 101 }, () => map)), /100/);
  const excessive = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`map-${i}.cocmap.zip`, map]));
  assert.throws(() => encodeMapCollection(excessive), /100/);
  assert.throws(() => decodeMapImports([zipSync(excessive)]), /100/);
  const forged = zipSync({ 'map.cocmap.zip': map }, { level: 0 });
  const view = new DataView(forged.buffer);
  const eocd = forged.length - 22, directory = view.getUint32(eocd + 16, true);
  view.setUint32(directory + 24, 26 * 1024 * 1024, true);
  view.setUint32(22, 26 * 1024 * 1024, true);
  assert.throws(() => decodeMapImports([forged]), /100MB/);
});

test('object opacity is optional for legacy maps and bounded from zero to one', () => {
  const scene = bundle().manifest.scene;
  delete scene.objects[0]!.opacity;
  assert.equal(validateScene(scene).objects[0]?.opacity, undefined);
  for (const opacity of [-0.01, 1.01, Number.NaN]) {
    assert.throws(() => validateScene({ ...scene, objects: [{ ...scene.objects[0], opacity }] }), /불투명도/);
  }
});

test('stroke width is optional for legacy scenes and preserved when present', () => {
  const source = bundle();
  source.manifest.scene.objects[0]!.strokeWidth = MAX_MAP_STROKE_WIDTH;
  const decoded = decodeMapBundle(encodeMapBundle(source)).manifest.scene;
  assert.equal(decoded.objects[0]?.strokeWidth, MAX_MAP_STROKE_WIDTH);
  const legacy = bundle().manifest.scene;
  assert.equal(validateScene(legacy).objects[0]?.strokeWidth, undefined);
  for (const strokeWidth of [0, MAX_MAP_STROKE_WIDTH + .1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => validateScene({ ...legacy, objects: [{ ...legacy.objects[0], strokeWidth }] }), /선 너비/);
  }
});

test('text font sizes survive map ZIP round trips while legacy maps remain valid', () => {
  const source = bundle();
  source.manifest.scene.objects[0]!.type = 'text';
  source.manifest.scene.objects[0]!.fontSize = 128;
  assert.equal(decodeMapBundle(encodeMapBundle(source)).manifest.scene.objects[0]?.fontSize, 128);
  const legacy = bundle().manifest.scene;
  assert.equal(validateScene(legacy).objects[0]?.fontSize, undefined);
  for (const fontSize of [0, MAX_MAP_FONT_SIZE + 1, Number.NaN, Number.POSITIVE_INFINITY, '48']) {
    assert.throws(() => validateScene({ ...legacy, objects: [{ ...legacy.objects[0], fontSize }] }), /글자 크기/);
  }
});

test('scene dimensions allow one-pixel and 20,000-pixel backgrounds', () => {
  const scene = bundle().manifest.scene;
  assert.deepEqual([validateScene({ ...scene, width: 1, height: 1 }).width, validateScene({ ...scene, width: 20000, height: 20000 }).height], [1, 20000]);
  assert.throws(() => validateScene({ ...scene, width: 0 }), /너비/);
  assert.throws(() => validateScene({ ...scene, height: 20001 }), /높이/);
});

test('image dimension reader supports a one-pixel PNG and PNG IHDR bounds', () => {
  const onePixelPng = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64'));
  assert.deepEqual(readImageDimensions(onePixelPng, 'image/png'), { width: 1, height: 1 });
  const oversized = new Uint8Array(onePixelPng);
  new DataView(oversized.buffer).setUint32(16, 20001, false);
  assert.equal(readImageDimensions(oversized, 'image/png'), null);
  assert.equal(readImageDimensions(png, 'image/png'), null);
});

function jpegFrame(marker: number, width: number, height: number): Uint8Array {
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, marker, 0, 10, 8,
    height >> 8, height & 255, width >> 8, width & 255, 1, 0x11, 0, 0xff, 0xd9]);
}

function webpChunk(kind: string, data: number[]): Uint8Array {
  const size = data.length;
  const paddedSize = size + (size & 1);
  const bytes = new Uint8Array(12 + 8 + paddedSize);
  bytes.set([...'RIFF'].map(char => char.charCodeAt(0)), 0);
  new DataView(bytes.buffer).setUint32(4, bytes.length - 8, true);
  bytes.set([...'WEBP'].map(char => char.charCodeAt(0)), 8);
  bytes.set([...kind].map(char => char.charCodeAt(0)), 12);
  new DataView(bytes.buffer).setUint32(16, size, true);
  bytes.set(data, 20);
  return bytes;
}

test('image dimension reader supports baseline and progressive JPEG SOF markers', () => {
  assert.deepEqual(readImageDimensions(jpegFrame(0xc0, 320, 240), 'image/jpeg'), { width: 320, height: 240 });
  assert.deepEqual(readImageDimensions(jpegFrame(0xc2, 640, 480), 'image/jpeg'), { width: 640, height: 480 });
  assert.equal(readImageDimensions(jpegFrame(0xc2, 0, 1), 'image/jpeg'), null);
  assert.equal(readImageDimensions(Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0, 12]), 'image/jpeg'), null);
});

test('image dimension reader supports WebP extended, lossless, and lossy headers', () => {
  const extended = [0, 0, 0, 0, 99, 0, 0, 199, 0, 0];
  assert.deepEqual(readImageDimensions(webpChunk('VP8X', extended), 'image/webp'), { width: 100, height: 200 });
  // VP8L packs width-1 into bits 0..13 and height-1 into bits 14..27.
  assert.deepEqual(readImageDimensions(webpChunk('VP8L', [0x2f, 9, 0, 0, 0]), 'image/webp'), { width: 10, height: 1 });
  assert.deepEqual(readImageDimensions(webpChunk('VP8 ', [0, 0, 0, 0x9d, 1, 0x2a, 50, 0, 25, 0]), 'image/webp'), { width: 50, height: 25 });
  assert.equal(readImageDimensions(webpChunk('VP8X', [0, 0, 0, 0, 0xff, 0xff, 0xff, 0, 0, 0]), 'image/webp'), null);
  assert.equal(readImageDimensions(new Uint8Array([82, 73, 70, 70]), 'image/webp'), null);
});

test('path traversal, missing assets, and spoofed image signatures are rejected', () => {
  const hostile = bundle(); hostile.manifest.assets.backdrop.path = 'assets/../../outside.png';
  assert.throws(() => encodeMapBundle(hostile), /경로/);
  const missing = bundle(); delete missing.assets.backdrop;
  assert.throws(() => encodeMapBundle(missing), /파일이 없습니다/);
  const spoofed = bundle(); spoofed.assets.backdrop = new Uint8Array([1, 2, 3, 4]);
  assert.throws(() => encodeMapBundle(spoofed), /이미지 서명/);
  const noFile = bundle(); noFile.manifest.scene.backgroundAssetId = 'absent';
  assert.throws(() => encodeMapBundle(noFile), /이미지 absent 파일이 없습니다/);
});

test('ZIP entries are preflighted for traversal before decompression', () => {
  const zip = zipSync({ '../escape.png': png, 'manifest.json': strToU8('{}') });
  assert.throws(() => decodeMapBundle(zip), /경로/);
});

test('ZIP bomb central-directory sizes are rejected before archive extraction', () => {
  const zip = zipSync({ 'manifest.json': strToU8('{}') });
  let central = -1;
  for (let i = 0; i < zip.length - 4; i++) if (zip[i] === 0x50 && zip[i + 1] === 0x4b && zip[i + 2] === 0x01 && zip[i + 3] === 0x02) { central = i; break; }
  assert.notEqual(central, -1);
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const local = view.getUint32(central + 42, true);
  view.setUint32(central + 24, 50 * 1024 * 1024 + 1, true);
  view.setUint32(local + 22, 50 * 1024 * 1024 + 1, true);
  assert.throws(() => decodeMapBundle(zip), /50MB/);
});

test('scene validation bounds dimensions and preserves all required layer fields', () => {
  const scene = bundle().manifest.scene;
  assert.equal(validateScene(scene).tokens.length, 1);
  assert.throws(() => validateScene({ ...scene, width: 1e9 }), /너비/);
  assert.throws(() => validateScene({ ...scene, version: 1.5 }), /정수/);
  assert.throws(() => validateScene({ ...scene, tokens: [{ ...scene.tokens[0], id: scene.objects[0]!.id }] }), /ID .*중복/);
  const reserved = bundle();
  Object.defineProperty(reserved.manifest.assets, 'constructor', { value: { path: 'assets/c.png', mime: 'image/png' }, enumerable: true });
  Object.defineProperty(reserved.assets, 'constructor', { value: png, enumerable: true });
  assert.throws(() => encodeMapBundle(reserved), /이미지 참조/);
});

test('optional grid snapping and freehand path points survive map ZIP round trips', () => {
  const source = bundle();
  source.manifest.scene.grid.snap = false;
  source.manifest.scene.objects.push({ id: 'ink', type: 'path', layer: 'public', x: 10, y: 20, width: 40, height: 30, rotation: 0, color: '#abcdef', text: '', points: [{ x: 10, y: 20 }, { x: 22, y: 44 }, { x: 50, y: 30 }] });
  const result = decodeMapBundle(encodeMapBundle(source)).manifest.scene;
  assert.equal(result.grid.snap, false);
  assert.equal(result.objects[1]?.type, 'path');
  assert.deepEqual(result.objects[1]?.points, source.manifest.scene.objects[1]?.points);
  assert.throws(() => validateScene({ ...source.manifest.scene, grid: { ...source.manifest.scene.grid, snap: 'yes' } }), /스냅/);
  assert.throws(() => validateScene({ ...source.manifest.scene, objects: [{ ...source.manifest.scene.objects[1], points: [{ x: Infinity, y: 0 }, { x: 1, y: 1 }] }] }), /선 포인트 X/);
});

test('ZIP local and central headers must agree before streaming', () => {
  const zip = zipSync({ 'manifest.json': strToU8('{}') });
  let central = -1;
  for (let i = 0; i < zip.length - 4; i++) if (zip[i] === 0x50 && zip[i + 1] === 0x4b && zip[i + 2] === 0x01 && zip[i + 3] === 0x02) { central = i; break; }
  assert.notEqual(central, -1);
  const local = new DataView(zip.buffer, zip.byteOffset, zip.byteLength).getUint32(central + 42, true);
  new DataView(zip.buffer, zip.byteOffset, zip.byteLength).setUint16(local + 8, 0, true);
  assert.throws(() => decodeMapBundle(zip), /일치하지 않습니다/);
});
