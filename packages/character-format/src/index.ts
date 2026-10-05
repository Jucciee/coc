import type { Attributes, CharacterBackgroundDetails, CharacterData, CharacterFile, CharacterRelationship, Pool } from '@coc/shared';

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_PORTRAIT_BYTES = 2 * 1024 * 1024;
const ATTRIBUTE_KEYS: (keyof Attributes)[] = ['str', 'con', 'siz', 'dex', 'app', 'int', 'pow', 'edu'];
const ATTRIBUTE_LABELS: Record<keyof Attributes, string> = { str: '근력', con: '건강', siz: '크기', dex: '민첩성', app: '외모', int: '지능', pow: '정신력', edu: '교육' };
const FIELD_LABELS: Record<string, string> = { occupation: '직업', residence: '거주지', birthplace: '출생지', background: '배경', equipment: '장비', notes: '메모' };
const LIMITS: Record<string, number> = { name: 100, occupation: 120, residence: 120, birthplace: 120, background: 20000, equipment: 10000, notes: 20000 };
const POOLS = ['hp', 'mp', 'san', 'luck'] as const;
const BACKGROUND_DETAIL_KEYS = ['appearance', 'beliefs', 'importantPeople', 'meaningfulPlaces', 'possessions', 'traits', 'injuries', 'phobias', 'magicalExperience'] as const;
const BACKGROUND_DETAIL_LABELS: Record<(typeof BACKGROUND_DETAIL_KEYS)[number], string> = {
  appearance: '외모', beliefs: '신념', importantPeople: '중요한 인물', meaningfulPlaces: '의미 있는 장소',
  possessions: '소중한 소지품', traits: '성격 특성', injuries: '상처', phobias: '공포', magicalExperience: '마법 경험'
};

function invalid(message: string): never { throw new Error(message); }
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function number(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) invalid(`${label} 값은 ${min}~${max} 범위의 정수여야 합니다.`);
  return value;
}
function string(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || value.length > max) invalid(`${label}은(는) ${max}자 이내의 문자열이어야 합니다.`);
  return value;
}

function decodeBase64Portrait(value: string): { mime: string; bytes: Uint8Array } {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/i.exec(value);
  if (!match || match[2].length % 4 !== 0) invalid('초상화는 PNG, JPEG, WebP 형식의 base64 이미지여야 합니다.');
  const estimated = Math.floor(match[2].length * 3 / 4);
  if (estimated > MAX_PORTRAIT_BYTES) invalid('초상화 파일은 2MB 이하여야 합니다.');
  let binary: string;
  try { binary = atob(match[2]); } catch { return invalid('초상화 데이터가 올바른 base64 형식이 아닙니다.'); }
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  if (bytes.length > MAX_PORTRAIT_BYTES) invalid('초상화 파일은 2MB 이하여야 합니다.');
  const mime = match[1].toLowerCase();
  const valid = mime === 'image/png' ? bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v)
    : mime === 'image/jpeg' ? bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    : bytes.length >= 12 && String.fromCharCode(...bytes.slice(0,4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8,12)) === 'WEBP';
  if (!valid) invalid('초상화 파일 내용과 이미지 형식이 일치하지 않습니다.');
  return { mime, bytes };
}

export function validateCharacterData(input: unknown): CharacterData {
  if (!object(input)) return invalid('캐릭터 데이터가 객체가 아닙니다.');
  const name = string(input.name ?? '', LIMITS.name, '이름');
  const age = number(input.age ?? 30, 15, 99, '나이');
  const text: Pick<CharacterData, 'occupation' | 'residence' | 'birthplace' | 'background' | 'equipment' | 'notes'> = {
    occupation: string(input.occupation ?? '', LIMITS.occupation!, FIELD_LABELS.occupation!),
    residence: string(input.residence ?? '', LIMITS.residence!, FIELD_LABELS.residence!),
    birthplace: string(input.birthplace ?? '', LIMITS.birthplace!, FIELD_LABELS.birthplace!),
    background: string(input.background ?? '', LIMITS.background!, FIELD_LABELS.background!),
    equipment: string(input.equipment ?? '', LIMITS.equipment!, FIELD_LABELS.equipment!),
    notes: string(input.notes ?? '', LIMITS.notes!, FIELD_LABELS.notes!)
  };
  const portrait = string(input.portrait ?? '', Math.ceil(MAX_PORTRAIT_BYTES * 4 / 3) + 64, '초상화');
  if (portrait) decodeBase64Portrait(portrait);
  const rawAttributes = object(input.attributes) ? input.attributes : invalid('능력치 정보가 없습니다.');
  const attributes = {} as Attributes;
  for (const key of ATTRIBUTE_KEYS) attributes[key] = number(rawAttributes[key], 0, 100, `능력치 ${ATTRIBUTE_LABELS[key]}`);
  const maxSkillValue = input.maxSkillValue === undefined ? 99 : number(input.maxSkillValue, 1, 99, '기능 최대값');
  const rawSkills = object(input.skills) ? input.skills : invalid('기능 정보가 올바르지 않습니다.');
  const skills: Record<string, number> = {};
  const skillEntries = Object.entries(rawSkills);
  if (skillEntries.length > 500) invalid('기능 항목은 500개 이하여야 합니다.');
  for (const [key, value] of skillEntries) {
    if (!key.trim() || key.length > 100) invalid('기능 이름은 1~100자여야 합니다.');
    skills[key] = number(value, 0, maxSkillValue, `기능 ${key}`);
  }
  const pools = {} as Record<(typeof POOLS)[number], Pool>;
  for (const key of POOLS) {
    const raw = input[key];
    if (!object(raw)) invalid(`${key} 현재치와 최대치가 필요합니다.`);
    const max = number(raw.max, 0, key === 'san' ? 99 : 999, `${key} 최대치`);
    const current = number(raw.current, 0, max, `${key} 현재치`);
    pools[key] = { current, max };
  }
  let backgroundDetails: CharacterBackgroundDetails | undefined;
  if (input.backgroundDetails !== undefined) {
    const rawDetails = object(input.backgroundDetails) ? input.backgroundDetails : invalid('상세 배경 정보가 올바르지 않습니다.');
    backgroundDetails = {} as CharacterBackgroundDetails;
    for (const key of BACKGROUND_DETAIL_KEYS) {
      backgroundDetails[key] = string(rawDetails[key] ?? '', 3000, BACKGROUND_DETAIL_LABELS[key]);
    }
  }
  let relationships: CharacterRelationship[] | undefined;
  if (input.relationships !== undefined) {
    if (!Array.isArray(input.relationships) || input.relationships.length > 100) invalid('인물 관계는 100개 이하여야 합니다.');
    const ids = new Set<string>();
    relationships = input.relationships.map((entry, index) => {
      if (!object(entry)) return invalid(`인물 관계 ${index + 1}의 형식이 올바르지 않습니다.`);
      const id = entry.id === undefined ? `relationship-${index + 1}` : string(entry.id, 64, '관계 ID');
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || ids.has(id)) invalid('인물 관계 ID가 올바르지 않습니다.');
      ids.add(id);
      return { id, person: string(entry.person ?? '', 120, '관계 인물'), relationship: string(entry.relationship ?? '', 120, '관계'), description: string(entry.description ?? '', 2000, '관계 설명') };
    });
  }
  const occupationSkillBudget = input.occupationSkillBudget === undefined ? undefined : number(input.occupationSkillBudget, 0, 2000, '직업 기능 예산');
  const personalSkillBudget = input.personalSkillBudget === undefined ? undefined : number(input.personalSkillBudget, 0, 2000, '개인 기능 예산');
  return { name, age, ...text, portrait, attributes, skills, ...pools,
    ...(backgroundDetails ? { backgroundDetails } : {}), ...(relationships ? { relationships } : {}),
    maxSkillValue, ...(occupationSkillBudget === undefined ? {} : { occupationSkillBudget }), ...(personalSkillBudget === undefined ? {} : { personalSkillBudget }) };
}

export function exportCharacterFile(data: CharacterData): CharacterFile {
  return { format: 'coc-character', schemaVersion: 1, ruleset: 'coc7', character: validateCharacterData(data) };
}

export function parseCharacterFile(input: unknown | string): CharacterFile {
  let parsed: unknown = input;
  if (typeof input === 'string') {
    if (new TextEncoder().encode(input).byteLength > MAX_FILE_BYTES) invalid('캐릭터 파일은 4MB 이하여야 합니다.');
    try { parsed = JSON.parse(input); } catch { return invalid('캐릭터 파일의 JSON 형식이 올바르지 않습니다.'); }
  }
  if (!object(parsed)) return invalid('캐릭터 파일이 객체가 아닙니다.');
  try {
    if (new TextEncoder().encode(JSON.stringify(parsed)).byteLength > MAX_FILE_BYTES) invalid('캐릭터 파일은 4MB 이하여야 합니다.');
  } catch (error) {
    if (error instanceof Error && error.message.includes('4MB')) throw error;
    return invalid('캐릭터 파일의 데이터 구조가 올바르지 않습니다.');
  }
  if (parsed.format !== 'coc-character') invalid('지원하지 않는 캐릭터 파일 형식입니다.');
  if (parsed.schemaVersion !== 0 && parsed.schemaVersion !== 1) invalid('지원하지 않는 캐릭터 파일 버전입니다.');
  if (parsed.ruleset !== undefined && parsed.ruleset !== 'coc7') invalid('지원하지 않는 규칙 버전입니다.');
  // Version 0 used the same character payload but did not always include a ruleset marker.
  const raw = parsed.character ?? (parsed.schemaVersion === 0 ? parsed.data : undefined);
  if (!object(raw)) return invalid('캐릭터 파일에 캐릭터 데이터가 없습니다.');
  return { format: 'coc-character', schemaVersion: 1, ruleset: 'coc7', character: validateCharacterData(raw) };
}
