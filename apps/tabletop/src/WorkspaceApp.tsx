import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { io } from 'socket.io-client';
import { CharacterEditor, createCharacterDraft } from '@coc/ui';
import { exportCharacterFile, parseCharacterFile } from '@coc/character-format';
import { decodeMapImports, encodeMapBundle, encodeMapCollection, MAX_MAP_IMPORT_ARCHIVE, MAX_MAP_IMPORT_SCENES } from '@coc/map-format';
import type { Character, CharacterData, CharacterFile, MapBundle, Message, RoomSnapshot, RoomSummary, Scene, ServerInfo, SessionResponse, Token, TunnelSettings } from '@coc/shared';
import { MAX_MAP_ZOOM, MIN_MAP_ZOOM, tokenOwnerId } from '@coc/shared';
import { Archive, ArrowRight, Check, Copy, Download, Eye, EyeOff, Link2, LogOut, Map, MessageSquareText, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, Plus, RefreshCw, Send, Shield, Trash2, Upload, Users, X } from 'lucide-react';
import { MapBoard } from './MapBoard';
import { MapImportPanel, type ReplacementTarget } from './MapImportPanel';
import { FloatingWindow } from './FloatingWindow';
import { BgmPanel } from './BgmPanel';
import { createClientId } from './client-id';
import type { BgmChanges } from './bgm';
import { inviteCode, parseDiceCommand } from './chat-command';
import { applyMapEdit, createSceneEdit, createTokenEdit, type MapEdit } from './map-history';
import './style.css';
import '../../../packages/ui/src/ui.css';
import './workspace.css';

const SESSION_KEY = 'coc-tabletop-session-v1', REQUEST_KEY = 'coc-pending-requests-v2';
const EMPTY_SCENES: Scene[] = [];
type Session = SessionResponse & { role: 'gm' | 'player' };
type TokenChanges = Partial<Pick<Token, 'x' | 'y' | 'size' | 'color' | 'ownerId' | 'characterId' | 'layer'>>;
type MapHistory = Record<string, { undo: MapEdit[]; redo: MapEdit[] }>;
const HISTORY_LIMIT = 50;
const tunnelLabels = {
  off: '터널 꺼짐',
  waiting: '터널 시작 대기 중',
  starting: '터널 연결 확인 중',
  ready: 'Cloudflare 터널 연결됨',
  offline: '터널 연결 실패 · 서버 실행 창을 확인하세요.'
};
const ATTRS = [['str','근력 STR'],['con','건강 CON'],['siz','체격 SIZ'],['dex','민첩 DEX'],['app','외모 APP'],['int','지능 INT'],['pow','정신력 POW'],['edu','교육 EDU']] as const;
const outcomeLabel = (key: string) => ({ critical: '대성공', extreme: '극단적 성공', hard: '어려운 성공', regular: '성공', failure: '실패', fumble: '대실패' } as Record<string, string>)[key] || key;
const difficultyLabel = (key: string) => ({ regular: '보통', hard: '어려움', extreme: '극단적' } as Record<string, string>)[key] || key;
const readStorage = <T,>(key: string, fallback: T): T => { try { return JSON.parse(localStorage.getItem(key) || 'null') || fallback; } catch { return fallback; } };
const safeName = (value: string) => (value || 'record').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
function download(blob: Blob, name: string) { const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
async function api<T>(path: string, token?: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch('/api' + path, { ...options, headers });
  if (!response.ok) { let message = `요청에 실패했습니다 (${response.status}).`; try { message = (await response.json()).error || message; } catch {} throw Object.assign(new Error(message), { status: response.status }); }
  if (response.status === 204) return undefined as T;
  return (response.headers.get('content-type')?.includes('application/json') ? await response.json() : await response.blob()) as T;
}
const json = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });

function TunnelControl({ settings, pending, onChange }: {
  settings: TunnelSettings; pending: boolean | null; onChange: (enabled: boolean) => void;
}) {
  const hint = useId();
  const saving = pending !== null;
  return <div className="tunnel-control">
    <label className="tunnel-switch">
      <input type="checkbox" role="switch" checked={pending ?? settings.enabled} disabled={saving} aria-describedby={hint}
        onChange={event => onChange(event.currentTarget.checked)}/>
      Cloudflare 터널 사용
    </label>
    <p id={hint}>켜 두면 서버를 다시 실행할 때도 연결합니다.</p>
    <div className="tunnel-state" role="status" data-state={settings.state}>{saving ? '설정 저장 중' : tunnelLabels[settings.state]}</div>
    {settings.state === 'ready' && <code className="tunnel-url">{settings.url}</code>}
    {settings.state === 'offline' && <button type="button" className="button button-quiet" disabled={saving}
      onClick={() => onChange(true)}>다시 연결</button>}
  </div>;
}

function WorkspaceDialog({ label, className = '', busy, onClose, children }: {
  label: string; className?: string; busy: boolean; onClose: () => void; children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className={`dialog-panel ${className}`} aria-label={label} onCancel={event => {
    event.preventDefault();
    if (!busy) onClose();
  }}>{children}</dialog>;
}

function GmNote({ label, saved, maxLength, onSave }: {
  label: string; saved: string; maxLength: number; onSave: (text: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<{ original: string; value: string } | null>(null);
  const changed = draft !== null && draft.value !== saved;
  const conflict = changed && draft.original !== saved;

  async function save() {
    if (!draft || !changed || conflict) return;
    if (await onSave(draft.value)) setDraft(current => current === draft ? null : current);
  }

  return <>
    <textarea aria-label={label} maxLength={maxLength} value={draft?.value ?? saved}
      onChange={event => {
        const value = event.target.value;
        setDraft(current => value === saved ? null : { original: current?.original ?? saved, value });
      }} onBlur={() => void save()}/>
    {conflict && <div className="gm-note-conflict">
      <small role="status">다른 탭에서 메모가 변경됐습니다. 현재 입력을 복사한 뒤 저장된 메모를 볼 수 있습니다.</small>
      <button type="button" className="button button-quiet" onClick={() => setDraft(null)}>저장된 메모 보기</button>
    </div>}
  </>;
}

function App() {
  const [server, setServer] = useState<ServerInfo | null>(null);
  const [session, setSession] = useState<Session | null>(() => {
    const query = new URLSearchParams(location.search);
    return query.get('invite') && !query.get('room') ? null : readStorage(SESSION_KEY, null);
  });
  const [roomId, setRoomId] = useState(() => new URLSearchParams(location.search).get('room') || ''), [rooms, setRooms] = useState<RoomSummary[] | null>(null), [room, setRoom] = useState<RoomSnapshot | null>(null);
  const [connection, setConnection] = useState<'connecting' | 'online' | 'offline'>('offline'), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false);
  const [tunnelChange, setTunnelChange] = useState<boolean | null>(null);
  const tunnelSaving = tunnelChange !== null;
  const tunnelUpdate = useRef(0);
  const [mobileTab, setMobileTab] = useState<'map' | 'log' | 'sheet'>('map'), [railTab, setRailTab] = useState<'log' | 'sheet'>('log');
  const [prepCollapsed, setPrepCollapsed] = useState(false), [recordCollapsed, setRecordCollapsed] = useState(false), [sceneListCollapsed, setSceneListCollapsed] = useState(false), [rosterCollapsed, setRosterCollapsed] = useState(false);
  const [prepWidth, setPrepWidth] = useState(248), [recordWidth, setRecordWidth] = useState(370), [resetKey, setResetKey] = useState(0);
  const [prepSceneId, setPrepSceneId] = useState(''), [sceneConfig, setSceneConfig] = useState({ name: '', zoomPercent: '' }), [sceneSettingsOpen, setSceneSettingsOpen] = useState(false), [shareUrl, setShareUrl] = useState('');
  const [tokenChar, setTokenChar] = useState(''), [tokenOwner, setTokenOwner] = useState(''), [createNpc, setCreateNpc] = useState(false);
  const [tokenLayer, setTokenLayer] = useState<Token['layer']>('public');
  const [characterEditing, setCharacterEditing] = useState<Character | null>(null), [characterDraft, setCharacterDraft] = useState<CharacterData | null>(null), [editorEpoch, setEditorEpoch] = useState(0), [lastRoll, setLastRoll] = useState<Message | null>(null);
  const [pendingImport, setPendingImport] = useState<{ file: CharacterFile; fileName: string } | null>(null);
  const [pendingMap, setPendingMap] = useState<{ file: File; bundles: MapBundle[] } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Character | null>(null), [pendingSceneDelete, setPendingSceneDelete] = useState<Scene | null>(null);
  const [profileOpen, setProfileOpen] = useState(false), [nicknameDraft, setNicknameDraft] = useState(''), [rollCharacterId, setRollCharacterId] = useState('');
  const [messageText, setMessageText] = useState(''), [recipientId, setRecipientId] = useState(''), [rollChoice, setRollChoice] = useState('관찰력'), [attributeChoice, setAttributeChoice] = useState('pow'), [difficulty, setDifficulty] = useState('regular'), [modifier, setModifier] = useState(0);
  const [assetUrls, setAssetUrls] = useState<Record<string, string>>({}), assetsRef = useRef<Record<string, string>>({}), assetPending = useRef(new Set<string>()), assetWanted = useRef(new Set<string>());
  const requestIds = useRef<Record<string, string>>(readStorage(REQUEST_KEY, {})), textareaRef = useRef<HTMLTextAreaElement>(null), logRef = useRef<HTMLDivElement>(null), splitCleanup = useRef<() => void>(() => {});
  const [mapHistory, setMapHistory] = useState<MapHistory>({}), historyRef = useRef<MapHistory>({}), historyInFlight = useRef(false), roomRef = useRef(room);
  const editingIdRef = useRef(characterEditing?.id);
  editingIdRef.current = characterEditing?.id;
  roomRef.current = room;
  const isGM = session?.role === 'gm', scenes = room?.scenes || EMPTY_SCENES;
  const activeScene = scenes.find(scene => scene.id === (isGM ? prepSceneId : room?.activeSceneId)) || scenes.find(scene => scene.id === room?.activeSceneId) || scenes[0] || null;
  const eligible = room?.characters.filter(character => isGM || character.ownerId === session?.participant.id && character.approved) || [];
  const actionCharacter = eligible.find(character => character.id === rollCharacterId) || null;
  const skills = Object.keys(actionCharacter?.data.skills || {}).sort((a, b) => a.localeCompare(b, 'ko')), activeSkill = skills.includes(rollChoice) ? rollChoice : skills[0] || '';
  const connectedEditable = connection === 'online' && !busy;

  const applyState = useCallback((next: RoomSnapshot) => setRoom(current => current?.id === next.id && current.revision > next.revision ? current : next), []);
  function replaceHistory(next: MapHistory) { historyRef.current = next; setMapHistory(next); }
  function recordMapEdit(edit: MapEdit | null) {
    if (!edit) return;
    const previous = historyRef.current[edit.sceneId] || { undo: [], redo: [] };
    replaceHistory({ ...historyRef.current, [edit.sceneId]: { undo: [...previous.undo, edit].slice(-HISTORY_LIMIT), redo: [] } });
  }
  function clearSession() {
    localStorage.removeItem(SESSION_KEY);
    const url = new URL(location.href);
    url.searchParams.delete('room');
    history.replaceState(null, '', url);
    replaceHistory({});
    setSession(null); setRoom(null); setRooms(null); setRoomId(''); setPrepSceneId(''); setShareUrl('');
    setPendingImport(null); setPendingMap(null); setPendingDelete(null); setMessageText(''); setRecipientId('');
    setCharacterEditing(null); setRollCharacterId(''); setProfileOpen(false); setPendingSceneDelete(null); setSceneSettingsOpen(false); setConnection('offline');
  }
  function handleError(error: unknown) { const problem = error as Error & { status?: number }; setNotice(problem.message || '요청을 완료할 수 없습니다.'); if (problem.status === 401) clearSession(); }
  const reloadState = useCallback(async (id = roomId) => { if (session && id) applyState(await api<RoomSnapshot>(`/rooms/${id}/state`, session.token)); }, [roomId, session?.token, applyState]);
  async function run<T>(action: () => Promise<T>): Promise<T | undefined> { setBusy(true); try { return await action(); } catch (error) { handleError(error); return undefined; } finally { setBusy(false); } }
  async function mutation<T>(method: 'POST' | 'PATCH', path: string, payload: Record<string, unknown>, raw?: File, extraHeaders: Record<string, string> = {}): Promise<T> {
    const upload = raw ? [raw.name, raw.size, raw.lastModified] : null;
    const targetVersion = extraHeaders['X-Scene-Version'];
    if (upload && targetVersion) upload.push(targetVersion);
    const signature = JSON.stringify([session?.participant.id, roomId, method, path, upload ?? payload]);
    const requestId = requestIds.current[signature] || createClientId(); requestIds.current[signature] = requestId;
    const persist = () => { try { localStorage.setItem(REQUEST_KEY, JSON.stringify(requestIds.current)); } catch {} }; persist();
    try { const result = await api<T>(path, session!.token, raw ? { method, headers: { 'Content-Type': 'application/octet-stream', 'X-Request-Id': requestId, ...extraHeaders }, body: raw } : { method, body: JSON.stringify({ ...payload, requestId }) }); delete requestIds.current[signature]; persist(); return result; }
    catch (error) { const failure = error as Error & { status?: number }; if (failure.status) { delete requestIds.current[signature]; persist(); throw failure; } throw new Error('응답을 받지 못해 확정 여부를 확인할 수 없습니다. 같은 내용을 다시 보내면 같은 요청을 확인합니다.'); }
  }
  function enterRoom(id: string) {
    setRoomId(id);
    const url = new URL(location.href);
    url.searchParams.set('room', id);
    url.searchParams.delete('invite');
    history.replaceState(null, '', url);
  }
  function openCharacter(character: Character) { setCharacterEditing(character); setCharacterDraft(structuredClone(character.data)); setEditorEpoch(value => value + 1); setLastRoll(null); }

  useEffect(() => { replaceHistory({}); }, [roomId, session?.participant.id]);
  useEffect(() => {
    if (!room) return;
    const next = Object.fromEntries(Object.entries(historyRef.current).filter(([id]) => scenes.some(scene => scene.id === id)));
    if (Object.keys(next).length !== Object.keys(historyRef.current).length) replaceHistory(next);
  }, [room?.id, scenes.map(scene => scene.id).join('|')]);
  useEffect(() => {
    let active = true;
    void api<ServerInfo>('/info', session?.token).then(next => { if (active) setServer(next); }).catch(error => { if (active) handleError(error); });
    return () => { active = false; };
  }, [session?.token]);
  useEffect(() => {
    if (!session) return;
    let active = true;
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(session)); } catch { setNotice('브라우저에 세션을 저장하지 못했습니다. 개인 복구 코드를 보관하세요.'); }
    if (session.role === 'gm') void api<RoomSummary[]>('/rooms', session.token)
      .then(next => { if (active) setRooms(next); })
      .catch(error => { if (active) { setRooms([]); handleError(error); } });
    else if (!roomId && session.roomId) enterRoom(session.roomId);
    return () => { active = false; };
  }, [session?.token]);
  useEffect(() => {
    if (session?.role !== 'gm' || !server?.tunnel || tunnelSaving) return;
    let active = true;
    const update = tunnelUpdate.current;
    const refresh = async () => {
      try {
        const next = await api<ServerInfo>('/info', session.token);
        if (active && update === tunnelUpdate.current) setServer(next);
      } catch { /* Room connection reports network failures. */ }
    };
    const timer = window.setInterval(() => void refresh(), 3000);
    return () => { active = false; window.clearInterval(timer); };
  }, [session?.token, !!server?.tunnel, tunnelSaving]);
  useEffect(() => { setShareUrl(''); }, [server?.tunnel?.enabled, server?.publicUrl]);
  useEffect(() => {
    if (!session || !roomId) return;
    let mounted = true; setConnection('connecting'); void reloadState(roomId).catch(error => mounted && handleError(error));
    const socket = io('/', { path: '/socket.io', auth: { token: session.token }, transports: ['polling', 'websocket'], tryAllTransports: true, reconnection: true, reconnectionDelayMax: 5000 });
    socket.on('connect', () => mounted && socket.emit('subscribe', { roomId, incremental: true }, (answer: { ok?: boolean; error?: string }) => { if (mounted) { if (answer.error) { setNotice(answer.error); setConnection('offline'); } else { setConnection('online'); setResetKey(value => value + 1); } } }));
    socket.on('state', (next: RoomSnapshot) => { if (mounted) { applyState(next); setConnection('online'); } });
    socket.on('state:patch', (delta: Partial<RoomSnapshot> & Pick<RoomSnapshot, 'id' | 'revision'>) => { if (mounted) setRoom(current => !current || current.id !== delta.id || current.revision > delta.revision ? current : { ...current, ...delta }); });
    socket.on('disconnect', () => mounted && setConnection('offline')); socket.on('connect_error', () => mounted && setConnection('offline'));
    socket.on('session:revoked', () => { if (mounted) { clearSession(); setNotice('세션이 종료되었습니다. 초대 코드와 개인 복구 코드로 다시 참여하세요.'); } });
    return () => { mounted = false; socket.disconnect(); };
  }, [session?.token, roomId, applyState]);
  useEffect(() => {
    if (activeScene) setSceneConfig({
      name: activeScene.name,
      zoomPercent: activeScene.defaultZoom === undefined ? '' : String(Number((activeScene.defaultZoom * 100).toFixed(4)))
    });
  }, [activeScene?.id, activeScene?.name, activeScene?.defaultZoom]);
  useEffect(() => { setSceneSettingsOpen(false); }, [activeScene?.id]);
  useEffect(() => {
    if (rollCharacterId && !eligible.some(character => character.id === rollCharacterId)) setRollCharacterId('');
  }, [room?.revision, session?.participant.id, rollCharacterId]);
  useEffect(() => {
    const self = room?.participants.find(person => person.id === session?.participant.id);
    if (!self || !session || self.nickname === session.participant.nickname) return;
    const next = { ...session, participant: { ...session.participant, nickname: self.nickname } };
    setSession(next);
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(next)); } catch {}
  }, [room?.revision, session?.participant.nickname]);
  useEffect(() => { if (room && !scenes.some(scene => scene.id === prepSceneId)) setPrepSceneId(room.activeSceneId || scenes[0]?.id || ''); }, [room?.id, room?.activeSceneId, scenes.map(scene => scene.id).join('|')]);
  useEffect(() => {
    if (!room || !characterEditing) return;
    const latest = room.characters.find(character => character.id === characterEditing.id); if (!latest) { setCharacterEditing(null); return; } if (latest.version === characterEditing.version) return;
    const clean = !characterDraft || JSON.stringify(characterDraft) === JSON.stringify(characterEditing.data);
    if (JSON.stringify(latest.data) === JSON.stringify(characterEditing.data)) setCharacterEditing(latest);
    else if (clean) { setCharacterEditing(latest); setCharacterDraft(latest.data); setEditorEpoch(value => value + 1); }
  }, [room?.revision, characterEditing?.id]);
  useEffect(() => {
    const required = new Set<string>();
    for (const scene of scenes) { if (scene.backgroundAssetId) required.add(scene.backgroundAssetId); scene.objects.forEach(object => object.assetId && required.add(object.assetId)); scene.tokens.forEach(token => token.assetId && required.add(token.assetId)); }
    assetWanted.current = required;
    for (const [id, url] of Object.entries(assetsRef.current)) if (!required.has(id)) { URL.revokeObjectURL(url); delete assetsRef.current[id]; }
    setAssetUrls({ ...assetsRef.current });
    if (session) for (const id of required) if (!assetsRef.current[id] && !assetPending.current.has(id)) { assetPending.current.add(id); void api<Blob>(`/rooms/${roomId}/assets/${id}`, session.token).then(blob => { if (!assetWanted.current.has(id)) return; const url = URL.createObjectURL(blob); assetsRef.current[id] = url; setAssetUrls({ ...assetsRef.current }); }).catch(() => {}).finally(() => assetPending.current.delete(id)); }
  }, [scenes, session?.token, roomId]);
  useEffect(() => () => { Object.values(assetsRef.current).forEach(URL.revokeObjectURL); splitCleanup.current(); }, []);
  useEffect(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight; }, [room?.messages.length, railTab]);
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(''), 10000); return () => clearTimeout(timer); }, [notice]);

  async function refreshRoom() { setResetKey(value => value + 1); const latest = await run(() => api<RoomSnapshot>(`/rooms/${roomId}/state`, session!.token)); if (latest) { applyState(latest); setNotice('최신 상태를 불러왔습니다.'); } }
  async function logout() { if (session) await api('/logout', session.token, { method: 'POST' }).catch(() => {}); clearSession(); }
  async function createRoom(name: string) {
    const next = await run(() => mutation<RoomSummary>('POST', '/rooms', { name }));
    if (next) {
      setRooms(current => [next, ...(current ?? []).filter(room => room.id !== next.id)]);
      enterRoom(next.id);
    }
  }
  async function changeTunnel(enabled: boolean) {
    if (!session || !isGM || !server?.tunnel || tunnelSaving) return;
    tunnelUpdate.current++;
    setTunnelChange(enabled);
    try {
      const next = await api<ServerInfo>('/tunnel', session.token, { method: 'PATCH', body: JSON.stringify({ enabled }) });
      setServer(next);
    } catch (error) { handleError(error); }
    finally { setTunnelChange(null); }
  }
  async function invite(rotate = false) {
    const update = tunnelUpdate.current;
    const result = await run(() => api<{ invite: string; url: string }>(`/rooms/${roomId}/invite`, session!.token, json({ rotate })));
    if (result && update === tunnelUpdate.current) {
      setShareUrl(result.url);
      await navigator.clipboard?.writeText(result.url).catch(() => {});
      setNotice('초대 주소를 복사했습니다. 초대 코드: ' + result.invite);
    }
  }
  async function createScene(duplicateId?: string) { const made = await run(() => mutation<Scene>('POST', `/rooms/${roomId}/scenes`, { name: duplicateId ? '장면 복제' : '새 장면', duplicateId })); if (made) { await reloadState().catch(handleError); setPrepSceneId(made.id); setResetKey(value => value + 1); } }
  async function publishScene(id: string) { const result = await run(() => mutation('POST', `/rooms/${roomId}/scenes/${id}/publish`, {})); if (result) { await reloadState().catch(handleError); setNotice('참가자에게 장면을 공개했습니다.'); } }
  async function deleteScene() {
    if (!pendingSceneDelete || !connectedEditable) return;
    const target = pendingSceneDelete;
    const removed = await run(async () => { try { return await mutation<{ ok: boolean; activeSceneId: string | null }>('POST', `/rooms/${roomId}/scenes/${target.id}/delete`, { version: target.version }); } finally { await reloadState().catch(handleError); } });
    if (removed) { setPendingSceneDelete(null); setSceneSettingsOpen(false); if (prepSceneId === target.id) setPrepSceneId(removed.activeSceneId || ''); setResetKey(value => value + 1); setNotice('장면을 삭제했습니다.'); }
  }
  async function renameProfile() {
    const nickname = nicknameDraft.trim();
    if (!nickname || !connectedEditable) return;
    const renamed = await run(async () => { const result = await mutation<{ participant: Session['participant'] }>('POST', '/profile', { nickname }); await reloadState(); return result; });
    if (renamed) { setProfileOpen(false); setNotice('이름을 변경했습니다.'); }
  }
  async function saveScene(next: Scene): Promise<boolean> {
    if (!isGM || !connectedEditable || historyInFlight.current) return false;
    const before = roomRef.current?.scenes.find(scene => scene.id === next.id);
    const saved = await run(async () => { try { return await mutation<Scene>('PATCH', `/rooms/${roomId}/scenes/${next.id}`, { scene: next, version: next.version }); } finally { await reloadState().catch(handleError); } });
    if (saved && before?.version === next.version) recordMapEdit(createSceneEdit(before, saved));
    if (!saved) setResetKey(value => value + 1);
    return !!saved;
  }
  async function updateToken(token: Token, changes: TokenChanges): Promise<boolean> {
    if (!activeScene || !connectedEditable || historyInFlight.current) return false;
    const sceneId = activeScene.id;
    const saved = await run(async () => { try { return await mutation<Token>('PATCH', `/rooms/${roomId}/scenes/${sceneId}/tokens/${token.id}`, { ...changes, version: token.version }); } finally { await reloadState().catch(handleError); } });
    if (saved) recordMapEdit(createTokenEdit(sceneId, token, saved));
    if (!saved) setResetKey(value => value + 1);
    return !!saved;
  }
  async function replayMapEdit(direction: 'undo' | 'redo'): Promise<void> {
    if (!activeScene || !connectedEditable || historyInFlight.current) return;
    const sceneId = activeScene.id, entry = historyRef.current[sceneId]?.[direction].at(-1);
    if (!entry) return;
    historyInFlight.current = true;
    try {
      const saved = await run(async () => {
        try {
          const snapshot = await api<RoomSnapshot>(`/rooms/${roomId}/state`, session!.token);
          applyState(snapshot);
          const latest = roomRef.current?.id === snapshot.id && roomRef.current.revision > snapshot.revision ? roomRef.current : snapshot;
          const current = latest.scenes.find(scene => scene.id === sceneId);
          if (!current) throw new Error('되돌릴 장면이 삭제되었습니다.');
          const restored = applyMapEdit(current, entry, direction);
          if (isGM) {
            await mutation<Scene>('PATCH', `/rooms/${roomId}/scenes/${sceneId}`, { scene: restored, version: current.version });
          } else {
            if (entry.kind !== 'token') throw new Error('내 토큰 이동만 되돌릴 수 있습니다.');
            const token = current.tokens.find(item => item.id === entry.tokenId), target = restored.tokens.find(item => item.id === entry.tokenId);
            if (!token || !target || tokenOwnerId(token, roomRef.current!.characters) !== session!.participant.id) throw new Error('내 토큰 이동만 되돌릴 수 있습니다.');
            await mutation<Token>('PATCH', `/rooms/${roomId}/scenes/${sceneId}/tokens/${token.id}`, { x: target.x, y: target.y, version: token.version });
          }
          return true;
        } finally { await reloadState().catch(handleError); }
      });
      if (saved) {
        const previous = historyRef.current[sceneId];
        if (previous?.[direction].at(-1) === entry) {
          const opposite = direction === 'undo' ? 'redo' : 'undo';
          replaceHistory({ ...historyRef.current, [sceneId]: { ...previous, [direction]: previous[direction].slice(0, -1), [opposite]: [...previous[opposite], entry].slice(-HISTORY_LIMIT) } });
        }
      } else setResetKey(value => value + 1);
    } finally { historyInFlight.current = false; }
  }
  async function uploadAsset(file: File) { if (file.size > 10 * 1024 * 1024) { setNotice('이미지는 10MB 이하여야 합니다.'); return; } const dataUrl = await new Promise<string>((done, fail) => { const reader = new FileReader(); reader.onload = () => done(String(reader.result)); reader.onerror = () => fail(new Error('이미지를 읽지 못했습니다.')); reader.readAsDataURL(file); }); return run(() => mutation<{ id: string }>('POST', `/rooms/${roomId}/assets`, { dataUrl, visibility: 'public' })); }
  async function applySceneSettings() {
    if (!activeScene) return;
    const defaultZoom = sceneConfig.zoomPercent === '' ? undefined : Number(sceneConfig.zoomPercent) / 100;
    if (defaultZoom !== undefined && (!Number.isFinite(defaultZoom) || defaultZoom < MIN_MAP_ZOOM || defaultZoom > MAX_MAP_ZOOM)) return;
    if (await saveScene({ ...activeScene, name: sceneConfig.name.trim() || activeScene.name, defaultZoom })) setSceneSettingsOpen(false);
  }
  async function setBackground(file: File) { if (!activeScene) return; try { const bitmap = await createImageBitmap(file), width = bitmap.width, height = bitmap.height; bitmap.close(); if (width < 1 || height < 1 || width > 20000 || height > 20000) throw new Error('배경 이미지는 가로·세로 1–20,000픽셀이어야 합니다.'); const asset = await uploadAsset(file); if (asset) await saveScene({ ...activeScene, backgroundAssetId: asset.id, width, height }); } catch (error) { handleError(error); } }
  async function addObjectImage(file: File, layer: Token['layer'] = 'public') { if (!activeScene) return; const asset = await uploadAsset(file); if (asset) await saveScene({ ...activeScene, objects: [...activeScene.objects, { id: createClientId(), type: 'image', x: activeScene.width / 2 - 120, y: activeScene.height / 2 - 90, width: 240, height: 180, rotation: 0, color: '#ffffff', text: '', layer, assetId: asset.id }] }); }
  async function addToken() { if (!activeScene || !connectedEditable || historyInFlight.current) return; const sceneId = activeScene.id, tokenIndex = activeScene.tokens.length, character = room?.characters.find(item => item.id === tokenChar), palette = ['#d5b86a','#82bbca','#cf91a8','#aad28c','#ae9dd1','#dd9a6b']; const made = await run(() => mutation<Token>('POST', `/rooms/${roomId}/scenes/${sceneId}/tokens`, { name: character?.data.name || '새 토큰', characterId: tokenChar || null, ownerId: tokenOwner || null, layer: tokenLayer, x: activeScene.width / 2 + (tokenIndex % 6) * 140, y: activeScene.height / 2 + Math.floor(tokenIndex / 6) * 140, size: Math.min(1000, Math.round(112 * Math.max(1, activeScene.width / 1600, activeScene.height / 900))), color: palette[tokenIndex % palette.length] })); if (made) { recordMapEdit(createTokenEdit(sceneId, null, made, undefined, tokenIndex)); await reloadState().catch(handleError); } }
  async function setCharacter(character: Character, data: Partial<Character>): Promise<boolean> {
    const changed = await run(() => mutation<Character>('PATCH', `/rooms/${roomId}/characters/${character.id}`, { ...data, version: character.version }));
    if (changed && editingIdRef.current === changed.id) {
      setCharacterEditing(current => current?.id === changed.id && current.version <= changed.version ? changed : current);
      if (data.data) {
        setCharacterDraft(changed.data);
        setEditorEpoch(value => value + 1);
      }
    }
    await reloadState().catch(handleError);
    return !!changed;
  }
  async function createCharacter() { const made = await run(() => mutation<Character>('POST', `/rooms/${roomId}/characters`, { file: exportCharacterFile(createCharacterDraft()), isNpc: isGM && createNpc })); if (made) { setCreateNpc(false); await reloadState().catch(handleError); openCharacter(made); } }
  async function deleteCharacter() {
    if (!pendingDelete || !connectedEditable) return;
    const target = pendingDelete;
    const removed = await run(async () => { try { return await mutation<{ ok: boolean }>('POST', `/rooms/${roomId}/characters/${target.id}/delete`, { version: target.version }); } finally { await reloadState().catch(handleError); } });
    if (removed?.ok) { setPendingDelete(null); if (characterEditing?.id === target.id) setCharacterEditing(null); if (tokenChar === target.id) { setTokenChar(''); setTokenOwner(''); } setNotice('인물과 연결된 토큰을 삭제했습니다.'); }
  }
  async function changeBgm(changes: BgmChanges): Promise<boolean> {
    if (!isGM || !connectedEditable) return false;
    const changed = await run(async () => { try { return await mutation('PATCH', `/rooms/${roomId}/bgm`, { ...changes, version: room?.bgm?.version || 0 }); } finally { await reloadState().catch(handleError); } });
    return !!changed;
  }
  async function uploadBgm(file: File): Promise<boolean> {
    if (!isGM || !connectedEditable) return false;
    if (file.size > 25 * 1024 * 1024) { setNotice('BGM 파일은 25MB 이하여야 합니다.'); return false; }
    const uploaded = await run(() => mutation<{ id: string; name: string }>('POST', `/rooms/${roomId}/bgm/assets`, {}, file, { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) }));
    if (!uploaded) return false;
    return changeBgm({ source: { type: 'upload', assetId: uploaded.id, name: uploaded.name || file.name }, playing: true, position: 0 });
  }
  async function importCharacter(file?: File) { if (file) try { setPendingImport({ file: parseCharacterFile(await file.text()), fileName: file.name }); } catch (error) { handleError(error); } }
  async function acceptCharacterImport(update = false) { if (!pendingImport) return; if (update && characterEditing) { if (await setCharacter(characterEditing, { data: pendingImport.file.character })) setPendingImport(null); return; } const made = await run(() => mutation<Character>('POST', `/rooms/${roomId}/characters`, { file: pendingImport.file, isNpc: isGM && createNpc })); if (made) { setPendingImport(null); await reloadState().catch(handleError); openCharacter(made); } }
  async function exportCharacter(character: Character) { const file = await run(() => api<CharacterFile>(`/rooms/${roomId}/characters/${character.id}/export`, session!.token)); if (file) download(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }), safeName(character.data.name) + '.coc.json'); }
  async function exportMap(scene: Scene) { const blob = await run(() => api<Blob>(`/rooms/${roomId}/scenes/${scene.id}/export`, session!.token)); if (blob) download(blob, safeName(scene.name) + '.cocmap.zip'); }
  async function exportAllMaps() {
    await run(async () => {
      if (scenes.length > MAX_MAP_IMPORT_SCENES) throw new Error('한 ZIP에 최대 100개의 맵을 담을 수 있습니다. 현재 맵 다운로드를 사용해 개별 파일로 저장하세요.');
      const files: Record<string, Uint8Array> = {};
      let size = 0;
      for (const scene of scenes) {
        const blob = await api<Blob>(`/rooms/${roomId}/scenes/${scene.id}/export`, session!.token);
        size += blob.size;
        if (size > MAX_MAP_IMPORT_ARCHIVE) throw new Error('전체 맵 ZIP은 100MB 이하여야 합니다. 현재 맵 다운로드를 사용해 개별 파일로 저장하세요.');
        files[`${safeName(scene.name)}-${scene.id.slice(0, 8)}.cocmap.zip`] = new Uint8Array(await blob.arrayBuffer());
      }
      const bytes = encodeMapCollection(files, '이 ZIP을 맵 불러오기에서 선택하면 모든 맵을 한 번에 가져옵니다. 이미지와 편집 정보를 포함합니다.');
      download(new Blob([bytes.buffer as ArrayBuffer], { type: 'application/zip' }), safeName(room!.name) + '.maps.zip');
      return true;
    });
  }
  async function previewMaps(files: File[]) {
    if (!files.length) return;
    try {
      if (files.reduce((size, file) => size + file.size, 0) > MAX_MAP_IMPORT_ARCHIVE) throw new Error('맵 파일의 합계는 100MB 이하여야 합니다.');
      const bundles = decodeMapImports(await Promise.all(files.map(async file => new Uint8Array(await file.arrayBuffer()))));
      let file = files[0];
      if (files.length > 1) {
        const entries = Object.fromEntries(bundles.map((bundle, index) => ['map-' + (index + 1) + '.cocmap.zip', encodeMapBundle(bundle)]));
        const bytes = encodeMapCollection(entries);
        file = new File([bytes.buffer as ArrayBuffer], '맵 ' + bundles.length + '개.maps.zip', { type: 'application/zip' });
      }
      setNotice('');
      setPendingMap({ file, bundles });
    } catch (error) { handleError(error); }
  }
  async function acceptMap(target: ReplacementTarget | null) {
    if (!pendingMap || !connectedEditable) return;
    setNotice('');
    if (target) {
      if (pendingMap.bundles.length !== 1) return;
      const before = roomRef.current?.scenes.find(scene => scene.id === target.id);
      const replaced = await run(async () => {
        const archive = encodeMapBundle(pendingMap.bundles[0]);
        const file = new File([archive.buffer as ArrayBuffer], pendingMap.file.name, { type: 'application/zip', lastModified: pendingMap.file.lastModified });
        try {
          return await mutation<Scene>('POST', `/rooms/${roomId}/scenes/${target.id}/replace-map`, {}, file, { 'X-Scene-Version': String(target.version) });
        } finally { await reloadState().catch(handleError); }
      });
      if (replaced) {
        if (before?.version === target.version) recordMapEdit(createSceneEdit(before, replaced));
        setPendingMap(null);
        setPrepSceneId(replaced.id);
        setResetKey(value => value + 1);
      }
      return;
    }
    const made = await run(() => mutation<{ scenes: Scene[] }>('POST', `/rooms/${roomId}/maps/import-batch`, {}, pendingMap.file));
    if (made) {
      setPendingMap(null);
      await reloadState().catch(handleError);
      setPrepSceneId(made.scenes[0]?.id || '');
    }
  }
  async function roll(kind: 'skill' | 'attribute' | 'pool' | 'dice', key?: string, selected = actionCharacter): Promise<void> { if (!connectedEditable || kind !== 'dice' && !selected) return; const payload: Record<string, unknown> = { difficulty, modifier, recipientId: recipientId || null }; if (selected) payload.characterId = selected.id; if (kind === 'skill') payload.skill = key || activeSkill; if (kind === 'attribute') payload.attribute = key || attributeChoice; if (kind === 'pool') payload.pool = key || 'san'; if (kind === 'dice') payload.expression = key || '1d100'; const result = await run(() => mutation<Message>('POST', `/rooms/${roomId}/rolls`, payload)); if (result) setLastRoll(result); }
  async function sendMessage() { if (!messageText.trim() || !connectedEditable) return; const expression = parseDiceCommand(messageText), payload = expression ? { expression, recipientId: recipientId || null, ...(actionCharacter ? { characterId: actionCharacter.id } : {}) } : { text: messageText, characterId: actionCharacter?.id || null, recipientId: recipientId || null }; const result = await run(() => mutation<Message>('POST', `/rooms/${roomId}/${expression ? 'rolls' : 'messages'}`, payload)); if (result) { setMessageText(''); if (expression) setLastRoll(result); } }
  function mobileSelect(value: 'map' | 'log' | 'sheet') { setMobileTab(value); if (value !== 'map') { setRailTab(value); setRecordCollapsed(false); } }
  function startSplit(event: React.PointerEvent<HTMLElement>, side: 'left' | 'right') { event.preventDefault(); splitCleanup.current(); const start = event.clientX, width = side === 'left' ? prepWidth : recordWidth; const move = (next: PointerEvent) => { const delta = (next.clientX - start) * (side === 'left' ? 1 : -1); if (side === 'left') setPrepWidth(Math.max(190, Math.min(430, width + delta))); else setRecordWidth(Math.max(290, Math.min(innerWidth * .5, width + delta))); }; const stop = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', stop); splitCleanup.current = () => {}; }; splitCleanup.current = stop; window.addEventListener('pointermove', move); window.addEventListener('pointerup', stop, { once: true }); }

  if (!server) return <div className="loading-screen"><span className="brand-mark">C</span><p>서버 연결 확인 중</p>{notice && <p role="alert">{notice}</p>}</div>;
  if (!session) return <Gate server={server} notice={notice} setNotice={setNotice} onSession={next => { setSession(next); if (next.roomId) enterRoom(next.roomId); }}/>;
  const tunnelControl = isGM && server.tunnel && <TunnelControl settings={server.tunnel} pending={tunnelChange} onChange={enabled => void changeTunnel(enabled)}/>;
  if (!room) return isGM ? <RoomDesk server={server} rooms={rooms} busy={busy} waiting={!!roomId} notice={notice} tunnelControl={tunnelControl} onCreate={createRoom} onOpen={enterRoom} onLogout={logout}/>
    : <div className="loading-screen"><span className="brand-mark">C</span><p>참가한 방에 연결 중입니다.</p>{notice && <p role="alert">{notice}</p>}<button className="button button-quiet" onClick={() => void logout()}>참가 화면으로 돌아가기</button></div>;
  const canEditCharacter = characterEditing && (isGM || characterEditing.ownerId === session.participant.id);
  const canRollCharacter = characterEditing && eligible.some(character => character.id === characterEditing.id);
  const savedCharacter = room.characters.find(character => character.id === characterEditing?.id);
  return <div className="tabletop-shell workspace-shell">
    <header className="tabletop-header">
      <a className="brand-lockup" href="./" aria-label={isGM ? '방 목록' : undefined}><span className="brand-mark">C</span><span><strong>현장 기록실</strong><small>{isGM ? '방 목록' : 'CALL OF CTHULHU · 7TH EDITION'}</small></span></a>
      <div className="room-ident"><strong>{room.name}</strong><small>{activeScene?.name || '장면 미지정'}</small></div>
      <div className={`connection-state ${connection}`}><i/>{connection === 'online' ? '실시간 연결' : connection === 'connecting' ? '재연결 중' : '연결 끊김'}</div>
      {isGM && <button className="icon-button" title={prepCollapsed ? '장면 패널 펼치기' : '장면 패널 접기'} onClick={() => setPrepCollapsed(value => !value)}>{prepCollapsed ? <PanelLeftOpen size={18}/> : <PanelLeftClose size={18}/>}</button>}
      <button className="icon-button" title={recordCollapsed ? '기록·인물 패널 펼치기' : '기록·인물 패널 접기'} onClick={() => setRecordCollapsed(value => !value)}>{recordCollapsed ? <PanelRightOpen size={18}/> : <PanelRightClose size={18}/>}</button>
      <button className="icon-button" title="동기화" onClick={() => void refreshRoom()}><RefreshCw size={17}/></button><button className="icon-button" title="로그아웃" onClick={() => void logout()}><LogOut size={17}/></button>
    </header>
    {notice && <div className="notice-bar workspace-toast" role="status"><span>{notice}</span><button onClick={() => setNotice('')} aria-label="알림 닫기"><X size={15}/></button></div>}
    <nav className="room-toolbar"><div className="breadcrumbs"><strong>{activeScene?.name || '지도 준비 중'}</strong>{isGM && activeScene && <small>{activeScene.id === room.activeSceneId ? '참가자에게 공개됨' : '준비 장면'}</small>}</div><div className="toolbar-right">{tunnelControl && <details className="tunnel-menu"><summary className="button button-quiet compact-button">터널 설정</summary><div className="tunnel-panel">{tunnelControl}</div></details>}{isGM && <details className="map-file-menu"><summary className="button button-quiet compact-button"><Archive size={14}/> 맵 파일</summary><div className="map-file-actions"><button className="button button-quiet" data-testid="map-export-zip" disabled={!activeScene || busy} onClick={() => activeScene && void exportMap(activeScene)}><Download size={14}/> 현재 맵 다운로드</button><button className="button button-quiet" disabled={!scenes.length || busy} onClick={() => void exportAllMaps()}><Archive size={14}/> 전체 맵 다운로드</button><label className="button button-quiet file-button"><Upload size={14}/> 맵 불러오기<input aria-label="맵 파일 불러오기" type="file" accept=".zip,.cocmap.zip,.maps.zip" multiple disabled={!connectedEditable} onChange={event => { void previewMaps(Array.from(event.target.files || [])); event.target.value = ''; }}/></label><small>개별 맵 여러 개 또는 전체 맵 ZIP</small></div></details>}<button className="button button-quiet compact-button profile-button" title="내 이름 변경" onClick={() => { setNicknameDraft(session.participant.nickname); setProfileOpen(true); }}><span>{session.participant.nickname}</span></button><span className="participant-count"><Users size={15}/>{room.participants.filter(person => person.online).length}</span>{isGM && <><button className="button button-quiet compact-button" onClick={() => void invite()}><Link2 size={14}/> 초대 링크</button><button className="button button-quiet compact-button" onClick={() => void invite(true)}>새 초대 코드</button></>}{shareUrl && <button className="share-inline" onClick={() => void navigator.clipboard?.writeText(shareUrl)}>{shareUrl}<Copy size={12}/></button>}</div></nav>
    <BgmPanel bgm={room.bgm} isGM={isGM} connected={connection === 'online'} busy={busy} roomId={roomId} token={session.token} onChange={changeBgm} onUpload={uploadBgm}/>
    {session.role === 'player' && session.recoveryCode && <details className="recovery-details"><summary>개인 복구 코드 보기</summary><code>{session.recoveryCode}</code><button onClick={() => void navigator.clipboard?.writeText(session.recoveryCode!)}>복사</button></details>}
    <div className="mobile-tabs" role="tablist" aria-label="플레이 화면">{(['map','log','sheet'] as const).map(value => <button key={value} role="tab" aria-selected={mobileTab === value} className={mobileTab === value ? 'active' : ''} onClick={() => mobileSelect(value)}>{value === 'map' ? <Map size={15}/> : value === 'log' ? <MessageSquareText size={15}/> : <Archive size={15}/>} {value === 'map' ? '지도' : value === 'log' ? '기록' : '시트'}</button>)}</div>
    <main className="workspace-layout" style={{ '--prep-track': isGM && !prepCollapsed ? prepWidth + 'px' : '0px', '--prep-split': isGM && !prepCollapsed ? '6px' : '0px', '--record-track': recordCollapsed ? '0px' : recordWidth + 'px', '--record-split': recordCollapsed ? '0px' : '6px' } as React.CSSProperties}>
      <aside className={`prep-rail ${!isGM || prepCollapsed ? 'collapsed' : ''}`}>
        <div className="scene-list-head"><button className="section-toggle" onClick={() => setSceneListCollapsed(value => !value)} aria-expanded={!sceneListCollapsed}>장면 목록 {sceneListCollapsed ? '+' : '−'}</button><div><button className="tiny-icon" title="새 장면" disabled={!connectedEditable} onClick={() => void createScene()}><Plus size={16}/></button><button className="tiny-icon" title="현재 장면 복제" disabled={!activeScene || !connectedEditable} onClick={() => activeScene && void createScene(activeScene.id)}><Copy size={15}/></button><button className="tiny-icon character-delete" title="현재 장면 삭제" disabled={!activeScene || !connectedEditable} onClick={() => setPendingSceneDelete(activeScene)}><Trash2 size={15}/></button></div></div>
        {!sceneListCollapsed && <div className="scene-list">{scenes.map(scene => <button className={`scene-item ${scene.id === room.activeSceneId ? 'published' : ''} ${scene.id === activeScene?.id ? 'chosen' : ''}`} key={scene.id} onClick={() => { setPrepSceneId(scene.id); setResetKey(value => value + 1); }}>{scene.id === room.activeSceneId ? <Eye size={14}/> : <EyeOff size={14}/>}<span>{scene.name}</span><small>{scene.width}×{scene.height}</small></button>)}</div>}
        {activeScene && <><button className="button button-primary publish-button" disabled={!connectedEditable} onClick={() => void publishScene(activeScene.id)}>참가자에게 공개</button></>}
        <details className="prep-section" open><summary>토큰·참가자</summary><div className="token-assign"><select aria-label="토큰 캐릭터" value={tokenChar} onChange={event => { setTokenChar(event.target.value); setTokenOwner(room.characters.find(character => character.id === event.target.value)?.ownerId || ''); }}><option value="">캐릭터 선택</option>{room.characters.map(character => <option key={character.id} value={character.id}>{character.data.name || '이름 없는 인물'}</option>)}</select><select aria-label="토큰 소유자" disabled={!!tokenChar || !connectedEditable} value={tokenChar ? room.characters.find(character => character.id === tokenChar)?.ownerId || '' : tokenOwner} onChange={event => setTokenOwner(event.target.value)}><option value="">GM 관리</option>{room.participants.filter(person => person.role === 'player').map(person => <option key={person.id} value={person.id}>{person.nickname}</option>)}</select><select aria-label="새 토큰 레이어" value={tokenLayer} disabled={!connectedEditable} onChange={event => setTokenLayer(event.target.value as Token['layer'])}><option value="public">공개 레이어</option><option value="gm">GM 전용 레이어</option></select>{tokenChar && <small className="token-owner-hint">캐릭터 소유자가 자동으로 조작합니다.</small>}<button className="button button-quiet" disabled={!activeScene || !connectedEditable} onClick={() => void addToken()}><Plus size={14}/> 토큰 만들기</button></div><div className="prep-participants">{room.participants.map(person => <div className="participant-row" key={person.id}><i className={person.online ? 'online-dot' : ''}/><span>{person.nickname}</span><small>{person.role === 'gm' ? 'GM' : person.online ? '접속 중' : '오프라인'}</small>{person.role === 'player' && <button className="tiny-icon" title="접속 종료" onClick={() => void run(async () => { await mutation('POST', `/rooms/${roomId}/kick`, { participantId: person.id }); await reloadState(); return true; })}><X size={14}/></button>}</div>)}</div></details>
        {isGM && activeScene && <details className="prep-section prep-gm-notes" open><summary>GM 전용 메모</summary>
          <GmNote key={activeScene.id} label="GM 장면 메모" saved={activeScene.gmNotes || ''} maxLength={50000} onSave={gmNotes => saveScene({ ...activeScene, gmNotes })}/>
        </details>}
      </aside>
      <div className="rail-resize left-resize" role="separator" aria-label="장면 패널 너비" aria-orientation="vertical" tabIndex={0} hidden={!isGM || prepCollapsed} onPointerDown={event => startSplit(event, 'left')} onKeyDown={event => { if (event.key === 'ArrowRight') setPrepWidth(value => Math.min(430, value + 16)); if (event.key === 'ArrowLeft') setPrepWidth(value => Math.max(190, value - 16)); }}/>
      <section className={`board-host ${mobileTab === 'map' ? 'mobile-active' : ''}`}><MapBoard sceneSettings={isGM && activeScene ? <details className="map-scene-settings" open={sceneSettingsOpen} onToggle={event => setSceneSettingsOpen(event.currentTarget.open)}><summary>장면 설정</summary><form className="scene-config" onSubmit={event => { event.preventDefault(); void applySceneSettings(); }}><label>장면 이름<input aria-label="장면 이름" maxLength={120} value={sceneConfig.name} onChange={event => setSceneConfig(value => ({ ...value, name: event.target.value }))}/></label><label className="scene-default-zoom">기본 배율 (%)<input type="number" min={MIN_MAP_ZOOM * 100} max={MAX_MAP_ZOOM * 100} step="any" placeholder="화면에 맞춤" value={sceneConfig.zoomPercent} onChange={event => setSceneConfig(value => ({ ...value, zoomPercent: event.target.value }))}/></label><p className="scene-size-info">{activeScene.backgroundAssetId ? '배경 이미지' : '기본 배경'} · {activeScene.width} × {activeScene.height}픽셀</p><p className="scene-size-hint">배경 크기에 맞춰 그리기 영역이 정해집니다.</p><button type="submit" className="button button-quiet" disabled={!connectedEditable}>장면 설정 적용</button><button type="button" className="button button-quiet" onClick={() => setSceneSettingsOpen(false)}>닫기</button></form></details> : undefined} scene={activeScene} isGM={isGM} participantId={session.participant.id} connected={connection === 'online'} busy={busy} characters={room.characters} participants={room.participants} assetUrls={assetUrls} resetKey={resetKey} onSaveScene={saveScene} onChangeToken={updateToken} onUploadBackground={setBackground} onUploadObjectImage={addObjectImage} canUndo={!!activeScene && !!mapHistory[activeScene.id]?.undo.length} canRedo={!!activeScene && !!mapHistory[activeScene.id]?.redo.length} onUndo={() => replayMapEdit('undo')} onRedo={() => replayMapEdit('redo')}/></section>
      <div className="rail-resize right-resize" role="separator" aria-label="기록 패널 너비" aria-orientation="vertical" tabIndex={0} hidden={recordCollapsed} onPointerDown={event => startSplit(event, 'right')} onKeyDown={event => { if (event.key === 'ArrowLeft') setRecordWidth(value => Math.min(innerWidth * .5, value + 16)); if (event.key === 'ArrowRight') setRecordWidth(value => Math.max(290, value - 16)); }}/>
      <aside className={`record-rail ${recordCollapsed ? 'collapsed' : ''} ${mobileTab !== 'map' ? 'mobile-active' : ''}`}>
        <div className="rail-tabs"><button className={railTab === 'log' ? 'active' : ''} onClick={() => setRailTab('log')}><MessageSquareText size={15}/> 기록</button><button className={railTab === 'sheet' ? 'active' : ''} onClick={() => setRailTab('sheet')}><Archive size={15}/> 인물 시트</button></div>
        {railTab === 'log' ? <><div className="record-heading"><h2>대화와 판정</h2><span>{room.messages.length}</span></div><label className="whisper-select"><select aria-label="메시지 공개 범위" value={recipientId} onChange={event => setRecipientId(event.target.value)}><option value="">공개 메시지</option>{room.participants.filter(person => isGM ? person.role === 'player' : person.role === 'gm').map(person => <option key={person.id} value={person.id}>{person.nickname}에게 귓속말</option>)}</select></label><div className="log-list" ref={logRef} aria-live="polite">{room.messages.map(message => <article className={`log-entry ${message.kind} ${message.recipientId ? 'whisper' : ''}`} key={message.id}><div className="log-meta"><strong>{message.sender}</strong><time>{new Date(message.createdAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}</time>{message.recipientId && <span>비공개</span>}</div>{message.kind === 'roll' ? <RollResult message={message}/> : <p>{message.text}</p>}</article>)}{!room.messages.length && <div className="log-empty"><p>대화와 판정이 이곳에 기록됩니다.</p></div>}</div><div className="roll-composer"><div className="quick-checks"><select aria-label="판정 캐릭터" value={actionCharacter?.id || ''} onChange={event => setRollCharacterId(event.target.value)}><option value="">{session.participant.nickname} (캐릭터 선택 안 함)</option>{eligible.map(character => <option key={character.id} value={character.id}>{character.data.name}</option>)}</select><select aria-label="판정 난이도" value={difficulty} onChange={event => setDifficulty(event.target.value)}><option value="regular">보통</option><option value="hard">어려움</option><option value="extreme">극단적</option></select><select aria-label="보너스와 페널티" value={modifier} onChange={event => setModifier(Number(event.target.value))}>{[0,1,2,-1,-2].map(value => <option key={value} value={value}>{value === 0 ? '보너스/페널티 없음' : `${value > 0 ? '보너스' : '페널티'} ${Math.abs(value)}`}</option>)}</select></div>{actionCharacter && <div className="quick-checks"><select aria-label="판정 기능" value={activeSkill} onChange={event => setRollChoice(event.target.value)}>{skills.map(skill => <option key={skill} value={skill}>{skill} {actionCharacter.data.skills[skill]}%</option>)}</select><button className="button button-quiet" disabled={!connectedEditable || !activeSkill} onClick={() => void roll('skill')}>{activeSkill || '기능'} 판정</button><select aria-label="판정 능력치" value={attributeChoice} onChange={event => setAttributeChoice(event.target.value)}>{ATTRS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select><button className="button button-quiet" disabled={!connectedEditable} onClick={() => void roll('attribute')}>{ATTRS.find(([key]) => key === attributeChoice)?.[1] || '능력치'} 판정</button><button className="button button-quiet" disabled={!connectedEditable} onClick={() => void roll('pool')}>이성 판정</button></div>}<div className="chat-dice-hint"><button onClick={() => { setMessageText('/r 1d100'); textareaRef.current?.focus(); }}>d100</button><button onClick={() => { setMessageText('/r 1d6'); textareaRef.current?.focus(); }}>d6</button><span>/r 2d6+3 · d100 입력 후 전송</span></div><div className="message-compose"><textarea ref={textareaRef} aria-label="채팅과 주사위 입력" value={messageText} maxLength={2000} disabled={!connectedEditable} placeholder="메시지 또는 /r 2d6+3 · Enter 전송" onChange={event => setMessageText(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void sendMessage(); } }}/><button className="send-button" aria-label="메시지 전송" disabled={!connectedEditable || !messageText.trim()} onClick={() => void sendMessage()}><Send size={18}/></button></div>{connection !== 'online' && <p className="offline-hint">연결 복구 후 전송할 수 있습니다. 입력은 보존됩니다.</p>}</div></> : <><div className="record-heading"><h2>인물 목록</h2><button className="tiny-icon" title={rosterCollapsed ? '인물 목록 펼치기' : '인물 목록 접기'} onClick={() => setRosterCollapsed(value => !value)}>{rosterCollapsed ? <Plus size={15}/> : <PanelRightClose size={15}/>}</button></div><div className="roster-actions"><button className="button button-quiet" disabled={!connectedEditable} onClick={() => void createCharacter()}><Plus size={14}/> 새 캐릭터</button><label className="button button-quiet roster-import file-button">JSON 가져오기<input type="file" accept=".json,.coc.json,application/json" disabled={!connectedEditable} onChange={event => { void importCharacter(event.target.files?.[0]); event.target.value = ''; }}/></label>{isGM && <label className="npc-toggle"><input type="checkbox" checked={createNpc} onChange={event => setCreateNpc(event.target.checked)}/> NPC</label>}</div>{!rosterCollapsed && <div className="character-roster">{room.characters.map(character => <button className={`character-card ${character.id === characterEditing?.id ? 'active' : ''}`} key={character.id} onClick={() => openCharacter(character)}><span className="roster-avatar">{character.data.portrait ? <img src={character.data.portrait} alt=""/> : (character.data.name || '?').slice(0,1)}</span><span className="roster-main"><strong>{character.data.name || '이름 없는 인물'}</strong><small>{character.isNpc ? 'NPC' : character.ownerId === session.participant.id ? '내 캐릭터' : '캐릭터'} · HP {character.data.hp.current}/{character.data.hp.max}</small></span><span className={`approval-tag ${character.approved ? 'approved' : 'pending'}`}>{character.approved ? '확인됨' : '검토 대기'}</span></button>)}</div>}<p className="roster-help">인물을 누르면 넓은 시트 창이 열립니다. 제목을 드래그하거나 오른쪽 아래 모서리에서 크기를 조절할 수 있습니다.</p></>}
      </aside>
    </main>
    <footer className="tabletop-footer"><span>{connection === 'online' ? '진행 상태가 GM PC에 저장됩니다' : '연결 끊김 · 마지막 저장 상태 표시 중'}</span><span>최근 저장 {new Date(room.savedAt).toLocaleTimeString('ko-KR')}</span></footer>
    {characterEditing && characterDraft && <FloatingWindow title={characterEditing.data.name || '새 캐릭터 작성'} onClose={() => setCharacterEditing(null)} status={lastRoll && lastRoll.characterId === characterEditing.id ? <div className="sheet-roll-result" role="status"><RollResult message={lastRoll}/></div> : undefined}><div className="sheet-window-actions"><span className={`approval-tag ${characterEditing.approved ? 'approved' : 'pending'}`}>{characterEditing.approved ? '확인됨' : '검토 대기'}</span>{isGM && <><button className="button button-quiet" disabled={!connectedEditable} onClick={() => void setCharacter(characterEditing, { approved: !characterEditing.approved })}><Shield size={14}/>{characterEditing.approved ? '승인 해제' : '시트 승인'}</button><label>소유자<select value={characterEditing.ownerId || ''} disabled={!connectedEditable} onChange={event => void setCharacter(characterEditing, { ownerId: event.target.value || null })}><option value="">GM 관리</option>{room.participants.filter(person => person.role === 'player').map(person => <option key={person.id} value={person.id}>{person.nickname}</option>)}</select></label></>}{canEditCharacter && <><button className="button button-quiet" title="시트 파일 저장" disabled={busy} onClick={() => void exportCharacter(characterEditing)}><Download size={15}/> 파일 저장</button><button className="button button-quiet character-delete" disabled={!connectedEditable} onClick={() => setPendingDelete(characterEditing)}><Trash2 size={14}/> 인물 삭제</button><button className="button button-primary sheet-save" disabled={!connectedEditable} onClick={() => void setCharacter(characterEditing, { data: characterDraft })}><Check size={15}/> 시트 변경 저장</button></>}</div><CharacterEditor key={characterEditing.id + '-' + editorEpoch} initial={characterDraft} onChange={setCharacterDraft} onExport={() => void exportCharacter(characterEditing)} readOnly={!canEditCharacter || !connectedEditable} onRoll={(kind, key) => void roll(kind, key, characterEditing)} rollDisabled={!canRollCharacter || !connectedEditable}/>{isGM && <section className="field sheet-gm-note"><span>GM 전용 메모</span>
      <GmNote key={characterEditing.id} label="GM 인물 메모" saved={savedCharacter?.gmNotes || ''} maxLength={5000} onSave={gmNotes => setCharacter(characterEditing, { gmNotes })}/>
    </section>}</FloatingWindow>}
    {pendingImport && <WorkspaceDialog label="시트 가져오기 검토" className="import-dialog" busy={busy} onClose={() => setPendingImport(null)}><h2>시트 내용을 검토해 주세요</h2><p>{pendingImport.fileName}</p><div className="import-summary"><strong>{pendingImport.file.character.name || '이름 없는 인물'}</strong><br/>{pendingImport.file.character.occupation} · 나이 {pendingImport.file.character.age}<br/>기능 {Object.keys(pendingImport.file.character.skills).length}개 · HP {pendingImport.file.character.hp.current} · SAN {pendingImport.file.character.san.current}</div>{canEditCharacter && characterEditing && <p>업데이트 대상: {characterEditing.data.name}<br/>HP {characterEditing.data.hp.current} → {pendingImport.file.character.hp.current} · SAN {characterEditing.data.san.current} → {pendingImport.file.character.san.current}. 기존 소유권과 승인 상태를 유지합니다.</p>}<div className="dialog-actions"><button className="button button-quiet" disabled={busy} onClick={() => setPendingImport(null)}>취소</button>{canEditCharacter && <button className="button button-quiet" disabled={!connectedEditable} onClick={() => void acceptCharacterImport(true)}>선택한 시트 업데이트</button>}<button className="button button-primary" disabled={!connectedEditable} onClick={() => void acceptCharacterImport()}>이 캐릭터 가져오기</button></div></WorkspaceDialog>}
    {pendingMap && <WorkspaceDialog label="맵 가져오기 검토" className="map-import-dialog" busy={busy} onClose={() => setPendingMap(null)}>
      <MapImportPanel fileName={pendingMap.file.name} bundles={pendingMap.bundles} scenes={scenes} publishedId={room.activeSceneId}
        busy={busy} editable={connectedEditable} notice={notice} onCancel={() => setPendingMap(null)} onApply={target => void acceptMap(target)}/>
    </WorkspaceDialog>}
    {pendingDelete && <WorkspaceDialog label="인물 삭제 확인" busy={busy} onClose={() => setPendingDelete(null)}><h2>이 인물을 삭제할까요?</h2><p>{pendingDelete.data.name || '이름 없는 인물'}의 시트와 모든 장면의 연결된 토큰을 삭제합니다. 기존 대화와 판정 기록은 남습니다.</p><div className="dialog-actions"><button className="button button-quiet" disabled={busy} onClick={() => setPendingDelete(null)}>취소</button><button className="button button-primary" disabled={!connectedEditable} onClick={() => void deleteCharacter()}>삭제하기</button></div></WorkspaceDialog>}
    {pendingSceneDelete && <WorkspaceDialog label="장면 삭제 확인" busy={busy} onClose={() => setPendingSceneDelete(null)}><h2>이 장면을 삭제할까요?</h2><p>{pendingSceneDelete.name}의 도형·텍스트·토큰을 삭제합니다. {pendingSceneDelete.id === room.activeSceneId ? '다른 장면이 있으면 그 장면을 참가자에게 공개합니다.' : ''}</p><div className="dialog-actions"><button className="button button-quiet" disabled={busy} onClick={() => setPendingSceneDelete(null)}>취소</button><button className="button button-primary" disabled={!connectedEditable} onClick={() => void deleteScene()}>삭제하기</button></div></WorkspaceDialog>}
    {profileOpen && <WorkspaceDialog label="내 이름 변경" className="profile-dialog" busy={busy} onClose={() => setProfileOpen(false)}><form onSubmit={event => { event.preventDefault(); void renameProfile(); }}><h2>내 이름 변경</h2><label className="field"><span>참가자 이름</span><input aria-label="내 이름" required maxLength={80} value={nicknameDraft} onChange={event => setNicknameDraft(event.target.value)}/></label><div className="dialog-actions"><button type="button" className="button button-quiet" disabled={busy} onClick={() => setProfileOpen(false)}>취소</button><button type="submit" className="button button-primary" disabled={!connectedEditable || !nicknameDraft.trim()}>이름 저장</button></div></form></WorkspaceDialog>}
  </div>;
}

function RollResult({ message }: { message: Message }) {
  const roll = message.roll;
  if (!roll) return <p>{message.text}</p>;
  if ('expression' in roll) return <div className="dice-result"><strong>{roll.expression}</strong><span>{roll.values.join(' + ')} {roll.modifier ? `${roll.modifier > 0 ? '+' : '−'} ${Math.abs(roll.modifier)}` : ''} = {roll.total}</span></div>;
  return <div className={`roll-result ${roll.passed ? 'passed' : 'failed'}`}><strong>{message.label || '판정'} · {outcomeLabel(roll.outcome)}</strong><span>주사위 {roll.value} / 목표 {roll.target}</span><small>{difficultyLabel(roll.difficulty)} 난이도 {roll.passed ? '통과' : '실패'} · 기준 {roll.threshold} · {roll.modifier > 0 ? '보너스' : roll.modifier < 0 ? '페널티' : '일반'} 주사위 {Math.abs(roll.modifier)}</small></div>;
}

function Gate({ server, notice, setNotice, onSession }: { server: ServerInfo; notice: string; setNotice(value: string): void; onSession(next: Session): void }) {
  const initialInvite = new URLSearchParams(location.search).get('invite') || '';
  const [mode, setMode] = useState<'setup' | 'login' | 'join'>(initialInvite ? 'join' : !server.initialized ? 'setup' : new URLSearchParams(location.search).get('gm') === '1' ? 'login' : 'join');
  const [code, setCode] = useState(initialInvite), [nickname, setNickname] = useState(''), [password, setPassword] = useState(''), [recovery, setRecovery] = useState(''), [loading, setLoading] = useState(false);
  async function submit(event: React.FormEvent) { event.preventDefault(); setLoading(true); setNotice(''); try { const result = await api<SessionResponse>(mode === 'join' ? '/join' : mode === 'setup' ? '/setup' : '/login', undefined, json(mode === 'join' ? { invite: inviteCode(code), nickname, recoveryCode: recovery || undefined } : { nickname, password })); onSession({ ...result, role: mode === 'join' ? 'player' : 'gm' }); } catch (error) { setNotice((error as Error).message); } finally { setLoading(false); } }
  return <main className="gate-shell"><header className="gate-head"><span className="brand-mark">C</span><div><span className="eyebrow">CALL OF CTHULHU · 7TH EDITION</span><h1>현장 기록실</h1></div></header><div className="gate-body"><section className="gate-form"><span className="eyebrow">{mode === 'join' ? 'PLAYER ENTRY' : 'GM SERVER'}</span><h2>{mode === 'join' ? '조사에 참여하기' : mode === 'setup' ? '진행자 서버 설정' : '진행자 로그인'}</h2><p>{mode === 'join' ? '초대 코드 또는 전체 링크를 입력해 참가하세요.' : '이 PC에서 플레이 방과 장면, 기록을 관리합니다.'}</p><form onSubmit={event => void submit(event)}>{mode === 'join' ? <><label className="field"><span>초대 코드 또는 링크</span><input value={code} onChange={event => setCode(event.target.value)} required autoComplete="off"/></label><label className="field"><span>플레이어 이름</span><input value={nickname} onChange={event => setNickname(event.target.value)} required maxLength={80}/></label><label className="field"><span>개인 복구 코드 (재참여 시)</span><input value={recovery} onChange={event => setRecovery(event.target.value)}/></label></> : <>{mode === 'setup' && <label className="field"><span>진행자 이름</span><input value={nickname} onChange={event => setNickname(event.target.value)} required/></label>}<label className="field"><span>{mode === 'setup' ? '새 암호 (12자 이상)' : '암호'}</span><input type="password" value={password} onChange={event => setPassword(event.target.value)} minLength={mode === 'setup' ? 12 : 1} required autoComplete={mode === 'setup' ? 'new-password' : 'current-password'}/></label></>}<button className="button button-primary gate-submit" disabled={loading}>{loading ? '확인 중…' : mode === 'join' ? '방에 참여' : mode === 'setup' ? '서버 설정' : '로그인'}<ArrowRight size={16}/></button></form>{notice && <p className="gate-error" role="alert">{notice}</p>}<div className="gate-switch"><button onClick={() => { setNotice(''); setMode(mode === 'join' ? server.initialized ? 'login' : 'setup' : 'join'); }}>{mode === 'join' ? '진행자 로그인' : '초대 코드로 참여'}</button></div></section><aside className="server-facts"><span className="eyebrow">SERVER FILE</span><dl><div><dt>상태</dt><dd>실행 중</dd></div><div><dt>주소</dt><dd>{server.publicUrl || `${server.host}:${server.port}`}</dd></div><div><dt>저장 위치</dt><dd>{server.dataDir || '서버 설정에 따름'}</dd></div><div><dt>버전</dt><dd>{server.version}</dd></div></dl><a href="/builder/" className="builder-link">독립 캐릭터 제작기 <ArrowRight size={14}/></a></aside></div></main>;
}

function RoomDesk({ server, rooms, busy, waiting, notice, tunnelControl, onCreate, onOpen, onLogout }: { server: ServerInfo; rooms: RoomSummary[] | null; busy: boolean; waiting: boolean; notice: string; tunnelControl: React.ReactNode; onCreate(name: string): Promise<void>; onOpen(id: string): void; onLogout(): Promise<void> }) {
  const [name, setName] = useState('');
  return <main className="desk-shell">
    <header className="tabletop-header">
      <div className="brand-lockup"><span className="brand-mark">C</span><strong>진행자 서버</strong></div>
      <button className="icon-button" title="로그아웃" onClick={() => void onLogout()}><LogOut size={17}/></button>
    </header>
    <div className="desk-content">
      <section className="desk-title">
        <h1>{waiting ? '플레이 방 불러오는 중' : '플레이 방'}</h1>
        {waiting ? <a className="button button-quiet" href="./">방 목록으로 돌아가기</a> : <>
          <form className="create-room" onSubmit={event => {
            event.preventDefault();
            if (!busy && name.trim()) void onCreate(name.trim());
          }}>
            <input aria-label="새 방 이름" value={name} maxLength={100} onChange={event => setName(event.target.value)} placeholder="새 방 이름"/>
            <button className="button button-primary" disabled={busy || !name.trim()}>방 만들기</button>
          </form>
          <section className="saved-rooms" aria-labelledby="saved-rooms-title">
            <h2 id="saved-rooms-title">저장된 방</h2>
            {rooms === null ? <p>방 목록을 불러오는 중입니다.</p> : rooms.length === 0 ? <p>저장된 방이 없습니다.</p> :
              <ul>{rooms.map(room => <li key={room.id}>
                <button type="button" disabled={busy} onClick={() => onOpen(room.id)}>
                  <span><strong>{room.name}</strong><time dateTime={room.updatedAt}>{new Date(room.updatedAt).toLocaleString('ko-KR')}</time></span>
                  <ArrowRight size={16} aria-hidden="true"/>
                </button>
              </li>)}</ul>}
          </section>
        </>}
        {notice && <p role="alert">{notice}</p>}
      </section>
      <aside className="desk-aside">
        <h2>서버 정보</h2>
        <dl>
          <div><dt>접속 주소</dt><dd>{server.publicUrl || `${server.host}:${server.port}`}</dd></div>
          <div><dt>데이터</dt><dd>{server.dataDir || '서버 설정에 따름'}</dd></div>
        </dl>
        {tunnelControl}
        <a href="/builder/" className="builder-link">캐릭터 제작기 열기</a>
      </aside>
    </div>
  </main>;
}

createRoot(document.getElementById('root')!).render(<App/>);
