import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../src/server.ts';
import { quickTunnelUrl } from '../src/quick-tunnel.ts';
import { io, type Socket } from 'socket.io-client';
import type { RoomSnapshot, TunnelStatus } from '@coc/shared';
import { encodeMapBundle } from '../../../packages/map-format/src/index.ts';
import { bgmPlayhead } from '../../tabletop/src/bgm.ts';

async function started(dataDir: string, options: Pick<Parameters<typeof createServer>[0], 'tunnel' | 'startTunnel'> = {}) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const server = createServer({ dataDir, host: '127.0.0.1', port: 0, ...options });
    await new Promise<void>(resolve => server.httpServer.listen(0, '127.0.0.1', resolve));
    const address = server.httpServer.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const health = await fetch(base + '/api/health');
      assert.equal(health.status, 200);
      return { ...server, base };
    } catch (error) {
      await server.close();
      // Windows can allocate an ephemeral port that Fetch reserves for another protocol.
      if ((error as { cause?: Error }).cause?.message !== 'bad port') throw error;
    }
  }
  throw new Error('Could not allocate an HTTP port accepted by Fetch.');
}

test('GM tunnel settings persist across restarts and control the public invite address', async () => {
  const origin = 'https://test-room.example';
  const quickOrigin = 'https://silver-lake-river-stone.trycloudflare.com';
  assert.equal(quickTunnelUrl(`2026-12-04T01:00:00Z INF | ${quickOrigin} |`), quickOrigin);
  for (const line of [`| ${quickOrigin}.example |`, `| ${origin} |`, 'Requesting https://api.trycloudflare.com/tunnel']) {
    assert.equal(quickTunnelUrl(line), undefined);
  }
  let state: TunnelStatus = { state: 'off' };
  const starts: string[] = [];
  const tunnel = {
    status: () => state,
    async start(localOrigin: string) {
      if (state.state === 'starting' || state.state === 'ready') return;
      starts.push(localOrigin);
      state = { state: 'starting' };
    },
    stop() { state = { state: 'off' }; }
  };
  const dataDir = await mkdtemp(join(tmpdir(), 'coc-tunnel-status-'));
  let server = await started(dataDir, { tunnel });
  try {
    async function call(path: string, token?: string, data?: unknown, method = data === undefined ? 'GET' : 'POST') {
      const res = await fetch(server.base + '/api' + path, {
        method,
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: data === undefined ? undefined : JSON.stringify(data)
      });
      return { status: res.status, body: await res.json() };
    }
    assert.equal((await call('/info')).body.initialized, false);
    assert.equal(server.isInitialized(), false);
    const { body: admin } = await call('/setup', undefined, { password: 'temporary-gm-password-123' });
    assert.ok(server.isInitialized());
    const { body: room } = await call('/rooms', admin.token, { name: '터널 대기 방', requestId: 'tunnel-room' });
    const path = '/rooms/' + room.id + '/invite';
    assert.deepEqual((await call('/info', admin.token)).body.tunnel, { enabled: false, state: 'off' });
    assert.deepEqual(starts, []);
    const local = (await call(path, admin.token, {})).body;
    assert.equal(new URL(local.url).origin, server.base);
    const { body: player } = await call('/join', undefined, { invite: local.invite, nickname: '탐사자' });
    assert.equal((await call('/tunnel', player.token, { enabled: true }, 'PATCH')).status, 403);
    assert.equal((await call('/tunnel', admin.token, { enabled: 'true' }, 'PATCH')).status, 400);
    assert.deepEqual(starts, []);

    const enabled = await call('/tunnel', admin.token, { enabled: true }, 'PATCH');
    assert.deepEqual(enabled.body.tunnel, { enabled: true, state: 'starting' });
    assert.deepEqual(starts, [server.base]);
    assert.equal((await call(path, admin.token, {})).status, 503);
    state = { state: 'ready', url: quickOrigin };
    const first = (await call(path, admin.token, {})).body;
    assert.equal(first.invite, local.invite);
    assert.equal(new URL(first.url).origin, quickOrigin);
    assert.equal((await call('/info', admin.token)).body.publicUrl, quickOrigin);
    state = { state: 'offline' };
    assert.equal((await call(path, admin.token, { rotate: true })).status, 503);
    assert.equal((await call('/info', admin.token)).body.publicUrl, '');
    state = { state: 'ready', url: 'https://other-room-clock-hall.trycloudflare.com' };
    const copied = (await call(path, admin.token, {})).body;
    assert.equal(copied.invite, first.invite);
    assert.equal(new URL(copied.url).origin, state.url);
    assert.equal((await call('/info')).body.tunnel, undefined);

    await server.close();
    server = await started(dataDir, { tunnel });
    assert.deepEqual(starts, [starts[0], server.base]);
    assert.deepEqual((await call('/info', admin.token)).body.tunnel, { enabled: true, state: 'starting' });
    state = { state: 'ready', url: quickOrigin };
    const disabled = await call('/tunnel', admin.token, { enabled: false }, 'PATCH');
    assert.deepEqual(disabled.body.tunnel, { enabled: false, state: 'off' });
    assert.deepEqual(state, { state: 'off' });
    assert.equal(new URL((await call(path, admin.token, {})).body.url).origin, server.base);
    assert.equal((await call('/health')).body.ok, true);

    await server.close();
    server = await started(dataDir, { tunnel, startTunnel: true });
    assert.equal(starts.length, 2);
    assert.deepEqual((await call('/info', admin.token)).body.tunnel, { enabled: false, state: 'off' });
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('the Quick Tunnel startup shortcut waits for initial GM setup', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'coc-tunnel-setup-'));
  const starts: string[] = [];
  const server = await started(dataDir, { startTunnel: true, tunnel: {
    status: () => ({ state: starts.length ? 'starting' : 'off' }),
    async start(origin) { starts.push(origin); },
    stop() {}
  } });
  try {
    assert.equal(starts.length, 0);
    const response = await fetch(server.base + '/api/setup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'new-server-temp-password-123' })
    });
    assert.equal(response.status, 201);
    assert.deepEqual(starts, [server.base]);
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('auth, room recovery, private snapshots, and persisted state survive restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'coc-server-'));
  let server = await started(dataDir);
  try {
    const call = async (path: string, body?: unknown, token?: string, method = body ? 'POST' : 'GET') => {
      const response = await fetch(`${server.base}${path}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, body: await response.json() as any };
    };
    const setup = await call('/api/setup', { password: 'a sufficiently long password', nickname: '관리자' });
    assert.equal(setup.status, 201);
    const gm = setup.body.token as string;
    const created = await call('/api/rooms', { name: '테스트방', requestId: 'room-1' }, gm);
    assert.equal(created.status, 201);
    const rid = created.body.id as string;
    const invite = await call(`/api/rooms/${rid}/invite`, {}, gm);
    const p1 = await call('/api/join', { invite: invite.body.invite, nickname: '조사자' });
    const p2 = await call('/api/join', { invite: invite.body.invite, nickname: '관전자' });
    const player = p1.body.token as string, observer = p2.body.token as string;
    const recovery = p1.body.recoveryCode as string;
    const file = { format: 'coc-character', schemaVersion: 1, ruleset: 'coc7', character: { name: '탐정', age: 32, occupation: '탐정', residence: '', birthplace: '', portrait: '', attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 70, pow: 60, edu: 70 }, skills: { psychology: 40 }, hp: { current: 10, max: 10 }, mp: { current: 12, max: 12 }, san: { current: 60, max: 60 }, luck: { current: 50, max: 50 }, background: '', equipment: '', notes: '개인 메모' } };
    const imported = await call(`/api/rooms/${rid}/characters`, { file, requestId: 'char-1' }, player);
    assert.equal(imported.status, 200);
    assert.equal(imported.body.approved, false);
    assert.equal((await call(`/api/rooms/${rid}/state`, undefined, observer)).body.characters.length, 0);
    const approved = await call(`/api/rooms/${rid}/characters/${imported.body.id}`, { version: 1, approved: true, gmNotes: 'GM 전용 단서', requestId: 'approve-1' }, gm, 'PATCH');
    assert.equal(approved.status, 200);
    const gmScene = { id: 'scene-tmp', name: '준비 장면', width: 1000, height: 800, grid: { enabled: true, size: 50, color: '#fff' }, backgroundAssetId: null, objects: [{ id: 'secret', type: 'text', layer: 'gm', x: 20, y: 20, width: 100, height: 30, rotation: 0, color: '#fff', text: '비밀 문' }], tokens: [], gmNotes: '비공개 장면 메모', version: 1 };
    const scene = await call(`/api/rooms/${rid}/scenes`, { name: '준비 장면', requestId: 'scene-1' }, gm);
    const saveScene = await call(`/api/rooms/${rid}/scenes/${scene.body.id}`, { scene: gmScene, version: 1, requestId: 'scene-save-1' }, gm, 'PATCH');
    assert.equal(saveScene.status, 200);
    await call(`/api/rooms/${rid}/scenes/${scene.body.id}/publish`, { requestId: 'publish-1' }, gm);
    const secretMsg = await call(`/api/rooms/${rid}/messages`, { text: 'GM에게만 보이는 내용', recipientId: 'gm', requestId: 'whisper-1' }, player);
    assert.equal(secretMsg.status, 201);
    const playerState = await call(`/api/rooms/${rid}/state`, undefined, observer);
    assert.equal(JSON.stringify(playerState.body).includes('GM 전용 단서'), false);
    assert.equal(JSON.stringify(playerState.body).includes('비밀 문'), false);
    assert.equal(JSON.stringify(playerState.body).includes('GM에게만 보이는 내용'), false);
    const ownerState = await call(`/api/rooms/${rid}/state`, undefined, player);
    assert.equal(JSON.stringify(ownerState.body).includes('GM 전용 단서'), false);
    assert.equal(JSON.stringify(ownerState.body).includes('GM에게만 보이는 내용'), true);
    const duplicate = await call(`/api/rooms/${rid}/messages`, { text: 'GM에게만 보이는 내용', recipientId: 'gm', requestId: 'whisper-1' }, player);
    assert.equal(duplicate.body.id, secretMsg.body.id);
    await server.close();
    server = await started(dataDir);
    const recovered = await call('/api/join', { invite: invite.body.invite, nickname: '무시됨', recoveryCode: recovery });
    assert.equal(recovered.status, 201);
    const restored = await call(`/api/rooms/${rid}/state`, undefined, recovered.body.token);
    assert.equal(restored.status, 200);
    assert.equal(restored.body.messages.some((m: any) => m.id === secretMsg.body.id), true);
    assert.equal(restored.body.activeSceneId, scene.body.id);
    const forbidden = await call(`/api/rooms/${rid}/scenes/${scene.body.id}/publish`, { requestId: 'player-publish' }, recovered.body.token);
    assert.equal(forbidden.status, 403);
  } finally {
    await server.close().catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('incremental socket updates omit unchanged large portraits and redact other players whispers', { timeout: 30000 }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'coc-incremental-'));
  const server = await started(dataDir);
  let socket: Socket | undefined;
  try {
    const call = async (path: string, body?: unknown, token?: string) => {
      const response = await fetch(`${server.base}${path}`, { method: body ? 'POST' : 'GET', headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, body: await response.json() as any };
    };
    const setup = await call('/api/setup', { password: 'a sufficiently long password' });
    const gm = setup.body.token as string;
    const room = await call('/api/rooms', { name: '빠른 동기화', requestId: 'incremental-room' }, gm);
    const rid = room.body.id as string;
    const invite = await call(`/api/rooms/${rid}/invite`, {}, gm);
    const p1 = await call('/api/join', { invite: invite.body.invite, nickname: '소유자' });
    const p2 = await call('/api/join', { invite: invite.body.invite, nickname: '다른 참가자' });
    const png = Buffer.alloc(2 * 1024 * 1024 - 4);
    png.set([137,80,78,71,13,10,26,10]);
    const image = `data:image/png;base64,${png.toString('base64')}`;
    const file = { format: 'coc-character', schemaVersion: 1, ruleset: 'coc7', character: { name: '공개 NPC', age: 30, occupation: '비공개 직업', residence: '비공개 거주지', birthplace: '비공개 출생지', portrait: image, attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 60, pow: 60, edu: 60 }, skills: { psychology: 40 }, hp: { current: 10, max: 10 }, mp: { current: 12, max: 12 }, san: { current: 60, max: 60 }, luck: { current: 50, max: 50 }, background: '비공개 배경', equipment: '비공개 장비', notes: '비공개 메모' } };
    const npcCreated = await call(`/api/rooms/${rid}/characters`, { file, isNpc: true, requestId: 'incremental-npc' }, gm);
    assert.equal(npcCreated.status, 200, JSON.stringify(npcCreated.body).slice(0, 500));
    socket = io(server.base, { auth: { token: p2.body.token }, transports: ['websocket'], reconnection: false });
    await new Promise<void>((resolve, reject) => { socket!.once('connect', resolve); socket!.once('connect_error', reject); });
    const fullState = new Promise<RoomSnapshot>((resolve, reject) => { const timer=setTimeout(()=>reject(new Error('full socket snapshot timed out')),5000); socket!.once('state',(s:RoomSnapshot)=>{clearTimeout(timer);resolve(s);}); });
    await new Promise<void>((resolve,reject)=>socket!.emit('subscribe',{roomId:rid,incremental:true},(ack:{ok?:boolean;error?:string})=>ack?.ok?resolve():reject(new Error(ack?.error))));
    const initial = await fullState;
    const publicNpc = initial.characters.find(c => c.data.name === '공개 NPC')!;
    assert.ok(publicNpc.data.portrait.length > 2_700_000);
    assert.equal(publicNpc.data.background, '');
    assert.equal(publicNpc.data.equipment, '');
    assert.equal(publicNpc.data.notes, '');
    assert.equal(Object.keys(publicNpc.data.skills).length, 0);
    const nextPatch = (predicate: (patch: any) => boolean) => new Promise<any>((resolve,reject)=>{const timer=setTimeout(()=>{socket!.off('state:patch',listener);reject(new Error('incremental socket patch timed out'));},5000);const listener=(patch:any)=>{if(predicate(patch)){clearTimeout(timer);socket!.off('state:patch',listener);resolve(patch);}};socket!.on('state:patch',listener);});
    const chatPatch = nextPatch((patch) => patch.messages?.some((m: any) => m.text === '짧은 실시간 메시지'));
    await call(`/api/rooms/${rid}/messages`, { text: '짧은 실시간 메시지', requestId: 'incremental-chat' }, gm);
    const changed = await chatPatch;
    assert.ok(Array.isArray(changed.messages));
    assert.equal(changed.characters, undefined);
    assert.equal(changed.scenes, undefined);
    assert.equal(changed.participants, undefined);
    assert.ok(JSON.stringify(changed).length < 2_000);
    assert.equal(JSON.stringify(changed).includes(image), false);
    const whisperPatch = nextPatch(patch => patch.revision > changed.revision);
    await call(`/api/rooms/${rid}/messages`, { text: '다른 사람에게만 보내는 귓속말', recipientId: p1.body.participant.id, requestId: 'incremental-whisper' }, gm);
    const hidden = await whisperPatch;
    assert.equal(hidden.messages, undefined);
    assert.equal(JSON.stringify(hidden).includes('다른 사람에게만 보내는 귓속말'), false);
    const history = new DatabaseSync(join(dataDir, 'coc.sqlite'));
    try {
      const insert = history.prepare("INSERT INTO messages(id,roomId,senderId,sender,text,kind,recipientId,createdAt) VALUES(?,?,'gm','GM','비공개 내용','chat',?,'2099-01-01T00:00:00.000Z')");
      for (let index = 0; index < 200; index++) insert.run(`private-${index}`, rid, p1.body.participant.id);
    } finally { history.close(); }
    const visibleHistory = await call(`/api/rooms/${rid}/state`, undefined, p2.body.token);
    assert.deepEqual(visibleHistory.body.messages.map((message: { text: string }) => message.text), ['짧은 실시간 메시지']);
  } finally {
    socket?.disconnect();
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('BGM uploads, synchronized controls, authorized access, and playback state survive restart', async () => {
  const dataDir=await mkdtemp(join(tmpdir(),'coc-bgm-'));let server=await started(dataDir);
  const originalNow=Date.now;let clockNow=originalNow();
  try {
    const call=async(path:string,body?:unknown,token?:string,method=body?'POST':'GET')=>{const response=await fetch(`${server.base}${path}`,{method,headers:{...(body?{'content-type':'application/json'}:{}),...(token?{authorization:`Bearer ${token}`}:{})},...(body?{body:JSON.stringify(body)}:{})});return{status:response.status,body:response.headers.get('content-type')?.includes('json')?await response.json() as any:await response.arrayBuffer()};};
    const setup=await call('/api/setup',{password:'a sufficiently long password'}),gm=setup.body.token;
    const room=await call('/api/rooms',{name:'음악방',requestId:'bgm-room'},gm),rid=room.body.id;
    const invite=await call(`/api/rooms/${rid}/invite`,{},gm),player=await call('/api/join',{invite:invite.body.invite,nickname:'참가자'});
    const initial=await call(`/api/rooms/${rid}/state`,undefined,gm);assert.deepEqual(initial.body.bgm,{source:null,playing:false,loop:true,volume:0.5,position:0,startedAt:null,version:0});
    const wav=Buffer.alloc(16);wav.write('RIFF',0);wav.write('WAVE',8);
    const uploaded=await fetch(`${server.base}/api/rooms/${rid}/bgm/assets`,{method:'POST',headers:{authorization:`Bearer ${gm}`,'content-type':'audio/wav','x-file-name':encodeURIComponent('../../배경 음악.wav'),'x-request-id':'bgm-upload'},body:wav});
    assert.equal(uploaded.status,201);const asset=await uploaded.json() as any;assert.equal(asset.name,'배경 음악.wav');
    const replayUpload=await fetch(`${server.base}/api/rooms/${rid}/bgm/assets`,{method:'POST',headers:{authorization:`Bearer ${gm}`,'content-type':'audio/wav','x-file-name':'theme.wav','x-request-id':'bgm-upload'},body:wav});assert.deepEqual(await replayUpload.json(),asset);
    const fetched=await fetch(`${server.base}${asset.url}`,{headers:{authorization:`Bearer ${player.body.token}`,'range':'bytes=0-3'}});assert.equal(fetched.status,206);assert.equal(fetched.headers.get('content-type'),'audio/wav');assert.equal((await fetched.arrayBuffer()).byteLength,4);assert.match(fetched.headers.get('content-disposition')??'',/filename\*=UTF-8''%EB%B0%B0%EA%B2%BD%20%EC%9D%8C%EC%95%85\.wav/);
    const bad=await fetch(`${server.base}/api/rooms/${rid}/bgm/assets/missing-asset`,{headers:{authorization:`Bearer ${gm}`}});assert.equal(bad.status,404);
    const denied=await call(`/api/rooms/${rid}/bgm`,{version:0,requestId:'player-bgm',playing:true},player.body.token,'PATCH');assert.equal(denied.status,403);
    Date.now=()=>clockNow;
    const selected=await call(`/api/rooms/${rid}/bgm`,{version:0,requestId:'bgm-select',source:{type:'upload',assetId:asset.id,name:asset.name}},gm,'PATCH');assert.equal(selected.body.version,1);
    const play=await call(`/api/rooms/${rid}/bgm`,{version:1,requestId:'bgm-play',playing:true,position:20},gm,'PATCH');assert.equal(play.body.playing,true);assert.equal(play.body.position,20);assert.equal(play.body.startedAt,clockNow);
    clockNow+=5000;
    const adjust=await call(`/api/rooms/${rid}/bgm`,{version:2,requestId:'bgm-volume',volume:0.2,loop:false},gm,'PATCH');assert.equal(adjust.body.position,25);assert.equal(adjust.body.startedAt,clockNow);assert.equal(adjust.body.playing,true);
    const duplicate=await call(`/api/rooms/${rid}/bgm`,{version:2,requestId:'bgm-volume',volume:0.2,loop:false},gm,'PATCH');assert.deepEqual(duplicate.body,adjust.body);
    clockNow+=4000;
    const runtime=await call(`/api/rooms/${rid}/state`,undefined,player.body.token);
    assert.deepEqual(runtime.body.bgm,adjust.body);
    assert.equal(bgmPlayhead(runtime.body.bgm, clockNow), 29);
    const seek=await call(`/api/rooms/${rid}/bgm`,{version:3,requestId:'bgm-seek',position:55},gm,'PATCH');assert.equal(seek.body.position,55);assert.equal(seek.body.startedAt,clockNow);
    clockNow+=3000;
    const pause=await call(`/api/rooms/${rid}/bgm`,{version:4,requestId:'bgm-pause',playing:false},gm,'PATCH');assert.equal(pause.body.playing,false);assert.equal(pause.body.startedAt,null);assert.equal(pause.body.position,58);
    const badSource=await call(`/api/rooms/${rid}/bgm`,{version:5,requestId:'bad-youtube',source:{type:'youtube',videoId:'too-short',name:'x'}},gm,'PATCH');assert.equal(badSource.status,400);
    await server.close();server=await started(dataDir);
    const restored=await call(`/api/rooms/${rid}/state`,undefined,gm);assert.equal(restored.body.bgm.playing,false);assert.equal(restored.body.bgm.position,pause.body.position);assert.equal(restored.body.bgm.volume,0.2);assert.equal(restored.body.bgm.source.assetId,asset.id);
    const cleared=await call(`/api/rooms/${rid}/bgm`,{version:pause.body.version,requestId:'bgm-clear',source:null,playing:true,position:70},gm,'PATCH');assert.equal(cleared.body.source,null);assert.equal(cleared.body.playing,false);assert.equal(cleared.body.position,0);assert.equal(cleared.body.startedAt,null);
    await server.close();server=await started(dataDir);const clearedAfterRestart=await call(`/api/rooms/${rid}/state`,undefined,gm);assert.equal(clearedAfterRestart.body.bgm.source,null);assert.equal(clearedAfterRestart.body.bgm.position,0);assert.equal(clearedAfterRestart.body.bgm.playing,false);
  } finally {Date.now=originalNow;await server.close().catch(()=>undefined);await rm(dataDir,{recursive:true,force:true});}
});

test('scene deletion and profile changes authorize, replay idempotently, and synchronize snapshots', { timeout: 30000 }, async()=>{
  const dataDir=await mkdtemp(join(tmpdir(),'coc-profile-scenes-'));let server=await started(dataDir);let gmSocket:Socket|undefined,playerSocket:Socket|undefined;
  try{
    const call=async(path:string,body?:unknown,token?:string,method=body?'POST':'GET')=>{const response=await fetch(`${server.base}${path}`,{method,headers:{...(body?{'content-type':'application/json'}:{}),...(token?{authorization:`Bearer ${token}`}:{})},...(body?{body:JSON.stringify(body)}:{})});return{status:response.status,body:await response.json() as any};};
    const setup=await call('/api/setup',{password:'a sufficiently long password',nickname:'원래 GM'}),gm=setup.body.token as string;
    const room=await call('/api/rooms',{name:'프로필과 장면',requestId:'profile-scene-room'},gm),rid=room.body.id as string;
    const invite=await call(`/api/rooms/${rid}/invite`,{},gm),joined=await call('/api/join',{invite:invite.body.invite,nickname:'  조사자  '});const player=joined.body.token as string,playerId=joined.body.participant.id as string;
    const connect=async(token:string)=>{const socket=io(server.base,{auth:{token},transports:['websocket'],reconnection:false});await new Promise<void>((resolve,reject)=>{socket.once('connect',resolve);socket.once('connect_error',reject);});const state=new Promise<RoomSnapshot>((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('socket initial state timeout')),5000);socket.once('state',(snapshot:RoomSnapshot)=>{clearTimeout(timer);resolve(snapshot);});});await new Promise<void>((resolve,reject)=>socket.emit('subscribe',{roomId:rid,incremental:true},(ack:{ok?:boolean;error?:string})=>ack?.ok?resolve():reject(new Error(ack?.error))));await state;return socket;};
    gmSocket=await connect(gm);playerSocket=await connect(player);
    const nextPatch=(socket:Socket,predicate:(patch:any)=>boolean)=>new Promise<any>((resolve,reject)=>{const timer=setTimeout(()=>{socket.off('state:patch',listener);reject(new Error('socket patch timeout'));},5000);const listener=(patch:any)=>{if(predicate(patch)){clearTimeout(timer);socket.off('state:patch',listener);resolve(patch);}};socket.on('state:patch',listener);});
    const historical=await call(`/api/rooms/${rid}/messages`,{text:'닉네임 변경 전 발언',requestId:'before-nickname'},player);assert.equal(historical.status,201);assert.equal(historical.body.sender,'조사자');
    const playerPatch=nextPatch(playerSocket,patch=>patch.participants?.some((participant:any)=>participant.id===playerId&&participant.nickname==='밤의 조사자'));
    const gmPatch=nextPatch(gmSocket,patch=>patch.participants?.some((participant:any)=>participant.id===playerId&&participant.nickname==='밤의 조사자'));
    const profile=await call('/api/profile',{nickname:'  밤의 조사자  ',requestId:'player-profile-1',participantId:'somebody-else'},player);assert.equal(profile.status,200);assert.deepEqual(profile.body,{participant:{id:playerId,nickname:'밤의 조사자',role:'player',online:true}});
    await Promise.all([playerPatch,gmPatch]);
    const profileReplay=await call('/api/profile',{nickname:'다른 이름',requestId:'player-profile-1'},player);assert.deepEqual(profileReplay.body,profile.body);
    const invalidProfile=await call('/api/profile',{nickname:'   ',requestId:'invalid-profile'},player);assert.equal(invalidProfile.status,400);
    const afterName=await call(`/api/rooms/${rid}/state`,undefined,player);assert.equal(afterName.body.participants.find((p:any)=>p.id===playerId).nickname,'밤의 조사자');assert.equal(afterName.body.messages.find((m:any)=>m.id===historical.body.id).sender,'조사자');
    const currentChat=await call(`/api/rooms/${rid}/messages`,{text:'닉네임 변경 후 발언',requestId:'after-nickname'},player);assert.equal(currentChat.body.sender,'밤의 조사자');
    const gmProfilePatch=nextPatch(playerSocket,patch=>patch.participants?.some((participant:any)=>participant.id==='gm'&&participant.nickname==='새 진행자'));
    const gmProfile=await call('/api/profile',{nickname:'새 진행자',requestId:'gm-profile-1'},gm);assert.deepEqual(gmProfile.body,{participant:{id:'gm',nickname:'새 진행자',role:'gm',online:true}});await gmProfilePatch;
    const gmProfileReplay=await call('/api/profile',{nickname:'바뀐 재전송 값',requestId:'gm-profile-1'},gm);assert.deepEqual(gmProfileReplay.body,gmProfile.body);
    const gmChat=await call(`/api/rooms/${rid}/messages`,{text:'진행자 닉네임 확인',requestId:'gm-profile-chat'},gm);assert.equal(gmChat.body.sender,'새 진행자');

    const createScene=async(name:string,requestId:string)=>{const response=await call(`/api/rooms/${rid}/scenes`,{name,requestId},gm);assert.equal(response.status,201);return response.body;};
    const first=await createScene('활성 장면','scene-delete-a');await new Promise(resolve=>setTimeout(resolve,3));
    const second=await createScene('비공개 준비 장면','scene-delete-b');await new Promise(resolve=>setTimeout(resolve,3));
    const third=await createScene('마지막 장면','scene-delete-c');
    const privateScene={id:second.id,name:second.name,width:1600,height:900,grid:{enabled:true,size:50,color:'#ffffff'},backgroundAssetId:null,objects:[{id:'private-mark',type:'text',layer:'gm',x:5,y:5,width:100,height:20,rotation:0,color:'#ffffff',text:'비공개 단서'},{id:'public-mark',type:'text',layer:'public',x:10,y:10,width:100,height:20,rotation:0,color:'#ffffff',text:'공개 위치'}],tokens:[],gmNotes:'GM 준비 메모',version:1};
    const saved=await call(`/api/rooms/${rid}/scenes/${second.id}`,{scene:privateScene,version:1,requestId:'save-private-scene'},gm,'PATCH');assert.equal(saved.status,200);
    await call(`/api/rooms/${rid}/scenes/${first.id}/publish`,{requestId:'publish-before-delete'},gm);
    const unauthorized=await call(`/api/rooms/${rid}/scenes/${first.id}/delete`,{version:1,requestId:'player-scene-delete'},player);assert.equal(unauthorized.status,403);
    const conflict=await call(`/api/rooms/${rid}/scenes/${first.id}/delete`,{version:10,requestId:'scene-version-conflict'},gm);assert.equal(conflict.status,409);
    const activePatch=nextPatch(playerSocket,patch=>patch.activeSceneId===second.id&&patch.scenes?.some((scene:any)=>scene.id===second.id));
    const removed=await call(`/api/rooms/${rid}/scenes/${first.id}/delete`,{version:1,requestId:'delete-active-scene'},gm);assert.deepEqual(removed.body,{ok:true,activeSceneId:second.id});
    const patch=await activePatch;assert.equal(patch.scenes.some((scene:any)=>scene.id===first.id),false);
    const deleteReplay=await call(`/api/rooms/${rid}/scenes/${first.id}/delete`,{version:999,requestId:'delete-active-scene'},gm);assert.deepEqual(deleteReplay.body,removed.body);
    const playerState=await call(`/api/rooms/${rid}/state`,undefined,player);assert.equal(playerState.body.activeSceneId,second.id);assert.equal(playerState.body.scenes.length,1);assert.equal(playerState.body.scenes[0].id,second.id);assert.equal(playerState.body.scenes[0].gmNotes,undefined);assert.equal(JSON.stringify(playerState.body).includes('비공개 단서'),false);assert.equal(JSON.stringify(playerState.body).includes('GM 준비 메모'),false);assert.equal(playerState.body.scenes[0].objects.some((o:any)=>o.text==='공개 위치'),true);
    const removeSecond=await call(`/api/rooms/${rid}/scenes/${second.id}/delete`,{version:2,requestId:'delete-second-scene'},gm);assert.deepEqual(removeSecond.body,{ok:true,activeSceneId:third.id});
    const removeThird=await call(`/api/rooms/${rid}/scenes/${third.id}/delete`,{version:1,requestId:'delete-final-scene'},gm);assert.deepEqual(removeThird.body,{ok:true,activeSceneId:null});
    const empty=await call(`/api/rooms/${rid}/state`,undefined,gm);assert.equal(empty.body.scenes.length,0);assert.equal(empty.body.activeSceneId,null);
    await gmSocket.disconnect();await playerSocket.disconnect();gmSocket=undefined;playerSocket=undefined;
    await server.close();server=await started(dataDir);
    const persisted=await call(`/api/rooms/${rid}/state`,undefined,player);assert.equal(persisted.status,200);assert.equal(persisted.body.participants.find((p:any)=>p.id===playerId).nickname,'밤의 조사자');assert.equal(persisted.body.participants.find((p:any)=>p.id==='gm').nickname,'새 진행자');assert.equal(persisted.body.scenes.length,0);
    const replayAfterRestart=await call(`/api/profile`,{nickname:'초기화되면 안 됨',requestId:'player-profile-1'},player);assert.deepEqual(replayAfterRestart.body,profile.body);
  }finally{gmSocket?.disconnect();playerSocket?.disconnect();await server.close().catch(()=>undefined);await rm(dataDir,{recursive:true,force:true});}
});

test('scenes follow real background image dimensions while preserving background-free legacy dimensions', async()=>{
  const dataDir=await mkdtemp(join(tmpdir(),'coc-scene-dimensions-'));let server=await started(dataDir);
  try{
    const call=async(path:string,body?:unknown,token?:string,method=body?'POST':'GET')=>{const response=await fetch(`${server.base}${path}`,{method,headers:{...(body?{'content-type':'application/json'}:{}),...(token?{authorization:`Bearer ${token}`}:{})},...(body?{body:JSON.stringify(body)}:{})});return{status:response.status,body:await response.json() as any};};
    const setup=await call('/api/setup',{password:'a sufficiently long password'}),gm=setup.body.token;
    const room=await call('/api/rooms',{name:'크기 확인',requestId:'dimensions-room'},gm),rid=room.body.id;
    const bytes=Buffer.alloc(24);bytes.set([137,80,78,71,13,10,26,10]);bytes.writeUInt32BE(13,8);bytes.write('IHDR',12);bytes.writeUInt32BE(2140,16);bytes.writeUInt32BE(2840,20);
    const uploaded=await call(`/api/rooms/${rid}/assets`,{dataUrl:`data:image/png;base64,${bytes.toString('base64')}`,requestId:'dimensions-image'},gm);assert.equal(uploaded.status,201);
    const created=await call(`/api/rooms/${rid}/scenes`,{name:'기본 크기',requestId:'dimensions-default'},gm);assert.deepEqual([created.body.width,created.body.height],[1600,900]);
    const legacy={...created.body,width:1280,height:720,version:1};
    const legacySaved=await call(`/api/rooms/${rid}/scenes/${created.body.id}`,{scene:legacy,version:1,requestId:'dimensions-legacy'},gm,'PATCH');assert.deepEqual([legacySaved.body.width,legacySaved.body.height],[1280,720]);
    const imageScene={...legacySaved.body,width:111,height:222,backgroundAssetId:uploaded.body.id,version:2};
    const saved=await call(`/api/rooms/${rid}/scenes/${created.body.id}`,{scene:imageScene,version:2,requestId:'dimensions-patch'},gm,'PATCH');assert.deepEqual([saved.body.width,saved.body.height],[2140,2840]);
    const duplicate=await call(`/api/rooms/${rid}/scenes`,{name:'복제 장면',duplicateId:created.body.id,requestId:'dimensions-duplicate'},gm);assert.deepEqual([duplicate.body.width,duplicate.body.height],[2140,2840]);
    const sourceScene={...legacySaved.body,id:'bundle-scene',name:'가져온 장면',width:900,height:600,backgroundAssetId:'bundle-background'};
    const bundle=encodeMapBundle({manifest:{format:'coc-map',schemaVersion:1,scene:sourceScene,assets:{'bundle-background':{path:'assets/background.png',mime:'image/png'}}},assets:{'bundle-background':new Uint8Array(bytes)}});
    const importedResponse=await fetch(`${server.base}/api/rooms/${rid}/maps/import`,{method:'POST',headers:{authorization:`Bearer ${gm}`,'content-type':'application/zip','x-request-id':'dimensions-import'},body:Buffer.from(bundle)});assert.equal(importedResponse.status,201);const imported=await importedResponse.json() as any;assert.deepEqual([imported.width,imported.height],[2140,2840]);assert.ok(imported.backgroundAssetId);
    const undecodableBytes=Buffer.from([137,80,78,71,13,10,26,10]);const undecodableAsset=await call(`/api/rooms/${rid}/assets`,{dataUrl:`data:image/png;base64,${undecodableBytes.toString('base64')}`,requestId:'dimensions-undecodable-image'} ,gm);assert.equal(undecodableAsset.status,201);
    const undecodableBase=await call(`/api/rooms/${rid}/scenes`,{name:'크기를 읽을 수 없는 이전 장면',requestId:'dimensions-undecodable-scene'},gm);
    const undecodableScene=await call(`/api/rooms/${rid}/scenes/${undecodableBase.body.id}`,{scene:{...undecodableBase.body,width:333,height:444,backgroundAssetId:undecodableAsset.body.id},version:1,requestId:'dimensions-undecodable-patch'},gm,'PATCH');assert.deepEqual([undecodableScene.body.width,undecodableScene.body.height],[333,444]);
    const beforeRestart=await call(`/api/rooms/${rid}/state`,undefined,gm),revisionBefore=beforeRestart.body.revision;
    await server.close();
    const migrationDb=new DatabaseSync(join(dataDir,'coc.sqlite'));const legacyMismatch={...duplicate.body,width:900,height:700,version:4};migrationDb.prepare('UPDATE scenes SET version=?,data=? WHERE id=?').run(4,JSON.stringify(legacyMismatch),duplicate.body.id);migrationDb.close();
    server=await started(dataDir);
    const afterRestart=await call(`/api/rooms/${rid}/state`,undefined,gm),recovered=afterRestart.body.scenes.find((scene:any)=>scene.id===duplicate.body.id);
    assert.deepEqual([recovered.width,recovered.height,recovered.version],[2140,2840,5]);assert.equal(afterRestart.body.revision,revisionBefore+1);
    const retainedLegacy=afterRestart.body.scenes.find((scene:any)=>scene.id===undecodableBase.body.id);assert.deepEqual([retainedLegacy.width,retainedLegacy.height,retainedLegacy.version],[333,444,2]);
  }finally{await server.close().catch(()=>undefined);await rm(dataDir,{recursive:true,force:true});}
});

test('GM scene history preserves monotonic server token versions through undo and restore', async()=>{
  const dataDir=await mkdtemp(join(tmpdir(),'coc-token-history-'));const server=await started(dataDir);
  try{
    const call=async(path:string,body?:unknown,token?:string,method=body?'POST':'GET')=>{const response=await fetch(`${server.base}${path}`,{method,headers:{...(body?{'content-type':'application/json'}:{}),...(token?{authorization:`Bearer ${token}`}:{})},...(body?{body:JSON.stringify(body)}:{})});return{status:response.status,body:await response.json() as any};};
    const setup=await call('/api/setup',{password:'a sufficiently long password'}),gm=setup.body.token;
    const room=await call('/api/rooms',{name:'토큰 이력',requestId:'token-history-room'},gm),rid=room.body.id;
    const made=await call(`/api/rooms/${rid}/scenes`,{name:'토큰 이력 장면',requestId:'token-history-scene'},gm),sceneId=made.body.id;
    const tokenA=await call(`/api/rooms/${rid}/scenes/${sceneId}/tokens`,{name:'이동 토큰',x:20,y:30,requestId:'history-token-a'},gm);assert.equal(tokenA.status,201);
    const tokenB=await call(`/api/rooms/${rid}/scenes/${sceneId}/tokens`,{name:'유지 토큰',x:200,y:300,requestId:'history-token-b'},gm);assert.equal(tokenB.status,201);
    const beforeMove=(await call(`/api/rooms/${rid}/state`,undefined,gm)).body.scenes[0] as any;
    const moved=await call(`/api/rooms/${rid}/scenes/${sceneId}/tokens/${tokenA.body.id}`,{x:180,y:190,version:tokenA.body.version,requestId:'history-token-move'},gm,'PATCH');assert.equal(moved.status,200);assert.equal(moved.body.version,2);
    const undo=await call(`/api/rooms/${rid}/scenes/${sceneId}`,{scene:beforeMove,version:beforeMove.version+1,requestId:'history-scene-undo'},gm,'PATCH');assert.equal(undo.status,200);
    const undoneA=undo.body.tokens.find((token:any)=>token.id===tokenA.body.id),undoneB=undo.body.tokens.find((token:any)=>token.id===tokenB.body.id);
    assert.equal(undoneA.x,20);assert.equal(undoneA.version,3);assert.equal(undoneB.version,tokenB.body.version);
    const staleMove=await call(`/api/rooms/${rid}/scenes/${sceneId}/tokens/${tokenA.body.id}`,{x:500,y:500,version:moved.body.version,requestId:'history-stale-move'},gm,'PATCH');assert.equal(staleMove.status,409);
    const manipulatedScene={...undo.body,tokens:undo.body.tokens.map((token:any)=>({...token,version:token.id===tokenA.body.id?1_000_000:999_999}))};
    const ignoredVersions=await call(`/api/rooms/${rid}/scenes/${sceneId}`,{scene:manipulatedScene,version:undo.body.version,requestId:'history-forged-versions'},gm,'PATCH');assert.equal(ignoredVersions.status,200);
    assert.equal(ignoredVersions.body.tokens.find((token:any)=>token.id===tokenA.body.id).version,3);assert.equal(ignoredVersions.body.tokens.find((token:any)=>token.id===tokenB.body.id).version,tokenB.body.version);
    const deleteA={...ignoredVersions.body,tokens:ignoredVersions.body.tokens.filter((token:any)=>token.id!==tokenA.body.id)};
    const deleted=await call(`/api/rooms/${rid}/scenes/${sceneId}`,{scene:deleteA,version:ignoredVersions.body.version,requestId:'history-delete-a'},gm,'PATCH');assert.equal(deleted.status,200);assert.equal(deleted.body.tokens.some((token:any)=>token.id===tokenA.body.id),false);
    const restoreA={...beforeMove,version:deleted.body.version,tokens:beforeMove.tokens.map((token:any)=>({...token,version:1}))};
    const restored=await call(`/api/rooms/${rid}/scenes/${sceneId}`,{scene:restoreA,version:deleted.body.version,requestId:'history-restore-a'},gm,'PATCH');assert.equal(restored.status,200);
    const restoredA=restored.body.tokens.find((token:any)=>token.id===tokenA.body.id);assert.equal(restoredA.x,20);assert.equal(restoredA.version,restored.body.version);
    const staleAfterRestore=await call(`/api/rooms/${rid}/scenes/${sceneId}/tokens/${tokenA.body.id}`,{x:999,y:999,version:3,requestId:'history-stale-after-restore'},gm,'PATCH');assert.equal(staleAfterRestore.status,409);
  }finally{await server.close();await rm(dataDir,{recursive:true,force:true});}
});

test('character deletion checks ownership, removes scene tokens, preserves chat, and replays idempotently', async()=>{
  const dataDir=await mkdtemp(join(tmpdir(),'coc-char-delete-'));const server=await started(dataDir);
  try{
    const call=async(path:string,body?:unknown,token?:string,method=body?'POST':'GET')=>{const response=await fetch(`${server.base}${path}`,{method,headers:{...(body?{'content-type':'application/json'}:{}),...(token?{authorization:`Bearer ${token}`}:{})},...(body?{body:JSON.stringify(body)}:{})});return{status:response.status,body:await response.json() as any};};
    const setup=await call('/api/setup',{password:'a sufficiently long password'}),gm=setup.body.token;
    const room=await call('/api/rooms',{name:'정리방',requestId:'delete-room'},gm),rid=room.body.id;
    const invite=await call(`/api/rooms/${rid}/invite`,{},gm),owner=await call('/api/join',{invite:invite.body.invite,nickname:'소유자'}),other=await call('/api/join',{invite:invite.body.invite,nickname:'다른 사람'});
    const file={format:'coc-character',schemaVersion:1,ruleset:'coc7',character:{name:'삭제 대상',age:30,occupation:'',residence:'',birthplace:'',portrait:'',attributes:{str:50,con:50,siz:50,dex:50,app:50,int:50,pow:50,edu:50},skills:{},hp:{current:10,max:10},mp:{current:10,max:10},san:{current:50,max:50},luck:{current:50,max:50},background:'',equipment:'',notes:''}};
    const character=await call(`/api/rooms/${rid}/characters`,{file,requestId:'delete-char'},owner.body.token);assert.equal(character.status,200);
    const scene=await call(`/api/rooms/${rid}/scenes`,{name:'토큰 장면',requestId:'delete-scene'},gm);
    const token=await call(`/api/rooms/${rid}/scenes/${scene.body.id}/tokens`,{name:'연결 토큰',characterId:character.body.id,requestId:'delete-token'},gm);assert.equal(token.status,201);
    const chat=await call(`/api/rooms/${rid}/messages`,{text:'캐릭터의 과거 발언',characterId:character.body.id,requestId:'delete-chat'},gm);assert.equal(chat.status,201);
    const forbidden=await call(`/api/rooms/${rid}/characters/${character.body.id}/delete`,{requestId:'unauthorized-delete',version:1},other.body.token);assert.equal(forbidden.status,403);
    const deleted=await call(`/api/rooms/${rid}/characters/${character.body.id}/delete`,{requestId:'delete-once',version:1},owner.body.token);assert.deepEqual(deleted.body,{ok:true});
    const replay=await call(`/api/rooms/${rid}/characters/${character.body.id}/delete`,{requestId:'delete-once',version:1},owner.body.token);assert.deepEqual(replay.body,{ok:true});
    const state=await call(`/api/rooms/${rid}/state`,undefined,gm);assert.equal(state.body.characters.some((c:any)=>c.id===character.body.id),false);assert.equal(state.body.scenes[0].tokens.length,0);assert.equal(state.body.messages.find((m:any)=>m.id===chat.body.id).characterId,null);
    const absent=await call(`/api/rooms/${rid}/characters/${character.body.id}/delete`,{requestId:'delete-again',version:1},owner.body.token);assert.equal(absent.status,404);
  }finally{await server.close();await rm(dataDir,{recursive:true,force:true});}
});
