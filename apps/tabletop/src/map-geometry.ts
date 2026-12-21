import type { MapObject } from '@coc/shared';
import { MAX_MAP_FONT_SIZE } from '@coc/shared';

export interface WorldPoint { x: number; y: number }
export interface WorldRect extends WorldPoint { width: number; height: number }

export function clampPoint(point: WorldPoint, width: number, height: number): WorldPoint {
  return { x: Math.max(0, Math.min(width, point.x)), y: Math.max(0, Math.min(height, point.y)) };
}

export function snapDelta(delta: number, gridSize: number): number {
  return gridSize > 0 ? Math.round(delta / gridSize) * gridSize : delta;
}

export function clampRect(rect: WorldRect, boundsWidth: number, boundsHeight: number, minSize = 0): WorldRect {
  const width = Math.max(0, Math.min(boundsWidth, Math.max(minSize, rect.width)));
  const height = Math.max(0, Math.min(boundsHeight, Math.max(minSize, rect.height)));
  return {
    x: Math.max(0, Math.min(Math.max(0, boundsWidth - width), rect.x)),
    y: Math.max(0, Math.min(Math.max(0, boundsHeight - height), rect.y)),
    width,
    height,
  };
}

export function moveRect(rect: WorldRect, dx: number, dy: number, boundsWidth: number, boundsHeight: number): WorldRect {
  return clampRect({ ...rect, x: rect.x + dx, y: rect.y + dy }, boundsWidth, boundsHeight);
}

export function resizeRect(rect: WorldRect, dx: number, dy: number, boundsWidth: number, boundsHeight: number, minSize = 12): WorldRect {
  const maxWidth = Math.max(0, boundsWidth - rect.x), maxHeight = Math.max(0, boundsHeight - rect.y);
  const width = Math.min(maxWidth, Math.max(Math.min(minSize, maxWidth), rect.width + dx));
  const height = Math.min(maxHeight, Math.max(Math.min(minSize, maxHeight), rect.height + dy));
  return { ...rect, width, height };
}

export function rotatedResizeDelta(dx: number, dy: number, degrees: number): WorldPoint {
  const radians = -degrees * Math.PI / 180;
  return { x: dx * Math.cos(radians) - dy * Math.sin(radians), y: dx * Math.sin(radians) + dy * Math.cos(radians) };
}

export function clampPoints(points: WorldPoint[], width: number, height: number): WorldPoint[] {
  return points.map(point => clampPoint(point, width, height));
}

/** Follow the shortest arc when atan2 crosses its -180/180 degree boundary. */
export function rotationDelta(previous: number, next: number): number {
  return ((next - previous + 180) % 360 + 360) % 360 - 180;
}

export function normalizeRotation(degrees: number): number {
  const turn = degrees % 360;
  return turn < 0 ? (turn + 360) % 360 : turn || 0;
}

export function moveMapObject(object: MapObject, dx: number, dy: number, width: number, height: number): MapObject {
  const rect = moveRect(object, dx, dy, width, height);
  const offsetX = rect.x - object.x, offsetY = rect.y - object.y;
  return { ...object, ...rect, ...(object.points ? { points: object.points.map(point => ({ x: point.x + offsetX, y: point.y + offsetY })) } : {}) };
}

export function resizeMapObject(object: MapObject, dx: number, dy: number, width: number, height: number): MapObject {
  const rect = resizeRect(object, dx, dy, width, height);
  if (object.type === 'line' || object.type === 'path') {
    if (object.width === 0) rect.width = 0;
    if (object.height === 0) rect.height = 0;
  }
  const scaleX = rect.width / Math.max(1, object.width), scaleY = rect.height / Math.max(1, object.height);
  return { ...object, ...rect,
    ...(object.points ? { points: clampPoints(object.points.map(point => ({ x: object.x + (point.x - object.x) * scaleX, y: object.y + (point.y - object.y) * scaleY })), width, height) } : {}),
    ...(object.type === 'text' ? { fontSize: Math.max(1, Math.min(MAX_MAP_FONT_SIZE, (object.fontSize ?? 20) * Math.min(scaleX, scaleY))) } : {}),
  };
}
