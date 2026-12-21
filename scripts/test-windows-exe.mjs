import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { io } from 'socket.io-client';

const dir = await mkdtemp(join(tmpdir(), 'CoC 실행 테스트 '));
const exe = join(dir, 'CoC.exe');
await copyFile(new URL('../release/CoC-Windows-x64.exe', import.meta.url), exe);
const env = { ...process.env, LOCALAPPDATA: dir, COC_HOST: '127.0.0.1', COC_PORT: '0' };
delete env.COC_DATA_DIR;
delete env.COC_TLS_KEY;
delete env.COC_TLS_CERT;
const child = spawn(exe, ['--no-browser'], {
  cwd: dir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
});
const closed = once(child, 'close');
const timer = setTimeout(() => child.kill(), 30000);
try {
  let base;
  for await (const line of createInterface({ input: child.stdout })) {
    console.log(line);
    const match = line.match(/CoC server listening on 127\.0\.0\.1:(\d+)/);
    if (match) {
      base = 'http://127.0.0.1:' + match[1];
      break;
    }
  }
  assert.ok(base, 'Executable did not start');
  await access(join(dir, 'CoC/data/coc.sqlite'));
  assert.deepEqual(await (await fetch(base + '/api/health')).json(), { ok: true });
  for (const path of ['/?gm=1', '/builder/']) {
    const page = await fetch(base + path);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, path === '/builder/' ? /인물 기록/ : /CoC 테이블/);
    const assets = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)];
    assert.ok(assets.length >= 2);
    for (const [, file] of assets) {
      const response = await fetch(new URL(file, page.url));
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type'), file.endsWith('.js') ? /javascript/ : /css/);
      assert.ok((await response.arrayBuffer()).byteLength);
    }
  }
  const setup = await fetch(base + '/api/setup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: crypto.randomUUID() }),
  });
  assert.equal(setup.status, 201);
  const { token } = await setup.json();
  const socket = io(base, { auth: { token }, reconnection: false, timeout: 5000, transports: ['websocket'] });
  try {
    await new Promise((resolve, reject) => socket.once('connect', resolve).once('connect_error', reject));
  } finally {
    socket.close();
  }
  console.log('Windows executable passed SQLite, health, GM, builder and Socket.IO checks.');
} finally {
  clearTimeout(timer);
  child.kill();
  await closed;
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
