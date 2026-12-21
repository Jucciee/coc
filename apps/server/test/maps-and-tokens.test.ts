import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { zipSync } from 'fflate';
import { createServer } from '../src/server.ts';
import { createDefaultCharacter } from '@coc/coc-rules';
import { exportCharacterFile } from '@coc/character-format';
import type { MapBundle, RoomSnapshot, Scene, Token } from '@coc/shared';
import { encodeMapBundle } from '../../../packages/map-format/src/index.ts';

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'coc-map-workflow-'));
  const server = createServer({ dataDir, host: '127.0.0.1', port: 0 });
  await new Promise<void>(done => server.httpServer.listen(0, '127.0.0.1', done));
  const address = server.httpServer.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const call = async (path: string, token?: string, body?: unknown, method = body ? 'POST' : 'GET') => {
    const response = await fetch(base + '/api' + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() as any };
  };
  const gm = (await call('/setup', undefined, { password: 'workflow-password-123', nickname: 'GM' })).body;
  const room = (await call('/rooms', gm.token, { name: '맵 테스트', requestId: randomUUID() })).body;
  const prefix = `/rooms/${room.id}`;
  const invite = (await call(prefix + '/invite', gm.token, {})).body.invite;
  const p1 = (await call('/join', undefined, { nickname: '소유자', invite })).body;
  const p2 = (await call('/join', undefined, { nickname: '관전자', invite })).body;
  const first = await call(prefix + '/scenes', gm.token, { name: '첫 장면', requestId: randomUUID() });
  assert.equal(first.status, 201);
  await call(prefix + `/scenes/${first.body.id}/publish`, gm.token, { requestId: randomUUID() });
  const snapshot = async () => (await call(prefix + '/state', gm.token)).body as RoomSnapshot;
  return { server, base, call, dataDir, gm, room, prefix, p1, p2, snapshot, close: async () => { await server.close(); await rm(dataDir, { recursive: true, force: true }); } };
}

test('linked tokens follow the character owner, transfers update every scene, and GM retains unrestricted control', async () => {
  const f = await fixture();
  try {
    const { prefix, call, gm, p1, p2 } = f;
    const character = (await call(prefix + '/characters', p1.token, { file: exportCharacterFile({ ...createDefaultCharacter(), name: '탐정' }), requestId: randomUUID() })).body;
    const first = (await f.snapshot()).scenes[0];
    const second = (await call(prefix + '/scenes', gm.token, { name: '준비 장면', requestId: randomUUID() })).body as Scene;
    const tokens: Token[] = [];
    for (const scene of [first, second]) {
      const made = await call(prefix + `/scenes/${scene.id}/tokens`, gm.token, { characterId: character.id, ownerId: p2.participant.id, x: 100, y: 100, requestId: randomUUID() });
      assert.equal(made.status, 201); assert.equal(made.body.ownerId, p1.participant.id); tokens.push(made.body);
    }
    const update = (scene: Scene, token: Token, actor: string, changes = {}) => call(prefix + `/scenes/${scene.id}/tokens/${token.id}`, actor, { x: 150, version: token.version, requestId: randomUUID(), ...changes }, 'PATCH');
    assert.equal((await update(first, tokens[0], p2.token)).status, 403);
    assert.equal((await update(second, tokens[1], p1.token)).status, 403, 'players cannot move tokens in unpublished scenes');
    assert.equal((await update(first, tokens[0], p1.token, { layer: 'gm' })).status, 403);
    const moved = await update(first, tokens[0], p1.token); assert.equal(moved.status, 200); tokens[0] = moved.body;
    const before = await f.snapshot();
    const transferred = await call(prefix + `/characters/${character.id}`, gm.token, { version: character.version, ownerId: p2.participant.id, requestId: 'transfer-owner' }, 'PATCH');
    assert.equal(transferred.status, 200);
    const after = await f.snapshot();
    for (const scene of after.scenes) {
      assert.equal(scene.tokens[0].ownerId, p2.participant.id);
      assert.equal(scene.tokens[0].version, before.scenes.find(item => item.id === scene.id)!.tokens[0].version + 1);
      assert.equal(scene.version, before.scenes.find(item => item.id === scene.id)!.version + 1);
    }
    const current = after.scenes.find(scene => scene.id === first.id)!.tokens[0];
    assert.equal((await update(first, current, p1.token)).status, 403);
    assert.equal((await update(first, tokens[0], p2.token)).status, 409, 'transfers invalidate stale movement versions');
    const newOwnerMove = await update(first, current, p2.token); assert.equal(newOwnerMove.status, 200);
    const gmMove = await update(first, newOwnerMove.body, gm.token, { ownerId: p1.participant.id, x: 240, layer: 'gm' });
    assert.equal(gmMove.status, 200); assert.equal(gmMove.body.ownerId, p2.participant.id); assert.equal(gmMove.body.x, 240);
    assert.equal((await update(first, gmMove.body, p2.token)).status, 403, 'a character owner cannot move a GM-layer token');
    const gmManaged = await call(prefix + `/characters/${character.id}`, gm.token, { version: transferred.body.version, ownerId: null, requestId: randomUUID() }, 'PATCH');
    assert.equal(gmManaged.status, 200); assert.equal((await f.snapshot()).scenes[0].tokens[0].ownerId, null);
    const detached = await update(first, (await f.snapshot()).scenes[0].tokens[0], gm.token, { characterId: null, ownerId: p1.participant.id, layer: 'public' });
    assert.equal(detached.status, 200); assert.equal(detached.body.ownerId, p1.participant.id);
    assert.equal((await update(first, detached.body, p1.token)).status, 200);

    // Existing records with a missing or obsolete owner still use the linked character.
    const legacyScene = (await f.snapshot()).scenes.find(scene => scene.id === second.id)!;
    legacyScene.tokens[0].ownerId = p1.participant.id;
    const db = new DatabaseSync(join(f.dataDir, 'coc.sqlite'));
    db.prepare('UPDATE scenes SET data=? WHERE id=?').run(JSON.stringify(legacyScene), second.id); db.close();
    assert.equal((await f.snapshot()).scenes.find(scene => scene.id === second.id)!.tokens[0].ownerId, null);
    await call(prefix + `/scenes/${second.id}/publish`, gm.token, { requestId: randomUUID() });
    assert.equal((await update(second, legacyScene.tokens[0], p1.token)).status, 403);
    assert.equal((await update(second, legacyScene.tokens[0], gm.token)).status, 200);
  } finally { await f.close(); }
});

test('map imports and explicit replacement are atomic, versioned and idempotent', async () => {
  const f = await fixture();
  try {
    const original = (await f.snapshot()).scenes[0];
    const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64'));
    const bundle: MapBundle = { manifest: { format: 'coc-map', schemaVersion: 1, scene: { ...original, name: '이미지 맵', backgroundAssetId: 'bg', gmNotes: '비밀 메모', objects: [{ id: 'old-object', type: 'image', assetId: 'bg', layer: 'gm', x: 0, y: 0, width: 1, height: 1, rotation: 0, color: '#fff', text: '' }], tokens: [{ id: 'old-token', ownerId: 'old-owner', characterId: 'old-character', x: 0, y: 0, size: 100, color: '#fff', name: '보존된 토큰', layer: 'public', version: 1 }] }, assets: { bg: { path: 'assets/bg.png', mime: 'image/png' } } }, assets: { bg: png } };
    const single = encodeMapBundle(bundle), second = encodeMapBundle({ ...bundle, manifest: { ...bundle.manifest, scene: { ...bundle.manifest.scene, name: '두 번째 맵' } } });
    const archive = zipSync({ 'one.cocmap.zip': single, 'two.cocmap.zip': second }, { level: 0 });
    const upload = async (bytes: Uint8Array, requestId: string = randomUUID(), token = f.gm.token) => {
      const response = await fetch(f.base + '/api' + f.prefix + '/maps/import-batch', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/zip', 'X-Request-Id': requestId }, body: Uint8Array.from(bytes).buffer });
      return { status: response.status, body: await response.json() as any };
    };
    assert.equal((await upload(archive, randomUUID(), f.p1.token)).status, 403);
    const before = await f.snapshot(), filesBefore = await readdir(join(f.dataDir, 'assets'));
    assert.equal((await upload(zipSync({ 'one.cocmap.zip': single, 'bad.cocmap.zip': new Uint8Array(10) }))).status, 400);
    assert.deepEqual(await f.snapshot(), before);
    assert.deepEqual(await readdir(join(f.dataDir, 'assets')), filesBefore);
    const restored = await upload(archive, 'import-two'); assert.equal(restored.status, 201);
    const scenes = restored.body.scenes as Scene[];
    assert.deepEqual(scenes.map(scene => scene.name), ['이미지 맵', '두 번째 맵']);
    for (const scene of scenes) {
      assert.equal(scene.width, 1); assert.equal(scene.height, 1); assert.equal(scene.gmNotes, '비밀 메모');
      assert.notEqual(scene.id, original.id); assert.notEqual(scene.objects[0].id, 'old-object');
      assert.equal(scene.tokens[0].characterId, null); assert.equal(scene.tokens[0].ownerId, null);
      assert.equal(scene.objects[0].assetId, scene.backgroundAssetId);
      const image = await fetch(f.base + '/api' + f.prefix + '/assets/' + scene.backgroundAssetId, { headers: { Authorization: `Bearer ${f.gm.token}` } });
      assert.equal(image.status, 200); assert.deepEqual(new Uint8Array(await image.arrayBuffer()), png);
    }
    assert.notEqual(scenes[0].backgroundAssetId, scenes[1].backgroundAssetId);
    const saved = await f.snapshot(); assert.equal(saved.scenes.length, 3); assert.equal(saved.revision, before.revision + 1); assert.equal(saved.activeSceneId, before.activeSceneId);
    assert.deepEqual((await upload(archive, 'import-two')).body, restored.body); assert.deepEqual(await f.snapshot(), saved);
    const db = new DatabaseSync(join(f.dataDir, 'coc.sqlite'));
    db.exec("CREATE TRIGGER fail_second_map BEFORE INSERT ON scenes WHEN json_extract(NEW.data,'$.name')='두 번째 맵' BEGIN SELECT RAISE(ABORT,'simulated disk/database failure'); END");
    const filesSaved = await readdir(join(f.dataDir, 'assets'));
    assert.equal((await upload(archive)).status, 500);
    assert.deepEqual(await f.snapshot(), saved); assert.deepEqual(await readdir(join(f.dataDir, 'assets')), filesSaved);
    db.exec('DROP TRIGGER fail_second_map'); db.close();
    assert.equal((await upload(single)).body.scenes.length, 1);

    const replacement = encodeMapBundle({ ...bundle, manifest: { ...bundle.manifest, scene: { ...bundle.manifest.scene, defaultZoom: .75 } } });
    const scenePath = f.prefix + '/scenes/' + original.id;
    const replace = async (data: Uint8Array, version: number, requestId: string = randomUUID(), token = f.gm.token) => {
      const response = await fetch(f.base + '/api' + scenePath + '/replace-map', {
        method: 'POST', body: Uint8Array.from(data).buffer,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/zip', 'X-Request-Id': requestId, 'X-Scene-Version': String(version) }
      });
      return { status: response.status, body: await response.json() };
    };
    const beforeReplace = await f.snapshot(), assetsBeforeReplace = await readdir(join(f.dataDir, 'assets'));
    assert.equal((await replace(replacement, original.version, randomUUID(), f.p1.token)).status, 403);
    assert.equal((await replace(replacement, original.version + 1)).status, 409);
    assert.equal((await replace(new Uint8Array(10), original.version)).status, 400);
    assert.deepEqual(await f.snapshot(), beforeReplace);
    assert.deepEqual(await readdir(join(f.dataDir, 'assets')), assetsBeforeReplace);
    const failedUpdate = new DatabaseSync(join(f.dataDir, 'coc.sqlite'));
    failedUpdate.exec("CREATE TRIGGER fail_map_replace BEFORE UPDATE ON scenes BEGIN SELECT RAISE(ABORT,'simulated replacement failure'); END");
    assert.equal((await replace(replacement, original.version)).status, 500);
    failedUpdate.exec('DROP TRIGGER fail_map_replace'); failedUpdate.close();
    assert.deepEqual(await f.snapshot(), beforeReplace);
    assert.deepEqual(await readdir(join(f.dataDir, 'assets')), assetsBeforeReplace);

    const changed = await replace(replacement, original.version, 'replace-existing-map');
    assert.equal(changed.status, 200);
    const next = changed.body as Scene;
    assert.equal(next.id, original.id); assert.equal(next.version, original.version + 1);
    assert.equal(next.defaultZoom, .75); assert.equal(next.gmNotes, '비밀 메모');
    assert.equal(next.tokens[0].ownerId, null); assert.equal(next.tokens[0].characterId, null);
    const afterReplace = await f.snapshot();
    assert.equal(afterReplace.activeSceneId, original.id);
    assert.deepEqual(afterReplace.scenes.filter(item => item.id !== original.id), beforeReplace.scenes.filter(item => item.id !== original.id));
    assert.equal(afterReplace.revision, beforeReplace.revision + 1);
    assert.deepEqual((await replace(replacement, original.version, 'replace-existing-map')).body, next);
    assert.deepEqual(await f.snapshot(), afterReplace);
    const publicScene = ((await f.call(f.prefix + '/state', f.p1.token)).body as RoomSnapshot).scenes[0];
    assert.equal(publicScene.defaultZoom, .75);
    assert.equal(publicScene.objects.length, 0);
    assert.equal(publicScene.gmNotes, undefined);
  } finally { await f.close(); }
});
