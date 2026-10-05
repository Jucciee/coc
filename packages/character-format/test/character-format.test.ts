import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultCharacter } from '@coc/coc-rules';
import { exportCharacterFile, parseCharacterFile, validateCharacterData } from '../src/index.ts';

test('round trip strips server ownership, role, IDs, and GM notes', () => {
  const data = createDefaultCharacter();
  data.name = '이서연'; data.skills['관찰력'] = 60;
  const result = parseCharacterFile(JSON.stringify({ ...exportCharacterFile(data), id: 'server-id', ownerId: 'gm', role: 'gm', gmNotes: 'secret' }));
  assert.equal(result.character.name, '이서연');
  assert.equal(result.character.skills['관찰력'], 60);
  assert.equal('ownerId' in result.character, false);
  assert.equal('gmNotes' in result.character, false);
});

test('legacy v0 safe migration keeps allowlisted fields and normalizes the schema', () => {
  const data = createDefaultCharacter(); data.name = 'legacy';
  const migrated = parseCharacterFile({ format: 'coc-character', schemaVersion: 0, character: { ...data, id: 'forged', ownerId: 'attacker', gmNotes: 'do not carry', role: 'gm' } });
  assert.equal(migrated.schemaVersion, 1);
  assert.equal(migrated.character.name, 'legacy');
  assert.equal('id' in migrated.character, false);
  assert.equal('gmNotes' in migrated.character, false);
});

test('extended history, relationships, and skill allocation settings round trip with safe defaults', () => {
  const data = createDefaultCharacter();
  data.background = '기존 서술은 그대로 둔다';
  data.backgroundDetails!.appearance = '왼손에 흉터';
  data.relationships = [{ id: 'rel-1', person: '윤정', relationship: '후원자', description: '오래된 친구' }];
  data.maxSkillValue = 80;
  data.occupationSkillBudget = 75;
  data.personalSkillBudget = 20;
  data.skills['관찰력'] = 80;
  const parsed = parseCharacterFile(exportCharacterFile(data));
  assert.equal(parsed.character.background, '기존 서술은 그대로 둔다');
  assert.equal(parsed.character.backgroundDetails?.appearance, '왼손에 흉터');
  assert.deepEqual(parsed.character.relationships, data.relationships);
  assert.equal(parsed.character.maxSkillValue, 80);
  assert.equal(parsed.character.occupationSkillBudget, 75);
  assert.equal(parsed.character.personalSkillBudget, 20);

  const legacy = createDefaultCharacter();
  const migrated = validateCharacterData({ ...legacy, backgroundDetails: undefined, relationships: undefined, maxSkillValue: undefined });
  assert.equal(migrated.maxSkillValue, 99);
  assert.equal(migrated.backgroundDetails, undefined);
  assert.equal(migrated.relationships, undefined);
});

test('extended history fields are bounded and relationship IDs stay unique and safe', () => {
  const data = createDefaultCharacter();
  assert.throws(() => validateCharacterData({ ...data, maxSkillValue: 80, skills: { ...data.skills, '관찰력': 81 } }), /기능 관찰력/);
  assert.throws(() => validateCharacterData({ ...data, backgroundDetails: { ...data.backgroundDetails, phobias: 'x'.repeat(3001) } }), /공포/);
  assert.throws(() => validateCharacterData({ ...data, relationships: [
    { id: 'same', person: '가', relationship: '친구', description: '' },
    { id: 'same', person: '나', relationship: '적', description: '' }
  ] }), /인물 관계 ID/);
  assert.throws(() => validateCharacterData({ ...data, relationships: [{ id: '../x', person: '가', relationship: '친구', description: '' }] }), /인물 관계 ID/);
});

test('invalid values and active SVG portraits produce readable Korean errors', () => {
  const data = createDefaultCharacter();
  assert.throws(() => validateCharacterData({ ...data, skills: { '관찰력': 100 } }), /기능 관찰력/);
  assert.throws(() => validateCharacterData({ ...data, portrait: 'data:image/svg+xml;base64,PHN2Zz4=' }), /PNG, JPEG, WebP/);
  assert.throws(() => parseCharacterFile('{'), /JSON 형식/);
});

test('PNG portrait signature is checked rather than trusting the data URI label', () => {
  const data = createDefaultCharacter();
  data.portrait = `data:image/png;base64,${btoa('not a png')}`;
  assert.throws(() => validateCharacterData(data), /내용과 이미지 형식/);
});
