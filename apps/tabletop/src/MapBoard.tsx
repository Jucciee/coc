import React, { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Crosshair, FileImage, Grid2X2, Hand, ImagePlus, Layers2, Move, Pencil, Plus, Redo2, Undo2, ZoomIn, ZoomOut, Trash2 } from 'lucide-react';
import type { Character, MapObject, MapPoint, Participant, Scene, Token } from '@coc/shared';
import { DEFAULT_MAP_STROKE_WIDTH, MAX_MAP_FONT_SIZE, MAX_MAP_STROKE_WIDTH, tokenOwnerId } from '@coc/shared';
import { clampPoint, clampRect, clampPoints, moveMapObject, resizeMapObject, rotatedResizeDelta, rotationDelta, snapDelta } from './map-geometry';
import { fitTextBox } from './map-text';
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
  participants?: Participant[];
  resetKey?: number;
  sceneSettings?: React.ReactNode;
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => Promise<void>;
  onRedo?: () => Promise<void>;
}

type Tool = 'select' | 'hand' | 'rect' | 'line' | 'text' | 'path';
type Point = { x: number; y: number };
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
function wrapLabel(value: string, maxWidthUnits: number): string[] {
  const lines: string[] = [];
  for (const paragraph of value.split(/\r?\n/)) {
    let line = '';
    let width = 0;
    for (const character of Array.from(paragraph)) {
      const weight = character === ' ' ? .35 : /^[\u0000-\u00ff]$/.test(character) ? .58 : 1;
      if (character === ' ' && !line) continue;
      if (line && width + weight > maxWidthUnits) { lines.push(line); line = character.trim() ? character : ''; width = character.trim() ? weight : 0; }
      else { line += character; width += weight; }
    }
    lines.push(line);
  }
  return lines.length ? lines : [''];
}
function truncateLabel(value: string, maxWidthUnits: number): string {
  const units = (text: string) => Array.from(text).reduce((total, character) => total + (character === ' ' ? .35 : /^[\u0000-\u00ff]$/.test(character) ? .58 : 1), 0);
  if (units(value) <= maxWidthUnits) return value;
  let result = '';
  for (const character of Array.from(value)) {
    if (units(result + character + '…') > maxWidthUnits) break;
    result += character;
  }
  return `${result}…`;
}

// A rotation only changes the containing transform. Keep large point lists and
// image elements intact instead of rebuilding their geometry on every frame.
const MapObjectContent = React.memo(function MapObjectContent({ object, imageUrl, selecting, selected }: { object: MapObject; imageUrl?: string; selecting: boolean; selected: boolean }) {
  const fontSize = object.fontSize ?? 20;
  const padding = fontSize * .4;
  const points = useMemo(() => (object.points?.length ? object.points : [{ x: object.x, y: object.y }, { x: object.x + object.width, y: object.y + object.height }]).map(point => `${point.x},${point.y}`).join(' '), [object.points, object.x, object.y, object.width, object.height]);
  return <>
    {object.type === 'rect' && <rect x={object.x} y={object.y} width={object.width} height={object.height} fill={object.opacity === undefined ? `${object.color}22` : object.color} stroke={object.color} strokeWidth={object.strokeWidth ?? DEFAULT_MAP_STROKE_WIDTH} vectorEffect="non-scaling-stroke" rx="3"/>}
    {object.type === 'line' && <polyline points={points} fill="none" stroke={object.color} strokeWidth={object.strokeWidth ?? DEFAULT_MAP_STROKE_WIDTH} vectorEffect="non-scaling-stroke" strokeLinecap="round"/>}
    {object.type === 'path' && selecting && <rect x={object.x} y={object.y} width={object.width} height={object.height} fill="transparent" pointerEvents="all"/>}
    {(object.type === 'path' || object.type === 'line') && selecting && <polyline points={points} fill="none" stroke="transparent" strokeWidth={Math.max(24, object.strokeWidth ?? DEFAULT_MAP_STROKE_WIDTH)} vectorEffect="non-scaling-stroke" pointerEvents="stroke"/>}
    {object.type === 'path' && <polyline points={points} fill="none" stroke={object.color} strokeWidth={object.strokeWidth ?? DEFAULT_MAP_STROKE_WIDTH} vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round"/>}
    {object.type === 'text' && <><rect x={object.x} y={object.y} width={object.width} height={object.height} fill={`${object.color}18`} stroke={object.color} strokeWidth={object.strokeWidth ?? 1}/><text x={object.x + padding} y={object.y + fontSize * 1.2} fill={object.color} fontSize={fontSize} xmlSpace="preserve" style={{ whiteSpace: 'pre' }}>{object.text.split(/\r?\n/).map((line, index) => <tspan key={index} x={object.x + padding} dy={index === 0 ? 0 : fontSize * 1.2}>{line}</tspan>)}</text></>}
    {object.type === 'image' && <>{imageUrl && <image href={imageUrl} x={object.x} y={object.y} width={object.width} height={object.height} preserveAspectRatio="xMidYMid meet"/>}<rect x={object.x} y={object.y} width={object.width} height={object.height} fill="transparent" stroke={selected ? 'var(--color-warning)' : object.color} strokeWidth={selected ? 3 : 0} vectorEffect="non-scaling-stroke"/></>}
  </>;
}, (previous, next) => previous.imageUrl === next.imageUrl && previous.selecting === next.selecting && previous.selected === next.selected &&
  (['type', 'x', 'y', 'width', 'height', 'color', 'text', 'points', 'opacity', 'strokeWidth', 'fontSize'] as const).every(key => Object.is(previous.object[key], next.object[key])));

export function MapBoard({ scene, isGM, participantId, connected, busy = false, characters, assetUrls, onSaveScene, onChangeToken, onUploadBackground, onUploadObjectImage, participants = [], resetKey = 0, sceneSettings, canUndo = false, canRedo = false, onUndo, onRedo }: MapBoardProps) {
  const [selectedId, setSelectedId] = useState('');
  const [tool, setTool] = useState<Tool>('select');
  const [zoom, setZoom] = useState(1);
  const [gestureActive, setGestureActive] = useState(false);
  const [preview, setPreview] = useState<Scene | null>(null);
  const [layerDraft, setLayerDraft] = useState<'public' | 'gm'>('public');
  const [rotationDraft, setRotationDraft] = useState('0');
  const [drawStyle, setDrawStyle] = useState({ color: '#c9d3ae', opacity: 1, strokeWidth: DEFAULT_MAP_STROKE_WIDTH, fontSize: 24 });
  const [textDraft, setTextDraft] = useState<{ x: number; y: number; width: number; height: number; value: string; color: string; opacity: number; strokeWidth: number; fontSize: number; layer: 'public' | 'gm' } | null>(null);
  const opacityDirtyRef = useRef(false);
  const zoomRef = useRef(zoom);
  const sceneRef = useRef(scene);
  const historyRef = useRef({ canUndo, canRedo, onUndo, onRedo, interactive: connected && !busy });
  const spaceHeldRef = useRef(false);
  const viewportRef = useRef<HTMLDivElement>(null);
  const gestureRef = useRef<{ kind: 'move' | 'resize' | 'draw' | 'rotate' | 'pan'; id?: string; start: Point; initial?: MapObject | Token; points?: MapPoint[]; origin: Point; pointerId: number; moved?: boolean; latest?: Point; lastClient?: Point; frame?: number; base?: Scene; snapDisabled?: boolean; pointerAngle?: number; rotation?: number } | null>(null);
  const sceneMarkerRef = useRef({ id: scene?.id, version: scene?.version, resetKey });
  const activeScene = scene && preview?.id === scene.id ? preview : scene;
  const selectedToken = activeScene?.tokens.find(item => item.id === selectedId);
  const interactive = connected && !busy;
  sceneRef.current = scene;
  historyRef.current = { canUndo, canRedo, onUndo, onRedo, interactive };
  const canEdit = interactive && isGM && !!scene;
  const background = activeScene?.backgroundAssetId ? assetUrls[activeScene.backgroundAssetId] : undefined;
  const textMeasureRef = useRef<CanvasRenderingContext2D | null>(null);
  const textCacheRef = useRef(new WeakMap<MapObject, { width: number; height: number; object: MapObject }>());
  function fitObjectText(object: MapObject, bounds: Scene): MapObject {
    if (object.type !== 'text') return object;
    const cached = textCacheRef.current.get(object);
    if (cached?.width === bounds.width && cached.height === bounds.height) return cached.object;
    const context = textMeasureRef.current ?? (textMeasureRef.current = document.createElement('canvas').getContext('2d'));
    const fontFamily = getComputedStyle(viewportRef.current ?? document.body).fontFamily;
    const fitted = fitTextBox(object, bounds.width, bounds.height, (line, fontSize) => {
      if (!context) return Array.from(line).length * fontSize;
      context.font = fontSize + 'px ' + fontFamily;
      const metrics = context.measureText(line);
      return Math.max(metrics.width, metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight);
    });
    textCacheRef.current.set(object, { width: bounds.width, height: bounds.height, object: fitted });
    return fitted;
  }
  const visibleObjects = useMemo(() => activeScene?.objects.filter(object => isGM || object.layer === 'public').map(object => fitObjectText(object, activeScene)) ?? [], [activeScene, isGM]);
  const selectedObject = visibleObjects.find(item => item.id === selectedId);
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
      setGestureActive(false);
      setPreview(null);
      if (sceneChanged) setTextDraft(null);
    }
  }, [scene?.id, scene?.version, resetKey]);
  useEffect(() => {
    const previous = sceneMarkerRef.current;
    const sceneChanged = previous.id !== scene?.id || previous.resetKey !== resetKey;
    const versionChanged = previous.version !== scene?.version;
    if (sceneChanged || (versionChanged && selectedId && scene && !scene.objects.some(item => item.id === selectedId) && !scene.tokens.some(item => item.id === selectedId))) setSelectedId('');
    sceneMarkerRef.current = { id: scene?.id, version: scene?.version, resetKey };
  }, [scene?.id, scene?.version, scene?.objects, scene?.tokens, resetKey, selectedId]);
  useEffect(() => { if (!connected) { if (gestureRef.current?.frame !== undefined) cancelAnimationFrame(gestureRef.current.frame); setPreview(null); gestureRef.current = null; setGestureActive(false); } }, [connected]);
  useEffect(() => { const onKey = (event: KeyboardEvent) => { const target = event.target as HTMLElement | null; const editable = !!target && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)); const composing = event.isComposing || event.key === 'Process' || event.keyCode === 229; if (event.key === 'Escape') { if (gestureRef.current?.frame !== undefined) cancelAnimationFrame(gestureRef.current.frame); gestureRef.current = null; setGestureActive(false); setPreview(null); setTool('select'); } if (event.code === 'Space') { if (editable) return; event.preventDefault(); spaceHeldRef.current = true; viewportRef.current?.classList.add('space-pan'); } if ((event.ctrlKey || event.metaKey) && !editable && !composing && (event.key.toLowerCase() === 'z' || event.key.toLowerCase() === 'y')) { const redo = event.key.toLowerCase() === 'y' || event.shiftKey; const history = historyRef.current; const allowed = history.interactive && !gestureRef.current && (redo ? history.canRedo : history.canUndo); const action = redo ? history.onRedo : history.onUndo; if (allowed && action) { event.preventDefault(); void action(); } } }; const onUp = (event: KeyboardEvent) => { if (event.code === 'Space') { spaceHeldRef.current = false; viewportRef.current?.classList.remove('space-pan'); } }; const onBlur = () => { spaceHeldRef.current = false; viewportRef.current?.classList.remove('space-pan'); }; window.addEventListener('keydown', onKey); window.addEventListener('keyup', onUp); window.addEventListener('blur', onBlur); return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('keyup', onUp); window.removeEventListener('blur', onBlur); }; }, []);
  useEffect(() => { setLayerDraft(selectedObject?.layer ?? selectedToken?.layer ?? 'public'); }, [selectedId, selectedObject?.layer, selectedToken?.layer]);
  useEffect(() => { if (document.activeElement?.getAttribute('data-testid') !== 'map-object-rotation') setRotationDraft(String(Math.round(selectedObject?.rotation ?? 0))); }, [selectedId, selectedObject?.rotation]);
  useEffect(() => { if (scene) fitToViewport(); }, [scene?.id, scene?.backgroundAssetId, scene?.width, scene?.height]);
  zoomRef.current = zoom;
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onNativeWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoomAround(zoomRef.current * factor, event.clientX, event.clientY);
    };
    viewport.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', onNativeWheel);
  }, []);
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === 'undefined') return;
    let previous: { width: number; height: number } | null = null;
    const observer = new ResizeObserver(entries => {
      const entry = entries[0]; if (!entry) return;
      const current = { width: viewport.clientWidth, height: viewport.clientHeight };
      if (previous) {
        if (!gestureRef.current) {
          viewport.scrollLeft -= (current.width - previous.width) / 2;
          viewport.scrollTop -= (current.height - previous.height) / 2;
        }
      }
      previous = current;
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  const worldPointAt = (clientX: number, clientY: number): Point => {
    const svg = viewportRef.current?.querySelector('svg');
    if (!svg) return { x: 0, y: 0 };
    const point = svg.createSVGPoint(); point.x = clientX; point.y = clientY;
    const matrix = svg.getScreenCTM();
    const local = matrix ? point.matrixTransform(matrix.inverse()) : { x: 0, y: 0 };
    return { x: local.x, y: local.y };
  };
  const localPoint = (event: React.PointerEvent | PointerEvent): Point => worldPointAt(event.clientX, event.clientY);
  function zoomAround(nextZoom: number, clientX: number, clientY: number) {
    const viewport = viewportRef.current;
    if (!viewport || !sceneRef.current) return;
    const next = clamp(nextZoom, .05, 4);
    const world = worldPointAt(clientX, clientY);
    flushSync(() => { setZoom(next); zoomRef.current = next; });
    const svg = viewport.querySelector('svg'); const matrix = svg?.getScreenCTM();
    if (!svg || !matrix) return;
    const anchor = svg.createSVGPoint(); anchor.x = world.x; anchor.y = world.y;
    const screen = anchor.matrixTransform(matrix);
    viewport.scrollLeft += screen.x - clientX; viewport.scrollTop += screen.y - clientY;
  }
  function fitToViewport() {
    const viewport = viewportRef.current;
    if (!viewport || !scene) return;
    const style = getComputedStyle(viewport);
    const stage = viewport.querySelector('svg');
    const stageStyle = stage ? getComputedStyle(stage) : null;
    const borderWidth = (Number.parseFloat(stageStyle?.borderLeftWidth || '0') || 0) + (Number.parseFloat(stageStyle?.borderRightWidth || '0') || 0);
    const borderHeight = (Number.parseFloat(stageStyle?.borderTopWidth || '0') || 0) + (Number.parseFloat(stageStyle?.borderBottomWidth || '0') || 0);
    const availableWidth = Math.max(1, viewport.clientWidth - (Number.parseFloat(style.paddingLeft) || 0) - (Number.parseFloat(style.paddingRight) || 0) - borderWidth);
    const availableHeight = Math.max(1, viewport.clientHeight - (Number.parseFloat(style.paddingTop) || 0) - (Number.parseFloat(style.paddingBottom) || 0) - borderHeight);
    const next = clamp(Math.min(availableWidth / scene.width, availableHeight / scene.height), .05, 4);
    setZoom(next); zoomRef.current = next;
    requestAnimationFrame(() => {
      const svg = viewport.querySelector('svg'); const matrix = svg?.getScreenCTM(); if (!svg || !matrix) return;
      const center = svg.createSVGPoint(); center.x = scene.width / 2; center.y = scene.height / 2;
      const screen = center.matrixTransform(matrix);
      const targetX = viewport.getBoundingClientRect().left + viewport.clientWidth / 2;
      const targetY = viewport.getBoundingClientRect().top + viewport.clientHeight / 2;
      viewport.scrollLeft += screen.x - targetX; viewport.scrollTop += screen.y - targetY;
    });
  }
  const snap = (point: Point, disabled = false) => {
    const sceneNow = activeScene;
    const snapped = !disabled && sceneNow?.grid.enabled && sceneNow.grid.snap !== false
      ? { x: Math.round(point.x / sceneNow.grid.size) * sceneNow.grid.size, y: Math.round(point.y / sceneNow.grid.size) * sceneNow.grid.size }
      : point;
    return sceneNow ? clampPoint(snapped, sceneNow.width, sceneNow.height) : snapped;
  };
  const updatePreview = (next: Scene) => setPreview(next);
  async function commitScene(next: Scene) {
    setPreview(next);
    const ok = await onSaveScene(next);
    if (!ok) setPreview(null);
  }
  function startEntity(event: React.PointerEvent<SVGElement>, entity: MapObject | Token, isToken: boolean, mode: 'move' | 'resize' | 'rotate' = 'move') {
    if (tool === 'hand' || event.button === 1 || event.button === 2 || event.buttons === 2 || spaceHeldRef.current) { event.preventDefault(); event.stopPropagation(); const svg = event.currentTarget.ownerSVGElement; const point = localPoint(event); gestureRef.current = { kind: 'pan', start: point, origin: point, pointerId: event.pointerId, lastClient: { x: event.clientX, y: event.clientY }, base: scene ?? undefined }; setGestureActive(true); svg?.setPointerCapture?.(event.pointerId); return; }
    if (tool !== 'select' && mode === 'move') return;
    event.stopPropagation(); setSelectedId(entity.id);
    if (mode === 'move' && tool !== 'select') return;
    if (isToken && !isGM && tokenOwnerId(entity as Token, characters) !== participantId) return;
    if (!interactive || (!isGM && !isToken)) return;
    const point = localPoint(event); const svg = event.currentTarget.ownerSVGElement;
    svg?.setPointerCapture?.(event.pointerId);
    gestureRef.current = { kind: mode, id: entity.id, start: point, origin: point, initial: structuredClone(entity), pointerId: event.pointerId, base: scene ?? undefined };
    setGestureActive(true);
  }
  function startDraw(event: React.PointerEvent<SVGSVGElement>) {
    const pan = tool === 'hand' || event.button === 1 || event.button === 2 || event.buttons === 2 || spaceHeldRef.current;
    if (pan) { event.preventDefault(); const point = localPoint(event); gestureRef.current = { kind: 'pan', start: point, origin: point, pointerId: event.pointerId, lastClient: { x: event.clientX, y: event.clientY }, base: scene ?? undefined }; setGestureActive(true); event.currentTarget.setPointerCapture(event.pointerId); return; }
    if (tool === 'select' && event.target !== event.currentTarget && !(event.target instanceof SVGElement && event.target.hasAttribute('data-map-draw-through'))) return;
    setSelectedId('');
    if (!canEdit || !activeScene || tool === 'select') return;
    const point = snap(localPoint(event), event.shiftKey || event.ctrlKey);
    gestureRef.current = { kind: 'draw', start: point, origin: point, points: [point], pointerId: event.pointerId, base: scene ?? undefined, snapDisabled: event.shiftKey || event.ctrlKey };
    setGestureActive(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function startViewportPan(event: React.PointerEvent<HTMLDivElement>) {
    const svg = viewportRef.current?.querySelector('svg');
    if (svg && event.target instanceof Node && svg.contains(event.target)) return;
    if (!(tool === 'hand' || event.button === 1 || event.button === 2 || event.buttons === 2 || spaceHeldRef.current)) return;
    event.preventDefault();
    const point = localPoint(event);
    gestureRef.current = { kind: 'pan', start: point, origin: point, pointerId: event.pointerId, lastClient: { x: event.clientX, y: event.clientY }, base: scene ?? undefined };
    setGestureActive(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function movePointer(event: React.PointerEvent<Element>) {
    const gesture = gestureRef.current; if (!gesture || !activeScene) return;
    const raw = localPoint(event);
    gesture.snapDisabled = event.shiftKey || event.ctrlKey;
    const at = gesture.kind === 'draw' ? snap(raw, gesture.snapDisabled) : raw;
    gesture.moved = true; gesture.latest = at;
    updateGestureRotation(gesture, at);
    if (gesture.kind === 'pan') { const viewport = viewportRef.current; if (viewport && gesture.lastClient) { viewport.scrollLeft -= event.clientX - gesture.lastClient.x; viewport.scrollTop -= event.clientY - gesture.lastClient.y; } gesture.lastClient = { x: event.clientX, y: event.clientY }; return; }
    if (gesture.frame !== undefined) return;
    gesture.frame = requestAnimationFrame(() => { gesture.frame = undefined; if (gestureRef.current === gesture && gesture.latest) flushSync(() => applyGestureAt(gesture, gesture.latest!)); });
  }
  function updateGestureRotation(gesture: NonNullable<typeof gestureRef.current>, at: Point) {
    if (gesture.kind !== 'rotate' || !gesture.initial || 'size' in gesture.initial) return;
    const object = gesture.initial;
    const center = { x: object.x + object.width / 2, y: object.y + object.height / 2 };
    const angle = Math.atan2(at.y - center.y, at.x - center.x) * 180 / Math.PI;
    const previous = gesture.pointerAngle ?? Math.atan2(gesture.origin.y - center.y, gesture.origin.x - center.x) * 180 / Math.PI;
    gesture.rotation = (gesture.rotation ?? object.rotation) + rotationDelta(previous, angle);
    gesture.pointerAngle = angle;
  }
  function applyGestureAt(gesture: NonNullable<typeof gestureRef.current>, at: Point) {
    if (!activeScene) return;
    if (gesture.kind === 'rotate' && gesture.initial && !('size' in gesture.initial)) {
      const obj = gesture.initial as MapObject;
      const latestScene = sceneRef.current ?? activeScene;
      updatePreview({ ...latestScene, objects: latestScene.objects.map(item => item.id === obj.id ? { ...obj, rotation: gesture.rotation ?? obj.rotation } : item) }); return;
    }
    if (gesture.kind === 'draw') {
      const points = gesture.points ?? [gesture.start];
      gesture.points = tool === 'path' ? [...points, at] : [gesture.start, at];
      const xs = gesture.points.map(point => point.x), ys = gesture.points.map(point => point.y);
      const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
      const drawType: MapObject['type'] = tool === 'path' ? 'path' : tool === 'line' ? 'line' : tool === 'rect' || tool === 'text' ? tool : 'line';
      const object: MapObject = { id: 'preview-draw', type: drawType, layer: layerDraft, x: left, y: top, width: right - left, height: bottom - top, rotation: 0, color: drawStyle.color, text: '', opacity: drawStyle.opacity, strokeWidth: drawStyle.strokeWidth, points: tool === 'line' || tool === 'path' ? clampPoints(gesture.points ?? [], activeScene.width, activeScene.height) : undefined };
      updatePreview({ ...activeScene, objects: [...activeScene.objects.filter(item => item.id !== 'preview-draw'), object] }); return;
    }
    if (!gesture.id || !gesture.initial) return;
    const rawDx = at.x - gesture.origin.x, rawDy = at.y - gesture.origin.y;
    // Preview the raw pointer position; grid snapping belongs to the final save.
    const dx = rawDx, dy = rawDy;
    const initial = gesture.initial;
    if ('size' in initial) {
      const token = initial as Token;
      const next = gesture.kind === 'resize' ? { ...token, size: clamp(token.size + Math.max(dx, dy) * 2, 24, 1000) } : { ...token, ...clampPoint({ x: token.x + dx, y: token.y + dy }, activeScene.width, activeScene.height) };
      updatePreview({ ...activeScene, tokens: activeScene.tokens.map(item => item.id === token.id ? next : item) });
    } else {
      const object = initial as MapObject;
      const { x: localDx, y: localDy } = rotatedResizeDelta(dx, dy, object.rotation);
      const next = gesture.kind === 'resize'
        ? fitObjectText(resizeMapObject(object, localDx, localDy, activeScene.width, activeScene.height), activeScene)
        : moveMapObject(object, dx, dy, activeScene.width, activeScene.height);
      updatePreview({ ...activeScene, objects: activeScene.objects.map(item => item.id === object.id ? next : item) });
    }
  }
  async function endPointer(event: React.PointerEvent<Element>) {
    const gesture = gestureRef.current; gestureRef.current = null; setGestureActive(false);
    if (gesture?.frame !== undefined) cancelAnimationFrame(gesture.frame);
    if (!gesture || !activeScene || !scene || !connected) { setPreview(null); return; }
    if (gesture.kind === 'pan') return;
    const rawFinal = localPoint(event);
    gesture.snapDisabled = event.shiftKey || event.ctrlKey;
    const finalPoint = gesture.kind === 'draw' ? snap(rawFinal, gesture.snapDisabled) : rawFinal;
    updateGestureRotation(gesture, finalPoint);
    if (finalPoint.x !== gesture.start.x || finalPoint.y !== gesture.start.y) gesture.moved = true;
    if (gesture.kind === 'draw') {
      if (!gesture.moved && tool !== 'rect' && tool !== 'text') { setPreview(null); return; }
      const points = gesture.points ?? [gesture.start];
      const finalPoints = clampPoints(tool === 'path' ? [...points, finalPoint] : [gesture.start, finalPoint], scene.width, scene.height);
      const xs = finalPoints.map(point => point.x), ys = finalPoints.map(point => point.y);
      const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
      const drawType: MapObject['type'] = tool === 'path' ? 'path' : tool === 'line' ? 'line' : tool === 'rect' || tool === 'text' ? tool : 'line';
      const bounded = clampRect({ x: left, y: top, width: right - left, height: bottom - top }, scene.width, scene.height);
      const previewObject: MapObject = { id: 'preview-draw', type: drawType, layer: layerDraft, ...bounded, rotation: 0, color: drawStyle.color, text: '', opacity: drawStyle.opacity, strokeWidth: drawStyle.strokeWidth, points: tool === 'line' || tool === 'path' ? finalPoints : undefined };
      if (!gesture.moved && (previewObject.type === 'rect' || previewObject.type === 'text')) { previewObject.width = previewObject.type === 'rect' ? 200 : 220; previewObject.height = previewObject.type === 'rect' ? 100 : 48; }
      if (previewObject.type === 'rect' || previewObject.type === 'text') Object.assign(previewObject, clampRect(previewObject, scene.width, scene.height));
      if (previewObject.type === 'text') {
        const origin = clampPoint(gesture.start, Math.max(0, scene.width - 1), Math.max(0, scene.height - 1));
        const fontSize = clamp(drawStyle.fontSize / zoom, 1, MAX_MAP_FONT_SIZE);
        setTextDraft({ x: origin.x, y: origin.y, width: Math.max(1, Math.min(220 / zoom, scene.width - origin.x)), height: Math.max(1, Math.min(64 / zoom, scene.height - origin.y)), value: '', color: drawStyle.color, opacity: drawStyle.opacity, strokeWidth: drawStyle.strokeWidth, fontSize, layer: layerDraft });
        setPreview(null); setSelectedId(''); return;
      }
      const object = { ...previewObject, id: crypto.randomUUID() };
      const clean = { ...scene, objects: [...scene.objects, object] };
      setSelectedId(object.id); await commitScene(clean); return;
    }
    const initial = gesture.initial;
    if (!initial || !gesture.id) { setPreview(null); return; }
    if ('size' in initial) {
      if (!gesture.moved) { setPreview(null); return; }
      const token = initial as Token;
      const rawDx = finalPoint.x - gesture.origin.x, rawDy = finalPoint.y - gesture.origin.y;
      const grid = scene.grid.enabled && scene.grid.snap !== false ? scene.grid.size : 0;
      const dx = gesture.snapDisabled ? rawDx : snapDelta(rawDx, grid), dy = gesture.snapDisabled ? rawDy : snapDelta(rawDy, grid);
      const isResize = gesture.kind === 'resize';
      const changes = isResize && isGM
        ? { size: clamp(token.size + Math.max(dx, dy) * 2, 24, 1000) }
        : clampPoint({ x: token.x + dx, y: token.y + dy }, scene.width, scene.height);
      setPreview({ ...scene, tokens: scene.tokens.map(item => item.id === token.id ? { ...item, ...changes } : item) });
      if (!await onChangeToken(token, changes)) setPreview(null);
    } else {
      const object = initial as MapObject;
      const rawDx = finalPoint.x - gesture.origin.x, rawDy = finalPoint.y - gesture.origin.y;
      const grid = scene.grid.enabled && scene.grid.snap !== false ? scene.grid.size : 0;
      const dx = gesture.snapDisabled ? rawDx : snapDelta(rawDx, grid), dy = gesture.snapDisabled ? rawDy : snapDelta(rawDy, grid);
      const { x: localDx, y: localDy } = rotatedResizeDelta(dx, dy, object.rotation);
      const updated = gesture.kind === 'rotate' ? { ...object, rotation: gesture.rotation ?? object.rotation }
        : gesture.kind === 'resize'
        ? fitObjectText(resizeMapObject(object, localDx, localDy, scene.width, scene.height), scene)
        : moveMapObject(object, dx, dy, scene.width, scene.height);
      if (!gesture.moved) { setPreview(null); return; }
      const latestScene = scene;
      await commitScene({ ...latestScene, objects: latestScene.objects.map(item => item.id === object.id ? updated : item) });
    }
  }
  async function saveInspector(changes: Partial<MapObject>) {
    if (!activeScene || !selectedObject || !canEdit) return;
    const candidate = { ...selectedObject, ...changes };
    const bounded = fitObjectText({ ...candidate, ...clampRect(candidate, activeScene.width, activeScene.height), ...(candidate.points ? { points: clampPoints(candidate.points, activeScene.width, activeScene.height) } : {}) }, activeScene);
    await commitScene({ ...activeScene, objects: activeScene.objects.map(item => item.id === selectedObject.id ? bounded : item) });
  }
  function updateInspector(changes: Partial<MapObject>) {
    if (!activeScene || !selectedObject) return;
    const candidate = { ...selectedObject, ...changes };
    const bounded = fitObjectText({ ...candidate, ...clampRect(candidate, activeScene.width, activeScene.height), ...(candidate.points ? { points: clampPoints(candidate.points, activeScene.width, activeScene.height) } : {}) }, activeScene);
    setPreview({ ...activeScene, objects: activeScene.objects.map(item => item.id === selectedObject.id ? bounded : item) });
  }
  async function applyTextDraft() {
    if (!textDraft || !scene || !canEdit || !textDraft.value.trim()) { setTextDraft(null); setPreview(null); return; }
    const object: MapObject = { id: crypto.randomUUID(), type: 'text', layer: textDraft.layer, x: textDraft.x, y: textDraft.y, width: textDraft.width, height: textDraft.height, rotation: 0, color: textDraft.color, text: textDraft.value, opacity: textDraft.opacity, strokeWidth: textDraft.strokeWidth, fontSize: textDraft.fontSize };
    setTextDraft(null); setSelectedId(object.id);
    await commitScene({ ...scene, objects: [...scene.objects, fitObjectText(object, scene)] });
  }
  function cancelTextDraft() { setTextDraft(null); setPreview(null); setTool('select'); }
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
  const setGrid = (enabled: boolean) => activeScene && void commitScene({ ...activeScene, grid: { ...activeScene.grid, enabled } });

  return <section className="map-column map-board" data-testid="map-board">
    <div className="map-toolbar"><div className="map-tool-status"><Crosshair size={15}/><span>{activeScene?.name || '장면을 준비하세요'}</span></div><div className="map-actions"><button className="icon-button" aria-label="실행 취소" title="실행 취소 (Ctrl/Cmd+Z)" data-testid="map-undo" disabled={!canUndo || !interactive || gestureActive} onClick={() => { const history = historyRef.current; if (history.interactive && history.canUndo && !gestureRef.current && history.onUndo) void history.onUndo(); }}><Undo2 size={16}/></button><button className="icon-button" aria-label="다시 실행" title="다시 실행 (Ctrl/Cmd+Shift+Z)" data-testid="map-redo" disabled={!canRedo || !interactive || gestureActive} onClick={() => { const history = historyRef.current; if (history.interactive && history.canRedo && !gestureRef.current && history.onRedo) void history.onRedo(); }}><Redo2 size={16}/></button><button className="icon-button" aria-label="축소" data-testid="map-zoom-out" onClick={() => { const rect = viewportRef.current?.getBoundingClientRect(); if (rect) zoomAround(zoomRef.current / 1.12, rect.left + rect.width / 2, rect.top + rect.height / 2); }}><ZoomOut size={16}/></button><span className="zoom-value" data-testid="map-zoom-value">{Math.round(zoom * 100)}%</span><button className="icon-button" aria-label="확대" data-testid="map-zoom-in" onClick={() => { const rect = viewportRef.current?.getBoundingClientRect(); if (rect) zoomAround(zoomRef.current * 1.12, rect.left + rect.width / 2, rect.top + rect.height / 2); }}><ZoomIn size={16}/></button><button className="icon-button" data-testid="map-fit-view" aria-label="화면에 맞춤" title="화면에 맞춤" onClick={() => fitToViewport()}><Crosshair size={15}/></button><button className="icon-button" data-testid="map-zoom-reset" onClick={() => { const rect = viewportRef.current?.getBoundingClientRect(); if (rect) zoomAround(1, rect.left + rect.width / 2, rect.top + rect.height / 2); }}>1:1</button></div></div>
    {!isGM && <div className="map-board-tools"><button className={tool === 'select' ? 'selected' : ''} data-testid="map-tool-select" onClick={() => setTool('select')}><Move size={14}/> 선택</button><button className={tool === 'hand' ? 'selected' : ''} data-testid="map-tool-hand" onClick={() => setTool('hand')}><Hand size={14}/> 이동</button></div>}
    {isGM && <div className="map-board-tools">{sceneSettings}<button className={tool === 'select' ? 'selected' : ''} data-testid="map-tool-select" onClick={() => setTool('select')}><Move size={14}/> 선택</button><button className={tool === 'hand' ? 'selected' : ''} data-testid="map-tool-hand" onClick={() => setTool('hand')}><Hand size={14}/> 이동</button><button data-testid="map-tool-rect" disabled={!interactive} className={tool === 'rect' ? 'selected' : ''} onClick={() => setTool('rect')}><Plus size={14}/> 도형 그리기</button><button data-testid="map-tool-line" disabled={!interactive} className={tool === 'line' ? 'selected' : ''} onClick={() => setTool('line')}>／ 선 그리기</button><button data-testid="map-tool-pen" disabled={!interactive} className={tool === 'path' ? 'selected' : ''} onClick={() => setTool('path')}><Pencil size={14}/> 자유 그리기</button><button data-testid="map-tool-text" disabled={!interactive} className={tool === 'text' ? 'selected' : ''} onClick={() => setTool('text')}>T 텍스트</button><label className="map-style-control">색<input data-testid="map-draw-color" type="color" value={drawStyle.color} disabled={!interactive} onChange={event => setDrawStyle(value => ({ ...value, color: event.target.value }))}/></label><label className="map-style-control">불투명도<input data-testid="map-draw-opacity" type="range" min="0" max="1" step="0.01" value={drawStyle.opacity} disabled={!interactive} onChange={event => setDrawStyle(value => ({ ...value, opacity: Number(event.target.value) }))}/><output data-testid="map-draw-opacity-value">{Math.round(drawStyle.opacity * 100)}%</output></label><label className="map-style-control">선 굵기<input data-testid="map-draw-stroke-width" type="number" min="1" max={MAX_MAP_STROKE_WIDTH} value={drawStyle.strokeWidth} disabled={!interactive} onChange={event => setDrawStyle(value => ({ ...value, strokeWidth: clamp(Number(event.target.value) || 1, 1, MAX_MAP_STROKE_WIDTH) }))}/></label><label className="map-style-control">글자 크기<input data-testid="map-draw-font-size" type="number" min="8" max="256" value={drawStyle.fontSize} disabled={!interactive} onChange={event => setDrawStyle(value => ({ ...value, fontSize: clamp(Number(event.target.value) || 24, 8, 256) }))}/></label><label className="map-board-upload"><ImagePlus size={14}/> 배경 이미지<input data-testid="map-background-upload" type="file" accept="image/png,image/jpeg,image/webp" disabled={!interactive} onChange={event => { const file = event.target.files?.[0]; if (file) void onUploadBackground(file); event.currentTarget.value = ''; }}/></label><label className="map-board-upload"><FileImage size={14}/> 오브젝트 이미지<input data-testid="map-object-upload" type="file" accept="image/png,image/jpeg,image/webp" disabled={!interactive} onChange={event => { const file = event.target.files?.[0]; if (file) void onUploadObjectImage(file); event.currentTarget.value = ''; }}/></label></div>}
    <div className={`map-viewport ${tool === 'hand' ? 'hand-pan' : ''}`} ref={viewportRef} data-testid="map-viewport" onContextMenu={event => event.preventDefault()} onPointerDown={startViewportPan} onPointerMove={movePointer} onPointerUp={event => void endPointer(event)} onPointerCancel={() => { if (gestureRef.current?.frame !== undefined) cancelAnimationFrame(gestureRef.current.frame); gestureRef.current = null; setGestureActive(false); setPreview(null); }}>
      {activeScene ? <div className="map-surface" data-testid="map-surface"><svg className="map-stage" style={{ width: `${activeScene.width * zoom}px`, height: `${activeScene.height * zoom}px` }} viewBox={`0 0 ${activeScene.width} ${activeScene.height}`} role="application" aria-label={`${activeScene.name} 지도`} data-testid="map-canvas" onPointerDown={startDraw}>
        <defs><pattern id={`map-grid-${activeScene.id}`} width={activeScene.grid.size} height={activeScene.grid.size} patternUnits="userSpaceOnUse"><path d={`M ${activeScene.grid.size} 0 L 0 0 0 ${activeScene.grid.size}`} fill="none" stroke={activeScene.grid.color || 'var(--color-ink-2)'} strokeOpacity=".26" strokeWidth="1"/></pattern><clipPath id={`map-bounds-${activeScene.id}`}><rect width={activeScene.width} height={activeScene.height}/></clipPath></defs>
        <g clipPath={`url(#map-bounds-${activeScene.id})`}>
        <rect data-map-draw-through="" width={activeScene.width} height={activeScene.height} fill="var(--color-map-canvas)" pointerEvents="none"/>{background && <image data-map-draw-through="" href={background} x="0" y="0" width={activeScene.width} height={activeScene.height} preserveAspectRatio="none" pointerEvents="none"/>}
        {activeScene.grid.enabled && <rect data-testid="map-grid-overlay" width={activeScene.width} height={activeScene.height} fill={`url(#map-grid-${activeScene.id})`} pointerEvents="none"/>}
        {visibleObjects.map(object => <g key={object.id} data-testid={`map-object-${object.id}`} style={{ opacity: (object.opacity ?? 1) * (object.layer === 'gm' ? .82 : 1) }} transform={`rotate(${object.rotation} ${object.x + object.width / 2} ${object.y + object.height / 2})`} onPointerDown={event => startEntity(event, object, false)} className={`map-object ${object.layer === 'gm' ? 'gm-layer' : ''} ${selectedId === object.id ? 'selected' : ''}`}>
          <MapObjectContent object={object} imageUrl={object.assetId ? assetUrls[object.assetId] : undefined} selecting={tool === 'select'} selected={selectedId === object.id}/>
        </g>)}
        {visibleTokens.map(token => { const character = characters.find(person => person.id === token.characterId); const ownerId = tokenOwnerId(token, characters); const owned = isGM || ownerId === participantId; const name = character?.data.name || token.name; const detail = character?.data.occupation || (ownerId ? `소유 ${ownerId === participantId ? '나' : ''}` : 'GM 관리'); const hp = character ? `HP ${character.data.hp.current}/${character.data.hp.max}` : ''; const img = token.assetId ? assetUrls[token.assetId] : character?.data.portrait; const nameFont = clamp(token.size * zoom * .2, 14, 64) / zoom; const detailFont = clamp(token.size * zoom * .13, 11, 40) / zoom; const maxNameUnits = Math.max(4, token.size * 1.2 / nameFont); const maxDetailUnits = Math.max(4, token.size * 1.5 / detailFont); const allNameLines = wrapLabel(name, maxNameUnits); const nameLines = allNameLines.slice(0, 2); if (allNameLines.length > 2) nameLines[1] = truncateLabel(`${nameLines[1]}…`, maxNameUnits); const detailLine = truncateLabel(detail, maxDetailUnits); const nameHeight = nameFont * 1.1 * nameLines.length; const detailY = token.size / 2 + nameFont + nameHeight + 3 / zoom; const hpY = detailY + detailFont * 1.2; return <g key={token.id} data-testid={`map-token-${token.id}`} transform={`translate(${token.x},${token.y})`} onPointerDown={event => startEntity(event, token, true)} className={`map-token ${selectedId === token.id ? 'selected' : ''} ${owned ? 'movable' : 'read-only'}`}>
          <defs><clipPath id={`token-clip-${token.id}`}><circle r={token.size / 2 - 3}/></clipPath></defs>
          <circle r={token.size / 2} fill={img ? 'var(--color-paper-3)' : `${token.color}dd`} stroke={selectedId === token.id ? 'var(--color-warning)' : 'var(--color-sheet-2)'} strokeWidth={selectedId === token.id ? 5 : 3}/>{img && <image href={img} x={-token.size / 2 + 3} y={-token.size / 2 + 3} width={token.size - 6} height={token.size - 6} preserveAspectRatio="xMidYMid slice" clipPath={`url(#token-clip-${token.id})`}/>}
          {!img && <text textAnchor="middle" y={token.size * .1} fill="var(--color-ink-on-sheet)" className="map-token-initial" fontSize={clamp(token.size * zoom * .31, 12, 128) / zoom} fontWeight="700">{name.slice(0, 2)}</text>}
          <text className="map-token-name" textAnchor="middle" y={token.size / 2 + nameFont + 3 / zoom} fill="var(--color-ink)" fontSize={nameFont}><title>{name}</title>{nameLines.map((line, index) => <tspan key={index} x="0" dy={index === 0 ? 0 : nameFont * 1.1}>{line}</tspan>)}</text><text className="map-token-detail" textAnchor="middle" y={detailY} fill="var(--color-ink-2)" fontSize={detailFont}>{detailLine}</text>{hp && <text className="map-token-health" textAnchor="middle" y={hpY} fill="var(--color-ink-2)" fontSize={detailFont}>{hp}</text>}
        </g>; })}
        {selectedObject && isGM && <g transform={`rotate(${selectedObject.rotation} ${selectedObject.x + selectedObject.width / 2} ${selectedObject.y + selectedObject.height / 2})`} data-testid="map-object-resize-overlay">
          <rect x={selectedObject.x} y={selectedObject.y} width={selectedObject.width} height={selectedObject.height} fill="none" stroke="var(--color-warning)" strokeWidth="1" strokeDasharray="5 4" vectorEffect="non-scaling-stroke" pointerEvents="none"/>
          <line x1={selectedObject.x + selectedObject.width / 2} y1={selectedObject.y - 8 / zoom} x2={selectedObject.x + selectedObject.width / 2} y2={selectedObject.y - 34 / zoom} stroke="var(--color-warning)" strokeWidth="2" vectorEffect="non-scaling-stroke" pointerEvents="none"/>
          <circle className="map-rotate-handle" data-testid="map-object-rotate" cx={selectedObject.x + selectedObject.width / 2} cy={selectedObject.y - 38 / zoom} r={9 / zoom} vectorEffect="non-scaling-stroke" onPointerDown={event => startEntity(event, selectedObject, false, 'rotate')}/>
          <rect className="map-resize-handle" data-testid="map-object-resize" x={selectedObject.x + selectedObject.width - 7 / zoom} y={selectedObject.y + selectedObject.height - 7 / zoom} width={14 / zoom} height={14 / zoom} vectorEffect="non-scaling-stroke" onPointerDown={event => startEntity(event, selectedObject, false, 'resize')}/>
        </g>}
        {selectedToken && isGM && <g transform={`translate(${selectedToken.x},${selectedToken.y})`} data-testid="map-token-resize-overlay"><circle className="map-resize-handle" data-testid="map-token-resize" cx={selectedToken.size / 2} cy="0" r={8 / zoom} vectorEffect="non-scaling-stroke" onPointerDown={event => startEntity(event, selectedToken, true, 'resize')}/></g>}
        {textDraft && <foreignObject data-testid="map-text-editor" x={Math.max(0, Math.min(textDraft.x, activeScene.width - Math.min(activeScene.width, 280 / zoom)))} y={Math.max(0, Math.min(textDraft.y, activeScene.height - Math.min(activeScene.height, 150 / zoom)))} width={Math.min(activeScene.width, 280 / zoom)} height={Math.min(activeScene.height, 150 / zoom)}><form className="map-text-form" style={{ fontSize: `${14 / zoom}px` }} onPointerDown={event => event.stopPropagation()} onSubmit={event => { event.preventDefault(); void applyTextDraft(); }}><textarea data-testid="map-text-input" style={{ fontSize: `${14 / zoom}px`, padding: `${5 / zoom}px`, borderWidth: `${2 / zoom}px` }} aria-label="지도 텍스트" autoFocus value={textDraft.value} onChange={event => setTextDraft(draft => draft ? { ...draft, value: event.target.value } : draft)} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelTextDraft(); } else if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }}/><div className="map-text-actions"><button type="submit" style={{ fontSize: `${9 / zoom}px`, minHeight: `${23 / zoom}px` }}>적용</button><button type="button" style={{ fontSize: `${9 / zoom}px`, minHeight: `${23 / zoom}px` }} onClick={cancelTextDraft}>취소</button></div></form></foreignObject>}
        </g>
      </svg></div> : <div className="empty-map">장면을 선택하면 지도가 표시됩니다.</div>}
    </div>
    <div className="map-footer"><span><Grid2X2 size={14}/>{activeScene?.grid.enabled ? `격자 ${activeScene.grid.size}px` : '격자 숨김'}</span><span><Layers2 size={14}/>{isGM ? '공개 레이어 · GM 레이어 포함' : '공개 레이어'}</span><span className="map-foot-spacer"/>{activeScene && isGM && <><label><input data-testid="map-grid-toggle" type="checkbox" checked={activeScene.grid.enabled} disabled={!interactive} onChange={event => setGrid(event.target.checked)}/> 격자 표시</label><label><input data-testid="map-grid-snap" type="checkbox" checked={activeScene.grid.snap !== false} disabled={!interactive || !activeScene.grid.enabled} onChange={event => void commitScene({ ...activeScene, grid: { ...activeScene.grid, snap: event.target.checked } })}/> 격자에 맞춤</label><label>레이어 <select data-testid="map-layer-select" value={layerDraft} disabled={!selectedObject && !selectedToken || !interactive} onChange={event => void changeLayer(event.target.value as 'public' | 'gm')}><option value="public">공개</option><option value="gm">GM 전용</option></select></label></>}</div>
    <div className="map-inspector-slot" data-testid="map-inspector-slot">
      {selectedObject && isGM && <div className="object-inspector" data-testid="map-inspector"><strong>선택한 오브젝트</strong><label>X<input data-testid="map-object-x" type="number" value={Math.round(selectedObject.x)} disabled={!interactive} onChange={event => updateInspector({ x: Number(event.target.value) })} onBlur={() => activeScene && void commitScene(activeScene)}/></label><label>Y<input data-testid="map-object-y" type="number" value={Math.round(selectedObject.y)} disabled={!interactive} onChange={event => updateInspector({ y: Number(event.target.value) })} onBlur={() => activeScene && void commitScene(activeScene)}/></label><label>크기<input data-testid="map-object-width" type="number" min="12" value={Math.round(selectedObject.width)} disabled={!interactive || selectedObject.type === 'text'} onChange={event => updateInspector({ width: Number(event.target.value) })} onBlur={() => activeScene && void commitScene(activeScene)}/></label><label>높이<input data-testid="map-object-height" type="number" min="12" value={Math.round(selectedObject.height)} disabled={!interactive || selectedObject.type === 'text'} onChange={event => updateInspector({ height: Number(event.target.value) })} onBlur={() => activeScene && void commitScene(activeScene)}/></label><label>회전<input data-testid="map-object-rotation" type="number" value={rotationDraft} disabled={!interactive} onChange={event => { setRotationDraft(event.target.value); if (event.target.value !== '' && Number.isFinite(Number(event.target.value))) updateInspector({ rotation: Number(event.target.value) }); }} onBlur={() => { if (activeScene) { const rotation = Number(rotationDraft); if (Number.isFinite(rotation)) { updateInspector({ rotation }); void commitScene({ ...activeScene, objects: activeScene.objects.map(item => item.id === selectedId ? { ...item, rotation } : item) }); } } }}/></label><label>불투명도<input data-testid="map-object-opacity" type="range" min="0" max="1" step="0.01" value={selectedObject.opacity ?? 1} disabled={!interactive} onChange={event => { opacityDirtyRef.current = true; updateInspector({ opacity: Number(event.target.value) }); }} onPointerUp={() => { if (opacityDirtyRef.current && activeScene) { opacityDirtyRef.current = false; void commitScene(activeScene); } }} onBlur={() => { if (opacityDirtyRef.current && activeScene) { opacityDirtyRef.current = false; void commitScene(activeScene); } }}/></label><label>선 굵기<input data-testid="map-object-stroke-width" type="number" min="1" max={MAX_MAP_STROKE_WIDTH} value={selectedObject.strokeWidth ?? DEFAULT_MAP_STROKE_WIDTH} disabled={!interactive} onChange={event => updateInspector({ strokeWidth: clamp(Number(event.target.value) || 1, 1, MAX_MAP_STROKE_WIDTH) })} onBlur={() => activeScene && void commitScene(activeScene)}/></label>{selectedObject.type === 'text' && <label>글자 크기<input data-testid="map-object-font-size" type="number" min="1" max={MAX_MAP_FONT_SIZE} value={Math.round(selectedObject.fontSize ?? 20)} disabled={!interactive} onChange={event => updateInspector({ fontSize: clamp(Number(event.target.value) || 20, 1, MAX_MAP_FONT_SIZE) })} onBlur={() => activeScene && void commitScene(activeScene)}/></label>}<label>내용<textarea data-testid="map-object-text" value={selectedObject.text} disabled={!interactive} onChange={event => updateInspector({ text: event.target.value })} onBlur={() => activeScene && void commitScene(activeScene)}/></label><label>색<input type="color" value={selectedObject.color} disabled={!interactive} onChange={event => void saveInspector({ color: event.target.value })}/></label><button className="icon-button danger" data-testid="map-delete-selected" disabled={!interactive} onClick={() => void removeSelected()} aria-label="선택 삭제"><Trash2 size={15}/></button></div>}
      {selectedToken && <div className="object-inspector" data-testid="map-token-inspector"><strong>{characters.find(person => person.id === selectedToken.characterId)?.data.name || selectedToken.name}</strong><label>X<input type="number" data-testid="map-token-x" value={Math.round(selectedToken.x)} disabled={!interactive || (!isGM && tokenOwnerId(selectedToken, characters) !== participantId)} onChange={event => void onChangeToken(selectedToken, { x: Number(event.target.value) })}/></label><label>Y<input type="number" data-testid="map-token-y" value={Math.round(selectedToken.y)} disabled={!interactive || (!isGM && tokenOwnerId(selectedToken, characters) !== participantId)} onChange={event => void onChangeToken(selectedToken, { y: Number(event.target.value) })}/></label>{isGM && <><label>크기<input type="number" min="24" max="1000" value={selectedToken.size} disabled={!interactive} onChange={event => void onChangeToken(selectedToken, { size: Number(event.target.value) })}/></label><label>색<input type="color" value={selectedToken.color} disabled={!interactive} onChange={event => void onChangeToken(selectedToken, { color: event.target.value })}/></label><label>캐릭터<select data-testid="map-token-character" value={selectedToken.characterId || ''} disabled={!interactive} onChange={event => void onChangeToken(selectedToken, { characterId: event.target.value || null })}><option value="">연결 없음</option>{characters.map(character => <option key={character.id} value={character.id}>{character.data.name || '이름 없는 인물'}</option>)}</select></label><label>소유자<select data-testid="map-token-owner" title={selectedToken.characterId ? '캐릭터 소유자가 자동으로 조작합니다.' : undefined} value={tokenOwnerId(selectedToken, characters) || ''} disabled={!interactive || !!selectedToken.characterId} onChange={event => void onChangeToken(selectedToken, { ownerId: event.target.value || null })}><option value="">GM 관리</option>{participants.filter(person => person.role === 'player').map(person => <option key={person.id} value={person.id}>{person.nickname}</option>)}</select></label><label>레이어<select value={selectedToken.layer} disabled={!interactive} onChange={event => void onChangeToken(selectedToken, { layer: event.target.value as 'public' | 'gm' })}><option value="public">공개</option><option value="gm">GM 전용</option></select></label><button className="icon-button danger" disabled={!interactive} onClick={() => void removeSelected()} aria-label="토큰 삭제"><Trash2 size={15}/></button></>}</div>}
      {!selectedObject && !selectedToken && <div className="map-inspector-placeholder">오브젝트나 토큰을 선택하면 여기에서 편집할 수 있습니다.</div>}
    </div>
  </section>;
}

export default MapBoard;
