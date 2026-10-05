import test from 'node:test';
import assert from 'node:assert/strict';
import { strToU8, zipSync } from 'fflate';
import type { MapBundle } from '@coc/shared';
import { decodeMapBundle, encodeMapBundle, validateScene } from '../src/index.ts';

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

test('object opacity is optional for legacy maps and bounded from zero to one', () => {
  const scene = bundle().manifest.scene;
  delete scene.objects[0]!.opacity;
  assert.equal(validateScene(scene).objects[0]?.opacity, undefined);
  for (const opacity of [-0.01, 1.01, Number.NaN]) {
    assert.throws(() => validateScene({ ...scene, objects: [{ ...scene.objects[0], opacity }] }), /불투명도/);
  }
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
