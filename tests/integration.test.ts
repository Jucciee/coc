import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, cp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { io, type Socket } from 'socket.io-client';
import { createServer } from '../apps/server/src/server.ts';
import { createDefaultCharacter } from '@coc/coc-rules';
import { exportCharacterFile } from '@coc/character-format';
import { decodeMapBundle } from '@coc/map-format';
import type { Character, Message, RoomSnapshot, Scene, SessionResponse, Token } from '@coc/shared';

test('GM + four players: sheets, isolated realtime, ownership, ZIP portability and restart recovery', { timeout: 90000 }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'coc-integration-'));
  const secondDataDir = await mkdtemp(join(tmpdir(), 'coc-map-import-'));
  const movedDataDir = await mkdtemp(join(tmpdir(), 'coc-data-moved-'));
  let server = createServer({ dataDir, host: '127.0.0.1', port: 0 });
  let second: ReturnType<typeof createServer> | undefined;
  const sockets: Socket[] = [];
  let base = '';
  const listen = async (s: ReturnType<typeof createServer>) => {
    await new Promise<void>((resolve) => s.httpServer.listen(0, '127.0.0.1', resolve));
    const address = s.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    return `http://127.0.0.1:${address.port}`;
  };
  const request = async <T = any>(path: string, token = '', method = 'GET', body?: unknown, expected = 200, origin = base): Promise<T> => {
    const response = await fetch(origin + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const result = await response.json();
    assert.ok(response.status === expected || (expected === 200 && response.status === 201), `${method} ${path}: status ${response.status} ${JSON.stringify(result)}`);
    return result as T;
  };
  const mutate = <T = any>(path: string, token: string, body: Record<string, unknown>, method = 'POST', expected = 200) => request<T>(path, token, method, { requestId: randomUUID(), ...body }, expected);
  const connect = async (session: SessionResponse, roomId: string) => {
    const socket = io(base, { auth: { token: session.token }, transports: ['websocket'], reconnection: false });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
    await new Promise<void>((resolve, reject) => socket.emit('subscribe', { roomId }, (ack: { ok?: boolean; error?: string }) => ack?.ok ? resolve() : reject(new Error(ack?.error ?? 'subscribe failed'))));
    return socket;
  };
  const nextState = (socket: Socket, predicate: (snapshot: RoomSnapshot) => boolean) => new Promise<RoomSnapshot>((resolve, reject) => {
    const timeout = setTimeout(() => { socket.off('state', listener); reject(new Error('realtime snapshot timed out')); }, 5000);
    const listener = (snapshot: RoomSnapshot) => { if (predicate(snapshot)) { clearTimeout(timeout); socket.off('state', listener); resolve(snapshot); } };
    socket.on('state', listener);
  });
  try {
    base = await listen(server);
    const gm = await request<SessionResponse>('/api/setup', '', 'POST', { password: 'integration-password-123', nickname: '테스트 GM' });
    const firstRoomRequest = { name: '통합 테스트 방', requestId: 'first-room-idempotency' };
    const room = await request<{ id: string; name: string; updatedAt: string }>('/api/rooms', gm.token, 'POST', firstRoomRequest, 201);
    assert.deepEqual(await request('/api/rooms', gm.token, 'POST', firstRoomRequest, 201), room, 'retrying the first room request returns its original result');
    const legacyRoomId = 'preloaded-legacy-room';
    const legacyDb = new DatabaseSync(join(dataDir, 'coc.sqlite'));
    legacyDb.prepare('INSERT INTO rooms(id,name,createdAt,updatedAt,inviteHash,invite,activeSceneId,revision) VALUES(?,?,?,?,?,?,NULL,0)').run(legacyRoomId, '이전 버전의 두 번째 방', new Date().toISOString(), new Date().toISOString(), createHash('sha256').update('legacy-unused-invite').digest('hex'), 'legacy-unused-invite');
    legacyDb.close();
    const room2 = { id: legacyRoomId };
    const roomList = await request<Array<{ id: string }>>('/api/rooms', gm.token);
    assert.ok(roomList.some(r => r.id === room.id) && roomList.some(r => r.id === legacyRoomId), 'GM room listing preserves migrated legacy rooms');
    const blockedCreate = await request<any>('/api/rooms', gm.token, 'POST', { name: '새 추가 방', requestId: 'second-room-request' }, 409);
    assert.equal(blockedCreate.code, 'SINGLE_ROOM_LIMIT');
    assert.match(blockedCreate.error, /방을 하나만 만들 수 있습니다/);
    assert.equal((await request<any[]>('/api/rooms', gm.token)).length, 2, 'rejected room creation leaves every legacy room unchanged');
    assert.equal((await request<any>('/api/rooms', gm.token, 'POST', { name: '새 추가 방', requestId: 'second-room-request' }, 409)).code, 'SINGLE_ROOM_LIMIT');
    const roomPath = `/api/rooms/${room.id}`;
    const invite = await request<{ invite: string }>(`${roomPath}/invite`, gm.token, 'POST', {});
    const players: SessionResponse[] = [];
    for (let i = 0; i < 4; i++) players.push(await request<SessionResponse>('/api/join', '', 'POST', { invite: i === 0 ? `${base}/?invite=${encodeURIComponent(invite.invite)}` : invite.invite, nickname: `탐사자 ${i + 1}` }));
    const gmSocket = await connect(gm, room.id);
    const playerSockets: Socket[] = [];
    for (const player of players) playerSockets.push(await connect(player, room.id));
    // A client is allowed to omit acknowledgements; malformed packets must never crash the host.
    playerSockets[2].emit('subscribe', null);
    await new Promise<void>((resolve, reject) => playerSockets[2].emit('subscribe', { roomId: room.id }, (ack: { ok?: boolean; error?: string }) => ack?.ok ? resolve() : reject(new Error(ack?.error))));
    const otherRoomSocket = await connect(gm, room2.id);
    let wrongRoomEvents = 0;
    otherRoomSocket.on('state', (snapshot: RoomSnapshot) => { if (snapshot.id === room.id) wrongRoomEvents++; });

    const characters: Character[] = [];
    for (let i = 0; i < players.length; i++) {
      const data = createDefaultCharacter(); data.name = `김탐사 ${i + 1}`; data.notes = `개인 비밀 ${i + 1}`; data.backgroundDetails = { appearance: `개인 외모 비밀 ${i + 1}`, beliefs: '비공개 신념', importantPeople: '비공개 인물', meaningfulPlaces: '비공개 장소', possessions: '비공개 소지품', traits: '비공개 특성', injuries: '비공개 상처', phobias: '비공개 공포', magicalExperience: '비공개 마법 경험' }; data.relationships = [{ id: randomUUID(), person: `관계 비밀 ${i + 1}`, relationship: '친구', description: `비공개 관계 설명 ${i + 1}` }]; data.occupationSkillBudget = 120; data.personalSkillBudget = 80;
      const created = await mutate<Character>(`${roomPath}/characters`, players[i].token, { file: { ...exportCharacterFile(data), ownerId: players[0].participant.id, role: 'gm' } });
      assert.equal(created.ownerId, players[i].participant.id);
      const ownDraft = await mutate<Character>(`${roomPath}/characters/${created.id}`, players[i].token, { data: { ...created.data, occupation: '탐정' }, version: created.version }, 'PATCH');
      assert.equal(ownDraft.approved, false, 'owners can edit their new sheet while it awaits GM review');
      assert.equal((await request<any>(`${roomPath}/characters/${created.id}/export`, players[i].token)).character.occupation, '탐정');
      characters.push(await mutate<Character>(`${roomPath}/characters/${created.id}`, gm.token, { approved: true, ownerId: players[i].participant.id, gmNotes: 'GM 비밀 기록', version: ownDraft.version }, 'PATCH'));
    }
    const redacted = await request<RoomSnapshot>(`${roomPath}/state`, players[1].token);
    assert.ok(!JSON.stringify(redacted).includes('GM 비밀 기록'));
    assert.ok(!JSON.stringify(redacted).includes('개인 비밀 1'));
    assert.ok(!JSON.stringify(redacted).includes('개인 외모 비밀 1'));
    assert.ok(!JSON.stringify(redacted).includes('관계 비밀 1'));
    assert.ok(!JSON.stringify(redacted).includes('비공개 관계 설명 1'));
    const anotherPlayerSheet = redacted.characters.find(c => c.id === characters[0].id)!.data as any;
    assert.equal(anotherPlayerSheet.maxSkillValue, undefined);
    assert.equal(anotherPlayerSheet.occupationSkillBudget, undefined);
    assert.equal(anotherPlayerSheet.personalSkillBudget, undefined);
    const ownPrivateSheet = redacted.characters.find(c => c.id === characters[1].id)!;
    assert.equal(ownPrivateSheet.data.backgroundDetails?.appearance, '개인 외모 비밀 2');
    assert.equal(ownPrivateSheet.data.relationships?.[0]?.person, '관계 비밀 2');
    await mutate(`${roomPath}/characters/${characters[0].id}`, players[1].token, { data: characters[0].data, version: characters[0].version }, 'PATCH', 403);
    await mutate('/api/rooms', players[0].token, { name: '무단 방' }, 'POST', 403);

    const scene = await mutate<Scene>(`${roomPath}/scenes`, gm.token, { name: '공개 서재' });
    const prepared = await mutate<Scene>(`${roomPath}/scenes`, gm.token, { name: 'GM만 보는 다음 장면' });
    const updated = await mutate<Scene>(`${roomPath}/scenes/${scene.id}`, gm.token, { version: scene.version, scene: { ...scene, gmNotes: '숨겨진 지도 메모', objects: [{ id: randomUUID(), type: 'text', layer: 'gm', x: 50, y: 50, width: 120, height: 40, rotation: 0, color: '#ffffff', text: '미공개 오브젝트' }] } }, 'PATCH');
    await mutate(`${roomPath}/scenes/${scene.id}/publish`, gm.token, {});
    const state = await request<RoomSnapshot>(`${roomPath}/state`, players[0].token);
    assert.equal(state.activeSceneId, scene.id);
    assert.equal(state.scenes.length, 1);
    assert.ok(!JSON.stringify(state).includes(prepared.name));
    assert.ok(!JSON.stringify(state).includes('미공개 오브젝트'));
    await mutate(`${roomPath}/scenes/${prepared.id}/publish`, players[0].token, {}, 'POST', 403);

    const token = await mutate<Token>(`${roomPath}/scenes/${scene.id}/tokens`, gm.token, { characterId: characters[0].id, ownerId: players[0].participant.id, name: '탐사자 토큰', x: 80, y: 80 });
    await mutate(`${roomPath}/scenes/${scene.id}/tokens/${token.id}`, players[1].token, { x: 100, y: 100, version: token.version }, 'PATCH', 403);
    const moveRequestId = randomUUID();
    const movePayload = { x: 140, y: 130, version: token.version, requestId: moveRequestId };
    const moved = await request<Token>(`${roomPath}/scenes/${scene.id}/tokens/${token.id}`, players[0].token, 'PATCH', movePayload);
    assert.equal(moved.x, 140);
    const repeatedMove = await request<Token>(`${roomPath}/scenes/${scene.id}/tokens/${token.id}`, players[0].token, 'PATCH', movePayload);
    assert.equal(repeatedMove.version, moved.version, 'a repeated PATCH returns the saved acknowledgement, even with its old version');
    await mutate(`${roomPath}/scenes/${scene.id}/tokens/${token.id}`, players[0].token, { x: 160, version: token.version }, 'PATCH', 409);

    const chatId = randomUUID();
    const sync = nextState(playerSockets[3], s => s.messages.some(m => m.text === '네 명 모두 함께 확인'));
    const started = performance.now();
    const publicChat = await request<Message>(`${roomPath}/messages`, players[0].token, 'POST', { text: '네 명 모두 함께 확인', characterId: characters[0].id, requestId: chatId });
    assert.equal(publicChat.sender, characters[0].data.name, 'character speech uses the authorized sheet name');
    await sync;
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, `local realtime latency ${elapsed.toFixed(1)}ms`);
    const duplicate = await request<Message>(`${roomPath}/messages`, players[0].token, 'POST', { text: '네 명 모두 함께 확인', requestId: chatId });
    assert.equal(duplicate.id, publicChat.id);
    const crossRoomChat = await request<Message>(`/api/rooms/${room2.id}/messages`, gm.token, 'POST', { text: '방 별로 다른 요청', requestId: chatId });
    const sameRequestOtherRoom = await request<Message>(`${roomPath}/messages`, gm.token, 'POST', { text: '같은 ID이지만 다른 방', requestId: chatId });
    assert.notEqual(crossRoomChat.id, sameRequestOtherRoom.id);
    const whisperToGm = nextState(gmSocket, s => s.messages.some(m => m.text === 'GM에게만 보이는 귓속말'));
    await mutate(`${roomPath}/messages`, players[0].token, { text: 'GM에게만 보이는 귓속말', recipientId: gm.participant.id });
    await whisperToGm;
    const otherPlayerState = await request<RoomSnapshot>(`${roomPath}/state`, players[1].token);
    assert.ok(!JSON.stringify(otherPlayerState).includes('GM에게만 보이는 귓속말'));

    const rollId = randomUUID();
    const rolled = await request<Message>(`${roomPath}/rolls`, players[0].token, 'POST', { characterId: characters[0].id, attribute: 'str', target: 99, difficulty: 'hard', modifier: 1, requestId: rollId });
    assert.equal((rolled.roll as any).target, characters[0].data.attributes.str, 'server ignores forged roll target');
    assert.equal(rolled.sender, characters[0].data.name, 'rolls use the authorized character name');
    assert.match(rolled.label!, /어려운 판정/);
    assert.ok(!/[a-z]/i.test(rolled.label!), 'roll labels are Korean');
    assert.match(rolled.text, /^어려운 판정: (대성공|극단적 성공|어려운 성공|성공|실패|대실패)$/);
    assert.equal((rolled.roll as any).passedDifficulty, '어려운 판정');
    assert.equal((await request<Message>(`${roomPath}/rolls`, players[0].token, 'POST', { characterId: characters[0].id, attribute: 'str', requestId: rollId })).id, rolled.id);
    const zeroTargetRoll = await request<Message>(`${roomPath}/rolls`, players[0].token, 'POST', { target: 0, difficulty: 'regular', requestId: 'zero-target-roll' });
    assert.equal((zeroTargetRoll.roll as any).target, 0);
    assert.match(zeroTargetRoll.text, /^보통 판정: (대성공|극단적 성공|어려운 성공|성공|실패|대실패)$/);
    await mutate(`${roomPath}/rolls`, players[0].token, { characterId: characters[0].id, skill: '없는 기능', target: 99 }, 'POST', 400);
    await mutate(`${roomPath}/rolls`, players[1].token, { characterId: characters[0].id, expression: '1d6' }, 'POST', 403);

    // Minimal valid PNG. Its private asset may only be referenced by the GM layer.
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6dS8AAAAASUVORK5CYII=';
    const asset = await mutate<{ id: string }>(`${roomPath}/assets`, gm.token, { dataUrl: png, visibility: 'gm' });
    const latest = (await request<RoomSnapshot>(`${roomPath}/state`, gm.token)).scenes.find(s => s.id === scene.id)!;
    await mutate(`${roomPath}/scenes/${scene.id}`, gm.token, { version: latest.version, scene: { ...latest, objects: [...latest.objects, { id: randomUUID(), type: 'image', layer: 'gm', x: 0, y: 0, width: 50, height: 50, rotation: 0, color: '#ffffff', text: '', assetId: asset.id }] } }, 'PATCH');
    assert.equal((await fetch(base + `${roomPath}/assets/${asset.id}`, { headers: { Authorization: `Bearer ${players[0].token}` } })).status, 404);
    assert.equal((await fetch(base + `${roomPath}/scenes/${scene.id}/export`, { headers: { Authorization: `Bearer ${players[0].token}` } })).status, 403);
    const zipResponse = await fetch(base + `${roomPath}/scenes/${scene.id}/export`, { headers: { Authorization: `Bearer ${gm.token}` } });
    assert.equal(zipResponse.status, 200);
    const zip = new Uint8Array(await zipResponse.arrayBuffer());
    const portable = decodeMapBundle(zip);
    assert.equal(portable.manifest.scene.gmNotes, '숨겨진 지도 메모');
    assert.ok(portable.manifest.scene.tokens.every(t => !t.ownerId && !t.characterId));

    second = createServer({ dataDir: secondDataDir, host: '127.0.0.1', port: 0 });
    const otherBase = await listen(second);
    const otherGm = await request<SessionResponse>('/api/setup', '', 'POST', { password: 'another-password-123' }, 200, otherBase);
    const otherRoom = await request<{ id: string }>('/api/rooms', otherGm.token, 'POST', { name: '새 서버', requestId: randomUUID() }, 200, otherBase);
    const importedResponse = await fetch(`${otherBase}/api/rooms/${otherRoom.id}/maps/import`, { method: 'POST', headers: { Authorization: `Bearer ${otherGm.token}`, 'Content-Type': 'application/octet-stream', 'X-Request-Id': randomUUID() }, body: new Uint8Array(zip) });
    assert.ok([200, 201].includes(importedResponse.status), await importedResponse.clone().text());
    const imported = await importedResponse.json() as Scene;
    assert.notEqual(imported.id, scene.id);
    assert.equal(imported.objects.length, latest.objects.length + 1);
    const importedAssetId = imported.objects.find(o => o.type === 'image')!.assetId!;
    const importedImage = await fetch(`${otherBase}/api/rooms/${otherRoom.id}/assets/${importedAssetId}`, { headers: { Authorization: `Bearer ${otherGm.token}` } });
    assert.equal(importedImage.status, 200);

    assert.equal(wrongRoomEvents, 0);
    for (const socket of sockets) socket.disconnect();
    await server.close();
    // A copied DB + image folder must remain valid at a different absolute path.
    await cp(dataDir, movedDataDir, { recursive: true });
    server = createServer({ dataDir: movedDataDir, host: '127.0.0.1', port: 0 });
    base = await listen(server);
    const afterRestart = await request<RoomSnapshot>(`${roomPath}/state`, players[0].token);
    assert.equal(afterRestart.activeSceneId, scene.id);
    assert.equal(afterRestart.scenes[0].tokens[0].x, 140);
    assert.equal(afterRestart.messages.filter(m => m.id === rolled.id).length, 1);
    assert.equal((await request<Message>(`${roomPath}/rolls`, players[0].token, 'POST', { characterId: characters[0].id, attribute: 'str', requestId: rollId })).id, rolled.id);
    const restoredImage = await fetch(base + `${roomPath}/assets/${asset.id}`, { headers: { Authorization: `Bearer ${gm.token}` } });
    assert.equal(restoredImage.status, 200, 'images survive copying the complete data directory');
    assert.ok(players[0].recoveryCode);
    const recovered = await request<SessionResponse>('/api/join', '', 'POST', { invite: invite.invite, nickname: '복구 탐사자', recoveryCode: players[0].recoveryCode });
    assert.equal(recovered.participant.id, players[0].participant.id);
    await mutate(`${roomPath}/kick`, gm.token, { participantId: players[3].participant.id });
    await request(`${roomPath}/state`, players[3].token, 'GET', undefined, 401);
    console.log(`GM + 4 players local chat sync: ${elapsed.toFixed(1)}ms; SQLite restart + ZIP second-server restore passed.`);
  } finally {
    for (const socket of sockets) socket.disconnect();
    await server.close().catch(() => {});
    await second?.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
    await rm(secondDataDir, { recursive: true, force: true });
    await rm(movedDataDir, { recursive: true, force: true });
  }
});
