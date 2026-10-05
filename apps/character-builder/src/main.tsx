import React, { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Archive, BookOpen, CircleHelp, RotateCcw } from 'lucide-react';
import { CharacterEditor, createCharacterDraft } from '@coc/ui';
import type { CharacterData } from '@coc/shared';
import './style.css';
import '../../../packages/ui/src/ui.css';

const DRAFT_KEY = 'coc-character-builder-draft-v1';
function loadDraft(): CharacterData {
  try { const raw = localStorage.getItem(DRAFT_KEY); return raw ? { ...createCharacterDraft(), ...JSON.parse(raw) } : createCharacterDraft(); }
  catch { return createCharacterDraft(); }
}
function Builder() {
  const [draft, setDraft] = useState(loadDraft);
  const [editorRevision, setEditorRevision] = useState(0);
  const [lastSaved, setLastSaved] = useState('');
  const [saveError, setSaveError] = useState('');
  const onChange = useCallback((next: CharacterData) => setDraft(next), []);
  useEffect(() => {
    const timeout = window.setTimeout(() => {
      try {
        localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
        setSaveError('');
        setLastSaved(new Intl.DateTimeFormat('ko-KR', { hour: '2-digit', minute: '2-digit' }).format(new Date()));
      } catch {
        setSaveError('브라우저 저장 공간이 부족합니다. 초상화 크기를 줄이고 시트 파일도 저장해 주세요. 작성 중인 내용은 화면에 남아 있습니다.');
      }
    }, 350);
    return () => window.clearTimeout(timeout);
  }, [draft]);
  function reset() {
    if (!window.confirm('작성 중인 시트를 새 조사자 기록으로 초기화할까요?')) return;
    const next = createCharacterDraft(); setDraft(next); setEditorRevision(value=>value+1);
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify(next)); setSaveError(''); } catch { setSaveError('브라우저 저장 공간이 부족합니다.'); }
  }
  return <main className="builder-shell">
    <header className="builder-topbar"><a className="brand-lockup" href="./"><span className="brand-mark">C</span><span><strong>현장 조사 기록</strong><small>CALL OF CTHULHU · 7TH EDITION</small></span></a><div className="builder-tools"><span className="save-state"><i/> {lastSaved ? `${lastSaved} 임시 저장` : '이 브라우저에 자동 저장'}</span><button className="button button-quiet" onClick={reset} title="새 조사자 기록"><RotateCcw size={15}/> 새 기록</button></div></header>
    <div className="builder-context"><BookOpen size={15}/><span>서버 접속 없이 작성하고, 시트 파일을 저장해 GM에게 전달하세요.</span><a href="#instructions"><CircleHelp size={14}/> 파일 안내</a></div>
    <CharacterEditor key={editorRevision} initial={draft} onChange={onChange}/>
    {saveError&&<p className="form-error" role="alert">{saveError}</p>}
    <footer className="builder-footer" id="instructions"><Archive size={15}/><span>파일은 이 기기에 저장됩니다. GM 서버나 계정으로 전송하지 않습니다.</span><span className="footer-spacer"/>CoC 7판 조사자 시트</footer>
  </main>;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><Builder/></React.StrictMode>);
