import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium, expect, type Page } from '@playwright/test';
import { createServer } from '../apps/server/src/server.ts';
import type { RoomSnapshot, Scene, SessionResponse, Token } from '@coc/shared';

const artifacts = resolve('tests/artifacts');
await mkdir(artifacts, { recursive: true });
const dataDir = await mkdtemp(join(tmpdir(), 'coc-map-edit-browser-'));
const server = createServer({ dataDir, host: '127.0.0.1', port: 0 });
await new Promise<void>(done => server.httpServer.listen(0, '127.0.0.1', done));
const address = server.httpServer.address();
assert.ok(address && typeof address !== 'string');
const base = `http://127.0.0.1:${address.port}`;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const errors: string[] = [];
async function api<T>(path: string, token?: string, body?: unknown, method = body ? 'POST' : 'GET'): Promise<T> {
  const response = await fetch(base + '/api' + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  assert.ok(response.ok, await response.clone().text()); return response.json() as Promise<T>;
}
const frames = (page: Page) => page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
const screenAt = (page: Page, x: number, y: number) => page.getByTestId('map-canvas').evaluate((element, at) => {
  const svg = element as SVGSVGElement, point = svg.createSVGPoint(); point.x = at.x; point.y = at.y;
  const screen = point.matrixTransform(svg.getScreenCTM()!); return { x: screen.x, y: screen.y };
}, { x, y });
const worldAt = (page: Page, x: number, y: number) => page.getByTestId('map-canvas').evaluate((element, at) => {
  const svg = element as SVGSVGElement, point = svg.createSVGPoint(); point.x = at.x; point.y = at.y;
  const world = point.matrixTransform(svg.getScreenCTM()!.inverse()); return { x: world.x, y: world.y };
}, { x, y });
const metrics = (page: Page) => page.getByTestId('map-viewport').evaluate(element => {
  const viewport = element as HTMLElement, rect = viewport.getBoundingClientRect(), matrix = (element.querySelector('svg') as SVGSVGElement).getScreenCTM()!;
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, clientWidth: viewport.clientWidth, clientHeight: viewport.clientHeight, left: viewport.scrollLeft, top: viewport.scrollTop, a: matrix.a, d: matrix.d, e: matrix.e, f: matrix.f };
});
function sameCamera(before: Awaited<ReturnType<typeof metrics>>, after: Awaited<ReturnType<typeof metrics>>) {
  for (const key of Object.keys(before) as Array<keyof typeof before>) assert.ok(Math.abs(before[key] - after[key]) <= 1, `Selection must not change camera ${key}: ${before[key]} -> ${after[key]}`);
}
async function assertCentered(page: Page) {
  const offset = await page.getByTestId('map-viewport').evaluate(element => {
    const viewport = element as HTMLElement, box = viewport.getBoundingClientRect(), stage = element.querySelector('svg')!.getBoundingClientRect();
    return { x: stage.left + stage.width / 2 - box.left - viewport.clientLeft - viewport.clientWidth / 2, y: stage.top + stage.height / 2 - box.top - viewport.clientTop - viewport.clientHeight / 2 };
  });
  assert.ok(Math.abs(offset.x) < 1.5 && Math.abs(offset.y) < 1.5, `fitted map is centered in the viewport: ${JSON.stringify(offset)}`);
}
async function clickAt(page: Page, x: number, y: number) { const at = await screenAt(page, x, y); await page.mouse.click(at.x, at.y); await frames(page); }
async function dragAt(page: Page, x: number, y: number, dx: number, dy: number, button: 'left' | 'right' | 'middle' = 'left') {
  const at = await screenAt(page, x, y); await page.mouse.move(at.x, at.y); await page.mouse.down({ button }); await page.mouse.move(at.x + dx, at.y + dy, { steps: 8 }); await page.mouse.up({ button }); await frames(page);
}
try {
  const gmSession = await api<SessionResponse>('/setup', undefined, { nickname: '편집 GM', password: 'edit-browser-password-123' });
  const room = await api<{ id: string }>('/rooms', gmSession.token, { name: '편집 회귀', requestId: randomUUID() }), prefix = `/rooms/${room.id}`;
  const made = await api<Scene>(prefix + '/scenes', gmSession.token, { name: '편집 지도', requestId: randomUUID() });
  const initial = await api<Scene>(prefix + `/scenes/${made.id}`, gmSession.token, { version: made.version, requestId: randomUUID(), scene: { ...made, grid: { ...made.grid, enabled: false }, objects: [{ id: 'test-wall', type: 'rect', x: 100, y: 100, width: 150, height: 100, rotation: 0, color: '#82bbca', text: '', layer: 'public', opacity: .8 }] } }, 'PATCH');
  await api(prefix + `/scenes/${made.id}/publish`, gmSession.token, { requestId: randomUUID() });
  const invite = await api<{ invite: string }>(prefix + '/invite', gmSession.token, {});
  const playerSession = await api<SessionResponse>('/join', undefined, { invite: invite.invite, nickname: '편집 참가자' });
  const token = await api<Token>(prefix + `/scenes/${made.id}/tokens`, gmSession.token, { name: '조사자', ownerId: playerSession.participant.id, x: 700, y: 300, size: 112, requestId: randomUUID() });
  const scene = async () => (await api<RoomSnapshot>(prefix + '/state', gmSession.token)).scenes.find(item => item.id === made.id)!;
  browser = await chromium.launch({ channel: process.env.COC_TEST_BROWSER || 'msedge', headless: true });
  const gmContext = await browser.newContext({ viewport: { width: 1600, height: 1050 } }), playerContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  for (const [context, session, role] of [[gmContext, gmSession, 'gm'], [playerContext, playerSession, 'player']] as const) await context.addInitScript(value => localStorage.setItem('coc-tabletop-session-v1', JSON.stringify(value)), { ...session, role });
  const gm = await gmContext.newPage(), player = await playerContext.newPage();
  for (const page of [gm, player]) { page.setDefaultTimeout(10000); page.on('pageerror', error => errors.push(error.message)); page.on('dialog', dialog => { errors.push(`Unexpected ${dialog.type()}`); void dialog.dismiss(); }); }
  await Promise.all([gm.goto(base + `/?room=${room.id}`), player.goto(base + `/?room=${room.id}`)]);
  await expect(gm.locator('.connection-state')).toContainText('실시간 연결'); await expect(player.locator('.connection-state')).toContainText('실시간 연결');
  await gm.getByTestId('map-fit-view').click(); await frames(gm);
  await assertCentered(gm); await assertCentered(player);
  await expect(gm.getByTestId('map-undo')).toBeDisabled();
  const stable = await metrics(gm);
  for (let cycle = 0; cycle < 3; cycle++) {
    await clickAt(gm, 175, 150); await expect(gm.getByTestId('map-inspector')).toBeVisible(); sameCamera(stable, await metrics(gm));
    await clickAt(gm, 700, 300); await expect(gm.getByTestId('map-token-inspector')).toBeVisible(); sameCamera(stable, await metrics(gm));
    await clickAt(gm, 1100, 500); await expect(gm.getByTestId('map-inspector')).toHaveCount(0); sameCamera(stable, await metrics(gm));
  }
  assert.equal((await scene()).version, initial.version + 1, 'selection alone must not save a map');
  await dragAt(gm, 175, 150, 35, 20);
  await expect(gm.getByTestId('map-undo')).toBeEnabled();
  const gmViewport = gm.getByTestId('map-viewport');
  const moved = (await scene()).objects[0]!;
  sameCamera(stable, await metrics(gm));
  assert.ok(moved.x > 100 && moved.y > 100);
  await gm.getByTestId('map-undo').click(); await expect.poll(async () => (await scene()).objects[0]!.x).toBe(100);
  await expect(player.getByTestId('map-object-test-wall').locator('rect').first()).toHaveAttribute('x', '100');
  await expect(gm.getByTestId('map-redo')).toBeEnabled(); await gmViewport.press('Control+Shift+z');
  await expect.poll(async () => (await scene()).objects[0]!.x).toBe(moved.x);
  await expect(gm.getByTestId('map-undo')).toBeEnabled(); await gmViewport.press('Control+z'); await expect.poll(async () => (await scene()).objects[0]!.x).toBe(100);
  await expect(gm.getByTestId('map-redo')).toBeEnabled(); await gmViewport.press('Control+y'); await expect.poll(async () => (await scene()).objects[0]!.x).toBe(moved.x);
  await clickAt(gm, moved.x + 75, moved.y + 50); await gm.getByTestId('map-delete-selected').click();
  await expect.poll(async () => (await scene()).objects.length).toBe(0);
  await gm.getByTestId('map-undo').click(); await expect.poll(async () => (await scene()).objects.length).toBe(1);
  await expect(gm.getByTestId('map-redo')).toBeEnabled();
  await gm.getByTestId('map-tool-rect').click(); await dragAt(gm, 350, 450, 75, 45);
  await expect.poll(async () => (await scene()).objects.length).toBe(2); await expect(gm.getByTestId('map-redo')).toBeDisabled();
  await gm.getByTestId('map-undo').click(); await expect.poll(async () => (await scene()).objects.length).toBe(1);
  await gm.getByTestId('map-redo').click(); await expect.poll(async () => (await scene()).objects.length).toBe(2);
  await gm.getByTestId('map-tool-select').click();
  const newObject = (await scene()).objects.find(item => item.id !== 'test-wall')!;
  await clickAt(gm, newObject.x + newObject.width / 2, newObject.y + newObject.height / 2);
  const text = gm.getByTestId('map-object-text'); await text.fill('입력 중'); await text.press('Control+z');
  await expect.poll(async () => (await scene()).objects.length).toBe(2); // Native text undo must not trigger map undo.
  await text.fill('동시 편집'); await text.blur();
  await expect.poll(async () => (await scene()).objects.find(item => item.id === newObject.id)!.text).toBe('동시 편집');
  // Another actor moves a different entity; undo must preserve their latest change.
  const currentToken = (await scene()).tokens.find(item => item.id === token.id)!;
  await api(prefix + `/scenes/${made.id}/tokens/${token.id}`, playerSession.token, { version: currentToken.version, x: 820, y: 330, requestId: randomUUID() }, 'PATCH');
  await gm.getByTestId('map-undo').click();
  await expect.poll(async () => (await scene()).objects.find(item => item.id === newObject.id)!.text).toBe('');
  assert.equal((await scene()).tokens.find(item => item.id === token.id)!.x, 820);
  // Participant position undo/redo also saves to the server and reaches the GM.
  await player.getByTestId('map-fit-view').click(); await frames(player); await dragAt(player, 820, 330, 35, 15);
  await expect(player.getByTestId('map-undo')).toBeEnabled(); const playerMoved = (await scene()).tokens.find(item => item.id === token.id)!;
  await player.getByTestId('map-undo').click(); await expect.poll(async () => (await scene()).tokens.find(item => item.id === token.id)!.x).toBe(820);
  await expect(gm.getByTestId(`map-token-${token.id}`)).toHaveAttribute('transform', 'translate(820,330)');
  const playerViewport = player.getByTestId('map-viewport');
  await expect(player.getByTestId('map-redo')).toBeEnabled(); await playerViewport.press('Control+Shift+z'); await expect.poll(async () => (await scene()).tokens.find(item => item.id === token.id)!.x).toBe(playerMoved.x);
  // Same-field concurrent edits are rejected without overwriting the newer value.
  const changed = await scene();
  await api(prefix + `/scenes/${made.id}`, gmSession.token, { version: changed.version, requestId: randomUUID(), scene: { ...changed, objects: changed.objects.map(item => item.id === newObject.id ? { ...item, text: '다른 편집' } : item) } }, 'PATCH');
  await gm.getByTestId('map-redo').click(); await expect(gm.getByRole('status').filter({ hasText: '맵 편집 충돌' })).toBeVisible();
  assert.equal((await scene()).objects.find(item => item.id === newObject.id)!.text, '다른 편집');
  await gm.getByRole('button', { name: '토큰 만들기', exact: true }).click(); await expect.poll(async () => (await scene()).tokens.length).toBe(2);
  const extraToken = (await scene()).tokens.find(item => item.id !== token.id)!;
  await gm.getByTestId('map-undo').click(); await expect.poll(async () => (await scene()).tokens.length).toBe(1);
  assert.equal((await scene()).tokens[0]!.x, playerMoved.x);
  await gm.getByTestId('map-redo').click(); await expect.poll(async () => (await scene()).tokens.length).toBe(2);
  await clickAt(gm, extraToken.x, extraToken.y); await gm.getByRole('button', { name: '토큰 삭제', exact: true }).click();
  await expect.poll(async () => (await scene()).tokens.length).toBe(1);
  await gm.getByTestId('map-undo').click(); await expect.poll(async () => (await scene()).tokens.length).toBe(2);
  await expect(player.getByTestId(`map-token-${extraToken.id}`)).toBeVisible();
  const lineTool = gm.getByTestId('map-tool-line');
  await lineTool.press('Space'); await expect(lineTool).toHaveClass(/selected/);
  const chat = gm.getByRole('textbox', { name: '채팅과 주사위 입력' });
  await chat.focus(); await gm.keyboard.press('Space'); await expect(chat).toHaveValue(' ');
  const beforeChatKeys = (await scene()).version;
  await gm.keyboard.press('Escape'); await gm.keyboard.press('Control+z');
  await expect(lineTool).toHaveClass(/selected/);
  assert.equal((await scene()).version, beforeChatKeys);
  await gmViewport.press('Escape');
  await expect(gm.getByTestId('map-tool-select')).toHaveClass(/selected/);
  const wall = gm.getByTestId('map-object-test-wall');
  await gm.keyboard.press('Tab');
  await expect(wall).toBeFocused(); await expect(wall).toHaveAttribute('aria-pressed', 'true');
  const wallX = (await scene()).objects.find(item => item.id === 'test-wall')!.x;
  await gm.keyboard.press('ArrowRight');
  await expect.poll(async () => (await scene()).objects.find(item => item.id === 'test-wall')?.x).toBe(wallX + 10);
  await expect(gm.getByTestId('map-undo')).toBeEnabled();
  await gm.keyboard.press('Control+z');
  await expect.poll(async () => (await scene()).objects.find(item => item.id === 'test-wall')?.x).toBe(wallX);

  const own = player.getByTestId(`map-token-${token.id}`), unowned = player.getByTestId(`map-token-${extraToken.id}`);
  await own.focus(); await expect(own).toHaveAttribute('aria-pressed', 'true');
  await player.keyboard.press('Shift+ArrowDown');
  await expect.poll(async () => (await scene()).tokens.find(item => item.id === token.id)?.y).toBe(playerMoved.y + 1);
  const beforeReadOnly = (await scene()).tokens.find(item => item.id === extraToken.id)!;
  await unowned.focus(); await player.keyboard.press('ArrowRight');
  assert.deepEqual((await scene()).tokens.find(item => item.id === extraToken.id), beforeReadOnly);

  await gmContext.setOffline(true); await expect(gm.locator('.connection-state')).toContainText('연결 끊김');
  await expect(gm.getByTestId('map-undo')).toBeDisabled(); await expect(gm.getByTestId('map-redo')).toBeDisabled();
  const offlineVersion = (await scene()).version; await gmViewport.press('Control+z'); assert.equal((await scene()).version, offlineVersion);
  await gmContext.setOffline(false); await expect(gm.locator('.connection-state')).toContainText('실시간 연결');
  await gm.getByTestId('map-zoom-reset').click(); await expect(gm.getByTestId('map-zoom-value')).toHaveText('100%'); await frames(gm);
  const landscapeViewport = gm.getByTestId('map-viewport'), landscapeBox = await landscapeViewport.boundingBox(); assert.ok(landscapeBox);
  for (const x of [landscapeBox.x + 75, landscapeBox.x + landscapeBox.width - 75]) {
    await landscapeViewport.evaluate(element => { element.scrollLeft = 350; element.scrollTop = 80; });
    const y = landscapeBox.y + landscapeBox.height / 2, before = await worldAt(gm, x, y);
    await gm.mouse.move(x, y); await gm.keyboard.down('Control'); await gm.mouse.wheel(0, -120); await gm.keyboard.up('Control');
    await expect(gm.getByTestId('map-zoom-value')).toHaveText('112%'); await frames(gm);
    const after = await worldAt(gm, x, y); assert.ok(Math.hypot(before.x - after.x, before.y - after.y) < 2, 'horizontal edge zoom keeps the pointer anchor');
    await gm.keyboard.down('Control'); await gm.mouse.wheel(0, 120); await gm.keyboard.up('Control');
    await expect(gm.getByTestId('map-zoom-value')).toHaveText('100%'); await frames(gm);
    const restored = await worldAt(gm, x, y); assert.ok(Math.hypot(before.x - restored.x, before.y - restored.y) < 2, 'zooming out restores both horizontal anchors');
  }
  console.log('Map editing: stable selection, object/token move/create/delete undo, redo shortcuts, input guard and concurrent edits passed.');
  // A small portrait canvas leaves horizontal blank space: dragging there must still pan.
  const portrait = await api<Scene>(prefix + '/scenes', gmSession.token, { name: '좌우 이동 지도', requestId: randomUUID() });
  const dims = { ...portrait, width: 320, height: 1800, grid: { ...portrait.grid, enabled: false } };
  await api(prefix + `/scenes/${portrait.id}`, gmSession.token, { scene: dims, version: portrait.version, requestId: randomUUID() }, 'PATCH');
  await gm.locator('.scene-item').filter({ hasText: '좌우 이동 지도' }).click();
  await expect(gm.getByTestId('map-canvas')).toHaveAttribute('viewBox', '0 0 320 1800');
  await gm.getByTestId('map-fit-view').click(); await frames(gm); await assertCentered(gm);
  await gm.getByTestId('map-zoom-reset').click(); await frames(gm);
  for (let i = 0; i < 15; i++) await gm.getByTestId('map-zoom-in').click();
  await frames(gm); await gm.getByTestId('map-tool-hand').click();
  const viewport = gm.getByTestId('map-viewport');
  await viewport.evaluate(element => { element.scrollLeft = 100; element.scrollTop = 0; });
  const box = await viewport.boundingBox(); assert.ok(box);
  const blank = { x: box.x + box.width / 2, y: box.y + 8 };
  const beforePan = await metrics(gm);
  await gm.mouse.move(blank.x, blank.y); await gm.mouse.down(); await gm.mouse.move(blank.x - 90, blank.y, { steps: 8 }); await gm.mouse.up(); await frames(gm);
  const afterPan = await metrics(gm);
  assert.ok(afterPan.left > beforePan.left + 75, `blank viewport padding starts horizontal hand panning: ${JSON.stringify({ beforePan, afterPan })}`);
  // Reach both ends with real drags, without the document itself scrolling sideways.
  const panFromCenter = async (dx: number, button: 'left' | 'right' = 'left') => { const x = box.x + box.width / 2, y = box.y + box.height / 2; await gm.mouse.move(x, y); await gm.mouse.down({ button }); await gm.mouse.move(x + dx, y, { steps: 10 }); await gm.mouse.up({ button }); await frames(gm); };
  await panFromCenter(700); assert.equal((await metrics(gm)).left, 0);
  await gm.getByTestId('map-tool-select').click(); await panFromCenter(-700, 'right');
  const right = await viewport.evaluate(element => {
    const svg = element.querySelector('svg')!, stage = svg.getBoundingClientRect(), box = element.getBoundingClientRect();
    const left = element.scrollLeft; element.scrollLeft = 1e7; const max = element.scrollLeft; element.scrollLeft = left;
    return { left, max, computedMax: element.scrollWidth - element.clientWidth, stageLeft: stage.left, stageRight: stage.right, visibleRight: box.left + element.clientLeft + element.clientWidth };
  }); assert.ok(Math.abs(right.left - right.max) <= 1, `right map edge reachable: ${JSON.stringify(right)}`);
  assert.ok(right.stageRight <= right.visibleRight + 1, `entire right border remains visible at the end: ${JSON.stringify(right)}`);
  await viewport.focus();
  await gm.keyboard.press('ArrowLeft');
  assert.ok((await metrics(gm)).left < right.left, 'a focused empty map pans with arrow keys');
  await gm.keyboard.down('Space'); await panFromCenter(700); await gm.keyboard.up('Space'); assert.equal((await metrics(gm)).left, 0);
  assert.equal(await gm.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await gm.screenshot({ path: join(artifacts, 'map-edit-history-horizontal.png'), fullPage: true });
  await gm.setViewportSize({ width: 375, height: 812 }); await frames(gm);
  assert.equal(await gm.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await gm.getByTestId('map-fit-view').click(); await frames(gm);
  await assertCentered(gm);
  await gm.screenshot({ path: join(artifacts, 'map-edit-mobile.png'), fullPage: true });
  assert.deepEqual(errors, []);
  console.log('Map editing: blank-space hand pan, right/Space drags, both horizontal edges and mobile layout passed.');
} finally {
  await browser?.close(); await server.close();
  await rm(dataDir, { recursive: true, force: true });
}
