import type { CharacterBackgroundDetails, CharacterData, CharacterFile, CharacterRelationship } from '@coc/shared';
import { ATTRIBUTE_LABELS, autoAllocateSkills, calculateSkillAllocation, clampSkillsToMaximum, createDefaultCharacter, deriveStats, generateAttributes, rebaseAttributeSkills, setSkillWithinBudget } from '@coc/coc-rules';
import { exportCharacterFile, parseCharacterFile } from '@coc/character-format';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, Dices, ImagePlus, Sparkles } from 'lucide-react';

export interface CharacterEditorProps {
  initial?: CharacterData;
  title?: string;
  readOnly?: boolean;
  onChange?: (data: CharacterData) => void;
  onExport?: (file: CharacterFile) => void;
  onRoll?: (kind: 'skill' | 'attribute' | 'pool', key: string) => void;
  rollDisabled?: boolean;
}

const ATTR_KEYS = ['str','con','siz','dex','app','int','pow','edu'] as const;
const SKILL_GROUPS = ['관찰','대인 관계','지식','조작','전투','이동','생존'];
const SKILL_GROUP_FOR: Record<string, string> = {
  '관찰력':'관찰','듣기':'관찰','추적':'관찰','심리학':'대인 관계','매혹':'대인 관계','말재주':'대인 관계','위협':'대인 관계','재력':'대인 관계','역사':'지식','자료 조사':'지식','언어(모국어)':'지식','오컬트':'지식','과학(전문)':'지식','의학':'조작','응급처치':'조작','열쇠공':'조작','은밀행동':'이동','회피':'이동','오르기':'이동','생존(전문)':'생존','사격(권총)':'전투','근접전(격투)':'전투'
};
const KOREAN_SKILLS: Record<string,string> = {
  'Accounting':'회계','Anthropology':'인류학','Appraise':'감정','Archaeology':'고고학','Art/Craft':'예술/공예','Charm':'매혹','Climb':'등반','Credit Rating':'재력','Cthulhu Mythos':'크툴루 신화','Disguise':'변장','Dodge':'회피','Drive Auto':'자동차 운전','Electrical Repair':'전기 수리','Fast Talk':'말재주','Fighting (Brawl)':'격투','Firearms (Handgun)':'사격(권총)','First Aid':'응급처치','History':'역사','Intimidate':'위협','Jump':'도약','Language (Own)':'모국어','Law':'법률','Library Use':'자료 조사','Listen':'듣기','Locksmith':'열쇠공','Medicine':'의료','Natural World':'자연','Navigate':'항법','Occult':'오컬트','Persuade':'설득','Psychology':'심리학','Ride':'승마','Science':'과학','Sleight of Hand':'손재주','Spot Hidden':'관찰','Stealth':'은밀행동','Survival':'생존','Swim':'수영','Track':'추적'
};

function initialData(data?: CharacterData): CharacterData {
  const defaults = createDefaultCharacter();
  return data ? { ...defaults, ...structuredClone(data), backgroundDetails: data.backgroundDetails ?? defaults.backgroundDetails, relationships: data.relationships ?? [] } : defaults;
}

const BACKGROUND_DETAIL_FIELDS: { key: keyof CharacterBackgroundDetails; label: string; hint: string }[] = [
  { key: 'appearance', label: '외모', hint: '인상착의, 눈에 띄는 특징' }, { key: 'beliefs', label: '신념과 사상', hint: '중요하게 여기는 가치' },
  { key: 'importantPeople', label: '중요한 인물', hint: '삶에 영향을 준 사람' }, { key: 'meaningfulPlaces', label: '의미 있는 장소', hint: '돌아가고 싶은 곳, 피하고 싶은 곳' },
  { key: 'possessions', label: '소중한 소지품', hint: '잃고 싶지 않은 물건' }, { key: 'traits', label: '성격 특성', hint: '습관, 장점, 결점' },
  { key: 'injuries', label: '상처와 흉터', hint: '몸과 마음에 남은 흔적' }, { key: 'phobias', label: '공포와 집착', hint: '두려움이나 놓지 못하는 것' },
  { key: 'magicalExperience', label: '마법 경험', hint: '초자연 현상과의 접점' }
];

function download(file: CharacterFile) {
  const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${(file.character.name || 'investigator').replace(/[\\/:*?"<>|]/g, '_')}.coc.json`;
  link.click();
  URL.revokeObjectURL(url);
}

export function CharacterEditor({ initial, title = '인물 기록', readOnly = false, onChange, onExport, onRoll, rollDisabled = false }: CharacterEditorProps) {
  const [data, setData] = useState(() => initialData(initial));
  const [imported, setImported] = useState<CharacterFile | null>(null);
  const [error, setError] = useState('');
  const [savedHint, setSavedHint] = useState('');
  const [allocationHint, setAllocationHint] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const portraitInput = useRef<HTMLInputElement>(null);
  const skills = useMemo(() => Object.keys(data.skills).sort((a,b) => (SKILL_GROUPS.indexOf(SKILL_GROUP_FOR[a] || '지식') - SKILL_GROUPS.indexOf(SKILL_GROUP_FOR[b] || '지식')) || a.localeCompare(b)), [data.skills]);
  const stats = deriveStats(data.attributes, data.age);
  const occupationBudget = data.occupationSkillBudget ?? Math.max(0, data.attributes.edu * 4);
  const personalBudget = data.personalSkillBudget ?? Math.max(0, data.attributes.int * 2);
  const maxSkillValue = data.maxSkillValue ?? 99;
  const totalSkillBudget = occupationBudget + personalBudget;
  const skillAllocation = calculateSkillAllocation(data.skills, data.attributes, totalSkillBudget);

  useEffect(() => { onChange?.(data); }, [data, onChange]);
  const patch = (part: Partial<CharacterData>) => setData(current => ({ ...current, ...part }));
  const patchAttributes = (attributes: CharacterData['attributes']) => setData(current => {
    return { ...current, attributes, skills: rebaseAttributeSkills(current.skills, current.attributes, attributes, current.maxSkillValue ?? 99) };
  });
  const patchAttribute = (key: typeof ATTR_KEYS[number], value: number) => patchAttributes({ ...data.attributes, [key]: value });
  const patchSkill = (key: string, value: number) => {
    const budget = (data.occupationSkillBudget ?? Math.max(0, data.attributes.edu * 4)) + (data.personalSkillBudget ?? Math.max(0, data.attributes.int * 2));
    const result = setSkillWithinBudget(data.skills, key, value, data.attributes, budget, data.maxSkillValue ?? 99);
    setAllocationHint(result.capped ? '예산 또는 기능 최대값에 도달해 입력값을 조정했습니다.' : '');
    setData(current => ({ ...current, skills: setSkillWithinBudget(current.skills, key, value, current.attributes,
      (current.occupationSkillBudget ?? Math.max(0, current.attributes.edu * 4)) + (current.personalSkillBudget ?? Math.max(0, current.attributes.int * 2)), current.maxSkillValue ?? 99).skills }));
  };
  const patchBackgroundDetail = (key: keyof CharacterBackgroundDetails, value: string) => setData(current => ({ ...current, backgroundDetails: { ...(current.backgroundDetails ?? initialData().backgroundDetails!), [key]: value } }));
  const patchRelationship = (id: string, part: Partial<CharacterRelationship>) => setData(current => ({ ...current, relationships: (current.relationships ?? []).map(item => item.id === id ? { ...item, ...part } : item) }));
  const addRelationship = () => setData(current => ({ ...current, relationships: [...(current.relationships ?? []), { id: `rel-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, person: '', relationship: '', description: '' }] }));
  const removeRelationship = (id: string) => setData(current => ({ ...current, relationships: (current.relationships ?? []).filter(item => item.id !== id) }));
  const patchPool = (key: 'hp'|'mp'|'san'|'luck', part: 'current'|'max', value: number) => setData(current => ({ ...current, [key]: { ...current[key], [part]: Math.max(0, Math.min(key === 'san' ? 99 : 999, Math.round(value || 0))) } }));

  async function importFile(file?: File) {
    if (!file) return;
    try {
      const parsed = parseCharacterFile(await file.text());
      setImported(parsed);
      setError('');
    } catch (reason) { setError(reason instanceof Error ? reason.message : '시트 파일을 읽지 못했습니다.'); }
  }
  function applyImport() { if (imported) { setData(structuredClone(imported.character)); setImported(null); setError(''); } }
  async function choosePortrait(file?: File) {
    if (!file) return;
    if (!['image/png','image/jpeg','image/webp'].includes(file.type) || file.size > 2 * 1024 * 1024) { setError('PNG, JPEG, WebP 형식의 2MB 이하 이미지를 선택해 주세요.'); return; }
    const reader = new FileReader(); reader.onload = () => patch({ portrait: String(reader.result || '') }); reader.readAsDataURL(file);
  }
  function exportNow() { try { const file = exportCharacterFile(data); onExport?.(file); download(file); setSavedHint('파일을 저장했습니다.'); window.setTimeout(() => setSavedHint(''), 2200); } catch (reason) { setError(reason instanceof Error ? reason.message : '파일을 저장하지 못했습니다.'); } }
  function autoAllocate() {
    const focus = { '관찰력':60, '듣기':50, '자료 조사':50, '심리학':45, '응급처치':45, '은밀행동':40, '회피':40, '오컬트':35 };
    const next = autoAllocateSkills(data.skills, focus, data.attributes, totalSkillBudget, maxSkillValue);
    setAllocationHint('남은 예산 안에서 시작 기능을 배분했습니다.');
    patch({ skills: next });
  }
  function applyDerivedPools() {
    setData(current => ({ ...current, hp:{current:Math.min(current.hp.current,stats.hp),max:stats.hp}, mp:{current:Math.min(current.mp.current,stats.mp),max:stats.mp}, san:{current:Math.min(current.san.current,stats.san),max:99} }));
  }

  return <div className="editor-layout">
    <section className="editor-form" aria-label="캐릭터 정보 편집">
      <header className="section-heading"><div><span className="eyebrow">PERSONAL FILE / 1920—</span><h2>{title}</h2></div><div className="editor-actions">
        <button className="button button-quiet" onClick={() => fileInput.current?.click()} disabled={readOnly} title="캐릭터 JSON 가져오기"><ArrowUpFromLine size={16}/> 불러오기</button>
        <input ref={fileInput} hidden type="file" accept=".json,.coc.json,application/json" onChange={event => void importFile(event.target.files?.[0])}/>
        <button className="button button-primary" onClick={exportNow}><ArrowDownToLine size={16}/> 시트 파일 저장</button>
      </div></header>
      <div className="identity-block">
        <button type="button" className="portrait-picker" onClick={() => portraitInput.current?.click()} disabled={readOnly} aria-label="초상화 선택">
          {data.portrait ? <img src={data.portrait} alt="인물 초상화"/> : <><ImagePlus size={20}/><span>초상화 추가</span></>}
        </button>
        <input ref={portraitInput} hidden type="file" accept="image/png,image/jpeg,image/webp" onChange={event => void choosePortrait(event.target.files?.[0])}/>
        <div className="identity-fields">
          <label className="field"><span>이름</span><input value={data.name} maxLength={100} placeholder="조사자 이름" onChange={e => patch({name:e.target.value})} disabled={readOnly}/></label>
          <div className="field-row"><label className="field"><span>나이</span><input type="number" min={15} max={99} value={data.age} onChange={e => patch({age:Number(e.target.value)})} disabled={readOnly}/></label><label className="field"><span>직업</span><input value={data.occupation} maxLength={100} placeholder="직업" onChange={e => patch({occupation:e.target.value})} disabled={readOnly}/></label></div>
          <div className="field-row"><label className="field"><span>거주지</span><input value={data.residence} maxLength={120} onChange={e => patch({residence:e.target.value})} disabled={readOnly}/></label><label className="field"><span>출신지</span><input value={data.birthplace} maxLength={120} onChange={e => patch({birthplace:e.target.value})} disabled={readOnly}/></label></div>
        </div>
      </div>
      <div className="form-section"><div className="section-heading compact"><div><span className="eyebrow">01 / 능력</span><h3>기본 능력치</h3></div><button className="button button-quiet" onClick={() => patchAttributes(generateAttributes())} disabled={readOnly}><Dices size={16}/> 주사위 생성</button></div>
        <div className="attribute-grid">{ATTR_KEYS.map(key => <div className="attribute-field" key={key}><button type="button" className="roll-link" onClick={() => onRoll?.('attribute',key)} disabled={!onRoll || rollDisabled} aria-label={`${ATTRIBUTE_LABELS[key]} 판정`}>{ATTRIBUTE_LABELS[key]}</button><input aria-label={`${ATTRIBUTE_LABELS[key]} 능력치`} type="number" min={1} max={99} value={data.attributes[key]} onChange={e => patchAttribute(key,Number(e.target.value))} disabled={readOnly}/><small>{key.toUpperCase()}</small></div>)}</div>
        <div className="derived-row"><span>체력 <b>{stats.hp}</b></span><span>마력 <b>{stats.mp}</b></span><span>이동력 <b>{stats.movement}</b></span><span>피해 보너스 <b>{stats.damageBonus}</b></span><button type="button" className="button button-quiet" onClick={applyDerivedPools} disabled={readOnly}>파생 체력·마력 반영</button></div>
      </div>
      <div className="form-section"><div className="section-heading compact"><div><span className="eyebrow">02 / 숙련</span><h3>기능 배분</h3></div><button className="button button-quiet" onClick={autoAllocate} disabled={readOnly}><Sparkles size={16}/> 시작 배분 도움</button></div>
        <div className="budget-settings">
          <label className="field"><span>기능 최대값</span><input type="number" min={1} max={99} value={maxSkillValue} onChange={e => { const nextMax = Math.max(1,Math.min(99,Number(e.target.value)||1)); patch({ maxSkillValue: nextMax, skills: clampSkillsToMaximum(data.skills, nextMax) }); }} disabled={readOnly}/></label>
          <label className="field"><span>직업 기능 예산</span><input type="number" min={0} max={2000} placeholder={`기본 ${data.attributes.edu * 4}`} value={data.occupationSkillBudget ?? ''} onChange={e => patch({occupationSkillBudget:e.target.value===''?undefined:Math.max(0,Math.min(2000,Number(e.target.value)||0))})} disabled={readOnly}/></label>
          <label className="field"><span>개인 기능 예산</span><input type="number" min={0} max={2000} placeholder={`기본 ${data.attributes.int * 2}`} value={data.personalSkillBudget ?? ''} onChange={e => patch({personalSkillBudget:e.target.value===''?undefined:Math.max(0,Math.min(2000,Number(e.target.value)||0))})} disabled={readOnly}/></label>
        </div>
        <div className={`budget-strip${skillAllocation.overBudget ? ' is-over-budget' : ''}`}><span>직업 예산 <b>{occupationBudget}</b></span><span>개인 예산 <b>{personalBudget}</b></span><span>현재 투자 <b>{skillAllocation.spent}</b></span><span>남은 예산 <b>{skillAllocation.remaining}</b></span><small>기본값을 제외한 투자 합계입니다. 모국어는 교육, 회피는 민첩성의 절반이 기본값입니다. 예산 입력을 비우면 교육×4 / 지능×2를 사용합니다.</small></div>
        {skillAllocation.overBudget > 0 && <p className="allocation-warning" role="status">기존 기능 배분이 예산을 {skillAllocation.overBudget}점 초과합니다. 기존 값은 유지되며, 기능을 낮추거나 예산을 늘리기 전까지 추가 배분할 수 없습니다.</p>}
        {allocationHint && <p className="allocation-hint" role="status">{allocationHint}</p>}
        <div className="skill-list">{skills.map(skill => <div className="skill-row" key={skill}><button type="button" className="skill-roll" onClick={() => onRoll?.('skill',skill)} disabled={!onRoll || rollDisabled} aria-label={`${KOREAN_SKILLS[skill] || skill} 판정`}>{KOREAN_SKILLS[skill] || skill}</button><small>{skill}</small><input aria-label={`${skill} 기능값`} type="number" min={0} max={maxSkillValue} value={data.skills[skill]} onChange={e => patchSkill(skill,Number(e.target.value))} disabled={readOnly}/></div>)}</div>
      </div>
      <div className="form-section"><div className="section-heading compact"><div><span className="eyebrow">03 / 상태</span><h3>자원과 소지품</h3></div></div>
        <div className="pool-grid">{(['hp','mp','san','luck'] as const).map(key => <div className="pool-field" key={key}><div className="pool-title"><strong>{{hp:'체력',mp:'마력',san:'이성',luck:'행운'}[key]}</strong>{key==='san'&&<button type="button" className="roll-link" onClick={() => onRoll?.('pool','san')} disabled={!onRoll || rollDisabled}>이성 판정</button>}</div><label><span>현재</span><input type="number" value={data[key].current} min={0} max={key==='san'?99:999} onChange={e => patchPool(key,'current',Number(e.target.value))} disabled={readOnly}/></label><label><span>최대</span><input type="number" value={data[key].max} min={0} max={key==='san'?99:999} onChange={e => patchPool(key,'max',Number(e.target.value))} disabled={readOnly}/></label></div>)}</div>
        <div className="field-row"><label className="field"><span>기존 배경 메모</span><textarea value={data.background} maxLength={20000} onChange={e => patch({background:e.target.value})} disabled={readOnly}/></label><label className="field"><span>장비와 소지품</span><textarea value={data.equipment} maxLength={10000} onChange={e => patch({equipment:e.target.value})} disabled={readOnly}/></label></div>
        <div className="background-card"><div className="background-heading"><div><span className="eyebrow">INVESTIGATOR HISTORY</span><h4>상세 배경</h4></div><span>필요한 항목을 자유롭게 작성하세요</span></div><div className="background-detail-grid">{BACKGROUND_DETAIL_FIELDS.map(field=><label className="field background-detail" key={field.key}><span>{field.label}</span><textarea placeholder={field.hint} maxLength={3000} value={data.backgroundDetails?.[field.key] ?? ''} onChange={e=>patchBackgroundDetail(field.key,e.target.value)} disabled={readOnly}/></label>)}</div></div>
        <div className="relationships-card"><div className="background-heading"><div><span className="eyebrow">PEOPLE AROUND THE INVESTIGATOR</span><h4>인물 관계</h4></div><button type="button" className="button button-quiet" onClick={addRelationship} disabled={readOnly}>＋ 인물 추가</button></div>{(data.relationships ?? []).length===0?<p className="empty-relationships">아직 등록한 인물이 없습니다.</p>:<div className="relationship-list">{data.relationships!.map((person,index)=><article className="relationship-item" key={person.id}><div className="relationship-head"><b>인물 {index+1}</b><button type="button" className="remove-link" onClick={()=>removeRelationship(person.id)} disabled={readOnly}>삭제</button></div><div className="field-row"><label className="field"><span>이름</span><input value={person.person} maxLength={120} onChange={e=>patchRelationship(person.id,{person:e.target.value})} disabled={readOnly}/></label><label className="field"><span>관계</span><input value={person.relationship} maxLength={120} placeholder="예: 오랜 친구, 후원자" onChange={e=>patchRelationship(person.id,{relationship:e.target.value})} disabled={readOnly}/></label></div><label className="field"><span>설명</span><textarea value={person.description} maxLength={2000} placeholder="이 인물이 조사자에게 중요한 이유" onChange={e=>patchRelationship(person.id,{description:e.target.value})} disabled={readOnly}/></label></article>)}</div>}</div>
        <label className="field"><span>메모</span><textarea value={data.notes} maxLength={5000} onChange={e => patch({notes:e.target.value})} disabled={readOnly}/></label>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}{savedHint && <p className="form-success" role="status">{savedHint}</p>}
    </section>
    <aside className="sheet-preview" aria-label="인쇄용 시트 미리보기"><div className="preview-caption"><span className="eyebrow">FIELD COPY / 07</span><span>CoC 7th</span></div><div className="preview-portrait">{data.portrait ? <img src={data.portrait} alt=""/> : <span>{data.name?.slice(0,1) || 'C'}</span>}</div><h2>{data.name || '이름 없는 조사자'}</h2><p className="preview-subtitle">{data.occupation || '직업 미기록'} · {data.age || '—'}세</p><div className="preview-rule"/>
      <div className="preview-pools">{(['hp','mp','san','luck'] as const).map(key => <div key={key}><small>{{hp:'체력',mp:'마력',san:'이성',luck:'행운'}[key]}</small><b>{data[key].current}<i>/ {data[key].max}</i></b></div>)}</div>
      <div className="preview-attributes">{ATTR_KEYS.map(key => <div key={key}><small>{ATTRIBUTE_LABELS[key]}</small><b>{data.attributes[key]}</b><i>{Math.floor(data.attributes[key]/2)} / {Math.floor(data.attributes[key]/5)}</i></div>)}</div>
      <div className="preview-rule"/><div className="preview-skills"><h3>주요 기능</h3>{skills.filter(key => data.skills[key] >= 40).sort((a,b)=>data.skills[b]-data.skills[a]).slice(0,8).map(key=><div key={key}><span>{KOREAN_SKILLS[key]||key}</span><b>{data.skills[key]}%</b></div>)}</div>
      {data.background && <p className="preview-note">{data.background.slice(0,180)}</p>}<div className="preview-foot">INVESTIGATOR RECORD · {data.residence || 'ARCHIVE'}</div>
    </aside>
    {imported && <div className="modal-backdrop" role="presentation" onMouseDown={e=>{if(e.target===e.currentTarget)setImported(null)}}><section className="dialog-panel" role="dialog" aria-modal="true" aria-labelledby="import-title"><button className="dialog-close" onClick={()=>setImported(null)} aria-label="닫기">×</button><span className="eyebrow">FILE REVIEW</span><h2 id="import-title">가져올 시트를 확인하세요</h2><p>{imported.character.name || '이름 없는 조사자'} · {imported.character.occupation || '직업 미기록'}</p><div className="import-summary">능력치 {ATTR_KEYS.map(key=>`${ATTRIBUTE_LABELS[key]} ${imported.character.attributes[key]}`).join(' · ')}<br/>기능 {Object.keys(imported.character.skills).length}개 · 이미지 {imported.character.portrait ? '포함' : '없음'}</div><div className="dialog-actions"><button className="button button-quiet" onClick={()=>setImported(null)}>취소</button><button className="button button-primary" onClick={applyImport}>이 시트로 바꾸기</button></div></section></div>}
  </div>;
}

export function createCharacterDraft(): CharacterData { return createDefaultCharacter(); }
