import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../src/server.ts';
import { io, type Socket } from 'socket.io-client';
import type { RoomSnapshot } from '@coc/shared';

async function started(dataDir: string) {
  const server = createServer({ dataDir, host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.httpServer.listen(0, '127.0.0.1', resolve));
  const address = server.httpServer.address();
  const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  return { ...server, base };
}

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
    clockNow+=4000;const runtime=await call(`/api/rooms/${rid}/state`,undefined,gm);assert.equal(runtime.body.bgm.position,29);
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
