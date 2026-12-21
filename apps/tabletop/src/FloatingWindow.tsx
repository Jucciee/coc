import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { Maximize2, Minimize2, Minus, X } from 'lucide-react';

type WindowRect = { x: number; y: number; width: number; height: number };
type WindowAction = 'move' | 'resize';

function adjustRect(rect: WindowRect, mode: WindowAction, dx: number, dy: number): WindowRect {
  if (mode === 'move') return {
    ...rect, x: Math.max(0, Math.min(innerWidth - 180, rect.x + dx)), y: Math.max(0, Math.min(innerHeight - 48, rect.y + dy))
  };
  return {
    ...rect, width: Math.max(540, Math.min(innerWidth - rect.x - 8, rect.width + dx)),
    height: Math.max(310, Math.min(innerHeight - rect.y - 8, rect.height + dy))
  };
}

export function FloatingWindow({ title, children, status, onClose }: { title: string; children: ReactNode; status?: ReactNode; onClose(): void }) {
  const titleId = useId();
  const bodyId = useId();
  const windowRef = useRef<HTMLElement>(null);
  const titlebarRef = useRef<HTMLElement>(null);
  const [minimized, setMinimized] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [rect, setRect] = useState(() => {
    const width = Math.min(1040, innerWidth - 32), height = Math.min(850, innerHeight - 84);
    return { x: Math.max(16, (innerWidth - width) / 2), y: 64, width, height };
  });
  const cleanupRef = useRef<() => void>(() => {});
  useEffect(() => () => cleanupRef.current(), []);
  useLayoutEffect(() => {
    const opener = document.activeElement;
    const panel = windowRef.current;
    titlebarRef.current?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected && panel?.contains(document.activeElement)) opener.focus();
    };
  }, []);
  useEffect(() => {
    const fit = () => setRect(current => ({ ...current, x: Math.max(8, Math.min(current.x, innerWidth - 180)), y: Math.max(8, Math.min(current.y, innerHeight - 52)), width: Math.min(current.width, innerWidth - 16), height: Math.min(current.height, innerHeight - 32) }));
    window.addEventListener('resize', fit); return () => window.removeEventListener('resize', fit);
  }, []);
  function gesture(event: PointerEvent<HTMLElement>, mode: WindowAction) {
    if (innerWidth <= 900 || maximized || event.button !== 0 || mode === 'move' && (event.target as HTMLElement).closest('button')) return;
    event.preventDefault(); cleanupRef.current();
    const { clientX, clientY, pointerId } = event;
    const move = (next: globalThis.PointerEvent) => {
      if (next.pointerId === pointerId) setRect(adjustRect(rect, mode, next.clientX - clientX, next.clientY - clientY));
    };
    const finish = (next: globalThis.PointerEvent) => { if (next.pointerId === pointerId) stop(); };
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', stop);
      cleanupRef.current = () => {};
    };
    cleanupRef.current = stop;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', stop);
  }
  function adjustWithKeyboard(event: KeyboardEvent<HTMLElement>, mode: WindowAction) {
    if (maximized || innerWidth <= 900 || event.target !== event.currentTarget || event.nativeEvent.isComposing) return;
    const step = event.shiftKey ? 48 : 16;
    const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
    const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
    if (!dx && !dy) return;
    event.preventDefault();
    setRect(current => adjustRect(current, mode, dx, dy));
  }
  return <section ref={windowRef} role="dialog" aria-labelledby={titleId} className={`character-window ${minimized ? 'minimized' : ''} ${maximized ? 'maximized' : ''}`} style={maximized ? undefined : { left: rect.x, top: rect.y, width: rect.width, height: minimized ? 48 : rect.height }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || (event.target as Element).closest('input, textarea, select, [contenteditable]')) return;
      event.preventDefault();
      onClose();
    }}>
    <header ref={titlebarRef} role="group" aria-label="시트 창 이동 (방향키)" tabIndex={0} className="window-titlebar" onPointerDown={event => gesture(event, 'move')} onKeyDown={event => adjustWithKeyboard(event, 'move')}>
      <strong id={titleId}>{title}</strong>
      <button className="icon-button" title={minimized ? '시트 펼치기' : '시트 접기'} aria-controls={bodyId} aria-expanded={!minimized} onClick={() => setMinimized(value => !value)}><Minus size={16}/></button>
      <button className="icon-button" title={maximized ? '이전 크기' : '시트 최대화'} onClick={() => { setMinimized(false); setMaximized(value => !value); }}>{maximized ? <Minimize2 size={16}/> : <Maximize2 size={16}/>}</button>
      <button className="icon-button" title="시트 닫기" aria-label="시트 닫기" onClick={onClose}><X size={18}/></button>
    </header>
    {status && !minimized && <div className="window-status">{status}</div>}
    <div className="window-body" id={bodyId} hidden={minimized}>{children}</div>
    {!minimized && !maximized && <button type="button" className="window-resize" title="시트 창 크기 조절" aria-label="시트 창 크기 조절 (방향키)" onPointerDown={event => gesture(event, 'resize')} onKeyDown={event => adjustWithKeyboard(event, 'resize')}/>}</section>;
}
