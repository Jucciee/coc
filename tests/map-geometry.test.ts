import test from 'node:test';
import assert from 'node:assert/strict';
import { clampPoint, clampPoints, clampRect, moveRect, resizeRect, moveMapObject, normalizeRotation, resizeMapObject, rotatedResizeDelta, rotationDelta, snapDelta } from '../apps/tabletop/src/map-geometry.ts';
import type { MapObject } from '@coc/shared';

test('map geometry preserves grid-relative drag deltas and clamps the world edge', () => {
  assert.equal(snapDelta(24, 50), 0);
  assert.equal(snapDelta(26, 50), 50);
  assert.deepEqual(clampPoint({ x: -8, y: 240 }, 100, 200), { x: 0, y: 200 });
  assert.deepEqual(clampPoints([{ x: -1, y: 5 }, { x: 99, y: 210 }], 100, 200), [{ x: 0, y: 5 }, { x: 99, y: 200 }]);
});

test('rect move and resize stay inside even when less than the minimum size remains', () => {
  assert.deepEqual(moveRect({ x: 80, y: 70, width: 20, height: 30 }, 40, 50, 100, 100), { x: 80, y: 70, width: 20, height: 30 });
  assert.deepEqual(resizeRect({ x: 98, y: 96, width: 2, height: 4 }, 30, 30, 100, 100, 12), { x: 98, y: 96, width: 2, height: 4 });
  assert.deepEqual(clampRect({ x: -5, y: 90, width: 300, height: 30 }, 100, 100), { x: 0, y: 70, width: 100, height: 30 });
});

test('resize deltas rotate back into object-local coordinates', () => {
  const delta = rotatedResizeDelta(0, 20, 90);
  assert.ok(Math.abs(delta.x - 20) < 1e-9);
  assert.ok(Math.abs(delta.y) < 1e-9);
});

test('rotation remains continuous through the atan2 boundary in either direction', () => {
  assert.equal(rotationDelta(179, -179), 2);
  assert.equal(rotationDelta(-179, 179), -2);
  assert.equal(rotationDelta(-90, -89.5), .5);
});

test('rotation stays within one positive turn for either direction and legacy angles', () => {
  assert.equal(normalizeRotation(359.5 + rotationDelta(179, -179)), 1.5);
  assert.equal(normalizeRotation(.5 + rotationDelta(-179, 179)), 358.5);
  assert.equal(normalizeRotation(36000.75), .75);
  assert.equal(normalizeRotation(-36000.75), 359.25);
  assert.equal(normalizeRotation(-360), 0);
});

test('clamped line moves preserve all point offsets rather than distorting the endpoints', () => {
  const line: MapObject = { id: 'line', type: 'line', layer: 'public', x: 70, y: 10, width: 30, height: 20, rotation: 0, color: '#ffffff', text: '', points: [{ x: 70, y: 10 }, { x: 100, y: 30 }] };
  const moved = moveMapObject(line, 25, 7.25, 100, 100);
  assert.equal(moved.x, 70);
  assert.deepEqual(moved.points, [{ x: 70, y: 17.25 }, { x: 100, y: 37.25 }]);
});

test('resizing a horizontal or vertical line preserves its zero-width axis and endpoints', () => {
  const base = { id: 'line', type: 'line', layer: 'public', x: 15, y: 20, rotation: 0, color: '#ffffff', text: '' } as const;
  const horizontal = resizeMapObject({ ...base, width: 20, height: 0, points: [{ x: 35, y: 20 }, { x: 15, y: 20 }] }, 15, 50, 100, 100);
  assert.equal(horizontal.height, 0);
  assert.deepEqual(horizontal.points, [{ x: 50, y: 20 }, { x: 15, y: 20 }]);
  const vertical = resizeMapObject({ ...base, width: 0, height: 20, points: [{ x: 15, y: 20 }, { x: 15, y: 40 }] }, 50, 15, 100, 100);
  assert.equal(vertical.width, 0);
  assert.deepEqual(vertical.points, [{ x: 15, y: 20 }, { x: 15, y: 55 }]);
});

test('resizing new and legacy text scales its font with the box', () => {
  const text: MapObject = { id: 'text', type: 'text', layer: 'public', x: 0, y: 0, width: 200, height: 100, rotation: 0, color: '#ffffff', text: '확대', fontSize: 48 };
  assert.equal(resizeMapObject(text, 200, 100, 1000, 1000).fontSize, 96);
  assert.equal(resizeMapObject(text, -100, -50, 1000, 1000).fontSize, 24);
  delete text.fontSize;
  assert.equal(resizeMapObject(text, 200, 100, 1000, 1000).fontSize, 40);
});
