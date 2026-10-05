import test from 'node:test';
import assert from 'node:assert/strict';
import type { MapObject } from '@coc/shared';
import { fitTextBox } from '../apps/tabletop/src/map-text.ts';

const text: MapObject = { id: 'text', type: 'text', layer: 'public', x: 100, y: 120, width: 200, height: 60, rotation: 25, color: '#fff', text: '짧은 글', fontSize: 30 };
const measure = (line: string, fontSize: number) => Array.from(line).length * fontSize;

test('text boxes grow and shrink to measured content and explicit lines while retaining appearance', () => {
  const short = fitTextBox(text, 2000, 1000, measure);
  assert.deepEqual([short.width, short.height], [144, 60]);
  const long = fitTextBox({ ...short, text: '긴 한글 문장입니다\r\n두 번째 줄\n' }, 2000, 1000, measure);
  assert.equal(long.width, measure('긴 한글 문장입니다', 30) + 24);
  assert.ok(Math.abs(long.height - 132) < 1e-10);
  const tiny = fitTextBox({ ...long, text: '가' }, 2000, 1000, measure);
  assert.deepEqual([tiny.width, tiny.height, tiny.rotation, tiny.x, tiny.y], [54, 60, 25, 100, 120]);
  const larger = fitTextBox({ ...tiny, fontSize: 60 }, 2000, 1000, measure);
  assert.deepEqual([larger.width, larger.height], [108, 120]);
});

test('text uses the supplied font metrics rather than character count and stays within map edges', () => {
  const measured = fitTextBox({ ...text, text: 'WWW\niii', x: 1990, y: 990 }, 2000, 1000, line => line === 'WWW' ? 130 : 14);
  assert.deepEqual([measured.width, measured.height, measured.x, measured.y], [154, 96, 1846, 904]);
  const empty = fitTextBox({ ...text, text: '', fontSize: 1 }, 2000, 1000, measure);
  assert.deepEqual([empty.width, empty.height], [12, 12]);
  const onePixel = fitTextBox(text, 1, 1, measure);
  assert.deepEqual([onePixel.x, onePixel.y, onePixel.width, onePixel.height], [0, 0, 1, 1]);
  const shape = { ...text, type: 'rect' as const };
  assert.equal(fitTextBox(shape, 2000, 1000, measure), shape);
});
