import express, { type Request, type Response, type NextFunction } from 'express';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { Server as SocketServer } from 'socket.io';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { isSea } from 'node:sea';
import { readFile } from 'node:fs/promises';
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { resolve, join, extname, basename } from 'node:path';
import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import type { Attributes, BgmSource, Character, CharacterData, CharacterFile, MapBundle, Message, Participant, RoomBgm, RoomSnapshot, RoomSummary, Scene, ServerInfo, SessionResponse, Token, TunnelSettings } from '@coc/shared';
import { parseCharacterFile, exportCharacterFile, validateCharacterData } from '@coc/character-format';
import { rollPercentile, rollDice } from '@coc/coc-rules';
import { decodeMapBundle, decodeMapImports, encodeMapBundle, MAX_MAP_IMPORT_ARCHIVE, readImageDimensions, validateScene } from '../../../packages/map-format/src/index.ts';
import { createServer as createHttpsServer } from 'node:https';
import type { QuickTunnel } from './quick-tunnel.js';

type Actor = { id: string; role: 'gm' | 'player'; nickname: string; roomId: string | null; tokenHash: string };
type RoutedRequest = Omit<Request, 'params' | 'body'> & { params: Record<string, string>; body: any; actor?: Actor };
type SnapshotPatch = Partial<RoomSnapshot> & Pick<RoomSnapshot, 'id' | 'revision' | 'savedAt' | 'activeSceneId'>;
type DbRow = Record<string, unknown>;
type ServerOptions = { dataDir: string; host?: string; port?: number; publicUrl?: string; tunnel?: QuickTunnel; startTunnel?: boolean };
const ID = () => randomBytes(16).toString('hex');
const secret = (n = 32) => randomBytes(n).toString('base64url');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const now = () => new Date().toISOString();
const json = <T>(s: unknown): T => JSON.parse(String(s)) as T;
const clamp = (s: string, max = 5000) => String(s ?? '').slice(0, max);
const eq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export function createServer(options: ServerOptions) {
  const dataDir = resolve(options.dataDir);
  const assetsDir = join(dataDir, 'assets');
  const host = options.host ?? process.env.COC_HOST ?? '127.0.0.1';
  const port = options.port ?? Number(process.env.COC_PORT ?? 3000);
  const configuredPublicUrl = (options.publicUrl ?? process.env.COC_PUBLIC_URL ?? '').replace(/\/$/, '');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(assetsDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'coc.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY,name TEXT NOT NULL,createdAt TEXT NOT NULL,updatedAt TEXT NOT NULL,inviteHash TEXT NOT NULL,invite TEXT NOT NULL,activeSceneId TEXT,revision INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS participants(id TEXT PRIMARY KEY,roomId TEXT NOT NULL,nickname TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'player',recoveryHash TEXT NOT NULL,kicked INTEGER NOT NULL DEFAULT 0,createdAt TEXT NOT NULL,FOREIGN KEY(roomId) REFERENCES rooms(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS sessions(tokenHash TEXT PRIMARY KEY,participantId TEXT NOT NULL,role TEXT NOT NULL,roomId TEXT,expiresAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS characters(id TEXT PRIMARY KEY,roomId TEXT NOT NULL,ownerId TEXT,isNpc INTEGER NOT NULL,approved INTEGER NOT NULL,version INTEGER NOT NULL,data TEXT NOT NULL,gmNotes TEXT NOT NULL DEFAULT '',updatedAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS scenes(id TEXT PRIMARY KEY,roomId TEXT NOT NULL,version INTEGER NOT NULL,data TEXT NOT NULL,createdAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,roomId TEXT NOT NULL,senderId TEXT NOT NULL,sender TEXT NOT NULL,characterId TEXT,text TEXT NOT NULL,kind TEXT NOT NULL,recipientId TEXT,createdAt TEXT NOT NULL,roll TEXT,label TEXT);
    CREATE TABLE IF NOT EXISTS assets(id TEXT PRIMARY KEY,roomId TEXT NOT NULL,mime TEXT NOT NULL,path TEXT NOT NULL,visibility TEXT NOT NULL,createdAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS bgm_assets(id TEXT PRIMARY KEY,roomId TEXT NOT NULL,mime TEXT NOT NULL,path TEXT NOT NULL,name TEXT NOT NULL,createdAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS room_bgm(roomId TEXT PRIMARY KEY,source TEXT,playing INTEGER NOT NULL DEFAULT 0,loop INTEGER NOT NULL DEFAULT 1,volume REAL NOT NULL DEFAULT 0.5,position REAL NOT NULL DEFAULT 0,startedAt INTEGER,version INTEGER NOT NULL DEFAULT 0,FOREIGN KEY(roomId) REFERENCES rooms(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS idempotency(actorId TEXT NOT NULL,requestId TEXT NOT NULL,route TEXT NOT NULL,response TEXT NOT NULL,createdAt TEXT NOT NULL,PRIMARY KEY(actorId,requestId,route));
    CREATE INDEX IF NOT EXISTS messages_room_date ON messages(roomId,createdAt DESC);`);
  const app = express();
  app.disable('x-powered-by');
  const proxySetting = options.startTunnel ? undefined : process.env.COC_TRUST_PROXY?.trim();
  if (!proxySetting) app.set('trust proxy', false);
  else if (proxySetting === 'loopback') app.set('trust proxy', 'loopback');
  else {
    const proxies=proxySetting.split(',').map(value=>value.trim()).filter(Boolean);
    if (!proxies.length || proxies.some(value=>! /^[0-9a-f:.]+(?:\/\d{1,3})?$/i.test(value))) throw new Error('COC_TRUST_PROXY는 loopback 또는 IP/CIDR 주소 목록이어야 합니다.');
    app.set('trust proxy', proxies);
  }
  app.use(express.json({ limit: '15mb', strict: true }));
  const appRoot = resolve(import.meta.dirname, '../../..');
  const tabletopDist = resolve(appRoot, 'apps/tabletop/dist');
  const builderDist = resolve(appRoot, 'apps/character-builder/dist');
  if (existsSync(tabletopDist)) app.use(express.static(tabletopDist, { index: false, fallthrough: true }));
  if (existsSync(builderDist)) app.use('/builder', express.static(builderDist, { index: 'index.html', fallthrough: true }));
  if (existsSync(tabletopDist)) app.get(/^\/$/, (_req,res)=>res.sendFile(join(tabletopDist,'index.html')));
  if (existsSync(builderDist)) app.get(/^\/builder(?:\/.*)?$/, (_req,res)=>res.sendFile(join(builderDist,'index.html')));
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  });
  const tlsKey = options.startTunnel ? undefined : process.env.COC_TLS_KEY;
  const tlsCert = options.startTunnel ? undefined : process.env.COC_TLS_CERT;
  if (!!tlsKey !== !!tlsCert) throw new Error('COC_TLS_KEY와 COC_TLS_CERT를 함께 설정해야 합니다.');
  const httpServer = tlsKey && tlsCert
    ? createHttpsServer({ key: readFileSync(resolve(tlsKey)), cert: readFileSync(resolve(tlsCert)) }, app)
    : createHttpServer(app);
  const quickTunnel = tlsKey ? undefined : options.tunnel;
  let tunnelEnabled = false;
  const io = new SocketServer(httpServer, { serveClient: !isSea(), maxHttpBufferSize: 1024 * 1024, cors: { origin: false } });
  const socketActors = new Map<string, Actor>();
  const online = new Map<string, number>();
  const rate = new Map<string, { at: number; count: number }>();
  const error = (res: Response, status: number, message: string, code?: string) => res.status(status).json({ error: message, ...(code ? { code } : {}) });
  const fail = (status: number, message: string, code?: string): never => { const e = new Error(message) as Error & { status?: number; code?: string }; e.status = status; e.code = code; throw e; };
  const validateClientInput = <T>(validate: () => T): T => { try { return validate(); } catch (e) { const failure=e as Error & { status?: number }; if(failure.status)throw e; return fail(400,failure.message||'입력값을 확인하세요.','VALIDATION'); } };
  const validatedCharacterData = (input: unknown) => validateClientInput(() => validateCharacterData(input));
  const validatedScene = (input: unknown) => validateClientInput(() => validateScene(input));
  app.use((req, res, next) => {
    if(rate.size>5000)rate.clear();
    const key = `${req.ip}:${req.path}`; const t = Date.now(); const item = rate.get(key);
    if (!item || t - item.at > 60_000) rate.set(key, { at: t, count: 1 });
    else if (++item.count > (req.path.includes('login') || req.path.includes('join') || req.path.includes('setup') ? 20 : 300)) return error(res, 429, '요청이 너무 많습니다.', 'RATE_LIMIT');
    next();
  });
  const auth = (req: Request, _res: Response, next: NextFunction) => {
    try {
      const token = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1];
      if (!token) fail(401, '로그인이 필요합니다.', 'UNAUTHORIZED');
      const row = db.prepare('SELECT s.*,p.nickname,p.kicked FROM sessions s LEFT JOIN participants p ON p.id=s.participantId WHERE s.tokenHash=?').get(hash(token!)) as DbRow | undefined;
      const gmNick = db.prepare("SELECT value FROM settings WHERE key='gmNickname'").get() as DbRow | undefined;
      if (!row || Number(row.expiresAt) < Date.now() || Number(row.kicked ?? 0)) fail(401, '세션이 만료되었거나 회수되었습니다.', 'UNAUTHORIZED');
      const validRow = row!;
      (req as Request & { actor: Actor }).actor = { id: String(validRow.participantId), role: String(validRow.role) as Actor['role'], nickname: String(validRow.nickname ?? gmNick?.value ?? 'GM'), roomId: validRow.roomId ? String(validRow.roomId) : null, tokenHash: hash(token!) };
      next();
    } catch (e) { const x = e as Error & { status?: number; code?: string }; error(_res, x.status ?? 500, x.message ?? '요청 처리 오류', x.code); }
  };
  const route = (fn: (req: RoutedRequest, res: Response) => unknown | Promise<unknown>) => (req: Request, res: Response) => Promise.resolve().then(() => fn(req as RoutedRequest, res)).catch(e => { const x = e as Error & { status?: number; code?: string }; if (!res.headersSent) error(res, x.status ?? 500, x.message || '서버 오류', x.code); });
  const gm = (a?: Actor) => { if (a?.role !== 'gm') fail(403, 'GM 권한이 필요합니다.', 'FORBIDDEN'); };
  const roomAccess = (a: Actor | undefined, roomId: string) => { if (!a) fail(401, '로그인이 필요합니다.'); const actor=a!; if (actor.role === 'gm') { if (!db.prepare('SELECT 1 FROM rooms WHERE id=?').get(roomId)) fail(404, '방을 찾을 수 없습니다.'); } else if (actor.roomId !== roomId || !db.prepare('SELECT 1 FROM participants WHERE id=? AND roomId=? AND kicked=0').get(actor.id, roomId)) fail(403, '이 방에 접근할 수 없습니다.', 'FORBIDDEN'); };
  const currentTokenOwner = (token: Token, roomId: string): string | null => {
    if (!token.characterId) return token.ownerId;
    if (typeof token.characterId !== 'string') return fail(400, '토큰 캐릭터를 확인할 수 없습니다.', 'VALIDATION');
    const character = db.prepare('SELECT ownerId FROM characters WHERE id=? AND roomId=?').get(token.characterId, roomId) as DbRow | undefined;
    if (!character) return fail(400, '토큰 캐릭터를 확인할 수 없습니다.');
    return character.ownerId ? String(character.ownerId) : null;
  };
  const syncCharacterTokens = (roomId: string, characterId: string, ownerId: string | null) => {
    for (const row of db.prepare('SELECT id,version,data FROM scenes WHERE roomId=?').all(roomId) as DbRow[]) {
      const scene = json<Scene>(row.data);
      let changed = false;
      scene.tokens = scene.tokens.map(token => {
        if (token.characterId !== characterId) return token;
        if (token.version >= 1_000_000) return fail(409, '토큰 버전 한도에 도달했습니다.', 'VERSION_EXHAUSTED');
        changed = true;
        return { ...token, ownerId, version: token.version + 1 };
      });
      if (changed) { scene.version = Number(row.version) + 1; db.prepare('UPDATE scenes SET version=?,data=? WHERE id=? AND roomId=?').run(scene.version, JSON.stringify(scene), String(row.id), roomId); }
    }
  };
  const issueSession = (participant: Participant, roomId?: string, recoveryCode?: string): SessionResponse => {
    const token = secret(32), tokenHash = hash(token); db.prepare('INSERT INTO sessions(tokenHash,participantId,role,roomId,expiresAt) VALUES(?,?,?,?,?)').run(tokenHash, participant.id, participant.role, roomId ?? null, Date.now() + 30 * 86400_000);
    return { token, participant: { ...participant, online: online.has(participant.id) }, ...(roomId ? { roomId } : {}), ...(recoveryCode ? { recoveryCode } : {}) };
  };
  const roomSummary = (r: DbRow): RoomSummary => ({ id: String(r.id), name: String(r.name), updatedAt: String(r.updatedAt) });
  const isGm = (a: Actor) => a.role === 'gm';
  const participantRows = (roomId: string): Participant[] => {
    const gmOnline = [...io.sockets.sockets.values()].some(socket => socket.data.subscribedRoom === roomId && socketActors.get(socket.id)?.role === 'gm');
    const out: Participant[] = [{ id: 'gm', nickname: String((db.prepare("SELECT value FROM settings WHERE key='gmNickname'").get() as DbRow | undefined)?.value ?? 'GM'), role: 'gm', online: gmOnline }];
    const rows = db.prepare('SELECT id,nickname,kicked FROM participants WHERE roomId=? ORDER BY createdAt').all(roomId) as DbRow[];
    return out.concat(rows.filter(r => !Number(r.kicked)).map(r => ({ id: String(r.id), nickname: String(r.nickname), role: 'player' as const, online: online.has(String(r.id)) })));
  };
  const snapshot = (roomId: string, actor: Actor): RoomSnapshot => {
    const room = db.prepare('SELECT * FROM rooms WHERE id=?').get(roomId) as DbRow | undefined; if (!room) fail(404, '방을 찾을 수 없습니다.'); const roomRow=room!;
    const gmView = isGm(actor);
    const chars = db.prepare('SELECT * FROM characters WHERE roomId=? ORDER BY updatedAt').all(roomId) as DbRow[];
    const characters = chars.filter(c => gmView || c.ownerId === actor.id || Number(c.approved)).map(c => { const ownerId=c.ownerId ? String(c.ownerId) : null; const data=json<CharacterData>(c.data); if(!gmView&&ownerId!==actor.id){data.age=0;data.occupation='';data.residence='';data.birthplace='';data.attributes={str:0,con:0,siz:0,dex:0,app:0,int:0,pow:0,edu:0};data.skills={};data.background='';data.equipment='';data.notes='';const privateData=data as CharacterData & Record<string,unknown>;delete privateData.backgroundDetails;delete privateData.relationships;delete privateData.maxSkillValue;delete privateData.occupationSkillBudget;delete privateData.personalSkillBudget;} return { id:String(c.id),ownerId,isNpc:!!c.isNpc,approved:!!c.approved,version:Number(c.version),data,...(gmView?{gmNotes:String(c.gmNotes)}:{}) }; }) as Character[];
    const sceneRows = db.prepare('SELECT data FROM scenes WHERE roomId=? ORDER BY createdAt').all(roomId) as DbRow[];
    const owners = new Map(chars.map(character => [String(character.id), character.ownerId ? String(character.ownerId) : null]));
    const allScenes = sceneRows.map(r => { const scene = json<Scene>(r.data); return { ...scene, tokens: scene.tokens.map(token => token.characterId ? { ...token, ownerId: owners.get(token.characterId) ?? null } : token) }; });
    const scenes = gmView ? allScenes : allScenes.filter(s => s.id === roomRow.activeSceneId).map(s => ({ ...s, gmNotes: undefined, objects: s.objects.filter(o => o.layer === 'public'), tokens: s.tokens.filter(t => t.layer === 'public') }));
    const messageRows = (gmView
      ? db.prepare('SELECT * FROM messages WHERE roomId=? ORDER BY createdAt DESC, rowid DESC LIMIT 200').all(roomId)
      : db.prepare("SELECT * FROM messages WHERE roomId=? AND (COALESCE(recipientId, '')='' OR recipientId=? OR senderId=?) ORDER BY createdAt DESC, rowid DESC LIMIT 200").all(roomId, actor.id, actor.id)) as DbRow[];
    const messages = messageRows.reverse().map(m => ({ id: String(m.id), senderId: String(m.senderId), sender: String(m.sender), characterId: m.characterId ? String(m.characterId) : null, text: String(m.text), kind: String(m.kind) as Message['kind'], recipientId: m.recipientId ? String(m.recipientId) : null, createdAt: String(m.createdAt), ...(m.roll ? { roll: json(m.roll) } : {}), ...(m.label ? { label: String(m.label) } : {}) })) as Message[];
    const bgmRow=db.prepare('SELECT * FROM room_bgm WHERE roomId=?').get(roomId) as DbRow|undefined;
    // The playback position and start time form one anchor for all clients.
    const bgm: RoomBgm = bgmRow ? {
      source: bgmRow.source ? json<BgmSource>(bgmRow.source) : null,
      playing: !!bgmRow.playing,
      loop: !!bgmRow.loop,
      volume: Number(bgmRow.volume),
      position: Number(bgmRow.position),
      startedAt: bgmRow.startedAt == null ? null : Number(bgmRow.startedAt),
      version: Number(bgmRow.version)
    } : { source: null, playing: false, loop: true, volume: 0.5, position: 0, startedAt: null, version: 0 };
    return { id: roomId, name: String(roomRow.name), revision: Number(roomRow.revision), activeSceneId: roomRow.activeSceneId ? String(roomRow.activeSceneId) : null, participants: participantRows(roomId), characters, scenes, messages, savedAt: String(roomRow.updatedAt), bgm };
  };
  const snapshotPatch = (previous: RoomSnapshot, current: RoomSnapshot): SnapshotPatch => {
    const patch: SnapshotPatch = { id: current.id, revision: current.revision, savedAt: current.savedAt, activeSceneId: current.activeSceneId };
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    if (!same(previous.participants.map(p => [p.id, p.role, p.nickname, p.online]), current.participants.map(p => [p.id, p.role, p.nickname, p.online]))) patch.participants = current.participants;
    if (!same(previous.characters.map(c => [c.id, c.version, c.ownerId, c.approved]), current.characters.map(c => [c.id, c.version, c.ownerId, c.approved]))) patch.characters = current.characters;
    if (!same(previous.scenes.map(scene => [scene.id, scene.version]), current.scenes.map(scene => [scene.id, scene.version]))) patch.scenes = current.scenes;
    if (!same(previous.messages.map(message => message.id), current.messages.map(message => message.id))) patch.messages = current.messages;
    if (!same(previous.bgm, current.bgm)) patch.bgm = current.bgm;
    return patch;
  };
  const emitRoom = (roomId: string, skipSocketId?: string) => {
    for (const s of io.sockets.sockets.values()) {
      if (s.id === skipSocketId) continue;
      const actor = socketActors.get(s.id); if (!actor) continue;
      const live=db.prepare('SELECT 1 FROM sessions WHERE tokenHash=? AND expiresAt>?').get(actor.tokenHash,Date.now());
      if(!live){s.emit('session:revoked');s.disconnect(true);continue;}
      if ((actor.role !== 'gm' && actor.roomId !== roomId) || s.data.subscribedRoom !== roomId) continue;
      const current=snapshot(roomId,actor);
      if (s.data.incrementalState === true) {
        const previous=s.data.lastSnapshot as RoomSnapshot | undefined;
        s.emit('state:patch', previous ? snapshotPatch(previous,current) : current);
        s.data.lastSnapshot=current;
      } else s.emit('state', current);
    }
  };
  const scopedActor = (a: Actor, roomId: string) => `${roomId}:${a.id}`;
  const getReplay = <T>(a: Actor, roomId: string, requestId: unknown, routeKey: string): T | undefined => {
    const rid = String(requestId ?? ''); if (!rid) return undefined;
    const prior = db.prepare('SELECT response FROM idempotency WHERE actorId=? AND requestId=? AND route=?').get(scopedActor(a,roomId), rid, routeKey) as DbRow | undefined;
    return prior ? json<T>(prior.response) : undefined;
  };
  const persistMutation = <T>(a: Actor, roomId: string, requestId: unknown, routeKey: string, fn: () => T): T => {
    const rid = String(requestId ?? ''); if (!rid || rid.length > 128) fail(400, 'requestId가 필요합니다.', 'VALIDATION');
    const idempotencyActor = scopedActor(a, roomId);
    const prior = db.prepare('SELECT response FROM idempotency WHERE actorId=? AND requestId=? AND route=?').get(idempotencyActor, rid, routeKey) as DbRow | undefined;
    if (prior) return json<T>(prior.response);
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.prepare('INSERT INTO idempotency(actorId,requestId,route,response,createdAt) VALUES(?,?,?,?,?)').run(idempotencyActor, rid, routeKey, JSON.stringify(result), now()); db.prepare('UPDATE rooms SET revision=revision+1,updatedAt=? WHERE id=?').run(now(), roomId); db.exec('COMMIT'); return result; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  const assetMime = (buf: Buffer): string | null => buf.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? 'image/png' : buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff ? 'image/jpeg' : buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP' ? 'image/webp' : null;
  const backgroundDimensions = (roomId:string,assetId:unknown):{width:number;height:number}|null=>{
    if(typeof assetId!=='string')return null;
    const row=db.prepare('SELECT mime,path FROM assets WHERE id=? AND roomId=?').get(assetId,roomId) as DbRow|undefined;
    if(!row)return null;
    try{return readImageDimensions(readFileSync(join(assetsDir,basename(String(row.path)))),String(row.mime));}catch{return null;}
  };
  db.exec('BEGIN IMMEDIATE');
  try{
    const changedRooms=new Set<string>();
    for(const row of db.prepare('SELECT id,roomId,version,data FROM scenes ORDER BY createdAt,rowid').all() as DbRow[]){
      let scene:Scene;try{scene=json<Scene>(row.data);}catch{continue;}
      const dimensions=backgroundDimensions(String(row.roomId),scene.backgroundAssetId);
      if(!dimensions||scene.width===dimensions.width&&scene.height===dimensions.height)continue;
      const version=Number(row.version)+1;scene.width=dimensions.width;scene.height=dimensions.height;scene.version=version;
      db.prepare('UPDATE scenes SET version=?,data=? WHERE id=?').run(version,JSON.stringify(scene),String(row.id));changedRooms.add(String(row.roomId));
    }
    for(const roomId of changedRooms)db.prepare('UPDATE rooms SET revision=revision+1,updatedAt=? WHERE id=?').run(now(),roomId);
    db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
  const audioMime = (buf: Buffer): string | null => {
    if(buf.length>=12&&buf.toString('ascii',0,4)==='RIFF'&&buf.toString('ascii',8,12)==='WAVE')return 'audio/wav';
    if(buf.length>=4&&buf.toString('ascii',0,4)==='fLaC')return 'audio/flac';
    if(buf.length>=4&&buf.toString('ascii',0,4)==='OggS')return 'audio/ogg';
    if(buf.length>=12&&buf.toString('ascii',4,8)==='ftyp'&&/(?:M4A |M4B |mp4 |isom|iso2|mp41|mp42)/.test(buf.toString('ascii',8,Math.min(buf.length,40))))return 'audio/mp4';
    if(buf.length>=3&&buf.toString('ascii',0,3)==='ID3')return 'audio/mpeg';
    for(let i=0;i<Math.min(buf.length-1,4096);i++)if(buf[i]===0xff&&(buf[i+1]&0xe0)===0xe0)return 'audio/mpeg';
    return null;
  };
  const safeAudioName=(value:string,mime:string)=>{let name=value;try{name=decodeURIComponent(value);}catch{fail(400,'파일 이름이 올바르지 않습니다.','VALIDATION');}name=name.split(/[\\/]/).pop()!.replace(/[\x00-\x1f\x7f]/g,'').replace(/[<>:"|?*]/g,'_').replace(/^\.+/,'').trim().slice(0,120);if(!name||name==='.'||name==='..')name='bgm';const extension={ 'audio/wav':'.wav','audio/flac':'.flac','audio/ogg':'.ogg','audio/mp4':'.m4a','audio/mpeg':'.mp3' }[mime]!;const stem=(name.replace(/\.[^.]*$/,'').slice(0,110)||'bgm');return `${stem}${extension}`;};
  const decodeData = (s: string) => { const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(s); if (!m) fail(400, 'PNG, JPEG, WebP 이미지만 사용할 수 있습니다.', 'VALIDATION'); const match=m!; const b = Buffer.from(match[2], 'base64'); if (b.length > 10 * 1024 * 1024 || assetMime(b) !== match[1]) fail(400, '이미지 데이터가 올바르지 않습니다.', 'VALIDATION'); return { b, mime: match[1] }; };

  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  const isInitialized = () => !!db.prepare("SELECT 1 FROM settings WHERE key='gmPassword'").get();
  function syncTunnel() {
    if (!quickTunnel) return;
    if (!proxySetting) app.set('trust proxy', tunnelEnabled ? 'loopback' : false);
    if (!tunnelEnabled) {
      if (quickTunnel.status().state !== 'off') quickTunnel.stop();
      return;
    }
    const address = httpServer.address();
    if (!address || typeof address === 'string' || !isInitialized()) return;
    const localHost = address.address === '0.0.0.0' ? '127.0.0.1' : address.address === '::' ? '::1' : address.address;
    const origin = `http://${localHost.includes(':') ? `[${localHost}]` : localHost}:${address.port}`;
    void quickTunnel.start(origin);
  }
  httpServer.on('listening', () => {
    if (!quickTunnel) return;
    if (options.startTunnel) {
      db.prepare("INSERT INTO settings(key,value) VALUES('quickTunnelEnabled','1') ON CONFLICT(key) DO NOTHING").run();
    }
    tunnelEnabled = !!db.prepare("SELECT 1 FROM settings WHERE key='quickTunnelEnabled' AND value='1'").get();
    syncTunnel();
  });

  function tunnelSettings(): TunnelSettings | undefined {
    if (!quickTunnel) return;
    const status = quickTunnel.status();
    if (!tunnelEnabled) return { enabled: false, state: 'off' };
    if (status.state === 'off') return { enabled: true, state: 'waiting' };
    return { ...status, enabled: true };
  }
  function serverInfo(admin: boolean): ServerInfo {
    const address = httpServer.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    const tunnel = tunnelSettings();
    const publicUrl = tunnel?.enabled ? (tunnel.state === 'ready' ? tunnel.url : '') : configuredPublicUrl;
    return {
      initialized: isInitialized(), host, port: actualPort, publicUrl, version: '0.4.2',
      ...(admin ? { dataDir, ...(tunnel ? { tunnel } : {}) } : {})
    };
  }
  app.get('/api/info', (req, res) => {
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    const session = bearer ? db.prepare('SELECT role FROM sessions WHERE tokenHash=? AND expiresAt>?').get(hash(bearer), Date.now()) : undefined;
    res.json(serverInfo(session?.role === 'gm'));
  });
  app.post('/api/setup', route((req, res) => { if (isInitialized()) return error(res, 409, '이미 초기 설정이 완료되었습니다.', 'CONFLICT'); const body = req.body ?? {}; if (typeof body.password !== 'string' || body.password.length < 12 || body.password.length > 200) return error(res, 400, '비밀번호는 12자 이상이어야 합니다.', 'VALIDATION'); const nickname = clamp(body.nickname || 'GM', 80); const salt = secret(16); db.exec('BEGIN IMMEDIATE'); try { db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('gmSalt', salt); db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('gmPassword', scryptSync(body.password, salt, 64).toString('hex')); db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('gmNickname', nickname); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } res.status(201).json(issueSession({ id: 'gm', nickname, role: 'gm', online: true })); syncTunnel(); }));
  app.patch('/api/tunnel', auth, route((req, res) => {
    gm(req.actor);
    if (!quickTunnel) return error(res, 409, '이 실행 모드에서는 Cloudflare 터널을 설정할 수 없습니다.', 'TUNNEL_UNAVAILABLE');
    const enabled = req.body?.enabled;
    if (typeof enabled !== 'boolean') return error(res, 400, '터널 사용 여부를 선택하세요.', 'VALIDATION');
    db.prepare("INSERT INTO settings(key,value) VALUES('quickTunnelEnabled',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(enabled ? '1' : '0');
    tunnelEnabled = enabled;
    syncTunnel();
    res.json(serverInfo(true));
  }));
  app.post('/api/login', route((req, res) => { const salt = db.prepare("SELECT value FROM settings WHERE key='gmSalt'").get() as DbRow | undefined, stored = db.prepare("SELECT value FROM settings WHERE key='gmPassword'").get() as DbRow | undefined; if (!salt || !stored || typeof req.body?.password !== 'string') return error(res, 400, '서버 초기 설정이 필요합니다.', 'UNINITIALIZED'); if(req.body.password.length>200)return error(res,400,'비밀번호 길이가 올바르지 않습니다.','VALIDATION'); const check = scryptSync(req.body.password, String(salt.value), 64).toString('hex'); if (!eq(check, String(stored.value))) return error(res, 401, '비밀번호가 올바르지 않습니다.', 'UNAUTHORIZED'); const nickname = String((db.prepare("SELECT value FROM settings WHERE key='gmNickname'").get() as DbRow).value); res.json(issueSession({ id: 'gm', nickname, role: 'gm', online: true })); }));
  app.post('/api/logout', auth, route((req, res) => { const actor=req.actor!; db.prepare('DELETE FROM sessions WHERE tokenHash=?').run(actor.tokenHash); io.sockets.sockets.forEach(s => { if (socketActors.get(s.id)?.tokenHash === actor.tokenHash) { s.emit('session:revoked'); s.disconnect(true); } }); res.json({ ok: true }); }));
  app.post('/api/profile', auth, route((req,res)=>{
    const a=req.actor!,requestId=String(req.body?.requestId??'');
    if(!requestId||requestId.length>128)return error(res,400,'requestId가 필요합니다.','VALIDATION');
    const actorKey=scopedActor(a,'global'),routeKey='profile:update';
    const replay=db.prepare('SELECT response FROM idempotency WHERE actorId=? AND requestId=? AND route=?').get(actorKey,requestId,routeKey) as DbRow|undefined;
    if(replay)return res.json(json(replay.response));
    if(typeof req.body?.nickname!=='string')return error(res,400,'닉네임은 1자 이상 80자 이하여야 합니다.','VALIDATION');
    const nickname=req.body.nickname.trim();
    if(!nickname||nickname.length>80)return error(res,400,'닉네임은 1자 이상 80자 이하여야 합니다.','VALIDATION');
    let result:{participant:Participant},roomIds:string[]=[];
    db.exec('BEGIN IMMEDIATE');
    try{
      const concurrent=db.prepare('SELECT response FROM idempotency WHERE actorId=? AND requestId=? AND route=?').get(actorKey,requestId,routeKey) as DbRow|undefined;
      if(concurrent){db.exec('COMMIT');return res.json(json(concurrent.response));}
      if(a.role==='gm'){
        db.prepare("INSERT INTO settings(key,value) VALUES('gmNickname',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(nickname);
        roomIds=(db.prepare('SELECT id FROM rooms ORDER BY createdAt').all() as DbRow[]).map(room=>String(room.id));
      }else{
        const roomId=a.roomId;
        if(!roomId||!db.prepare('UPDATE participants SET nickname=? WHERE id=? AND roomId=? AND kicked=0').run(nickname,a.id,roomId).changes)fail(403,'참가자 프로필을 변경할 수 없습니다.','FORBIDDEN');
        roomIds=[String(roomId)];
      }
      for(const roomId of roomIds)db.prepare('UPDATE rooms SET revision=revision+1,updatedAt=? WHERE id=?').run(now(),roomId);
      result={participant:{id:a.id,nickname,role:a.role,online:online.has(a.id)}};
      db.prepare('INSERT INTO idempotency(actorId,requestId,route,response,createdAt) VALUES(?,?,?,?,?)').run(actorKey,requestId,routeKey,JSON.stringify(result),now());
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e;}
    for(const socketActor of socketActors.values())if(socketActor.id===a.id&&socketActor.role===a.role)socketActor.nickname=nickname;
    for(const roomId of roomIds)emitRoom(roomId);
    res.json(result);
  }));
  app.get('/api/rooms', auth, route((req, res) => { gm(req.actor); res.json((db.prepare('SELECT * FROM rooms ORDER BY updatedAt DESC').all() as DbRow[]).map(roomSummary)); }));
  app.post('/api/rooms', auth, route((req, res) => {
    const actor = req.actor!;
    gm(actor);
    const name = clamp(req.body?.name, 100).trim();
    const requestId = String(req.body?.requestId ?? '');
    if (!name) return error(res, 400, '방 이름을 입력하세요.', 'VALIDATION');
    if (!requestId || requestId.length > 128) return error(res, 400, 'requestId가 필요합니다.', 'VALIDATION');
    const routeKey = 'rooms:create';
    let room: RoomSummary;
    db.exec('BEGIN IMMEDIATE');
    try {
      const replay = getReplay<RoomSummary>(actor, 'global', requestId, routeKey);
      if (replay) {
        room = replay;
      } else {
        const invite = secret(18);
        room = { id: ID(), name, updatedAt: now() };
        db.prepare('INSERT INTO rooms(id,name,createdAt,updatedAt,inviteHash,invite) VALUES(?,?,?,?,?,?)')
          .run(room.id, name, room.updatedAt, room.updatedAt, hash(invite), invite);
        db.prepare('INSERT INTO idempotency(actorId,requestId,route,response,createdAt) VALUES(?,?,?,?,?)')
          .run(scopedActor(actor, 'global'), requestId, routeKey, JSON.stringify(room), room.updatedAt);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    res.status(201).json(room);
  }));
  app.post('/api/join', route((req, res) => { let { invite, code, nickname, recoveryCode } = req.body ?? {}; if(typeof invite!=='string'&&typeof code==='string')invite=code;if(typeof invite==='string'){const input=invite.trim();try{const url=new URL(input);invite=url.searchParams.get('invite')??url.searchParams.get('code')??input;}catch{invite=input;}}if (typeof invite !== 'string' || !invite || typeof nickname !== 'string' || !nickname.trim()) return error(res, 400, '초대 코드와 닉네임을 입력하세요.', 'VALIDATION'); const room = db.prepare('SELECT * FROM rooms WHERE inviteHash=?').get(hash(invite)) as DbRow | undefined; if (!room) return error(res, 401, '초대 링크가 만료되었거나 올바르지 않습니다.', 'INVITE_INVALID'); const roomRow=room!; const rid=String(roomRow.id); let p: Participant, recovery: string | undefined; if (recoveryCode) { const candidates = db.prepare('SELECT * FROM participants WHERE roomId=? AND kicked=0').all(rid) as DbRow[]; const found = candidates.find(r => eq(String(r.recoveryHash), hash(recoveryCode))); if (!found) return error(res, 401, '복구 코드가 올바르지 않습니다.', 'RECOVERY_INVALID'); p = { id: String(found.id), nickname: String(found.nickname), role: 'player', online: true }; } else { recovery = secret(12); const id = ID(); db.prepare('INSERT INTO participants(id,roomId,nickname,recoveryHash,createdAt) VALUES(?,?,?,?,?)').run(id, rid, clamp(nickname.trim(), 80), hash(recovery), now()); p = { id, nickname: clamp(nickname.trim(), 80), role: 'player', online: true }; } res.status(201).json(issueSession(p, rid, recovery)); emitRoom(rid); }));
  app.post('/api/rooms/:roomId/invite', auth, route((req, res) => {
    gm(req.actor);
    const roomId = req.params.roomId;
    roomAccess(req.actor, roomId);
    const tunnel = tunnelSettings();
    if (tunnel?.enabled && tunnel.state !== 'ready') {
      return error(res, 503, tunnel.state === 'offline'
        ? '공개 터널이 연결되지 않았습니다. 서버 실행 창을 확인하세요.'
        : '공개 터널 연결을 확인하고 있습니다. 잠시 뒤 초대 링크를 복사하세요.', 'TUNNEL_NOT_READY');
    }
    const base = tunnel?.state === 'ready' ? tunnel.url : configuredPublicUrl || `${req.protocol}://${req.get('host')}`;
    const row = db.prepare('SELECT invite FROM rooms WHERE id=?').get(roomId)!;
    let invite = String(row.invite);
    if (req.body?.rotate) {
      invite = secret(18);
      db.prepare('UPDATE rooms SET invite=?,inviteHash=?,updatedAt=?,revision=revision+1 WHERE id=?')
        .run(invite, hash(invite), now(), roomId);
      emitRoom(roomId);
    }
    res.json({ invite, url: `${base}/?invite=${encodeURIComponent(invite)}` });
  }));
  app.post('/api/rooms/:roomId/kick', auth, route((req, res) => { gm(req.actor); const rid=req.params.roomId; roomAccess(req.actor,rid); const target=String(req.body?.participantId ?? ''); const result=persistMutation(req.actor!,rid,req.body?.requestId,`kick:${target}`,()=>{ if (!db.prepare('UPDATE participants SET kicked=1 WHERE id=? AND roomId=?').run(target,rid).changes) fail(404,'참가자를 찾을 수 없습니다.'); db.prepare('DELETE FROM sessions WHERE participantId=?').run(target); return {ok:true}; }); for (const s of io.sockets.sockets.values()) if (socketActors.get(s.id)?.id===target) { s.emit('session:revoked'); s.disconnect(true); } emitRoom(rid); res.json(result); }));
  app.get('/api/rooms/:roomId/state', auth, route((req,res)=>{roomAccess(req.actor,req.params.roomId);res.json(snapshot(req.params.roomId,req.actor!));}));
  app.post('/api/rooms/:roomId/characters', auth, route((req,res)=>{const a=req.actor!,rid=req.params.roomId;roomAccess(a,rid);let f:CharacterFile;try{f=parseCharacterFile(req.body?.file);}catch(e){return error(res,400,(e as Error).message,'VALIDATION');} const result=persistMutation(a,rid,req.body?.requestId,'characters:create',()=>{let ownerId=a.role==='gm'?(req.body?.ownerId??null):a.id;if(ownerId&&!db.prepare('SELECT 1 FROM participants WHERE id=? AND roomId=? AND kicked=0').get(ownerId,rid))fail(400,'참가자를 찾을 수 없습니다.');if(a.role!=='gm'&&req.body?.isNpc)fail(403,'플레이어는 NPC를 만들 수 없습니다.');const id=ID(), approved=a.role==='gm';const data=validatedCharacterData(f.character);db.prepare('INSERT INTO characters(id,roomId,ownerId,isNpc,approved,version,data,updatedAt) VALUES(?,?,?,?,?,1,?,?)').run(id,rid,ownerId,!!req.body?.isNpc?1:0,approved?1:0,JSON.stringify(data),now());return {id,ownerId,isNpc:!!req.body?.isNpc,approved,version:1,data,...(a.role==='gm'?{gmNotes:''}:{})} as Character;});res.json(result);emitRoom(rid);}));
  app.patch('/api/rooms/:roomId/characters/:id',auth,route((req,res)=>{const a=req.actor!,rid=req.params.roomId;roomAccess(a,rid);const routeKey=`character:update:${req.params.id}`;const current=db.prepare('SELECT * FROM characters WHERE id=? AND roomId=?').get(req.params.id,rid) as DbRow|undefined;if(!current)return error(res,404,'캐릭터를 찾을 수 없습니다.');if(a.role!=='gm'&&current.ownerId!==a.id)return error(res,403,'이 캐릭터를 수정할 수 없습니다.','FORBIDDEN');const replay=getReplay<Character>(a,rid,req.body?.requestId,routeKey);if(replay)return res.json(replay);if(Number(req.body?.version)!==Number(current.version))return error(res,409,'다른 변경이 먼저 저장되었습니다. 최신 상태를 불러오세요.','VERSION_CONFLICT');const result=persistMutation(a,rid,req.body?.requestId,routeKey,()=>{let ownerId=current.ownerId?String(current.ownerId):null;if('ownerId'in req.body){gm(a);ownerId=req.body.ownerId??null;if(ownerId&&!db.prepare('SELECT 1 FROM participants WHERE id=? AND roomId=? AND kicked=0').get(ownerId,rid))fail(400,'참가자를 찾을 수 없습니다.');}const data=req.body?.data?validatedCharacterData(req.body.data):json<CharacterData>(current.data);const approved=a.role==='gm'&&'approved'in req.body?!!req.body.approved:!!current.approved;const notes=a.role==='gm'&&'gmNotes'in req.body?clamp(req.body.gmNotes,5000):String(current.gmNotes);const version=Number(current.version)+1;if(ownerId!==(current.ownerId?String(current.ownerId):null))syncCharacterTokens(rid,req.params.id,ownerId);db.prepare('UPDATE characters SET ownerId=?,approved=?,version=?,data=?,gmNotes=?,updatedAt=? WHERE id=?').run(ownerId,approved?1:0,version,JSON.stringify(data),notes,now(),req.params.id);return {id:String(current.id),ownerId,isNpc:!!current.isNpc,approved,version,data,...(a.role==='gm'?{gmNotes:notes}:{})} as Character;});res.json(result);emitRoom(rid);}));
  app.post('/api/rooms/:roomId/characters/:id/delete',auth,route((req,res)=>{const a=req.actor!,rid=req.params.roomId;roomAccess(a,rid);const routeKey=`character:delete:${req.params.id}`;const replay=getReplay<{ok:boolean}>(a,rid,req.body?.requestId,routeKey);if(replay)return res.json(replay);const current=db.prepare('SELECT id,ownerId,version FROM characters WHERE id=? AND roomId=?').get(req.params.id,rid) as DbRow|undefined;if(!current)return error(res,404,'캐릭터를 찾을 수 없습니다.');if(a.role!=='gm'&&current.ownerId!==a.id)return error(res,403,'이 캐릭터를 삭제할 수 없습니다.','FORBIDDEN');if(req.body?.version!==undefined&&Number(req.body.version)!==Number(current.version))return error(res,409,'캐릭터가 다른 곳에서 변경되었습니다. 최신 상태를 불러오세요.','VERSION_CONFLICT');const result=persistMutation(a,rid,req.body?.requestId,routeKey,()=>{for(const row of db.prepare('SELECT id,version,data FROM scenes WHERE roomId=?').all(rid) as DbRow[]){const scene=json<Scene>(row.data),tokens=scene.tokens.filter(token=>token.characterId!==req.params.id);if(tokens.length!==scene.tokens.length){scene.tokens=tokens;scene.version=Number(row.version)+1;db.prepare('UPDATE scenes SET version=?,data=? WHERE id=? AND roomId=?').run(scene.version,JSON.stringify(scene),String(row.id),rid);}}db.prepare('UPDATE messages SET characterId=NULL WHERE roomId=? AND characterId=?').run(rid,req.params.id);db.prepare('DELETE FROM characters WHERE id=? AND roomId=?').run(req.params.id,rid);return{ok:true};});res.json(result);emitRoom(rid);}));
  app.post('/api/rooms/:roomId/bgm/assets',auth,express.raw({type:(req)=>/^audio\//i.test(req.headers['content-type']??'')||/^application\/octet-stream/i.test(req.headers['content-type']??''),limit:'25mb'}),route((req,res)=>{const a=req.actor!,rid=req.params.roomId;gm(a);roomAccess(a,rid);const contentType=String(req.headers['content-type']??'').split(';')[0].trim().toLowerCase();if(!contentType.startsWith('audio/')&&contentType!=='application/octet-stream')return error(res,415,'오디오 파일만 업로드할 수 있습니다.','UNSUPPORTED_MEDIA_TYPE');const bytes=Buffer.isBuffer(req.body)?req.body:Buffer.alloc(0);if(!bytes.length||bytes.length>25*1024*1024)return error(res,400,'오디오 파일 크기는 25MB 이하여야 합니다.','VALIDATION');const mime=audioMime(bytes);if(!mime)return error(res,400,'WAV, MP3, OGG, FLAC, M4A 오디오 파일만 사용할 수 있습니다.','VALIDATION');if(contentType.startsWith('audio/')&&contentType!=='audio/*'&&contentType!==mime&&!(mime==='audio/mp4'&&contentType==='audio/x-m4a'))return error(res,400,'파일 형식과 오디오 데이터가 일치하지 않습니다.','VALIDATION');const name=safeAudioName(String(req.headers['x-file-name']??'bgm'),mime);const requestId=String(req.headers['x-request-id']??'');const result=persistMutation(a,rid,requestId,'bgm:asset:create',()=>{const id=ID(),path=`bgm-${id}${extname(name)}`;writeFileSync(join(assetsDir,path),bytes,{flag:'wx'});db.prepare('INSERT INTO bgm_assets(id,roomId,mime,path,name,createdAt) VALUES(?,?,?,?,?,?)').run(id,rid,mime,path,name,now());return{id,name,mime,url:`/api/rooms/${rid}/bgm/assets/${id}`};});res.status(201).json(result);emitRoom(rid);}));
  app.get('/api/rooms/:roomId/bgm/assets/:id',auth,route(async(req,res)=>{const a=req.actor!,rid=req.params.roomId;roomAccess(a,rid);const row=db.prepare('SELECT * FROM bgm_assets WHERE id=? AND roomId=?').get(req.params.id,rid) as DbRow|undefined;if(!row)return error(res,404,'오디오 파일을 찾을 수 없습니다.');let bytes:Buffer;try{bytes=await readFile(join(assetsDir,basename(String(row.path))));}catch{return error(res,404,'오디오 파일을 찾을 수 없습니다.');}const range=req.headers.range,name=String(row.name),fallback=name.replace(/[^\x20-\x7e]|["\\\r\n]/g,'_'),encoded=encodeURIComponent(name).replace(/['()*]/g,char=>`%${char.charCodeAt(0).toString(16).toUpperCase()}`);res.setHeader('Accept-Ranges','bytes');res.setHeader('Content-Type',String(row.mime));res.setHeader('Content-Disposition',`inline; filename="${fallback}"; filename*=UTF-8''${encoded}`);if(range){const match=/^bytes=(\d*)-(\d*)$/.exec(range);if(!match)return res.status(416).setHeader('Content-Range',`bytes */${bytes.length}`).end();let start=match[1]?Number(match[1]):Math.max(0,bytes.length-Number(match[2])),end=match[2]&&match[1]?Number(match[2]):bytes.length-1;if(start>=bytes.length||end<start)return res.status(416).setHeader('Content-Range',`bytes */${bytes.length}`).end();end=Math.min(end,bytes.length-1);res.status(206).setHeader('Content-Range',`bytes ${start}-${end}/${bytes.length}`).setHeader('Content-Length',String(end-start+1)).send(bytes.subarray(start,end+1));return;}res.setHeader('Content-Length',String(bytes.length));res.send(bytes);}));
  app.patch('/api/rooms/:roomId/bgm',auth,route((req,res)=>{const a=req.actor!,rid=req.params.roomId;roomAccess(a,rid);gm(a);const body=req.body??{},routeKey='bgm:update';const replay=getReplay<RoomBgm>(a,rid,body.requestId,routeKey);if(replay)return res.json(replay);const current=db.prepare('SELECT * FROM room_bgm WHERE roomId=?').get(rid) as DbRow|undefined;const version=Number(body.version);if(!Number.isInteger(version)||version!==(current?Number(current.version):0))return error(res,409,'배경 음악이 다른 곳에서 변경되었습니다. 최신 상태를 불러오세요.','VERSION_CONFLICT');for(const key of ['playing','loop'] as const)if(key in body&&typeof body[key]!=='boolean')return error(res,400,'배경 음악 설정값을 확인하세요.','VALIDATION');if('volume'in body&&(!Number.isFinite(body.volume)||body.volume<0||body.volume>1))return error(res,400,'음량은 0에서 1 사이여야 합니다.','VALIDATION');if('position'in body&&(!Number.isFinite(body.position)||body.position<0||body.position>86400))return error(res,400,'재생 위치는 0에서 86400초 사이여야 합니다.','VALIDATION');let source:BgmSource|null|undefined;if('source'in body){if(body.source===null)source=null;else if(body.source?.type==='upload'&&typeof body.source.assetId==='string'&&db.prepare('SELECT 1 FROM bgm_assets WHERE id=? AND roomId=?').get(body.source.assetId,rid))source={type:'upload',assetId:body.source.assetId,name:clamp(body.source.name||'오디오',120)};else if(body.source?.type==='youtube'&&typeof body.source.videoId==='string'&&/^[A-Za-z0-9_-]{11}$/.test(body.source.videoId))source={type:'youtube',videoId:body.source.videoId,name:clamp(body.source.name||'YouTube',120)};else return error(res,400,'배경 음악 출처가 올바르지 않습니다.','VALIDATION');}const result=persistMutation(a,rid,body.requestId,routeKey,()=>{const row=current??{source:null,playing:0,loop:1,volume:0.5,position:0,startedAt:null,version:0};const oldSource=row.source?json<BgmSource>(row.source):null,oldPlaying=!!row.playing;const changedSource=source!==undefined&&JSON.stringify(source)!==JSON.stringify(oldSource);const elapsedPosition=Math.min(86400,Number(row.position)+(oldPlaying&&row.startedAt!=null?Math.max(0,Date.now()-Number(row.startedAt))/1000:0));let position=changedSource?0:elapsedPosition;let playing='playing'in body?body.playing:oldPlaying;let startedAt:number|null=null;if('position'in body&&!changedSource)position=body.position;const finalSource=source===undefined?oldSource:source;if(finalSource===null){playing=false;position=0;startedAt=null;}else if(playing)startedAt=Date.now();const loop='loop'in body?body.loop:!!row.loop,volume='volume'in body?body.volume:Number(row.volume),nextVersion=Number(row.version)+1;db.prepare('INSERT INTO room_bgm(roomId,source,playing,loop,volume,position,startedAt,version) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(roomId) DO UPDATE SET source=excluded.source,playing=excluded.playing,loop=excluded.loop,volume=excluded.volume,position=excluded.position,startedAt=excluded.startedAt,version=excluded.version').run(rid,finalSource?JSON.stringify(finalSource):null,playing?1:0,loop?1:0,volume,position,startedAt,nextVersion);return{source:finalSource,playing,loop,volume,position,startedAt,version:nextVersion};});res.json(result);emitRoom(rid);}));
  app.get('/api/rooms/:roomId/characters/:id/export',auth,route((req,res)=>{const a=req.actor!,rid=req.params.roomId;roomAccess(a,rid);const c=db.prepare('SELECT * FROM characters WHERE id=? AND roomId=?').get(req.params.id,rid) as DbRow|undefined;if(!c)return error(res,404,'캐릭터를 찾을 수 없습니다.');if(a.role!=='gm'&&c.ownerId!==a.id)return error(res,403,'이 캐릭터를 내보낼 수 없습니다.');res.json(exportCharacterFile(json<CharacterData>(c.data)));}));
  app.post('/api/rooms/:roomId/messages', auth, route((req, res) => {
    const actor = req.actor!, roomId = req.params.roomId;
    roomAccess(actor, roomId);
    const text = clamp(req.body?.text, 2000).trim();
    if (!text) return error(res, 400, '메시지를 입력하세요.');
    const recipient = req.body?.recipientId ?? null;
    if (recipient) {
      if (actor.role === 'gm') {
        if (recipient === 'gm' || !db.prepare('SELECT 1 FROM participants WHERE id=? AND roomId=? AND kicked=0').get(recipient, roomId)) return error(res, 400, '귓속말 대상을 확인할 수 없습니다.');
      } else if (recipient !== 'gm') return error(res, 403, '플레이어는 GM에게만 귓속말할 수 있습니다.');
    }
    const characterId = req.body?.characterId ?? null;
    let sender = actor.nickname;
    if (characterId) {
      const character = db.prepare('SELECT * FROM characters WHERE id=? AND roomId=?').get(characterId, roomId) as DbRow | undefined;
      if (!character || (actor.role !== 'gm' && (character.ownerId !== actor.id || !Number(character.approved)))) return error(res, 403, '캐릭터 발언 권한이 없습니다.');
      sender = json<CharacterData>(character.data).name || actor.nickname;
    }
    const result = persistMutation(actor, roomId, req.body?.requestId, 'messages:create', () => {
      const message = { id: ID(), senderId: actor.id, sender, characterId, text, kind: 'chat' as const, recipientId: recipient ? String(recipient) : null, createdAt: now() };
      db.prepare('INSERT INTO messages(id,roomId,senderId,sender,characterId,text,kind,recipientId,createdAt) VALUES(?,?,?,?,?,?,?,?,?)').run(message.id, roomId, message.senderId, message.sender, message.characterId, message.text, message.kind, message.recipientId, message.createdAt);
      return message;
    });
    res.status(201).json(result);
    emitRoom(roomId);
  }));
  app.post('/api/rooms/:roomId/rolls',auth,route((req,res)=>{
    const a=req.actor!,rid=req.params.roomId;roomAccess(a,rid);const b=req.body??{};
    if(b.recipientId&&a.role==='player'&&b.recipientId!=='gm')return error(res,403,'플레이어는 GM에게만 비공개 판정을 보낼 수 있습니다.');
    const characterId=b.characterId??null,checkCharacter=characterId?db.prepare('SELECT * FROM characters WHERE id=? AND roomId=?').get(characterId,rid) as DbRow|undefined:undefined;
    if(characterId&&(!checkCharacter||(a.role!=='gm'&&(checkCharacter.ownerId!==a.id||!Number(checkCharacter.approved)))))return error(res,403,'판정 캐릭터 권한이 없습니다.');
    let roll:unknown,label='',passedDifficulty='';
    if(b.expression){try{roll=rollDice(String(b.expression));}catch(e){return error(res,400,(e as Error).message,'VALIDATION');}label=`${String(b.expression)} 주사위`;}
    else {
      const c=checkCharacter,d=c?json<CharacterData>(c.data):undefined;let field:unknown;
      if(b.skill)field=d?.skills?.[String(b.skill)];else if(b.attribute)field=d?.attributes?.[String(b.attribute) as keyof Attributes];else if(b.pool==='san'||b.pool==='luck'){const poolKey=b.pool as 'san'|'luck';field=d?.[poolKey].current;}
      if(characterId&&typeof field!=='number')return error(res,400,'캐릭터 판정 항목을 확인할 수 없습니다.','VALIDATION');
      const target=typeof field==='number'?field:Number(b.target);
      if(!Number.isFinite(target)||target<0||target>999)return error(res,400,'판정 목표값은 0 이상 999 이하여야 합니다.','VALIDATION');
      try{roll=rollPercentile(target,b.difficulty,b.modifier);}catch(e){return error(res,400,(e as Error).message,'VALIDATION');}
      passedDifficulty=b.difficulty==='hard'?'어려운 판정':b.difficulty==='extreme'?'극단적 판정':'보통 판정';
      label=passedDifficulty;
    }
    const recipient=b.recipientId?String(b.recipientId):null;
    if(recipient&&a.role==='gm'&&!db.prepare('SELECT 1 FROM participants WHERE id=? AND roomId=? AND kicked=0').get(recipient,rid))return error(res,400,'귓속말 대상을 확인할 수 없습니다.');
    const outcomeKor:Record<string,string>={critical:'대성공',extreme:'극단적 성공',hard:'어려운 성공',regular:'성공',failure:'실패',fumble:'대실패'};
    const outcome='outcome'in (roll as object)?String((roll as {outcome:string}).outcome):'';
    if(outcome)roll={...(roll as Record<string,unknown>),passedDifficulty,outcomeLabel:outcomeKor[outcome]??'판정'};
    const characterName=checkCharacter?json<CharacterData>(checkCharacter.data).name:'';
    const sender=characterName||a.nickname;
    const text=outcome?`${passedDifficulty}: ${outcomeKor[outcome]??'판정'}`:`주사위 굴림: ${label}`;
    const result=persistMutation(a,rid,b.requestId,'rolls:create',()=>{const msg={id:ID(),senderId:a.id,sender,characterId,text,kind:'roll' as const,recipientId:recipient,createdAt:now(),roll,label};db.prepare('INSERT INTO messages(id,roomId,senderId,sender,characterId,text,kind,recipientId,createdAt,roll,label) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(msg.id,rid,msg.senderId,msg.sender,msg.characterId,msg.text,msg.kind,msg.recipientId,msg.createdAt,JSON.stringify(roll),label);return msg;});
    res.status(201).json(result);emitRoom(rid);
  }));
  app.post('/api/rooms/:roomId/scenes',auth,route((req,res)=>{
    const a=req.actor!,rid=req.params.roomId;gm(a);roomAccess(a,rid);
    const result=persistMutation(a,rid,req.body?.requestId,'scenes:create',()=>{
      const id=ID(),source=req.body?.duplicateId?db.prepare('SELECT data FROM scenes WHERE id=? AND roomId=?').get(req.body.duplicateId,rid) as DbRow|undefined:undefined;
      const base:Scene=source?json<Scene>(source.data):{width:1600,height:900,grid:{enabled:true,size:50,color:'#ffffff'},backgroundAssetId:null,objects:[],tokens:[],gmNotes:'',version:1,id:'new-scene',name:'새 장면'};
      const dimensions=backgroundDimensions(rid,base.backgroundAssetId);
      const scene={...base,...(dimensions??{}),id,name:clamp(req.body?.name||'새 장면',100),version:1};
      db.prepare('INSERT INTO scenes(id,roomId,version,data,createdAt) VALUES(?,?,1,?,?)').run(id,rid,JSON.stringify(scene),now());return scene;
    });
    res.status(201).json(result);emitRoom(rid);
  }));
  app.patch('/api/rooms/:roomId/scenes/:id',auth,route((req,res)=>{
    const a=req.actor!,rid=req.params.roomId;gm(a);roomAccess(a,rid);const routeKey=`scene:update:${req.params.id}`;
    const replay=getReplay<Scene>(a,rid,req.body?.requestId,routeKey);if(replay)return res.json(replay);
    const row=db.prepare('SELECT * FROM scenes WHERE id=? AND roomId=?').get(req.params.id,rid) as DbRow|undefined;
    if(!row)return error(res,404,'장면을 찾을 수 없습니다.');
    if(Number(req.body?.version)!==Number(row.version))return error(res,409,'다른 변경이 먼저 저장되었습니다.','VERSION_CONFLICT');
    const currentScene=json<Scene>(row.data);
    const result=persistMutation(a,rid,req.body?.requestId,routeKey,()=>{
      const input={...(req.body?.scene??{}),id:req.params.id,version:Number(row.version)+1};
      const dimensions=backgroundDimensions(rid,input.backgroundAssetId);
      const submitted=validatedScene({...input,...(dimensions??{})});
      const oldTokens=new Map(currentScene.tokens.map(token=>[token.id,token]));
      const sameTokenContent=(left:Token,right:Token)=>{const {version:_leftVersion,...leftContent}=left;const {version:_rightVersion,...rightContent}=right;return JSON.stringify(leftContent)===JSON.stringify(rightContent);};
      const scene:Scene={...submitted,tokens:submitted.tokens.map(token=>{
        token={...token,ownerId:currentTokenOwner(token,rid)};
        const old=oldTokens.get(token.id);
        let nextVersion:number;
        if(old)nextVersion=sameTokenContent(old,token)?old.version:old.version+1;
        else nextVersion=Math.max(submitted.version,token.version+1);
        if(nextVersion>1_000_000)fail(409,'토큰 버전 한도에 도달했습니다.','VERSION_EXHAUSTED');
        return{...token,version:nextVersion};
      })};
      const assets=[scene.backgroundAssetId,...scene.objects.map(o=>o.assetId),...scene.tokens.map(t=>t.assetId)].filter(Boolean) as string[];
      for(const asset of assets)if(!db.prepare('SELECT 1 FROM assets WHERE id=? AND roomId=?').get(asset,rid))fail(400,'장면에서 참조한 이미지가 없습니다.');
      for(const token of scene.tokens){if(token.ownerId&&token.ownerId!=='gm'&&!db.prepare('SELECT 1 FROM participants WHERE id=? AND roomId=? AND kicked=0').get(token.ownerId,rid))fail(400,'토큰 담당 참가자를 확인할 수 없습니다.');if(token.characterId&&!db.prepare('SELECT 1 FROM characters WHERE id=? AND roomId=?').get(token.characterId,rid))fail(400,'토큰 캐릭터를 확인할 수 없습니다.');}
      db.prepare('UPDATE scenes SET version=?,data=? WHERE id=? AND roomId=?').run(scene.version,JSON.stringify(scene),req.params.id,rid);return scene;
    });
    res.json(result);emitRoom(rid);
  }));
  app.post('/api/rooms/:roomId/scenes/:id/publish',auth,route((req,res)=>{const a=req.actor!,rid=req.params.roomId;gm(a);roomAccess(a,rid);if(!db.prepare('SELECT 1 FROM scenes WHERE id=? AND roomId=?').get(req.params.id,rid))return error(res,404,'장면을 찾을 수 없습니다.');const out=persistMutation(a,rid,req.body?.requestId,`scene:publish:${req.params.id}`,()=>{db.prepare('UPDATE rooms SET activeSceneId=? WHERE id=?').run(req.params.id,rid);return{ok:true};});res.json(out);emitRoom(rid);}));
  app.post('/api/rooms/:roomId/scenes/:id/delete',auth,route((req,res)=>{
    const a=req.actor!,rid=req.params.roomId;gm(a);roomAccess(a,rid);
    const routeKey=`scene:delete:${req.params.id}`,replay=getReplay<{ok:boolean;activeSceneId:string|null}>(a,rid,req.body?.requestId,routeKey);
    if(replay)return res.json(replay);
    const current=db.prepare('SELECT version FROM scenes WHERE id=? AND roomId=?').get(req.params.id,rid) as DbRow|undefined;
    if(!current)return error(res,404,'장면을 찾을 수 없습니다.');
    if(!Number.isInteger(Number(req.body?.version))||Number(req.body.version)!==Number(current.version))return error(res,409,'장면이 다른 곳에서 변경되었습니다.','VERSION_CONFLICT');
    const result=persistMutation(a,rid,req.body?.requestId,routeKey,()=>{
      const room=db.prepare('SELECT activeSceneId FROM rooms WHERE id=?').get(rid) as DbRow;
      const activeSceneId=String(room.activeSceneId??'')===req.params.id
        ? ((db.prepare('SELECT id FROM scenes WHERE roomId=? AND id<>? ORDER BY createdAt,rowid LIMIT 1').get(rid,req.params.id) as DbRow|undefined)?.id as string|undefined)??null
        : room.activeSceneId?String(room.activeSceneId):null;
      db.prepare('DELETE FROM scenes WHERE id=? AND roomId=?').run(req.params.id,rid);
      if(String(room.activeSceneId??'')===req.params.id)db.prepare('UPDATE rooms SET activeSceneId=? WHERE id=?').run(activeSceneId,rid);
      return{ok:true,activeSceneId};
    });
    res.json(result);emitRoom(rid);
  }));
  app.post('/api/rooms/:roomId/scenes/:id/tokens',auth,route((req,res)=>{const a=req.actor!,rid=req.params.roomId;gm(a);roomAccess(a,rid);const row=db.prepare('SELECT * FROM scenes WHERE id=? AND roomId=?').get(req.params.id,rid) as DbRow|undefined;if(!row)return error(res,404,'장면을 찾을 수 없습니다.');const result=persistMutation(a,rid,req.body?.requestId,`token:create:${req.params.id}`,()=>{const scene=json<Scene>(row.data),body=req.body??{},token:Token={id:ID(),name:clamp(body.name||'토큰',80),x:Number(body.x)||0,y:Number(body.y)||0,size:Number(body.size)||112,color:clamp(body.color||'#7c5cff',20),characterId:body.characterId??null,ownerId:body.ownerId??null,layer:body.layer==='gm'?'gm':'public',version:1};token.ownerId=currentTokenOwner(token,rid);scene.tokens.push(token);scene.version++;const clean=validatedScene(scene);const added=clean.tokens.find(t=>t.id===token.id)!;if(added.ownerId&&added.ownerId!=='gm'&&!db.prepare('SELECT 1 FROM participants WHERE id=? AND roomId=? AND kicked=0').get(added.ownerId,rid))fail(400,'토큰 담당 참가자를 확인할 수 없습니다.');if(added.characterId&&!db.prepare('SELECT 1 FROM characters WHERE id=? AND roomId=?').get(added.characterId,rid))fail(400,'토큰 캐릭터를 확인할 수 없습니다.');db.prepare('UPDATE scenes SET version=?,data=? WHERE id=?').run(clean.version,JSON.stringify(clean),req.params.id);return added;});res.status(201).json(result);emitRoom(rid);}));
  app.patch('/api/rooms/:roomId/scenes/:id/tokens/:tokenId',auth,route((req,res)=>{const a=req.actor!,rid=req.params.roomId;roomAccess(a,rid);const routeKey=`token:update:${req.params.id}:${req.params.tokenId}`;const row=db.prepare('SELECT * FROM scenes WHERE id=? AND roomId=?').get(req.params.id,rid) as DbRow|undefined;if(!row)return error(res,404,'장면을 찾을 수 없습니다.');const scene=json<Scene>(row.data),token=scene.tokens.find(t=>t.id===req.params.tokenId);if(!token)return error(res,404,'토큰을 찾을 수 없습니다.');if(a.role!=='gm'&&(String(db.prepare('SELECT activeSceneId FROM rooms WHERE id=?').get(rid)?.activeSceneId)!==req.params.id||token.layer!=='public'||currentTokenOwner(token,rid)!==a.id||Object.keys(req.body??{}).some(k=>!['x','y','version','requestId'].includes(k))))return error(res,403,'이 토큰을 이동할 수 없습니다.');const replay=getReplay<Token>(a,rid,req.body?.requestId,routeKey);if(replay)return res.json(replay);if(Number(req.body?.version)!==Number(token.version))return error(res,409,'토큰이 다른 곳에서 변경되었습니다.','VERSION_CONFLICT');const result=persistMutation(a,rid,req.body?.requestId,routeKey,()=>{for(const k of ['x','y','ownerId','characterId','name','size','color','layer'] as const)if(k in req.body)Object.assign(token,{[k]:req.body[k]});token.ownerId=currentTokenOwner(token,rid);token.version++;scene.version++;const clean=validatedScene(scene);const changed=clean.tokens.find(t=>t.id===token.id)!;if(changed.ownerId&&changed.ownerId!=='gm'&&!db.prepare('SELECT 1 FROM participants WHERE id=? AND roomId=? AND kicked=0').get(changed.ownerId,rid))fail(400,'토큰 담당 참가자를 확인할 수 없습니다.');if(changed.characterId&&!db.prepare('SELECT 1 FROM characters WHERE id=? AND roomId=?').get(changed.characterId,rid))fail(400,'토큰 캐릭터를 확인할 수 없습니다.');db.prepare('UPDATE scenes SET version=?,data=? WHERE id=?').run(clean.version,JSON.stringify(clean),req.params.id);return changed;});res.json(result);emitRoom(rid);}));
  app.post('/api/rooms/:roomId/assets',auth,route((req,res)=>{const a=req.actor!,rid=req.params.roomId;gm(a);roomAccess(a,rid);const {b,mime}=decodeData(String(req.body?.dataUrl??''));const visibility=req.body?.visibility==='gm'?'gm':'public';const result=persistMutation(a,rid,req.body?.requestId,'assets:create',()=>{const id=ID(),fileName=`${id}${mime==='image/png'?'.png':mime==='image/jpeg'?'.jpg':'.webp'}`;writeFileSync(join(assetsDir,fileName),b,{flag:'wx'});db.prepare('INSERT INTO assets(id,roomId,mime,path,visibility,createdAt) VALUES(?,?,?,?,?,?)').run(id,rid,mime,fileName,visibility,now());return{id,url:`/api/rooms/${rid}/assets/${id}`};});res.status(201).json(result);emitRoom(rid);}));
  app.get('/api/rooms/:roomId/assets/:id',auth,route(async(req,res)=>{const a=req.actor!,rid=req.params.roomId;roomAccess(a,rid);const row=db.prepare('SELECT * FROM assets WHERE id=? AND roomId=?').get(req.params.id,rid) as DbRow|undefined;if(!row)return error(res,404,'이미지를 찾을 수 없습니다.');if(a.role!=='gm'){const room=db.prepare('SELECT activeSceneId FROM rooms WHERE id=?').get(rid) as DbRow;const scene=room.activeSceneId?db.prepare('SELECT data FROM scenes WHERE id=? AND roomId=?').get(String(room.activeSceneId),rid) as DbRow|undefined:undefined;const s=scene?json<Scene>(scene.data):undefined;const refs=s?[s.backgroundAssetId,...s.objects.filter(o=>o.layer==='public').map(o=>o.assetId),...s.tokens.filter(t=>t.layer==='public').map(t=>t.assetId)].filter(Boolean):[];if(!refs.includes(req.params.id))return error(res,404,'이미지를 찾을 수 없습니다.');}try{const b=await readFile(join(assetsDir,basename(String(row.path))));res.type(String(row.mime)).send(b);}catch{return error(res,404,'이미지를 찾을 수 없습니다.');}}));
  app.get('/api/rooms/:roomId/scenes/:id/export',auth,route(async(req,res)=>{const a=req.actor!,rid=req.params.roomId;gm(a);roomAccess(a,rid);const row=db.prepare('SELECT data FROM scenes WHERE id=? AND roomId=?').get(req.params.id,rid) as DbRow|undefined;if(!row)return error(res,404,'장면을 찾을 수 없습니다.');const scene=json<Scene>(row.data);const portableScene={...scene,tokens:scene.tokens.map(t=>({...t,characterId:null,ownerId:null}))};const ids=[scene.backgroundAssetId,...scene.objects.map(o=>o.assetId),...scene.tokens.map(t=>t.assetId)].filter(Boolean) as string[];const assets:Record<string,Uint8Array>={},manifest:Record<string,{path:string;mime:string}>={};for(const id of ids){const ar=db.prepare('SELECT * FROM assets WHERE id=? AND roomId=?').get(id,rid) as DbRow|undefined;if(!ar)fail(400,'맵 이미지가 누락되었습니다.');const assetRow=ar!;const bytes=await readFile(join(assetsDir,basename(String(assetRow.path))));assets[id]=new Uint8Array(bytes);manifest[id]={path:`assets/${id}${extname(String(assetRow.path))}`,mime:String(assetRow.mime)};}const zip=encodeMapBundle({manifest:{format:'coc-map',schemaVersion:1,scene:portableScene,assets:manifest},assets});res.setHeader('Content-Type','application/zip');res.setHeader('Content-Disposition',`attachment; filename="scene-${req.params.id}.cocmap.zip"`);res.send(Buffer.from(zip));}));
  const importMaps = (mode: 'single' | 'batch' | 'replace') => route((req, res) => {
    const actor = req.actor!, roomId = req.params.roomId;
    gm(actor); roomAccess(actor, roomId);
    const destination = mode === 'replace' ? req.params.id : undefined;
    const status = destination ? 200 : 201;
    const routeKey = destination ? `maps:replace:${destination}` : mode === 'batch' ? 'maps:import-batch' : 'maps:import';
    const replay = getReplay<Scene | { scenes: Scene[] }>(actor, roomId, req.headers['x-request-id'], routeKey);
    if (replay) return res.status(status).json(replay);
    let bundles: MapBundle[];
    try {
      const bytes = new Uint8Array(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
      bundles = mode === 'batch' ? decodeMapImports([bytes]) : [decodeMapBundle(bytes)];
    } catch (e) { return error(res, 400, (e as Error).message, 'VALIDATION'); }
    const createdPaths: string[] = [];
    let result: Scene | { scenes: Scene[] };
    try {
      result = persistMutation(actor, roomId, req.headers['x-request-id'], routeKey, () => {
        let version = 1;
        if (destination) {
          const target = db.prepare('SELECT version FROM scenes WHERE id=? AND roomId=?').get(destination, roomId);
          if (!target) return fail(404, '교체할 장면을 찾을 수 없습니다.');
          if (Number(req.headers['x-scene-version']) !== Number(target.version)) {
            return fail(409, '교체할 장면이 변경됐습니다. 최신 장면을 다시 선택하세요.', 'VERSION_CONFLICT');
          }
          version = Number(target.version) + 1;
        }
        // Validate every map and image before creating any files or database rows.
        const prepared = bundles.map(bundle => {
          const mapping = new Map(Object.keys(bundle.assets).map(oldId => [oldId, ID()]));
          const images = [...mapping].map(([oldId, id]) => {
            const bytes = Buffer.from(bundle.assets[oldId]), mime = assetMime(bytes);
            if (!mime || mime !== bundle.manifest.assets[oldId].mime) return fail(400, '이미지 서명이 올바르지 않습니다.', 'VALIDATION');
            const fileName = id + (mime === 'image/png' ? '.png' : mime === 'image/jpeg' ? '.jpg' : '.webp');
            return { id, bytes, mime, fileName };
          });
          const original = bundle.manifest.scene, background = original.backgroundAssetId;
          const dimensions = background ? readImageDimensions(bundle.assets[background], bundle.manifest.assets[background].mime) : null;
          const scene = validatedScene({ ...original, ...(dimensions ?? {}), id: destination ?? ID(), version,
            backgroundAssetId: background ? mapping.get(background) ?? null : null,
            tokens: original.tokens.map(token => ({ ...token, id: ID(), ownerId: null, characterId: null, assetId: token.assetId ? mapping.get(token.assetId) : undefined })),
            objects: original.objects.map(object => ({ ...object, id: ID(), assetId: object.assetId ? mapping.get(object.assetId) : undefined })) });
          return { scene, images };
        });
        for (const { scene, images } of prepared) {
          for (const image of images) {
            const filePath = join(assetsDir, image.fileName);
            writeFileSync(filePath, image.bytes, { flag: 'wx' }); createdPaths.push(filePath);
            db.prepare('INSERT INTO assets(id,roomId,mime,path,visibility,createdAt) VALUES(?,?,?,?,?,?)').run(image.id, roomId, image.mime, image.fileName, 'gm', now());
          }
          if (destination) {
            db.prepare('UPDATE scenes SET version=?,data=? WHERE id=? AND roomId=?').run(scene.version, JSON.stringify(scene), destination, roomId);
          } else {
            db.prepare('INSERT INTO scenes(id,roomId,version,data,createdAt) VALUES(?,?,1,?,?)').run(scene.id, roomId, JSON.stringify(scene), now());
          }
        }
        const scenes = prepared.map(map => map.scene);
        return mode === 'batch' ? { scenes } : scenes[0];
      });
    } catch (e) {
      for (const filePath of createdPaths) { try { unlinkSync(filePath); } catch { /* Preserve the original import failure. */ } }
      throw e;
    }
    res.status(status).json(result); emitRoom(roomId);
  });
  const mapUpload = express.raw({ type: ['application/octet-stream', 'application/zip'], limit: '25mb' });
  app.post('/api/rooms/:roomId/maps/import', auth, mapUpload, importMaps('single'));
  app.post('/api/rooms/:roomId/maps/import-batch', auth, express.raw({ type: ['application/octet-stream', 'application/zip'], limit: MAX_MAP_IMPORT_ARCHIVE }), importMaps('batch'));
  app.post('/api/rooms/:roomId/scenes/:id/replace-map', auth, mapUpload, importMaps('replace'));
  app.get('/api',(_req,res)=>res.json({name:'CoC self-host server'}));
  app.use((req,res)=>error(res,404,'요청한 주소를 찾을 수 없습니다.','NOT_FOUND'));
  app.use((err: Error & { status?: number; type?: string },_req:Request,res:Response,_next:NextFunction)=>error(res,err.status??500,err.status===400?'요청 JSON을 읽을 수 없습니다.':err.message||'서버 오류',err.status===400?'VALIDATION':undefined));

  io.use((socket,next)=>{const token=String(socket.handshake.auth?.token??'');const row=db.prepare('SELECT s.*,p.nickname,p.kicked FROM sessions s LEFT JOIN participants p ON p.id=s.participantId WHERE s.tokenHash=?').get(hash(token)) as DbRow|undefined;if(!row||Number(row.expiresAt)<Date.now()||Number(row.kicked??0))return next(new Error('UNAUTHORIZED'));socketActors.set(socket.id,{id:String(row.participantId),role:String(row.role) as Actor['role'],nickname:String(row.nickname??'GM'),roomId:row.roomId?String(row.roomId):null,tokenHash:hash(token)});next();});
  io.on('connection', socket => {
    const actor = socketActors.get(socket.id)!;
    online.set(actor.id, 1);
    socket.on('subscribe', (payload: { roomId?: string; incremental?: boolean } | null, ack?: (response: unknown) => void) => {
      const acknowledge = typeof ack === 'function' ? ack : () => {};
      try {
        if (!db.prepare('SELECT 1 FROM sessions WHERE tokenHash=? AND expiresAt>?').get(actor.tokenHash, Date.now())) fail(401, '세션이 만료되었습니다.');
        const roomId = String(payload?.roomId ?? '');
        roomAccess(actor, roomId);
        const previousRoom = socket.data.subscribedRoom as string | undefined;
        socket.data.subscribedRoom = roomId;
        socket.data.incrementalState = payload?.incremental === true;
        const initial = snapshot(roomId, actor);
        socket.data.lastSnapshot = initial;
        acknowledge({ ok: true });
        socket.emit('state', initial);
        emitRoom(roomId, socket.id);
        if (previousRoom && previousRoom !== roomId) emitRoom(previousRoom);
      } catch (error) { acknowledge({ error: (error as Error).message }); }
    });
    socket.on('disconnect', () => {
      socketActors.delete(socket.id);
      if (![...socketActors.values()].some(other => other.id === actor.id)) {
        online.delete(actor.id);
      }
      const roomId = socket.data.subscribedRoom ?? actor.roomId;
      if (roomId) emitRoom(roomId);
    });
  });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>(resolveClose => {
    quickTunnel?.stop();
    void io.close(() => { db.close(); resolveClose(); });
  });
  return { app, httpServer, io, close, dataDir, isInitialized };
}

