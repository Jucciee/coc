import { useEffect, useId, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { Maximize2, Minimize2, Minus, X } from 'lucide-react';

export function FloatingWindow({ title, children, status, onClose }: { title: string; children: ReactNode; status?: ReactNode; onClose(): void }) {
  const titleId = useId();
  const [minimized, setMinimized] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [rect, setRect] = useState(() => {
    const width = Math.min(1040, innerWidth - 32), height = Math.min(850, innerHeight - 84);
    return { x: Math.max(16, (innerWidth - width) / 2), y: 64, width, height };
  });
  const cleanupRef = useRef<() => void>(() => {});
  useEffect(() => () => cleanupRef.current(), []);
  useEffect(() => {
    const fit = () => setRect(current => ({ ...current, x: Math.max(8, Math.min(current.x, innerWidth - 180)), y: Math.max(8, Math.min(current.y, innerHeight - 52)), width: Math.min(current.width, innerWidth - 16), height: Math.min(current.height, innerHeight - 32) }));
    window.addEventListener('resize', fit); return () => window.removeEventListener('resize', fit);
  }, []);
  function gesture(event: PointerEvent<HTMLElement>, mode: 'move' | 'resize') {
    if (innerWidth <= 900 || maximized || mode === 'move' && (event.target as HTMLElement).closest('button')) return;
    event.preventDefault(); cleanupRef.current();
    const startX = event.clientX, startY = event.clientY, initial = { ...rect };
    const move = (next: globalThis.PointerEvent) => {
      const dx = next.clientX - startX, dy = next.clientY - startY;
      if (mode === 'move') setRect({ ...initial, x: Math.max(0, Math.min(innerWidth - 180, initial.x + dx)), y: Math.max(0, Math.min(innerHeight - 48, initial.y + dy)) });
      else setRect({ ...initial, width: Math.max(540, Math.min(innerWidth - initial.x - 8, initial.width + dx)), height: Math.max(310, Math.min(innerHeight - initial.y - 8, initial.height + dy)) });
    };
    const stop = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', stop); cleanupRef.current = () => {}; };
    cleanupRef.current = stop; window.addEventListener('pointermove', move); window.addEventListener('pointerup', stop, { once: true });
  }
  return <section role="dialog" aria-labelledby={titleId} className={`character-window ${minimized ? 'minimized' : ''} ${maximized ? 'maximized' : ''}`} style={maximized ? undefined : { left: rect.x, top: rect.y, width: rect.width, height: minimized ? 48 : rect.height }}>
    <header className="window-titlebar" onPointerDown={event => gesture(event, 'move')}>
      <strong id={titleId}>{title}</strong>
      <button className="icon-button" title={minimized ? '시트 펼치기' : '시트 접기'} onClick={() => setMinimized(value => !value)}><Minus size={16}/></button>
      <button className="icon-button" title={maximized ? '이전 크기' : '시트 최대화'} onClick={() => { setMinimized(false); setMaximized(value => !value); }}>{maximized ? <Minimize2 size={16}/> : <Maximize2 size={16}/>}</button>
      <button className="icon-button" title="시트 닫기" aria-label="시트 닫기" onClick={onClose}><X size={18}/></button>
    </header>
    {status && !minimized && <div className="window-status">{status}</div>}
    <div className="window-body" hidden={minimized}>{children}</div>
    {!minimized && !maximized && <button className="window-resize" title="시트 창 크기 조절" aria-label="시트 창 크기 조절" onPointerDown={event => gesture(event, 'resize')}/>}</section>;
}
