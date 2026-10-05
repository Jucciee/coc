import type { Attributes, CharacterData, Difficulty, DiceResult, PercentileResult, Pool } from '@coc/shared';

export const ATTRIBUTE_LABELS: Record<keyof Attributes, string> = {
  str: '근력', con: '건강', siz: '크기', dex: '민첩성', app: '외모', int: '지능', pow: '정신력', edu: '교육'
};

// Core skills and their unmodified starting percentages (occupation/personal allocations are added separately).
export const DEFAULT_SKILLS: Record<string, number> = {
  '감정': 5, '관찰력': 25, '근접전(격투)': 25, '기계 수리': 10, '도약': 20, '듣기': 20,
  '도서관 이용': 20, '말재주': 5, '매혹': 15, '법률': 5, '변장': 5, '사격(권총)': 20, '사격(소총/산탄총)': 25,
  '수영': 20, '승마': 5, '심리학': 10, '언어(모국어)': 0, '언어(외국어)': 1,
  '열쇠공': 1, '오르기': 20, '오컬트': 5, '위협': 15, '응급처치': 30, '은밀행동': 20,
  '자동차 운전': 20, '자료 조사': 20, '재력': 0, '전기 수리': 10, '중장비 조작': 1,
  '추적': 10, '투척': 20, '회계': 5, '역사': 5, '고고학': 1, '인류학': 1,
  '예술/공예(전문)': 5, '항법': 10, '의학': 1, '과학(전문)': 1, '자연': 10,
  '생존(전문)': 10, '정신분석': 1, '신화(크툴루)': 0, '회피': 0
};

/** Baselines supplied by attributes are not skill points spent from either pool. */
export function skillBaseline(name: string, attributes: Attributes): number {
  if (name === '언어(모국어)') return attributes.edu;
  if (name === '회피') return Math.floor(attributes.dex / 2);
  return DEFAULT_SKILLS[name] ?? 0;
}

export interface SkillAllocation {
  spent: number;
  budget: number;
  remaining: number;
  overBudget: number;
}

export function calculateSkillAllocation(skills: Record<string, number>, attributes: Attributes, budget: number): SkillAllocation {
  const spent = Object.entries(skills).reduce((sum, [name, value]) => sum + Math.max(0, value - skillBaseline(name, attributes)), 0);
  const normalizedBudget = Math.max(0, Math.floor(Number.isFinite(budget) ? budget : 0));
  return { spent, budget: normalizedBudget, remaining: normalizedBudget - spent, overBudget: Math.max(0, spent - normalizedBudget) };
}

/** Keep points spent above attribute-based baselines when EDU or DEX changes. */
export function rebaseAttributeSkills(skills: Record<string, number>, previous: Attributes, next: Attributes, maxSkillValue = 99): Record<string, number> {
  const rebased = { ...skills };
  const cap = Math.max(1, Math.min(99, Math.floor(Number.isFinite(maxSkillValue) ? maxSkillValue : 99)));
  for (const name of ['언어(모국어)', '회피']) {
    if (!(name in skills)) continue;
    const investment = Math.max(0, skills[name] - skillBaseline(name, previous));
    rebased[name] = Math.min(cap, skillBaseline(name, next) + investment);
  }
  return rebased;
}

export function clampSkillsToMaximum(skills: Record<string, number>, maxSkillValue: number): Record<string, number> {
  const cap = Math.max(1, Math.min(99, Math.floor(Number.isFinite(maxSkillValue) ? maxSkillValue : 99)));
  return Object.fromEntries(Object.entries(skills).map(([name, value]) => [name, Math.min(cap, value)]));
}

/** Apply a requested value while preserving legacy over-budget sheets and allowing refunds. */
export function setSkillWithinBudget(
  skills: Record<string, number>, name: string, requested: number, attributes: Attributes, budget: number, maxSkillValue = 99
): { skills: Record<string, number>; value: number; capped: boolean } {
  const current = skills[name] ?? skillBaseline(name, attributes);
  const cap = Math.max(1, Math.min(99, Math.floor(Number.isFinite(maxSkillValue) ? maxSkillValue : 99)));
  const target = Math.max(0, Math.min(cap, Math.round(Number.isFinite(requested) ? requested : 0)));
  if (target <= current) return { skills: { ...skills, [name]: target }, value: target, capped: false };

  const allocation = calculateSkillAllocation(skills, attributes, budget);
  const available = Math.max(0, allocation.remaining);
  const baseline = skillBaseline(name, attributes);
  const allowed = Math.min(target, baseline + Math.max(0, current - baseline) + available);
  const value = Math.max(current, allowed);
  return { skills: { ...skills, [name]: value }, value, capped: value < target };
}

/** Raise requested focus skills in order, consuming only the unspent shared pool. */
export function autoAllocateSkills(
  skills: Record<string, number>, targets: Record<string, number>, attributes: Attributes, budget: number, maxSkillValue = 99
): Record<string, number> {
  let next = { ...skills };
  for (const [name, target] of Object.entries(targets)) {
    if (!(name in next)) continue;
    next = setSkillWithinBudget(next, name, Math.min(target, maxSkillValue), attributes, budget, maxSkillValue).skills;
  }
  return next;
}

const attrs: (keyof Attributes)[] = ['str', 'con', 'siz', 'dex', 'app', 'int', 'pow', 'edu'];
const defaultAttributes: Attributes = { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 50, edu: 50 };
const pool = (current: number): Pool => ({ current, max: current });

export function createDefaultCharacter(): CharacterData {
  const attributes = { ...defaultAttributes };
  const derived = deriveStats(attributes);
  return {
    name: '', age: 30, occupation: '', residence: '', birthplace: '', portrait: '', attributes,
    skills: { ...DEFAULT_SKILLS, '언어(모국어)': attributes.edu, '회피': Math.floor(attributes.dex / 2) }, hp: pool(derived.hp), mp: pool(derived.mp), san: { current: derived.san, max: 99 }, luck: { current: 50, max: 99 },
    background: '', equipment: '', notes: '',
    backgroundDetails: { appearance: '', beliefs: '', importantPeople: '', meaningfulPlaces: '', possessions: '', traits: '', injuries: '', phobias: '', magicalExperience: '' },
    relationships: [], maxSkillValue: 99
  };
}

export function deriveStats(attributes: Attributes, age = 30): { hp: number; mp: number; san: number; build: number; damageBonus: string; movement: number } {
  const { str, con, siz, dex, pow } = attributes;
  const sum = str + siz;
  const build = sum < 65 ? -2 : sum < 85 ? -1 : sum < 125 ? 0 : sum < 165 ? 1 : sum < 205 ? 2 : 3 + Math.floor((sum - 205) / 80);
  const damageBonus = build <= -2 ? '-2' : build === -1 ? '-1' : build === 0 ? '0' : build === 1 ? '+1D4' : `+${build - 1}D6`;
  let movement = str < siz && dex < siz ? 7 : str > siz && dex > siz ? 9 : 8;
  if (age >= 40 && age <= 49) movement -= 1;
  else if (age >= 50 && age <= 59) movement -= 2;
  else if (age >= 60 && age <= 69) movement -= 3;
  else if (age >= 70 && age <= 79) movement -= 4;
  else if (age >= 80) movement -= 5;
  return { hp: Math.floor((con + siz) / 10), mp: Math.floor(pow / 5), san: pow, build, damageBonus, movement: Math.max(1, movement) };
}

function die(sides: number, rng: () => number): number {
  const sample = rng();
  if (!Number.isFinite(sample) || sample < 0 || sample >= 1) throw new RangeError('난수 생성기는 0 이상 1 미만 값을 반환해야 합니다.');
  return Math.floor(sample * sides) + 1;
}

export function generateAttributes(rng: () => number = Math.random): Attributes {
  const roll = (count: number, sides = 6, bonus = 0) => (Array.from({ length: count }, () => die(sides, rng)).reduce((a, b) => a + b, bonus)) * 5;
  return { str: roll(3), con: roll(3), siz: roll(2, 6, 6), dex: roll(3), app: roll(3), int: roll(2, 6, 6), pow: roll(3), edu: roll(2, 6, 6) };
}

export function evaluatePercentile(value: number, target: number, difficulty: Difficulty = 'regular'): { outcome: string; passed: boolean; threshold: number } {
  if (!Number.isInteger(value) || value < 1 || value > 100) throw new RangeError('백분위 주사위 값은 1부터 100까지여야 합니다.');
  if (!Number.isFinite(target) || target < 0 || target > 999) throw new RangeError('판정 목표치는 0부터 999까지여야 합니다.');
  if (!['regular', 'hard', 'extreme'].includes(difficulty)) throw new RangeError('판정 난이도가 올바르지 않습니다.');
  const threshold = difficulty === 'hard' ? Math.floor(target / 2) : difficulty === 'extreme' ? Math.floor(target / 5) : target;
  if (value === 1) return { outcome: 'critical', passed: true, threshold };
  if (value >= (threshold >= 50 ? 100 : 96)) return { outcome: 'fumble', passed: false, threshold };
  if (value <= threshold) {
    const outcome = value <= Math.floor(target / 5) ? 'extreme' : value <= Math.floor(target / 2) ? 'hard' : 'regular';
    return { outcome, passed: true, threshold };
  }
  return { outcome: 'failure', passed: false, threshold };
}

export function rollPercentile(target: number, difficulty: Difficulty = 'regular', modifier = 0, rng: () => number = Math.random): PercentileResult {
  if (!Number.isInteger(modifier) || modifier < -2 || modifier > 2) throw new RangeError('보너스/페널티 주사위는 -2부터 2까지여야 합니다.');
  const unit = die(10, rng) - 1;
  const tens = Array.from({ length: 1 + Math.abs(modifier) }, () => (die(10, rng) - 1) * 10);
  const values = tens.map(ten => ten === 0 && unit === 0 ? 100 : ten + unit);
  const selectedIndex = modifier > 0 ? values.indexOf(Math.min(...values)) : modifier < 0 ? values.indexOf(Math.max(...values)) : 0;
  const selectedTen = tens[selectedIndex];
  const value = values[selectedIndex];
  const result = evaluatePercentile(value, target, difficulty);
  return { value, unit, tens, selectedTen, target, difficulty, modifier, ...result };
}

export function rollDice(expression: string, rng: () => number = Math.random): DiceResult {
  if (typeof expression !== 'string' || expression.length > 100) throw new Error('주사위 식이 올바르지 않습니다.');
  const normalized = expression.replace(/\s+/g, '').toLowerCase();
  const tokenPattern = /([+-]?)(?:(\d*)d(\d+)|(\d+))/gy;
  let position = 0, total = 0, modifier = 0;
  const values: number[] = [];
  while (position < normalized.length) {
    tokenPattern.lastIndex = position;
    const match = tokenPattern.exec(normalized);
    if (!match || match.index !== position) throw new Error('예: 1d100, 2d6+1 형식으로 입력해 주세요.');
    position = tokenPattern.lastIndex;
    const sign = match[1] === '-' ? -1 : 1;
    if (match[4]) {
      const amount = sign * Number(match[4]); modifier += amount; total += amount;
      if (!Number.isSafeInteger(amount) || Math.abs(amount) > 1_000_000 || !Number.isSafeInteger(modifier) || !Number.isSafeInteger(total)) throw new Error('주사위 식의 고정값이 너무 큽니다.');
      continue;
    }
    const count = Number(match[2] || 1), sides = Number(match[3]);
    if (!Number.isInteger(count) || count < 1 || count > 100 || !Number.isInteger(sides) || sides < 2 || sides > 1000 || values.length + count > 100) throw new Error('주사위 수 또는 면 수가 허용 범위를 벗어났습니다.');
    for (let i = 0; i < count; i++) { const value = die(sides, rng); values.push(value); total += sign * value; }
  }
  if (position === 0) throw new Error('주사위 식이 비어 있습니다.');
  return { expression, values, modifier, total };
}
