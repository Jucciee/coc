import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const packageDir = resolve(process.argv[2] || '');
assert.ok(process.argv[2], 'Provide a generated Windows package directory.');
const dataDir = await mkdtemp(join(tmpdir(), 'coc-package-'));
const child = spawn(join(packageDir, 'runtime', 'node.exe'), ['apps/server/dist/index.js'], {
  cwd: packageDir,
  windowsHide: true,
  env: { ...process.env, COC_HOST: '127.0.0.1', COC_PORT: '0', COC_DATA_DIR: dataDir, COC_PUBLIC_URL: 'https://game.example.test', COC_TLS_CERT: '', COC_TLS_KEY: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
child.stdout.on('data', chunk => { output += chunk; });
child.stderr.on('data', chunk => { output += chunk; });
const exited = once(child, 'exit');
try {
  const port = await new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error('Package startup timed out: ' + output)), 10000);
    child.once('error', error => { clearTimeout(timer); fail(error); });
    child.once('exit', () => { clearTimeout(timer); fail(new Error('Package exited before listening: ' + output)); });
    const onOutput = () => {
      const match = output.match(/listening on 127\.0\.0\.1:(\d+)/);
      if (match) { clearTimeout(timer); child.stdout.off('data', onOutput); done(Number(match[1])); }
    };
    child.stdout.on('data', onOutput);
  });
  const base = `http://127.0.0.1:${port}`;
  const info = await (await fetch(base + '/api/info')).json();
  assert.equal(info.version, '0.4.2');
  for (const path of ['/api/health', '/', '/builder/']) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    if (path !== '/api/health') {
      const html = await response.text();
      assert.ok(html.includes('<div id="root"></div>'));
      const asset = html.match(/src="(\.\/assets\/[^"]+)"/);
      assert.ok(asset, 'Relative built assets are present');
      assert.equal((await fetch(new URL(asset[1], base + path))).status, 200);
    }
  }
  const setupResponse = await fetch(base + '/api/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nickname: 'Package smoke GM', password: 'package-smoke-password-123' }) });
  assert.equal(setupResponse.status, 201);
  const gm = await setupResponse.json();
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${gm.token}` };
  const roomResponse = await fetch(base + '/api/rooms', { method: 'POST', headers, body: JSON.stringify({ name: 'Package smoke room', requestId: randomUUID() }) });
  assert.equal(roomResponse.status, 201);
  const room = await roomResponse.json();
  const secondRoom = await fetch(base + '/api/rooms', { method: 'POST', headers, body: JSON.stringify({ name: 'Blocked second room', requestId: randomUUID() }) });
  assert.equal(secondRoom.status, 409);
  assert.equal((await secondRoom.json()).code, 'SINGLE_ROOM_LIMIT');
  const invite = await (await fetch(base + `/api/rooms/${room.id}/invite`, { method: 'POST', headers, body: '{}' })).json();
  assert.ok(invite.url.startsWith('https://game.example.test/?invite='));
  const audio = Buffer.alloc(60);
  audio.write('RIFF'); audio.writeUInt32LE(52, 4); audio.write('WAVE', 8); audio.write('fmt ', 12); audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22); audio.writeUInt32LE(8000, 24); audio.writeUInt32LE(16000, 28); audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34); audio.write('data', 36); audio.writeUInt32LE(16, 40);
  const uploaded = await fetch(base + `/api/rooms/${room.id}/bgm/assets`, { method: 'POST', headers: { Authorization: headers.Authorization, 'Content-Type': 'audio/wav', 'X-File-Name': encodeURIComponent('음악.wav'), 'X-Request-Id': randomUUID() }, body: audio });
  assert.equal(uploaded.status, 201); const asset = await uploaded.json();
  assert.equal(asset.name, '음악.wav');
  const playing = await fetch(base + `/api/rooms/${room.id}/bgm`, { method: 'PATCH', headers, body: JSON.stringify({ source: { type: 'upload', assetId: asset.id, name: asset.name }, playing: true, version: 0, requestId: randomUUID() }) });
  assert.equal(playing.status, 200); assert.equal((await playing.json()).playing, true);
  const joined = await fetch(base + '/api/join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ invite: invite.invite, nickname: 'Package player' }) });
  assert.equal(joined.status, 201); const participant = await joined.json();
  const bytes = await fetch(base + asset.url, { headers: { Authorization: `Bearer ${participant.token}`, Range: 'bytes=0-11' } });
  assert.equal(bytes.status, 206); assert.equal(Buffer.from(await bytes.arrayBuffer()).toString('ascii'), 'RIFF4\0\0\0WAVE');
  const renamed = await fetch(base + '/api/profile', { method: 'POST', headers, body: JSON.stringify({ nickname: '변경한 GM', requestId: randomUUID() }) });
  assert.equal(renamed.status, 200); assert.equal((await renamed.json()).participant.nickname, '변경한 GM');
  const newScene = await fetch(base + `/api/rooms/${room.id}/scenes`, { method: 'POST', headers, body: JSON.stringify({ name: '삭제할 장면', requestId: randomUUID() }) });
  assert.equal(newScene.status, 201); const scene = await newScene.json();
  const removed = await fetch(base + `/api/rooms/${room.id}/scenes/${scene.id}/delete`, { method: 'POST', headers, body: JSON.stringify({ version: scene.version, requestId: randomUUID() }) });
  assert.equal(removed.status, 200); assert.equal((await removed.json()).ok, true);
  console.log('Portable package PASS: v0.4.2, included Node runtime, SQLite, both static apps, GM setup, single-room limit, invite, authenticated BGM range, profile changes and scene deletion.');
} finally {
  if (child.exitCode === null) child.kill();
  await exited;
  await rm(dataDir, { recursive: true, force: true });
}
