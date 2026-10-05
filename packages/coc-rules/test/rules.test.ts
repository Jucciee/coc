import test from 'node:test';
import assert from 'node:assert/strict';
import { autoAllocateSkills, calculateSkillAllocation, clampSkillsToMaximum, deriveStats, evaluatePercentile, generateAttributes, rebaseAttributeSkills, rollDice, rollPercentile, setSkillWithinBudget, skillBaseline } from '../src/index.ts';

const testAttributes = { str: 50, con: 50, siz: 50, dex: 51, app: 50, int: 50, pow: 50, edu: 60 };

test('skill accounting uses current own-language and dodge baselines without counting them as investment', () => {
  const skills = { '언어(모국어)': 60, '회피': 25, '듣기': 35 };
  assert.equal(skillBaseline('언어(모국어)', testAttributes), 60);
  assert.equal(skillBaseline('회피', testAttributes), 25);
  assert.deepEqual(calculateSkillAllocation(skills, testAttributes, 100), { spent: 15, budget: 100, remaining: 85, overBudget: 0 });
  assert.equal(skillBaseline('언어(모국어)', { ...testAttributes, edu: 70 }), 70);
  assert.equal(skillBaseline('회피', { ...testAttributes, dex: 52 }), 26);
});

test('attribute changes rebase own language and dodge, preserve investment within cap, and obey the cap', () => {
  const skills = { '언어(모국어)': 75, '회피': 35, '듣기': 30 };
  const changedAttributes = { ...testAttributes, edu: 65, dex: 60 };
  const changed = rebaseAttributeSkills(skills, testAttributes, changedAttributes, 80);
  assert.deepEqual(changed, { '언어(모국어)': 80, '회피': 40, '듣기': 30 });
  assert.equal(calculateSkillAllocation(changed, changedAttributes, 100).spent,
    calculateSkillAllocation(skills, testAttributes, 100).spent);
  const cappedAttributes = { ...testAttributes, edu: 70, dex: 60 };
  const capped = rebaseAttributeSkills(skills, testAttributes, cappedAttributes, 80);
  assert.deepEqual(capped, { '언어(모국어)': 80, '회피': 40, '듣기': 30 });
  assert.equal(calculateSkillAllocation(capped, cappedAttributes, 100).spent, 30);
});

test('lowering the configured maximum clamps skill values and refunds the reduced investment', () => {
  const original = { '듣기': 80, '관찰력': 60 };
  const before = calculateSkillAllocation(original, testAttributes, 200).spent;
  const clamped = clampSkillsToMaximum(original, 50);
  assert.deepEqual(clamped, { '듣기': 50, '관찰력': 50 });
  assert.equal(calculateSkillAllocation(clamped, testAttributes, 200).spent, before - 40);
});

test('manual allocations obey max and shared budget; decreases refund points', () => {
  const starting = { '듣기': 20, '관찰력': 25 };
  const first = setSkillWithinBudget(starting, '듣기', 99, testAttributes, 30, 80);
  assert.equal(first.value, 50);
  assert.equal(first.capped, true);
  assert.equal(calculateSkillAllocation(first.skills, testAttributes, 30).remaining, 0);
  const decreased = setSkillWithinBudget(first.skills, '듣기', 35, testAttributes, 30, 80);
  assert.equal(calculateSkillAllocation(decreased.skills, testAttributes, 30).remaining, 15);
  const second = setSkillWithinBudget(decreased.skills, '관찰력', 99, testAttributes, 30, 80);
  assert.equal(second.value, 40);
  assert.equal(second.capped, true);
  assert.equal(setSkillWithinBudget(starting, '듣기', 99, testAttributes, 100, 40).value, 40);
});

test('auto allocation fills focus targets only once within the shared budget', () => {
  const starting = { '듣기': 20, '관찰력': 25, '회피': 25 };
  const targets = { '관찰력': 60, '듣기': 50, '회피': 40 };
  const once = autoAllocateSkills(starting, targets, testAttributes, 50, 80);
  const twice = autoAllocateSkills(once, targets, testAttributes, 50, 80);
  assert.deepEqual(twice, once);
  assert.deepEqual(calculateSkillAllocation(once, testAttributes, 50), { spent: 50, budget: 50, remaining: 0, overBudget: 0 });
});

test('legacy over-budget skills remain intact and block increases until points are refunded', () => {
  const legacy = { '듣기': 80, '관찰력': 60 };
  assert.deepEqual(calculateSkillAllocation(legacy, testAttributes, 20), { spent: 95, budget: 20, remaining: -75, overBudget: 75 });
  const blocked = setSkillWithinBudget(legacy, '듣기', 90, testAttributes, 20, 99);
  assert.equal(blocked.value, 80);
  assert.equal(blocked.skills['관찰력'], 60);
  const refunded = setSkillWithinBudget(legacy, '듣기', 40, testAttributes, 20, 99);
  assert.equal(calculateSkillAllocation(refunded.skills, testAttributes, 20).overBudget, 35);
});

test('CoC percentile thresholds, critical and target-adjusted fumbles', () => {
  assert.deepEqual(evaluatePercentile(10, 50), { outcome: 'extreme', passed: true, threshold: 50 });
  assert.deepEqual(evaluatePercentile(25, 50), { outcome: 'hard', passed: true, threshold: 50 });
  assert.deepEqual(evaluatePercentile(51, 50), { outcome: 'failure', passed: false, threshold: 50 });
  assert.equal(evaluatePercentile(96, 49).outcome, 'fumble');
  assert.equal(evaluatePercentile(96, 50).outcome, 'failure');
  assert.equal(evaluatePercentile(100, 90, 'hard').outcome, 'fumble');
  assert.equal(evaluatePercentile(1, 1, 'extreme').outcome, 'critical');
  assert.deepEqual(evaluatePercentile(1, 0), { outcome: 'critical', passed: true, threshold: 0 });
  assert.deepEqual(evaluatePercentile(2, 0), { outcome: 'failure', passed: false, threshold: 0 });
  assert.equal(evaluatePercentile(1, 999).outcome, 'critical');
  assert.throws(() => evaluatePercentile(2, 1000), /0부터 999/);
  assert.deepEqual(evaluatePercentile(25, 60, 'hard'), { outcome: 'hard', passed: true, threshold: 30 });
  assert.deepEqual(evaluatePercentile(10, 60, 'hard'), { outcome: 'extreme', passed: true, threshold: 30 });
  assert.throws(() => evaluatePercentile(50, 50, 'invalid' as never), /난이도/);
});

test('percentile tens dice choose best/worst and 00+0 resolves to 100', () => {
  const values = [0.99, 0.29, 0.89];
  const bonus = rollPercentile(70, 'regular', 1, () => values.shift()!);
  assert.equal(bonus.value, 29);
  assert.deepEqual(bonus.tens, [20, 80]);
  const zeroBonus = [0, 0, 0.29];
  assert.equal(rollPercentile(70, 'regular', 1, () => zeroBonus.shift()!).value, 20);
  const zeroPenalty = [0, 0, 0.29];
  assert.equal(rollPercentile(70, 'regular', -1, () => zeroPenalty.shift()!).value, 100);
  const zeroes = [0, 0];
  assert.equal(rollPercentile(100, 'regular', 0, () => zeroes.shift()!).value, 100);
});

test('attributes use the requested 3D6 and 2D6+6 groups; derived values respect boundaries', () => {
  const rolls = Array.from({ length: 21 }, () => 0);
  const attributes = generateAttributes(() => rolls.shift()!);
  assert.deepEqual(attributes, { str: 15, con: 15, siz: 40, dex: 15, app: 15, int: 40, pow: 15, edu: 40 });
  assert.deepEqual(deriveStats({ str: 65, con: 60, siz: 60, dex: 65, app: 50, int: 50, pow: 55, edu: 50 }), {
    hp: 12, mp: 11, san: 55, build: 1, damageBonus: '+1D4', movement: 9
  });
  assert.equal(deriveStats({ str: 40, con: 40, siz: 50, dex: 40, app: 50, int: 50, pow: 50, edu: 50 }, 70).movement, 3);
});

test('general dice expression is bounded and uses injected randomness', () => {
  const rolls = [0, 0.5, 0.99];
  assert.deepEqual(rollDice('2d6+1d4-2', () => rolls.shift()!), { expression: '2d6+1d4-2', values: [1, 4, 4], modifier: -2, total: 7 });
  assert.throws(() => rollDice('100000d6'), /허용 범위/);
});
