import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Crosshair, Download, FileImage, Grid2X2, Hand, ImagePlus, Layers2, Move, Pencil, Plus, ZoomIn, ZoomOut, Trash2 } from 'lucide-react';
import type { Character, MapObject, MapPoint, Participant, Scene, Token } from '@coc/shared';
import './map-board.css';

export interface MapBoardProps {
  scene: Scene | null;
  isGM: boolean;
  participantId: string;
  connected: boolean;
  busy?: boolean;
  characters: Character[];
  assetUrls: Record<string, string>;
  onSaveScene: (scene: Scene) => Promise<boolean>;
  onChangeToken: (token: Token, changes: Partial<Pick<Token, 'x' | 'y' | 'size' | 'color' | 'layer' | 'ownerId' | 'characterId'>>) => Promise<boolean>;
  onUploadBackground: (file: File) => Promise<void>;
  onUploadObjectImage: (file: File) => Promise<void>;
  onExportMap: (scene: Scene) => Promise<void>;
  participants?: Participant[];
  resetKey?: number;
  sceneSettings?: React.ReactNode;
}

type Tool = 'select' | 'hand' | 'rect' | 'line' | 'text' | 'path';
type Point = { x: number; y: number };
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function MapBoard({ scene, isGM, participantId, connected, busy = false, characters, assetUrls, onSaveScene, onChangeToken, onUploadBackground, onUploadObjectImage, onExportMap, participants = [], resetKey = 0, sceneSettings }: MapBoardProps) {
  const [selectedId, setSelectedId] = useState('');
  const [tool, setTool] = useState<Tool>('select');
  const [zoom, setZoom] = useState(1);
  const [preview, setPreview] = useState<Scene | null>(null);
  const [layerDraft, setLayerDraft] = useState<'public' | 'gm'>('public');
  const [rotationDraft, setRotationDraft] = useState('0');
  const opacityDirtyRef = useRef(false);
  const zoomRef = useRef(zoom);
  const spaceHeldRef = useRef(false);
  const viewportRef = useRef<HTMLDivElement>(null);
  const gestureRef = useRef<{ kind: 'move' | 'resize' | 'draw' | 'rotate' | 'pan'; id?: string; start: Point; initial?: MapObject | Token; points?: MapPoint[]; origin: Point; pointerId: number; moved?: boolean; latest?: Point; lastClient?: Point; frame?: number; base?: Scene } | null>(null);
  const sceneMarkerRef = useRef({ id: scene?.id, version: scene?.version, resetKey });
  const activeScene = scene && preview?.id === scene.id ? preview : scene;
  const selectedObject = activeScene?.objects.find(item => item.id === selectedId);
  const selectedToken = activeScene?.tokens.find(item => item.id === selectedId);
  const interactive = connected && !busy;
  const canEdit = interactive && isGM && !!scene;
  const background = activeScene?.backgroundAssetId ? assetUrls[activeScene.backgroundAssetId] : undefined;
  const visibleObjects = useMemo(() => activeScene?.objects.filter(object => isGM || object.layer === 'public') ?? [], [activeScene, isGM]);
  const visibleTokens = useMemo(() => activeScene?.tokens.filter(token => isGM || token.layer === 'public') ?? [], [activeScene, isGM]);

  // Keep pointer gestures alive across authoritative updates. Their final patch is
  // applied to the latest scene so concurrent additions are retained.
  useEffect(() => {
    const previous = sceneMarkerRef.current;
    const sceneChanged = previous.id !== scene?.id || previous.resetKey !== resetKey;
    const versionChanged = previous.version !== scene?.version;
    const gesture = gestureRef.current;
    const gestureStillValid = !!gesture && gesture.base?.id === scene?.id && (!gesture.id || !!scene?.objects.some(o => o.id === gesture.id) || !!scene?.tokens.some(t => t.id === gesture.id));
    if (sceneChanged || versionChanged && !gestureStillValid) {
      if (gesture?.frame !== undefined) cancelAnimationFrame(gesture.frame);
      gestureRef.current = null;
      setPreview(null);
    }
  }, [scene?.id, scene?.version, resetKey]);
  useEffect(() => {
    const previous = sceneMarkerRef.current;
    const sceneChanged = previous.id !== scene?.id || previous.resetKey !== resetKey;
    const versionChanged = previous.version !== scene?.version;
    if (sceneChanged || (versionChanged && selectedId && scene && !scene.objects.some(item => item.id === selectedId) && !scene.tokens.some(item => item.id === selectedId))) setSelectedId('');
    sceneMarkerRef.current = { id: scene?.id, version: scene?.version, resetKey };
  }, [scene?.id, scene?.version, scene?.objects, scene?.tokens, resetKey, selectedId]);
  useEffect(() => { if (!connected) { if (gestureRef.current?.frame !== undefined) cancelAnimationFrame(gestureRef.current.frame); setPreview(null); gestureRef.current = null; } }, [connected]);
  useEffect(() => { const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { if (gestureRef.current?.frame !== undefined) cancelAnimationFrame(gestureRef.current.frame); gestureRef.current = null; setPreview(null); setTool('select'); } if (event.code === 'Space') { const target = event.target as HTMLElement | null; if (target?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName ?? '')) return; event.preventDefault(); spaceHeldRef.current = true; viewportRef.current?.classList.add('space-pan'); } }; const onUp = (event: KeyboardEvent) => { if (event.code === 'Space') { spaceHeldRef.current = false; viewportRef.current?.classList.remove('space-pan'); } }; const onBlur = () => { spaceHeldRef.current = false; viewportRef.current?.classList.remove('space-pan'); }; window.addEventListener('keydown', onKey); window.addEventListener('keyup', onUp); window.addEventListener('blur', onBlur); return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('keyup', onUp); window.removeEventListener('blur', onBlur); }; }, []);
  useEffect(() => { setLayerDraft(selectedObject?.layer ?? selectedToken?.layer ?? 'public'); }, [selectedId, selectedObject?.layer, selectedToken?.layer]);
  useEffect(() => { if (document.activeElement?.getAttribute('data-testid') !== 'map-object-rotation') setRotationDraft(String(Math.round(selectedObject?.rotation ?? 0))); }, [selectedId, selectedObject?.rotation]);
  zoomRef.current = zoom;
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onNativeWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.08 : 1 / 1.08;
      const oldZoom = zoomRef.current;
      const nextZoom = clamp(oldZoom * factor, .25, 3);
      const bounds = viewport.getBoundingClientRect();
      const paddingX = Number.parseFloat(getComputedStyle(viewport).paddingLeft) || 0, paddingY = Number.parseFloat(getComputedStyle(viewport).paddingTop) || 0;
      const px = event.clientX - bounds.left - paddingX + viewport.scrollLeft, py = event.clientY - bounds.top - paddingY + viewport.scrollTop;
      setZoom(nextZoom);
      zoomRef.current = nextZoom;
      requestAnimationFrame(() => { viewport.scrollLeft = paddingX + px * nextZoom / oldZoom - (event.clientX - bounds.left); viewport.scrollTop = paddingY + py * nextZoom / oldZoom - (event.clientY - bounds.top); });
    };
    viewport.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', onNativeWheel);
  }, []);

  const localPoint = (event: React.PointerEvent | PointerEvent): Point => {
    const svg = viewportRef.current?.querySelector('svg');
    if (!svg) return { x: 0, y: 0 };
    const point = svg.createSVGPoint(); point.x = event.clientX; point.y = event.clientY;
    const matrix = svg.getScreenCTM();
    const local = matrix ? point.matrixTransform(matrix.inverse()) : { x: 0, y: 0 };
    return { x: local.x, y: local.y };
  };
  const snap = (point: Point) => activeScene?.grid.enabled && activeScene.grid.snap !== false
    ? { x: Math.round(point.x / activeScene.grid.size) * activeScene.grid.size, y: Math.round(point.y / activeScene.grid.size) * activeScene.grid.size }
    : point;
  const updatePreview = (next: Scene) => setPreview(next);
  async function commitScene(next: Scene) {
    setPreview(next);
    const ok = await onSaveScene(next);
    if (!ok) setPreview(null);
  }
  function startEntity(event: React.PointerEvent<SVGElement>, entity: MapObject | Token, isToken: boolean, mode: 'move' | 'resize' | 'rotate' = 'move') {
    if (tool === 'hand' || event.button === 1 || event.button === 2 || event.buttons === 2 || spaceHeldRef.current) { event.preventDefault(); event.stopPropagation(); const svg = event.currentTarget.ownerSVGElement; const point = localPoint(event); gestureRef.current = { kind: 'pan', start: point, origin: point, pointerId: event.pointerId, lastClient: { x: event.clientX, y: event.clientY }, base: scene ?? undefined }; svg?.setPointerCapture?.(event.pointerId); return; }
    if (tool !== 'select' && mode === 'move') return;
    event.stopPropagation(); setSelectedId(entity.id);
    if (mode === 'move' && tool !== 'select') return;
    if (isToken && !isGM && (entity as Token).ownerId !== participantId) return;
    if (!interactive || (!isGM && !isToken)) return;
    const point = localPoint(event); const svg = event.currentTarget.ownerSVGElement;
    svg?.setPointerCapture?.(event.pointerId);
    gestureRef.current = { kind: mode, id: entity.id, start: point, origin: point, initial: structuredClone(entity), pointerId: event.pointerId, base: scene ?? undefined };
  }
  function startDraw(event: React.PointerEvent<SVGSVGElement>) {
    const pan = tool === 'hand' || event.button === 1 || event.button === 2 || event.buttons === 2 || spaceHeldRef.current;
    if (pan) { event.preventDefault(); const point = localPoint(event); gestureRef.current = { kind: 'pan', start: point, origin: point, pointerId: event.pointerId, lastClient: { x: event.clientX, y: event.clientY }, base: scene ?? undefined }; event.currentTarget.setPointerCapture(event.pointerId); return; }
    if (tool === 'select' && event.target !== event.currentTarget && !(event.target instanceof SVGElement && event.target.hasAttribute('data-map-draw-through'))) return;
    setSelectedId('');
    if (!canEdit || !activeScene || tool === 'select') return;
    const point = snap(localPoint(event));
    gestureRef.current = { kind: 'draw', start: point, origin: point, points: [point], pointerId: event.pointerId, base: scene ?? undefined };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function movePointer(event: React.PointerEvent<SVGSVGElement>) {
    const gesture = gestureRef.current; if (!gesture || !activeScene) return;
    const at = snap(localPoint(event)); gesture.moved = true; gesture.latest = at;
    if (gesture.kind === 'pan') { const viewport = viewportRef.current; if (viewport && gesture.lastClient) { viewport.scrollLeft -= event.clientX - gesture.lastClient.x; viewport.scrollTop -= event.clientY - gesture.lastClient.y; } gesture.lastClient = { x: event.clientX, y: event.clientY }; return; }
    if (gesture.frame !== undefined) return;
    gesture.frame = requestAnimationFrame(() => { gesture.frame = undefined; if (gestureRef.current === gesture && gesture.latest) applyGestureAt(gesture, gesture.latest); });
  }
  function applyGestureAt(gesture: NonNullable<typeof gestureRef.current>, at: Point) {
    if (!activeScene) return;
    if (gesture.kind === 'rotate' && gesture.initial && !('size' in gesture.initial)) {
      const obj = gesture.initial as MapObject; const center = { x: obj.x + obj.width / 2, y: obj.y + obj.height / 2 };
      const a0 = Math.atan2(gesture.origin.y - center.y, gesture.origin.x - center.x), a1 = Math.atan2(at.y - center.y, at.x - center.x);
      updatePreview({ ...(scene ?? activeScene), objects: (scene ?? activeScene).objects.map(item => item.id === obj.id ? { ...obj, rotation: obj.rotation + (a1 - a0) * 180 / Math.PI } : item) }); return;
    }
    if (gesture.kind === 'draw') {
      const points = gesture.points ?? [gesture.start];
      gesture.points = tool === 'path' ? [...points, at] : [gesture.start, at];
      const xs = gesture.points.map(point => point.x), ys = gesture.points.map(point => point.y);
      const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
      const drawType: MapObject['type'] = tool === 'path' ? 'path' : tool === 'line' ? 'line' : tool === 'rect' || tool === 'text' ? tool : 'line';
      const object: MapObject = { id: 'preview-draw', type: drawType, layer: layerDraft, x: left, y: top, width: right - left, height: bottom - top, rotation: 0, color: '#c9d3ae', text: tool === 'text' ? '새 메모' : '', opacity: drawType === 'rect' ? .35 : 1, points: tool === 'line' || tool === 'path' ? gesture.points : undefined };
      updatePreview({ ...activeScene, objects: [...activeScene.objects.filter(item => item.id !== 'preview-draw'), object] }); return;
    }
    if (!gesture.id || !gesture.initial) return;
    const dx = at.x - gesture.origin.x, dy = at.y - gesture.origin.y;
    const initial = gesture.initial;
    if ('size' in initial) {
      const token = initial as Token;
      const next = gesture.kind === 'resize' ? { ...token, size: clamp(token.size + Math.max(dx, dy) * 2, 24, 1000) } : { ...token, x: token.x + dx, y: token.y + dy };
      updatePreview({ ...activeScene, tokens: activeScene.tokens.map(item => item.id === token.id ? next : item) });
    } else {
      const object = initial as MapObject;
      const angle = -object.rotation * Math.PI / 180, localDx = dx * Math.cos(angle) - dy * Math.sin(angle), localDy = dx * Math.sin(angle) + dy * Math.cos(angle);
      const nextSize = gesture.kind === 'resize' ? { width: Math.max(12, object.width + localDx), height: Math.max(12, object.height + localDy) } : null;
      const next = gesture.kind === 'resize' && nextSize
        ? { ...object, ...nextSize, ...(object.points ? { points: object.points.map(p => ({ x: object.x + (p.x - object.x) * nextSize.width / Math.max(1, object.width), y: object.y + (p.y - object.y) * nextSize.height / Math.max(1, object.height) })) } : {}) }
        : { ...object, x: object.x + dx, y: object.y + dy, ...(object.points ? { points: object.points.map(p => ({ x: p.x + dx, y: p.y + dy })) } : {}) };
      updatePreview({ ...activeScene, objects: activeScene.objects.map(item => item.id === object.id ? next : item) });
    }
  }
  async function endPointer(event: React.PointerEvent<SVGSVGElement>) {
    const gesture = gestureRef.current; gestureRef.current = null;
    if (gesture?.frame !== undefined) cancelAnimationFrame(gesture.frame);
    if (!gesture || !activeScene || !scene || !connected) { setPreview(null); return; }
    const finalPoint = snap(localPoint(event));
    if (finalPoint.x !== gesture.start.x || finalPoint.y !== gesture.start.y) gesture.moved = true;
    if (gesture.kind === 'draw') {
      if (!gesture.moved && tool !== 'rect' && tool !== 'text') { setPreview(null); return; }
      const points = gesture.points ?? [gesture.start];
      const finalPoints = tool === 'path' ? [...points, finalPoint] : [gesture.start, finalPoint];
      const xs = finalPoints.map(point => point.x), ys = finalPoints.map(point => point.y);
      const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
      const drawType: MapObject['type'] = tool === 'path' ? 'path' : tool === 'line' ? 'line' : tool === 'rect' || tool === 'text' ? tool : 'line';
      const previewObject: MapObject = { id: 'preview-draw', type: drawType, layer: layerDraft, x: left, y: top, width: right - left, height: bottom - top, rotation: 0, color: '#c9d3ae', text: tool === 'text' ? '새 메모' : '', opacity: drawType === 'rect' ? .35 : 1, points: tool === 'line' || tool === 'path' ? finalPoints : undefined };
      if (!gesture.moved && (previewObject.type === 'rect' || previewObject.type === 'text')) { previewObject.width = previewObject.type === 'rect' ? 200 : 220; previewObject.height = previewObject.type === 'rect' ? 100 : 48; }
      const object = { ...previewObject, id: crypto.randomUUID(), ...(previewObject.type === 'text' ? { text: window.prompt('텍스트를 입력하세요', '새 메모') || '새 메모' } : {}) };
      const clean = { ...scene, objects: [...scene.objects, object] };
      setSelectedId(object.id); await commitScene(clean); return;
    }
    const initial = gesture.initial;
    if (!initial || !gesture.id) { setPreview(null); return; }
    if ('size' in initial) {
      if (!gesture.moved) { setPreview(null); return; }
      const token = initial as Token;
      const dx = finalPoint.x - gesture.origin.x, dy = finalPoint.y - gesture.origin.y;
      const isResize = gesture.kind === 'resize';
      const changes = isResize && isGM
        ? { size: clamp(token.size + Math.max(dx, dy) * 2, 24, 1000) }
        : { x: token.x + dx, y: token.y + dy };
      setPreview({ ...scene, tokens: scene.tokens.map(item => item.id === token.id ? { ...item, ...changes } : item) });
      if (!await onChangeToken(token, changes)) setPreview(null);
    } else {
      const object = initial as MapObject;
      const dx = finalPoint.x - gesture.origin.x, dy = finalPoint.y - gesture.origin.y;
      const angle = -object.rotation * Math.PI / 180, localDx = dx * Math.cos(angle) - dy * Math.sin(angle), localDy = dx * Math.sin(angle) + dy * Math.cos(angle);
      const updated = gesture.kind === 'rotate' ? { ...object, rotation: object.rotation + (Math.atan2(finalPoint.y - object.y - object.height / 2, finalPoint.x - object.x - object.width / 2) - Math.atan2(gesture.origin.y - object.y - object.height / 2, gesture.origin.x - object.x - object.width / 2)) * 180 / Math.PI }
        : gesture.kind === 'resize'
        ? { ...object, width: Math.max(12, object.width + localDx), height: Math.max(12, object.height + localDy), ...(object.points ? { points: object.points.map(point => ({ x: object.x + (point.x - object.x) * Math.max(12, object.width + localDx) / Math.max(1, object.width), y: object.y + (point.y - object.y) * Math.max(12, object.height + localDy) / Math.max(1, object.height) })) } : {}) }
        : { ...object, x: object.x + dx, y: object.y + dy, ...(object.points ? { points: object.points.map(point => ({ x: point.x + dx, y: point.y + dy })) } : {}) };
      if (!gesture.moved) { setPreview(null); return; }
      const latestScene = scene;
      await commitScene({ ...latestScene, objects: latestScene.objects.map(item => item.id === object.id ? updated : item) });
    }
  }
  async function saveInspector(changes: Partial<MapObject>) {
    if (!activeScene || !selectedObject || !canEdit) return;
    await commitScene({ ...activeScene, objects: activeScene.objects.map(item => item.id === selectedObject.id ? { ...item, ...changes } : item) });
  }
  async function changeLayer(layer: 'public' | 'gm') {
    setLayerDraft(layer);
    if (!activeScene || !connected) return;
    if (selectedObject && canEdit) await commitScene({ ...activeScene, objects: activeScene.objects.map(item => item.id === selectedObject.id ? { ...item, layer } : item) });
    else if (selectedToken && isGM) await commitScene({ ...activeScene, tokens: activeScene.tokens.map(item => item.id === selectedToken.id ? { ...item, layer } : item) });
  }
  async function removeSelected() {
    if (!activeScene || !canEdit || (!selectedObject && !selectedToken)) return;
    const id = selectedId; setSelectedId('');
    await commitScene({ ...activeScene, objects: activeScene.objects.filter(item => item.id !== id), tokens: activeScene.tokens.filter(item => item.id !== id) });
  }
  async function fitBackground() {
    if (!activeScene || !background || !canEdit) return;
    const image = new Image(); image.src = background;
    await image.decode().catch(() => undefined);
    if (image.naturalWidth && image.naturalHeight) await commitScene({ ...activeScene, width: image.naturalWidth, height: image.naturalHeight });
  }
  const setGrid = (enabled: boolean) => activeScene && void commitScene({ ...activeScene, grid: { ...activeScene.grid, enabled } });

  return <section className="map-column map-board" data-testid="map-board">
    <div className="map-toolbar"><div className="map-tool-status"><Crosshair size={15}/><span>{activeScene?.name || '장면을 준비하세요'}</span></div><div className="map-actions"><button className="icon-button" aria-label="축소" data-testid="map-zoom-out" onClick={() => setZoom(value => clamp(value - .1, .25, 3))}><ZoomOut size={16}/></button><span className="zoom-value" data-testid="map-zoom-value">{Math.round(zoom * 100)}%</span><button className="icon-button" aria-label="확대" data-testid="map-zoom-in" onClick={() => setZoom(value => clamp(value + .1, .25, 3))}><ZoomIn size={16}/></button><button className="icon-button" data-testid="map-zoom-reset" onClick={() => setZoom(1)}>1:1</button>{isGM && activeScene && <button className="button button-quiet compact-button" data-testid="map-export-zip" onClick={() => void onExportMap(activeScene)}><Download size={14}/> 맵 ZIP 저장</button>}</div></div>
    {!isGM && <div className="map-board-tools"><button className={tool === 'select' ? 'selected' : ''} data-testid="map-tool-select" onClick={() => setTool('select')}><Move size={14}/> 선택</button><button className={tool === 'hand' ? 'selected' : ''} data-testid="map-tool-hand" onClick={() => setTool('hand')}><Hand size={14}/> 이동</button></div>}
    {isGM && <div className="map-board-tools">{sceneSettings}<button className={tool === 'select' ? 'selected' : ''} data-testid="map-tool-select" onClick={() => setTool('select')}><Move size={14}/> 선택</button><button className={tool === 'hand' ? 'selected' : ''} data-testid="map-tool-hand" onClick={() => setTool('hand')}><Hand size={14}/> 이동</button><button data-testid="map-tool-rect" disabled={!interactive} className={tool === 'rect' ? 'selected' : ''} onClick={() => setTool('rect')}><Plus size={14}/> 도형 그리기</button><button data-testid="map-tool-line" disabled={!interactive} className={tool === 'line' ? 'selected' : ''} onClick={() => setTool('line')}>／ 선 그리기</button><button data-testid="map-tool-pen" disabled={!interactive} className={tool === 'path' ? 'selected' : ''} onClick={() => setTool('path')}><Pencil size={14}/> 자유 그리기</button><button data-testid="map-tool-text" disabled={!interactive} className={tool === 'text' ? 'selected' : ''} onClick={() => setTool('text')}>T 텍스트</button><label className="map-board-upload"><ImagePlus size={14}/> 배경 이미지<input data-testid="map-background-upload" type="file" accept="image/png,image/jpeg,image/webp" disabled={!interactive} onChange={event => { const file = event.target.files?.[0]; if (file) void onUploadBackground(file); event.currentTarget.value = ''; }}/></label><label className="map-board-upload"><FileImage size={14}/> 오브젝트 이미지<input data-testid="map-object-upload" type="file" accept="image/png,image/jpeg,image/webp" disabled={!interactive} onChange={event => { const file = event.target.files?.[0]; if (file) void onUploadObjectImage(file); event.currentTarget.value = ''; }}/></label>{background && <button data-testid="map-fit-background" onClick={() => void fitBackground()} disabled={!canEdit}>원본 크기로 맞춤</button>}</div>}
    <div className={`map-viewport ${tool === 'hand' ? 'hand-pan' : ''}`} ref={viewportRef} data-testid="map-viewport" onContextMenu={event => event.preventDefault()}>
      {activeScene ? <svg className="map-stage" style={{ width: `${zoom * 100}%` }} viewBox={`0 0 ${activeScene.width} ${activeScene.height}`} role="application" aria-label={`${activeScene.name} 지도`} data-testid="map-canvas" onPointerDown={startDraw} onPointerMove={movePointer} onPointerUp={event => void endPointer(event)} onPointerCancel={() => { if (gestureRef.current?.frame !== undefined) cancelAnimationFrame(gestureRef.current.frame); gestureRef.current = null; setPreview(null); }}>
        <defs><pattern id={`map-grid-${activeScene.id}`} width={activeScene.grid.size} height={activeScene.grid.size} patternUnits="userSpaceOnUse"><path d={`M ${activeScene.grid.size} 0 L 0 0 0 ${activeScene.grid.size}`} fill="none" stroke={activeScene.grid.color || 'var(--color-ink-2)'} strokeOpacity=".26" strokeWidth="1"/></pattern></defs>
        <rect data-map-draw-through="" width={activeScene.width} height={activeScene.height} fill="var(--color-map-canvas)" pointerEvents="none"/>{background && <image data-map-draw-through="" href={background} x="0" y="0" width={activeScene.width} height={activeScene.height} preserveAspectRatio="xMidYMid meet" pointerEvents="none"/>}
        {activeScene.grid.enabled && <rect width={activeScene.width} height={activeScene.height} fill={`url(#map-grid-${activeScene.id})`} pointerEvents="none"/>}
        {visibleObjects.map(object => <g key={object.id} data-testid={`map-object-${object.id}`} style={{ opacity: (object.opacity ?? 1) * (object.layer === 'gm' ? .82 : 1) }} transform={`rotate(${object.rotation} ${object.x + object.width / 2} ${object.y + object.height / 2})`} onPointerDown={event => startEntity(event, object, false)} className={`map-object ${object.layer === 'gm' ? 'gm-layer' : ''} ${selectedId === object.id ? 'selected' : ''}`}>
          {object.type === 'rect' && <rect x={object.x} y={object.y} width={object.width} height={object.height} fill={object.opacity === undefined ? `${object.color}22` : object.color} stroke={object.color} strokeWidth="3" rx="3"/>}
          {object.type === 'line' && <polyline points={(object.points?.length ? object.points : [{ x: object.x, y: object.y }, { x: object.x + object.width, y: object.y + object.height }]).map(p => `${p.x},${p.y}`).join(' ')} fill="none" stroke={object.color} strokeWidth="4"/>}
          {object.type === 'path' && tool === 'select' && <rect x={object.x} y={object.y} width={object.width} height={object.height} fill="transparent" pointerEvents="all"/>}
          {(object.type === 'path' || object.type === 'line') && tool === 'select' && <polyline points={(object.points?.length ? object.points : [{ x: object.x, y: object.y }, { x: object.x + object.width, y: object.y + object.height }]).map(p => `${p.x},${p.y}`).join(' ')} fill="none" stroke="transparent" strokeWidth="24" vectorEffect="non-scaling-stroke" pointerEvents="stroke"/>}
          {object.type === 'path' && <polyline points={(object.points || []).map(p => `${p.x},${p.y}`).join(' ')} fill="none" stroke={object.color} strokeWidth="5" strokeLinecap="round" strokeLinejoin="round"/>}
          {object.type === 'text' && <><rect x={object.x} y={object.y} width={object.width} height={object.height} fill={`${object.color}18`} stroke={object.color}/><text x={object.x + 8} y={object.y + object.height / 2 + 6} fill={object.color} fontSize="20">{object.text}</text></>}
          {object.type === 'image' && <>{object.assetId && assetUrls[object.assetId] && <image href={assetUrls[object.assetId]} x={object.x} y={object.y} width={object.width} height={object.height} preserveAspectRatio="xMidYMid meet"/>}<rect x={object.x} y={object.y} width={object.width} height={object.height} fill="transparent" stroke={selectedId === object.id ? 'var(--color-warning)' : object.color} strokeWidth={selectedId === object.id ? 3 : 0}/></>}
        </g>)}
        {visibleTokens.map(token => { const character = characters.find(person => person.id === token.characterId); const owned = isGM || token.ownerId === participantId; const name = character?.data.name || token.name; const img = token.assetId ? assetUrls[token.assetId] : character?.data.portrait; return <g key={token.id} data-testid={`map-token-${token.id}`} transform={`translate(${token.x},${token.y})`} onPointerDown={event => startEntity(event, token, true)} className={`map-token ${selectedId === token.id ? 'selected' : ''} ${owned ? 'movable' : 'read-only'}`}>
          <defs><clipPath id={`token-clip-${token.id}`}><circle r={token.size / 2 - 3}/></clipPath></defs>
          <circle r={token.size / 2} fill={img ? 'var(--color-paper-3)' : `${token.color}dd`} stroke={selectedId === token.id ? 'var(--color-warning)' : 'var(--color-sheet-2)'} strokeWidth={selectedId === token.id ? 5 : 3}/>{img && <image href={img} x={-token.size / 2 + 3} y={-token.size / 2 + 3} width={token.size - 6} height={token.size - 6} preserveAspectRatio="xMidYMid slice" clipPath={`url(#token-clip-${token.id})`}/>}
          {!img && <text textAnchor="middle" y={token.size * .1} fill="var(--color-ink-on-sheet)" fontSize={Math.max(10, token.size * .31)} fontWeight="700">{name.slice(0, 2)}</text>}
          <text className="map-token-name" textAnchor="middle" y={token.size / 2 + token.size * .36} fill="var(--color-ink)" fontSize={Math.max(10, token.size * .25)}>{name}</text><text className="map-token-detail" textAnchor="middle" y={token.size / 2 + token.size * .65} fill="var(--color-ink-2)" fontSize={Math.max(8, token.size * .19)}>{character?.data.occupation || (token.ownerId ? `소유 ${token.ownerId === participantId ? '나' : ''}` : 'GM 관리')}{character ? ` · HP ${character.data.hp.current}/${character.data.hp.max}` : ''}</text>
        </g>; })}
        {selectedObject && isGM && <g transform={`rotate(${selectedObject.rotation} ${selectedObject.x + selectedObject.width / 2} ${selectedObject.y + selectedObject.height / 2})`} data-testid="map-object-resize-overlay"><line x1={selectedObject.x + selectedObject.width / 2} y1={selectedObject.y - 8} x2={selectedObject.x + selectedObject.width / 2} y2={selectedObject.y - 34} stroke="var(--color-warning)" strokeWidth="2"/><circle className="map-rotate-handle" data-testid="map-object-rotate" cx={selectedObject.x + selectedObject.width / 2} cy={selectedObject.y - 38} r="9" onPointerDown={event => startEntity(event, selectedObject, false, 'rotate')}/><rect className="map-resize-handle" data-testid="map-object-resize" x={selectedObject.x + selectedObject.width - 7} y={selectedObject.y + selectedObject.height - 7} width="14" height="14" onPointerDown={event => startEntity(event, selectedObject, false, 'resize')}/></g>}
        {selectedToken && isGM && <g transform={`translate(${selectedToken.x},${selectedToken.y})`} data-testid="map-token-resize-overlay"><circle className="map-resize-handle" data-testid="map-token-resize" cx={selectedToken.size / 2} cy="0" r="8" onPointerDown={event => startEntity(event, selectedToken, true, 'resize')}/></g>}
      </svg> : <div className="empty-map">장면을 선택하면 지도가 표시됩니다.</div>}
    </div>
    <div className="map-footer"><span><Grid2X2 size={14}/>{activeScene?.grid.enabled ? `격자 ${activeScene.grid.size}px` : '격자 숨김'}</span><span><Layers2 size={14}/>{isGM ? '공개 레이어 · GM 레이어 포함' : '공개 레이어'}</span><span className="map-foot-spacer"/>{activeScene && isGM && <><label><input data-testid="map-grid-toggle" type="checkbox" checked={activeScene.grid.enabled} disabled={!interactive} onChange={event => setGrid(event.target.checked)}/> 격자 표시</label><label><input data-testid="map-grid-snap" type="checkbox" checked={activeScene.grid.snap !== false} disabled={!interactive || !activeScene.grid.enabled} onChange={event => void commitScene({ ...activeScene, grid: { ...activeScene.grid, snap: event.target.checked } })}/> 격자에 맞춤</label><label>레이어 <select data-testid="map-layer-select" value={layerDraft} disabled={!selectedObject && !selectedToken || !interactive} onChange={event => void changeLayer(event.target.value as 'public' | 'gm')}><option value="public">공개</option><option value="gm">GM 전용</option></select></label></>}</div>
    {selectedObject && isGM && <div className="object-inspector" data-testid="map-inspector"><strong>선택한 오브젝트</strong><label>X<input data-testid="map-object-x" type="number" value={Math.round(selectedObject.x)} disabled={!interactive} onChange={event => setPreview({ ...activeScene!, objects: activeScene!.objects.map(item => item.id === selectedId ? { ...item, x: Number(event.target.value) } : item) })} onBlur={() => activeScene && void commitScene(activeScene)}/></label><label>Y<input data-testid="map-object-y" type="number" value={Math.round(selectedObject.y)} disabled={!interactive} onChange={event => setPreview({ ...activeScene!, objects: activeScene!.objects.map(item => item.id === selectedId ? { ...item, y: Number(event.target.value) } : item) })} onBlur={() => activeScene && void commitScene(activeScene)}/></label><label>크기<input data-testid="map-object-width" type="number" min="12" value={Math.round(selectedObject.width)} disabled={!interactive} onChange={event => setPreview({ ...activeScene!, objects: activeScene!.objects.map(item => item.id === selectedId ? { ...item, width: Number(event.target.value) } : item) })} onBlur={() => activeScene && void commitScene(activeScene)}/></label><label>높이<input data-testid="map-object-height" type="number" min="12" value={Math.round(selectedObject.height)} disabled={!interactive} onChange={event => setPreview({ ...activeScene!, objects: activeScene!.objects.map(item => item.id === selectedId ? { ...item, height: Number(event.target.value) } : item) })} onBlur={() => activeScene && void commitScene(activeScene)}/></label><label>회전<input data-testid="map-object-rotation" type="number" value={rotationDraft} disabled={!interactive} onChange={event => { setRotationDraft(event.target.value); if (event.target.value !== '' && Number.isFinite(Number(event.target.value))) setPreview({ ...activeScene!, objects: activeScene!.objects.map(item => item.id === selectedId ? { ...item, rotation: Number(event.target.value) } : item) }); }} onBlur={() => { if (activeScene) { const rotation = Number(rotationDraft); if (Number.isFinite(rotation)) { const next = { ...activeScene, objects: activeScene.objects.map(item => item.id === selectedId ? { ...item, rotation } : item) }; setPreview(next); void commitScene(next); } } }}/></label><label>불투명도<input data-testid="map-object-opacity" type="range" min="0" max="1" step="0.01" value={selectedObject.opacity ?? 1} disabled={!interactive} onChange={event => { opacityDirtyRef.current = true; setPreview({ ...activeScene!, objects: activeScene!.objects.map(item => item.id === selectedId ? { ...item, opacity: Number(event.target.value) } : item) }); }} onPointerUp={() => { if (opacityDirtyRef.current && activeScene) { opacityDirtyRef.current = false; void commitScene(activeScene); } }} onBlur={() => { if (opacityDirtyRef.current && activeScene) { opacityDirtyRef.current = false; void commitScene(activeScene); } }}/></label><label>내용<input value={selectedObject.text} disabled={!interactive} onChange={event => setPreview({ ...activeScene!, objects: activeScene!.objects.map(item => item.id === selectedId ? { ...item, text: event.target.value } : item) })} onBlur={() => activeScene && void commitScene(activeScene)}/></label><label>색<input type="color" value={selectedObject.color} disabled={!interactive} onChange={event => void saveInspector({ color: event.target.value })}/></label><button className="icon-button danger" data-testid="map-delete-selected" disabled={!interactive} onClick={() => void removeSelected()} aria-label="선택 삭제"><Trash2 size={15}/></button></div>}
    {selectedToken && <div className="object-inspector" data-testid="map-token-inspector"><strong>{characters.find(person => person.id === selectedToken.characterId)?.data.name || selectedToken.name}</strong><label>X<input type="number" data-testid="map-token-x" value={Math.round(selectedToken.x)} disabled={!interactive || (!isGM && selectedToken.ownerId !== participantId)} onChange={event => void onChangeToken(selectedToken, { x: Number(event.target.value) })}/></label><label>Y<input type="number" data-testid="map-token-y" value={Math.round(selectedToken.y)} disabled={!interactive || (!isGM && selectedToken.ownerId !== participantId)} onChange={event => void onChangeToken(selectedToken, { y: Number(event.target.value) })}/></label>{isGM && <><label>크기<input type="number" min="24" max="1000" value={selectedToken.size} disabled={!interactive} onChange={event => void onChangeToken(selectedToken, { size: Number(event.target.value) })}/></label><label>색<input type="color" value={selectedToken.color} disabled={!interactive} onChange={event => void onChangeToken(selectedToken, { color: event.target.value })}/></label><label>소유자<select data-testid="map-token-owner" value={selectedToken.ownerId || ''} disabled={!interactive} onChange={event => void onChangeToken(selectedToken, { ownerId: event.target.value || null })}><option value="">조작 권한 없음</option>{participants.filter(person => person.role === 'player').map(person => <option key={person.id} value={person.id}>{person.nickname}</option>)}</select></label><label>레이어<select value={selectedToken.layer} disabled={!interactive} onChange={event => void onChangeToken(selectedToken, { layer: event.target.value as 'public' | 'gm' })}><option value="public">공개</option><option value="gm">GM 전용</option></select></label><button className="icon-button danger" disabled={!interactive} onClick={() => void removeSelected()} aria-label="토큰 삭제"><Trash2 size={15}/></button></>}</div>}
  </section>;
}

export default MapBoard;
