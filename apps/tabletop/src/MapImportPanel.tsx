import { useEffect, useId, useState } from 'react';
import type { MapBundle, Scene } from '@coc/shared';
import { readImageDimensions } from '@coc/map-format';
import { MapObjectContent } from './MapBoard';

export type ReplacementTarget = Pick<Scene, 'id' | 'version'>;

function previewSize(bundle: MapBundle) {
  const { scene, assets } = bundle.manifest;
  const id = scene.backgroundAssetId;
  return (id && readImageDimensions(bundle.assets[id], assets[id].mime)) || scene;
}

function MapPreview({ bundle, showGm }: { bundle: MapBundle; showGm: boolean }) {
  const { scene } = bundle.manifest;
  const { width, height } = previewSize(bundle);
  const pattern = useId();
  const [loaded, setLoaded] = useState<{ bundle: MapBundle; urls: Record<string, string> } | null>(null);
  useEffect(() => {
    const urls = Object.fromEntries(Object.entries(bundle.manifest.assets).map(([id, file]) =>
      [id, URL.createObjectURL(new Blob([new Uint8Array(bundle.assets[id])], { type: file.mime }))]
    ));
    setLoaded({ bundle, urls });
    return () => { Object.values(urls).forEach(url => URL.revokeObjectURL(url)); };
  }, [bundle]);
  const urls = loaded?.bundle === bundle ? loaded.urls : undefined;
  const background = scene.backgroundAssetId ? urls?.[scene.backgroundAssetId] : undefined;
  const visible = (item: { layer: 'public' | 'gm' }) => showGm || item.layer === 'public';

  return <div className="map-import-preview">
    <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${scene.name} 지도 미리보기`} data-testid="map-import-preview">
      <defs><pattern id={pattern} width={scene.grid.size} height={scene.grid.size} patternUnits="userSpaceOnUse">
        <path d={`M ${scene.grid.size} 0H 0V ${scene.grid.size}`} fill="none" stroke={scene.grid.color} strokeOpacity=".35" vectorEffect="non-scaling-stroke"/>
      </pattern></defs>
      <rect width={width} height={height} fill="var(--color-map-canvas)"/>
      {background && <image href={background} width={width} height={height} preserveAspectRatio="none"/>}
      {scene.grid.enabled && <rect width={width} height={height} fill={`url(#${pattern})`}/>}
      {scene.objects.filter(visible).map(object => <g key={object.id} data-map-layer={object.layer} opacity={object.opacity ?? 1}
        transform={`rotate(${object.rotation} ${object.x + object.width / 2} ${object.y + object.height / 2})`}>
        <MapObjectContent object={object} imageUrl={object.assetId ? urls?.[object.assetId] : undefined} selecting={false} selected={false}/>
      </g>)}
      {scene.tokens.filter(visible).map(token => <g key={token.id} transform={`translate(${token.x} ${token.y})`} data-map-layer={token.layer}>
        <title>{token.name}</title>
        <circle r={token.size / 2} fill={token.color} stroke="var(--color-sheet)" vectorEffect="non-scaling-stroke"/>
        {token.assetId && urls?.[token.assetId] && <image href={urls[token.assetId]} x={-token.size / 2} y={-token.size / 2}
          width={token.size} height={token.size} clipPath="circle(50%)" preserveAspectRatio="xMidYMid slice"/>}
      </g>)}
    </svg>
  </div>;
}

export function MapImportPanel({ fileName, bundles, scenes, publishedId, busy, editable, notice, onCancel, onApply }: {
  fileName: string; bundles: MapBundle[]; scenes: Scene[]; publishedId: string | null; busy: boolean; editable: boolean; notice: string;
  onCancel: () => void; onApply: (target: ReplacementTarget | null) => void;
}) {
  const [previewIndex, setPreviewIndex] = useState(0);
  const [showGm, setShowGm] = useState(true);
  const [target, setTarget] = useState<ReplacementTarget | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const activeBundle = bundles[previewIndex];
  const replacement = target && scenes.find(scene => scene.id === target.id);
  const assetCount = bundles.reduce((count, map) => count + Object.keys(map.manifest.assets).length, 0);
  function selectTarget(id: string) {
    const scene = scenes.find(value => value.id === id);
    setTarget(scene ? { id: scene.id, version: scene.version } : null);
    setConfirmed(false);
  }

  return <>
    <h2>가져올 맵 검토</h2>
    <p className="map-import-filename">{fileName}</p>
    <div className="map-import-layout">
      <div className="map-import-visual">
        <MapPreview bundle={activeBundle} showGm={showGm}/>
        <label className="map-import-toggle"><input type="checkbox" checked={showGm}
          onChange={event => setShowGm(event.target.checked)}/> 미리보기에 GM 전용 표시</label>
      </div>
      <div className="map-import-choices">
        <div className="import-summary"><strong>장면 {bundles.length}개 · 이미지 {assetCount}개</strong>
          <ul className="map-import-scenes">{bundles.map((bundle, index) => {
            const { width, height } = previewSize(bundle);
            return <li key={index}><button type="button" aria-pressed={previewIndex === index} onClick={() => setPreviewIndex(index)}>
              <span>{bundle.manifest.scene.name}</span><small>{width} × {height}</small>
            </button></li>;
          })}</ul>
        </div>
        {bundles.length === 1 && scenes.length > 0 && <label className="field">
          <span>가져올 위치</span>
          <select value={target?.id || ''} disabled={busy} onChange={event => selectTarget(event.target.value)}>
            <option value="">새 장면 만들기</option>
            {scenes.map(scene => <option key={scene.id} value={scene.id}>{scene.name} 교체{scene.id === publishedId ? ' (공개 중)' : ''}</option>)}
          </select>
        </label>}
        {target && replacement && <div className="map-replace-confirmation">
          {target.id === publishedId && <p>공개 중인 장면입니다. 교체하면 참가자 화면에 바로 반영됩니다.</p>}
          {target.version !== replacement.version && <p>선택한 장면에 변경 사항이 있습니다. <button type="button" className="button button-quiet" onClick={() => selectTarget(replacement.id)}>최신 장면 선택</button></p>}
          <label><input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)}/>
            {replacement.name}의 기존 맵, 토큰과 GM 메모를 교체합니다.
          </label>
        </div>}
      </div>
    </div>
    <p>가져온 토큰의 캐릭터 연결과 참가자 배정은 새로 설정합니다.</p>
    {notice && <p role="alert" className="gate-error">{notice}</p>}
    <div className="dialog-actions">
      <button className="button button-quiet" disabled={busy} onClick={onCancel}>취소</button>
      <button className="button button-primary" disabled={!editable || (target !== null && (!confirmed || !replacement))}
        onClick={() => onApply(target)}>{target ? '기존 장면 교체' : '맵 가져오기'}</button>
    </div>
  </>;
}
