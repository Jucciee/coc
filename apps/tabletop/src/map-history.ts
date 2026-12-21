import type { MapObject, Scene, Token } from '@coc/shared';

type FieldDelta = { field: string; before: unknown; after: unknown };
type EntityDelta<T> =
  | { id: string; type: 'add'; after: T; afterIndex: number }
  | { id: string; type: 'delete'; before: T; beforeIndex: number }
  | { id: string; type: 'update'; fields: FieldDelta[] };

export type MapEdit =
  | { sceneId: string; kind: 'scene'; fields: FieldDelta[]; grid: FieldDelta[]; objects: EntityDelta<MapObject>[]; tokens: EntityDelta<Token>[] }
  | { sceneId: string; kind: 'token'; tokenId: string; before: Token | null; after: Token | null; fields: FieldDelta[]; beforeIndex: number | null; afterIndex: number | null };

const SCENE_FIELDS = ['name', 'width', 'height', 'backgroundAssetId', 'gmNotes', 'defaultZoom'] as const;
const GRID_FIELDS = ['enabled', 'size', 'color', 'snap'] as const;
const OBJECT_FIELDS = ['type', 'layer', 'x', 'y', 'width', 'height', 'rotation', 'color', 'text', 'assetId', 'points', 'opacity', 'strokeWidth', 'fontSize'] as const;
const TOKEN_FIELDS = ['name', 'x', 'y', 'size', 'color', 'characterId', 'ownerId', 'layer', 'assetId'] as const;

function fail(message: string): never { throw new Error(`맵 편집 충돌: ${message}`); }

function equal(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => equal(value, b[index]));
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left), rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length && leftKeys.every(key => Object.hasOwn(right, key) && equal(left[key], right[key]));
}

function fieldDeltas(before: object, after: object, fields: readonly string[]): FieldDelta[] {
  const previous = before as Record<string, unknown>, next = after as Record<string, unknown>;
  return fields.flatMap(field => equal(previous[field], next[field]) ? [] : [{ field, before: previous[field], after: next[field] }]);
}

function applyFields<T extends object>(current: T, fields: FieldDelta[], direction: 'undo' | 'redo', label: string): T {
  const next = { ...current } as Record<string, unknown>;
  for (const delta of fields) {
    const expected = direction === 'undo' ? delta.after : delta.before;
    const value = direction === 'undo' ? delta.before : delta.after;
    if (!equal(next[delta.field], expected)) fail(`${label}의 '${delta.field}' 값이 이미 달라졌습니다.`);
    if (value === undefined) delete next[delta.field];
    else next[delta.field] = value;
  }
  return next as T;
}

function sameObject(a: MapObject, b: MapObject): boolean { return equal(a, b); }
function sameToken(a: Token, b: Token): boolean {
  const { version: _aVersion, ...aRest } = a;
  const { version: _bVersion, ...bRest } = b;
  return equal(aRest, bRest);
}

function entityDeltas<T extends { id: string }>(before: T[], after: T[], fields: readonly string[]): EntityDelta<T>[] {
  const beforeById = new Map(before.map((item, index) => [item.id, { item, index }]));
  const afterById = new Map(after.map((item, index) => [item.id, { item, index }]));
  const ids = [...before.map(item => item.id), ...after.map(item => item.id).filter(id => !beforeById.has(id))];
  const deltas: EntityDelta<T>[] = [];
  for (const id of ids) {
    const old = beforeById.get(id), next = afterById.get(id);
    if (!old && next) deltas.push({ id, type: 'add', after: next.item, afterIndex: next.index });
    else if (old && !next) deltas.push({ id, type: 'delete', before: old.item, beforeIndex: old.index });
    else if (old && next) {
      const changedFields = fieldDeltas(old.item, next.item, fields);
      if (changedFields.length) deltas.push({ id, type: 'update', fields: changedFields });
    }
  }
  return deltas;
}

/** Create a field-level scene/object edit; scene and entity versions are intentionally excluded. */
export function createSceneEdit(before: Scene, after: Scene): MapEdit | null {
  if (before.id !== after.id) fail('장면 ID는 기록 중 바꿀 수 없습니다.');
  const fields = fieldDeltas(before, after, SCENE_FIELDS);
  const grid = fieldDeltas(before.grid, after.grid, GRID_FIELDS);
  const objects = entityDeltas(before.objects, after.objects, OBJECT_FIELDS);
  const tokens = entityDeltas(before.tokens, after.tokens, TOKEN_FIELDS);
  if (!fields.length && !grid.length && !objects.length && !tokens.length) return null;
  return { sceneId: before.id, kind: 'scene', fields, grid, objects, tokens };
}

/** Optional indices retain token ordering for create/delete callers that know the scene array positions. */
export function createTokenEdit(sceneId: string, before: Token | null, after: Token | null, beforeIndex?: number, afterIndex?: number): MapEdit | null {
  if (!before && !after) return null;
  if (before && after && before.id !== after.id) fail('토큰 ID는 기록 중 바꿀 수 없습니다.');
  const token = before ?? after!;
  const fields = before && after ? fieldDeltas(before, after, TOKEN_FIELDS) : [];
  if (before && after && fields.length === 0) return null;
  return {
    sceneId, kind: 'token', tokenId: token.id, before, after, fields,
    beforeIndex: before ? normalizedIndex(beforeIndex) : null,
    afterIndex: after ? normalizedIndex(afterIndex) : null
  };
}

function normalizedIndex(value: number | undefined): number | null {
  return value !== undefined && Number.isInteger(value) && value >= 0 ? value : null;
}

function indexById<T extends { id: string }>(items: T[], id: string): number { return items.findIndex(item => item.id === id); }

function insertAt<T>(items: T[], value: T, index: number | null): void {
  items.splice(index === null ? items.length : Math.min(index, items.length), 0, value);
}

function applySceneEdit(current: Scene, edit: Extract<MapEdit, { kind: 'scene' }>, direction: 'undo' | 'redo'): Scene {
  if (current.id !== edit.sceneId) fail('대상 장면이 달라졌습니다.');
  const scene = { ...current };
  for (const field of edit.fields) {
    const expected = direction === 'undo' ? field.after : field.before;
    const value = direction === 'undo' ? field.before : field.after;
    if (!equal((scene as unknown as Record<string, unknown>)[field.field], expected)) fail(`장면의 '${field.field}' 값이 이미 달라졌습니다.`);
    if (value === undefined) delete (scene as unknown as Record<string, unknown>)[field.field];
    else (scene as unknown as Record<string, unknown>)[field.field] = value;
  }
  if (edit.grid.length) scene.grid = applyFields(scene.grid, edit.grid, direction, '그리드');

  scene.objects = applyEntityDeltas(current.objects, edit.objects, direction, '오브젝트', sameObject);
  scene.tokens = applyEntityDeltas(current.tokens, edit.tokens, direction, '토큰', sameToken);
  // Versions are server-owned and may have advanced since the edit was recorded.
  scene.version = current.version;
  return scene;
}

function targetIndex<T>(delta: EntityDelta<T>, direction: 'undo' | 'redo'): number {
  if (delta.type === 'delete') return direction === 'undo' ? delta.beforeIndex : Number.MAX_SAFE_INTEGER;
  if (delta.type === 'add') return direction === 'redo' ? delta.afterIndex : Number.MAX_SAFE_INTEGER;
  return Number.MAX_SAFE_INTEGER;
}

function applyEntityDeltas<T extends { id: string }>(
  current: T[], deltas: EntityDelta<T>[], direction: 'undo' | 'redo', label: string,
  sameEntity: (a: T, b: T) => boolean
): T[] {
  const entities = [...current];
  const removeDeltas = deltas.filter(delta => (delta.type === 'add' && direction === 'undo') || (delta.type === 'delete' && direction === 'redo'));
  for (const delta of removeDeltas) {
    if (delta.type === 'update') continue;
    const index = indexById(entities, delta.id);
    const expected = delta.type === 'add' ? delta.after : delta.before;
    if (index < 0 || !sameEntity(entities[index]!, expected)) fail(`${label} '${delta.id}'가 예상한 값과 다릅니다.`);
    entities.splice(index, 1);
  }
  for (const delta of deltas) {
    if (delta.type !== 'update') continue;
    const index = indexById(entities, delta.id);
    if (index < 0) fail(`${label} '${delta.id}'가 없습니다.`);
    entities[index] = applyFields(entities[index]!, delta.fields, direction, `${label} '${delta.id}'`);
  }
  const insertDeltas = deltas.filter(delta => (delta.type === 'delete' && direction === 'undo') || (delta.type === 'add' && direction === 'redo'))
    .sort((a, b) => targetIndex(a, direction) - targetIndex(b, direction));
  for (const delta of insertDeltas) {
    if (indexById(entities, delta.id) >= 0) fail(`${label} ID '${delta.id}'가 이미 사용 중입니다.`);
    if (delta.type === 'delete') insertAt(entities, delta.before, direction === 'undo' ? delta.beforeIndex : null);
    else if (delta.type === 'add') insertAt(entities, delta.after, direction === 'redo' ? delta.afterIndex : null);
  }
  return entities;
}

function applyTokenEdit(current: Scene, edit: Extract<MapEdit, { kind: 'token' }>, direction: 'undo' | 'redo'): Scene {
  if (current.id !== edit.sceneId) fail('대상 장면이 달라졌습니다.');
  const tokens = [...current.tokens];
  const expected = direction === 'undo' ? edit.after : edit.before;
  const target = direction === 'undo' ? edit.before : edit.after;
  const index = indexById(tokens, edit.tokenId);
  if (!expected) {
    if (index >= 0) fail(`토큰 ID '${edit.tokenId}'가 이미 사용 중입니다.`);
    if (target) insertAt(tokens, target, direction === 'undo' ? edit.beforeIndex : edit.afterIndex);
  } else {
    if (index < 0) fail(`토큰 '${edit.tokenId}'가 예상한 값과 다릅니다.`);
    if (!target) {
      if (!sameToken(tokens[index]!, expected)) fail(`토큰 '${edit.tokenId}'가 예상한 값과 다릅니다.`);
      tokens.splice(index, 1);
    } else tokens[index] = applyFields(tokens[index]!, edit.fields, direction, `토큰 '${edit.tokenId}'`);
  }
  return { ...current, tokens, version: current.version };
}

export function applyMapEdit(current: Scene, edit: MapEdit, direction: 'undo' | 'redo'): Scene {
  return edit.kind === 'scene' ? applySceneEdit(current, edit, direction) : applyTokenEdit(current, edit, direction);
}
