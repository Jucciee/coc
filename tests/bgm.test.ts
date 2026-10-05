import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bgmPlayhead, EMPTY_BGM, youtubeVideoId } from '../apps/tabletop/src/bgm.ts';

test('YouTube BGM URLs accept video links and reject external hosts and active URLs', () => {
  for (const url of ['https://www.youtube.com/watch?v=abcdefghijk', 'https://youtu.be/abcdefghijk?t=12', 'youtube.com/shorts/abcdefghijk', 'https://music.youtube.com/watch?v=abcdefghijk', 'https://www.youtube.com/embed/abcdefghijk']) assert.equal(youtubeVideoId(url), 'abcdefghijk');
  for (const url of ['javascript:alert(1)', 'https://youtube.com.example.test/watch?v=abcdefghijk', 'https://example.test/abcdefghijk', 'https://youtube.com/playlist?list=abc', 'https://youtube.com/watch?v=short', 'https://user:password@youtube.com/watch?v=abcdefghijk']) assert.equal(youtubeVideoId(url), null);
});

test('BGM playhead resumes elapsed time, holds on pause and wraps only when looping', () => {
  const state = { ...EMPTY_BGM, source: { type: 'youtube' as const, videoId: 'abcdefghijk', name: '음악' }, position: 8, startedAt: 1000, playing: true };
  assert.equal(bgmPlayhead(state, 6000), 13);
  assert.equal(bgmPlayhead(state, 6000, 10), 3);
  assert.equal(bgmPlayhead({ ...state, loop: false }, 6000, 10), 10);
  assert.equal(bgmPlayhead({ ...state, playing: false }, 6000), 8);
  assert.equal(bgmPlayhead(EMPTY_BGM, 6000), 0);
});
