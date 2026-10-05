import test from 'node:test';
import assert from 'node:assert/strict';
import { clampPoint, clampPoints, clampRect, moveRect, resizeRect, rotatedResizeDelta, snapDelta } from '../apps/tabletop/src/map-geometry.ts';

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
