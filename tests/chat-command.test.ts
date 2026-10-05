import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDiceCommand, inviteCode } from '../apps/tabletop/src/chat-command.ts';

test('chat rolls accept commands and standalone dice without turning normal text into dice', () => {
  assert.equal(parseDiceCommand('/r 2d6+3'), '2d6+3');
  assert.equal(parseDiceCommand('/roll 1d100'), '1d100');
  assert.equal(parseDiceCommand('/주사위 3d6-2'), '3d6-2');
  assert.equal(parseDiceCommand('d100'), 'd100');
  assert.equal(parseDiceCommand('2d6 + 3'), '2d6+3');
  assert.equal(parseDiceCommand('문에 2d6이라고 적혔다'), null);
  assert.equal(inviteCode(' https://gm.example/?invite=code-123 '), 'code-123');
});
