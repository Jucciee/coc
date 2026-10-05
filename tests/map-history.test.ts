import test from 'node:test';
import assert from 'node:assert/strict';
import type { Scene, Token } from '@coc/shared';
import { applyMapEdit, createSceneEdit, createTokenEdit } from '../apps/tabletop/src/map-history.ts';

function makeScene(): Scene {
  return {
    id: 'scene-1', name: '현재 장면', width: 800, height: 600,
    grid: { enabled: true, size: 50, color: '#cccccc' }, backgroundAssetId: 'bg-1',
    objects: [
      { id: 'wall-a', type: 'rect', layer: 'public', x: 10, y: 20, width: 100, height: 8, rotation: 0, color: '#ffffff', text: '', opacity: 0.8, strokeWidth: 4 },
      { id: 'wall-b', type: 'line', layer: 'gm', x: 0, y: 0, width: 30, height: 10, rotation: 0, color: '#000000', text: '' },
      { id: 'wall-c', type: 'rect', layer: 'public', x: 50, y: 60, width: 40, height: 12, rotation: 0, color: '#abcdef', text: '' }
    ],
    tokens: [{ id: 'token-1', name: '조사자', x: 5, y: 7, size: 40, color: '#f00', characterId: 'char-1', ownerId: 'player-1', layer: 'public', version: 3 }],
    version: 4
  };
}

test('text font changes undo and redo without overwriting concurrent content edits', () => {
  const before = makeScene();
  before.objects[0]!.type = 'text';
  const after = structuredClone(before);
  after.objects[0]!.fontSize = 96;
  const edit = createSceneEdit(before, after)!;
  const current = structuredClone(after);
  current.objects[0]!.text = '새 단서';
  const undone = applyMapEdit(current, edit, 'undo');
  assert.equal(undone.objects[0]?.fontSize, undefined);
  assert.equal(undone.objects[0]?.text, '새 단서');
  assert.equal(applyMapEdit(undone, edit, 'redo').objects[0]?.fontSize, 96);
});

test('scene edits undo and redo fields while preserving other participants’ changes and versions', () => {
  const before = makeScene();
  const after = structuredClone(before);
  after.name = '새 장면';
  after.width = 1200;
  after.backgroundAssetId = null;
  after.grid.size = 64;
  after.grid.snap = false;
  after.objects[0]!.x = 90;
  after.objects[0]!.text = '문';
  after.objects[0]!.strokeWidth = 8;
  after.tokens[0]!.layer = 'gm';
  after.tokens[0]!.x = 20;
  const edit = createSceneEdit(before, after)!;

  const current = structuredClone(after);
  current.version = 20;
  current.grid.color = '#999999';
  current.objects[0]!.opacity = 0.35;
  current.objects[1]!.x = 777;
  current.tokens[0]!.ownerId = 'new-owner';
  current.tokens[0]!.version = 12;
  const undone = applyMapEdit(current, edit, 'undo');
  assert.equal(undone.name, before.name);
  assert.equal(undone.width, before.width);
  assert.equal(undone.backgroundAssetId, before.backgroundAssetId);
  assert.equal(undone.grid.size, before.grid.size);
  assert.equal(undone.grid.snap, undefined);
  assert.equal(undone.grid.color, '#999999');
  assert.equal(undone.objects[0]?.x, before.objects[0]?.x);
  assert.equal(undone.objects[0]?.text, before.objects[0]?.text);
  assert.equal(undone.objects[0]?.strokeWidth, before.objects[0]?.strokeWidth);
  assert.equal(undone.objects[0]?.opacity, 0.35);
  assert.equal(undone.objects[1]?.x, 777);
  assert.equal(undone.tokens[0]?.layer, before.tokens[0]?.layer);
  assert.equal(undone.tokens[0]?.x, before.tokens[0]?.x);
  assert.equal(undone.tokens[0]?.ownerId, 'new-owner');
  assert.equal(undone.tokens[0]?.version, 12);
  assert.equal(undone.version, 20);
  assert.equal(undone.id, before.id);

  const redone = applyMapEdit(undone, edit, 'redo');
  assert.equal(redone.name, after.name);
  assert.equal(redone.width, after.width);
  assert.equal(redone.grid.color, '#999999');
  assert.equal(redone.objects[0]?.opacity, 0.35);
  assert.equal(redone.tokens[0]?.layer, 'gm');
  assert.equal(redone.tokens[0]?.ownerId, 'new-owner');
  assert.equal(redone.version, 20);
});

test('multiple edits can be undone in reverse order and redone in order', () => {
  const initial = makeScene();
  const afterFirst = structuredClone(initial);
  afterFirst.width = 900;
  const first = createSceneEdit(initial, afterFirst)!;
  const afterSecond = structuredClone(afterFirst);
  afterSecond.objects[0]!.rotation = 45;
  const second = createSceneEdit(afterFirst, afterSecond)!;
  let current = afterSecond;
  current = applyMapEdit(current, second, 'undo');
  current = applyMapEdit(current, first, 'undo');
  assert.equal(current.width, initial.width);
  assert.equal(current.objects[0]?.rotation, initial.objects[0]?.rotation);
  current = applyMapEdit(current, first, 'redo');
  current = applyMapEdit(current, second, 'redo');
  assert.equal(current.width, afterSecond.width);
  assert.equal(current.objects[0]?.rotation, afterSecond.objects[0]?.rotation);
});

test('object creation and deletion restore their original array positions', () => {
  const before = makeScene();
  const after = structuredClone(before);
  const [deleted] = after.objects.splice(1, 1);
  after.objects.splice(1, 0, { id: 'wall-new', type: 'text', layer: 'gm', x: 1, y: 2, width: 0, height: 0, rotation: 0, color: '#123456', text: '새 메모' });
  assert.equal(deleted?.id, 'wall-b');
  const edit = createSceneEdit(before, after)!;
  const undone = applyMapEdit(after, edit, 'undo');
  assert.deepEqual(undone.objects.map(object => object.id), before.objects.map(object => object.id));
  const redone = applyMapEdit(undone, edit, 'redo');
  assert.deepEqual(redone.objects.map(object => object.id), after.objects.map(object => object.id));
});

test('scene edits restore token creation and deletion when MapBoard saves a whole scene', () => {
  const before = makeScene();
  const after = structuredClone(before);
  after.tokens.splice(0, 1);
  after.tokens.push({ ...before.tokens[0]!, id: 'token-new', name: '새 인물', version: 0 });
  const edit = createSceneEdit(before, after)!;
  assert.deepEqual(applyMapEdit(after, edit, 'undo').tokens.map(token => token.id), before.tokens.map(token => token.id));
  assert.deepEqual(applyMapEdit(before, edit, 'redo').tokens.map(token => token.id), after.tokens.map(token => token.id));
});

test('unrelated objects survive an undo; changed fields on the same object conflict', () => {
  const before = makeScene();
  const after = structuredClone(before);
  after.objects[0]!.x = 100;
  const edit = createSceneEdit(before, after)!;
  const concurrent = structuredClone(after);
  concurrent.objects.push({ id: 'added-later', type: 'text', layer: 'public', x: 2, y: 3, width: 0, height: 0, rotation: 0, color: '#fff', text: '동시 추가' });
  assert.equal(applyMapEdit(concurrent, edit, 'undo').objects.at(-1)?.id, 'added-later');
  concurrent.objects[0]!.x = 101;
  assert.throws(() => applyMapEdit(concurrent, edit, 'undo'), /충돌.*x.*달라졌습니다/);
});

test('token edits preserve unrelated token fields and the current token and scene versions', () => {
  const before: Token = { id: 'token-1', name: '조사자', x: 5, y: 7, size: 40, color: '#f00', characterId: 'char-1', ownerId: 'player-1', layer: 'public', version: 3 };
  const after = { ...before, x: 25, size: 48 };
  const edit = createTokenEdit('scene-1', before, after)!;
  const scene = makeScene();
  scene.version = 99;
  scene.tokens[0] = { ...after, version: 17, ownerId: 'new-owner' };
  const undone = applyMapEdit(scene, edit, 'undo');
  assert.equal(undone.tokens[0]?.x, before.x);
  assert.equal(undone.tokens[0]?.size, before.size);
  assert.equal(undone.tokens[0]?.ownerId, 'new-owner');
  assert.equal(undone.tokens[0]?.version, 17);
  assert.equal(undone.version, 99);
  assert.equal(applyMapEdit(undone, edit, 'redo').tokens[0]?.x, after.x);
});

test('token create/delete restores membership and known positions without reversing versions', () => {
  const scene = makeScene();
  const original = scene.tokens[0]!;
  const created: Token = { ...original, id: 'token-2', name: '다른 조사자', x: 50, version: 0 };
  const add = createTokenEdit(scene.id, null, created, undefined, 0)!;
  const afterAdd = applyMapEdit(scene, add, 'redo');
  assert.equal(afterAdd.tokens[0]?.id, created.id);
  assert.equal(applyMapEdit(afterAdd, add, 'undo').tokens.some(token => token.id === created.id), false);

  const deletion = createTokenEdit(scene.id, original, null, 0)!;
  const afterDelete = applyMapEdit(scene, deletion, 'redo');
  assert.equal(applyMapEdit(afterDelete, deletion, 'undo').tokens[0]?.id, original.id);
});

test('same-ID reuse and same-field edits conflict; no-op edits return null', () => {
  const scene = makeScene();
  assert.equal(createSceneEdit(scene, { ...structuredClone(scene), version: scene.version + 1 }), null);
  assert.equal(createTokenEdit(scene.id, scene.tokens[0]!, { ...scene.tokens[0]!, version: 99 }), null);
  assert.equal(createTokenEdit(scene.id, null, null), null);
  const added = { id: 'reuse', type: 'text' as const, layer: 'public' as const, x: 0, y: 0, width: 0, height: 0, rotation: 0, color: '#fff', text: 'ours' };
  const addEdit = createSceneEdit(scene, { ...structuredClone(scene), objects: [...scene.objects, added] })!;
  const collision = structuredClone(scene);
  collision.objects.push({ ...added, text: 'someone else' });
  assert.throws(() => applyMapEdit(collision, addEdit, 'undo'), /오브젝트.*예상한 값과 다릅니다/);
});
