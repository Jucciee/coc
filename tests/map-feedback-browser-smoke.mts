import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium, expect, type Page } from '@playwright/test';
import { createServer } from '../apps/server/src/server.ts';
import { createDefaultCharacter } from '@coc/coc-rules';
import { exportCharacterFile } from '@coc/character-format';
import { decodeMapImports } from '@coc/map-format';
import { DEFAULT_MAP_STROKE_WIDTH, MAX_MAP_STROKE_WIDTH, type Character, type MapObject, type RoomSnapshot, type Scene, type SessionResponse } from '@coc/shared';

const artifacts = resolve('tests/artifacts');
await mkdir(artifacts, { recursive: true });
const dataDir = await mkdtemp(join(tmpdir(), 'coc-map-feedback-'));
const server = createServer({ dataDir, host: '127.0.0.1', port: 0 });
await new Promise<void>(done => server.httpServer.listen(0, '127.0.0.1', done));
const address = server.httpServer.address();
assert.ok(address && typeof address !== 'string');
const base = `http://127.0.0.1:${address.port}`;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const errors: string[] = [];

async function api<T>(path: string, token?: string, body?: unknown, method = body ? 'POST' : 'GET'): Promise<T> {
  const response = await fetch(base + '/api' + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  assert.ok(response.ok, await response.clone().text());
  return response.json() as Promise<T>;
}
const frames = (page: Page) => page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
const screenAt = (page: Page, x: number, y: number) => page.getByTestId('map-canvas').evaluate((element, at) => {
  const svg = element as SVGSVGElement, point = svg.createSVGPoint(); point.x = at.x; point.y = at.y;
  const result = point.matrixTransform(svg.getScreenCTM()!); return { x: result.x, y: result.y };
}, { x, y });
const screenFont = (page: Page, selector: string) => page.locator(selector).evaluate(element => Number(element.getAttribute('font-size')) * (element.closest('svg') as SVGSVGElement).getScreenCTM()!.a);
const objectX = (page: Page, id: string) => page.getByTestId(`map-object-${id}`).evaluate(element => (element as unknown as SVGGElement).getBBox().x);
const rotation = (page: Page, id: string) => page.getByTestId(`map-object-${id}`).evaluate(element => Number(element.getAttribute('transform')!.match(/rotate\(([^ ]+)/)![1]));

try {
  const gmSession = await api<SessionResponse>('/setup', undefined, { nickname: '피드백 GM', password: 'feedback-password-123' });
  const room = await api<{ id: string }>('/rooms', gmSession.token, { name: '8개 피드백 회귀', requestId: randomUUID() }), prefix = `/rooms/${room.id}`;
  const made = await api<Scene>(prefix + '/scenes', gmSession.token, { name: '고해상도 지도', requestId: randomUUID() });
  const invite = await api<{ invite: string }>(prefix + '/invite', gmSession.token, {});
  const playerSession = await api<SessionResponse>('/join', undefined, { invite: invite.invite, nickname: '본인 닉네임' });
  const characterData = createDefaultCharacter(); characterData.name = '조사자 이름'; characterData.occupation = '탐정';
  const character = await api<Character>(prefix + '/characters', gmSession.token, { file: exportCharacterFile(characterData), ownerId: playerSession.participant.id, requestId: randomUUID() });
  const image = await api<{ id: string }>(prefix + '/assets', gmSession.token, { dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', visibility: 'public', requestId: randomUUID() });
  const common = { layer: 'public' as const, rotation: 0, color: '#86c6cf', text: '', opacity: 1, strokeWidth: 12 };
  const objects: MapObject[] = [
    { ...common, id: 'smooth-rect', type: 'rect', x: 800, y: 1000, width: 650, height: 450 },
    { ...common, id: 'smooth-image', type: 'image', x: 2800, y: 1000, width: 650, height: 450, rotation: -720, assetId: image.id },
    { ...common, id: 'smooth-line', type: 'line', x: 1000, y: 2600, width: 700, height: 0, points: [{ x: 1000, y: 2600 }, { x: 1700, y: 2600 }] },
    { ...common, id: 'smooth-path', type: 'path', x: 3000, y: 2400, width: 700, height: 400, points: Array.from({ length: 2000 }, (_, index) => ({ x: 3000 + index * 700 / 1999, y: 2600 + Math.sin(index / 50) * 200 })) },
    { ...common, id: 'growing-text', type: 'text', x: 1000, y: 4000, width: 1400, height: 600, text: '커지는 글자', fontSize: 180 },
  ];
  await api(prefix + `/scenes/${made.id}`, gmSession.token, { version: made.version, requestId: randomUUID(), scene: { ...made, width: 8000, height: 6000, grid: { ...made.grid, size: 200, snap: true }, objects, gmNotes: '긴 GM 메모\n'.repeat(1000) } }, 'PATCH');
  await api(prefix + `/scenes/${made.id}/publish`, gmSession.token, { requestId: randomUUID() });
  const token = await api<{ id: string }>(prefix + `/scenes/${made.id}/tokens`, gmSession.token, { name: '기존 토큰', characterId: character.id, x: 5500, y: 4000, size: 1000, requestId: randomUUID() });
  const snapshot = () => api<RoomSnapshot>(prefix + '/state', gmSession.token);
  const scene = async () => (await snapshot()).scenes.find(item => item.id === made.id)!;
  browser = await chromium.launch({ channel: process.env.COC_TEST_BROWSER || 'msedge', headless: true });
  const gmContext = await browser.newContext({ viewport: { width: 1600, height: 1100 } }), playerContext = await browser.newContext({ viewport: { width: 1440, height: 1050 } });
  for (const [context, session, role] of [[gmContext, gmSession, 'gm'], [playerContext, playerSession, 'player']] as const) {
    await context.addInitScript(value => localStorage.setItem('coc-tabletop-session-v1', JSON.stringify(value)), { ...session, role });
  }
  const gm = await gmContext.newPage(), player = await playerContext.newPage();
  for (const page of [gm, player]) {
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => { errors.push(`Unexpected ${dialog.type()}`); void dialog.dismiss(); });
  }
  await Promise.all([gm.goto(base + `/?room=${room.id}`), player.goto(base + `/?room=${room.id}`)]);
  await expect(gm.locator('.connection-state')).toContainText('실시간 연결'); await expect(player.locator('.connection-state')).toContainText('실시간 연결');
  await expect(gm.getByTestId('map-draw-opacity-value')).toHaveText('100%');
  await expect(gm.getByTestId('map-draw-stroke-width')).toHaveValue(String(DEFAULT_MAP_STROKE_WIDTH));
  await expect(gm.getByTestId('map-draw-stroke-width')).toHaveAttribute('max', String(MAX_MAP_STROKE_WIDTH));

  // Real high-resolution background, keeping the same world coordinates.
  const backgroundPng = await gm.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 8000; canvas.height = 6000;
    const context = canvas.getContext('2d')!; context.fillStyle = '#20332c'; context.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await gm.getByTestId('map-background-upload').setInputFiles({ name: '8000x6000.png', mimeType: 'image/png', buffer: Buffer.from(backgroundPng, 'base64') });
  await expect.poll(async () => (await scene()).backgroundAssetId).not.toBeNull();
  await gm.getByTestId('map-fit-view').click(); await frames(gm);
  const scale = await gm.getByTestId('map-canvas').evaluate(element => (element as SVGSVGElement).getScreenCTM()!.a);
  assert.ok(scale < .15);
  for (const page of [gm, player]) {
    assert.ok(await screenFont(page, `[data-testid="map-token-${token.id}"] .map-token-name`) >= 13.9);
    assert.ok(await screenFont(page, `[data-testid="map-token-${token.id}"] .map-token-health`) >= 10.9);
    assert.ok(await screenFont(page, `[data-testid="map-token-${token.id}"] .map-token-initial`) >= 11.9);
  }
  await gm.getByRole('button', { name: '토큰 만들기', exact: true }).click();
  await expect.poll(async () => (await scene()).tokens.length).toBe(2);
  assert.equal((await scene()).tokens.find(item => item.id !== token.id)!.size, 747);

  const patches: string[] = [];
  gm.on('request', request => { if (request.method() === 'PATCH' && new URL(request.url()).pathname === '/api' + prefix + `/scenes/${made.id}`) patches.push(request.postData() || ''); });
  // Every intermediate movement must follow the pointer even below one grid cell.
  for (const id of ['smooth-rect', 'smooth-image', 'smooth-line', 'smooth-path']) {
    const initial = (await scene()).objects.find(item => item.id === id)!;
    const start = await screenAt(gm, initial.x + initial.width / 2, initial.y + initial.height / 2);
    const beforePatches = patches.length;
    await gm.mouse.move(start.x, start.y); await gm.mouse.down(); await frames(gm);
    let previousX = await objectX(gm, id);
    for (const offset of [2, 4, 6, 8, 10]) {
      await gm.mouse.move(start.x + offset, start.y); await frames(gm);
      const nextX = await objectX(gm, id);
      assert.ok((nextX - previousX) * scale > .8, `${id} moves on every small pointer step`);
      assert.ok(Math.abs((nextX - initial.x) * scale - offset) < 1.5, `${id} tracks the raw pointer`);
      previousX = nextX;
    }
    assert.equal(patches.length, beforePatches);
    assert.equal((await scene()).objects.find(item => item.id === id)!.x, initial.x);
    await gm.mouse.up(); await expect.poll(() => patches.length).toBe(beforePatches + 1);
    await expect(gm.getByTestId('map-draw-stroke-width')).toBeEnabled();
    const saved = (await scene()).objects.find(item => item.id === id)!;
    assert.equal((saved.x - initial.x) % 200, 0, 'grid snapping is applied once on release');
  }
  console.log('Feedback: continuous rectangle/image/line/path movement with grid snapping and one final save passed.');

  // Spin through the atan2 branch cut, including a path with 2,000 points.
  for (const id of ['smooth-rect', 'smooth-line', 'smooth-path']) {
    const object = (await scene()).objects.find(item => item.id === id)!;
    const center = await screenAt(gm, object.x + object.width / 2, object.y + object.height / 2);
    const at = await screenAt(gm, object.x + object.width / 2, object.y + object.height / 2);
    await gm.mouse.click(at.x, at.y); await frames(gm);
    const handle = await gm.getByTestId('map-object-rotate').boundingBox(); assert.ok(handle);
    assert.ok(handle.width >= 17, 'rotation handle is readable at high-resolution fit');
    const handleCenter = { x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 };
    const radius = Math.hypot(handleCenter.x - center.x, handleCenter.y - center.y);
    const beforePatches = patches.length;
    await gm.mouse.move(handleCenter.x, handleCenter.y); await gm.mouse.down();
    let previousRotation = object.rotation;
    for (let angle = -80; angle <= 260; angle += 10) {
      const radians = angle * Math.PI / 180;
      await gm.mouse.move(center.x + Math.cos(radians) * radius, center.y + Math.sin(radians) * radius); await frames(gm);
      const current = await rotation(gm, id);
      assert.ok(current > previousRotation && current - previousRotation < 15, `${id}: continuous angle ${previousRotation} -> ${current}`);
      previousRotation = current;
    }
    assert.equal(patches.length, beforePatches);
    await gm.mouse.up(); await expect.poll(() => patches.length).toBe(beforePatches + 1);
    await expect(gm.getByTestId('map-draw-stroke-width')).toBeEnabled();
    assert.ok((await scene()).objects.find(item => item.id === id)!.rotation > 340);
  }
  console.log('Feedback: shape/line/large-path rotation remains continuous across 180 degrees.');

  const turnShape = (await scene()).objects.find(item => item.id === 'smooth-rect')!;
  const turnCenter = await screenAt(gm, turnShape.x + turnShape.width / 2, turnShape.y + turnShape.height / 2);
  await gm.mouse.click(turnCenter.x, turnCenter.y);
  const turnHandle = await gm.getByTestId('map-object-rotate').boundingBox(); assert.ok(turnHandle);
  const startX = turnHandle.x + turnHandle.width / 2, startY = turnHandle.y + turnHandle.height / 2;
  const turnRadius = Math.hypot(startX - turnCenter.x, startY - turnCenter.y);
  let radians = Math.atan2(startY - turnCenter.y, startX - turnCenter.x), display = turnShape.rotation;
  const angleInput = gm.getByTestId('map-object-rotation');
  await gm.mouse.move(startX, startY); await gm.mouse.down();
  for (const [direction, steps] of [[1, 17], [-1, 19]]) {
    for (let step = 0; step < steps; step++) {
      radians += direction * Math.PI / 4;
      await gm.mouse.move(turnCenter.x + Math.cos(radians) * turnRadius, turnCenter.y + Math.sin(radians) * turnRadius);
      await frames(gm);
      const current = await rotation(gm, turnShape.id);
      const delta = ((current - display + 540) % 360) - 180;
      assert.ok(Math.abs(delta - direction * 45) < 1, `rotation follows the pointer across zero: ${display} → ${current}`);
      assert.ok(current >= 0 && current < 360);
      const shown = Number(await angleInput.inputValue());
      assert.ok(shown >= 0 && shown < 360);
      display = current;
    }
  }
  await gm.mouse.up();
  await expect.poll(async () => (await scene()).objects.find(item => item.id === turnShape.id)?.rotation).toBeCloseTo(display);

  const legacyImage = (await scene()).objects.find(item => item.id === 'smooth-image')!;
  const legacyCenter = await screenAt(gm, legacyImage.x + legacyImage.width / 2, legacyImage.y + legacyImage.height / 2);
  await gm.mouse.click(legacyCenter.x, legacyCenter.y);
  await expect(angleInput).toHaveValue('0');
  await angleInput.focus(); await angleInput.blur();
  assert.equal((await scene()).objects.find(item => item.id === legacyImage.id)?.rotation, -720);
  for (const [entered, expected] of [['-721.5', '358.5'], ['1081.25', '1.25']]) {
    await angleInput.fill(entered); await angleInput.press('Enter');
    await expect(angleInput).toHaveValue(expected);
    await expect.poll(async () => (await scene()).objects.find(item => item.id === legacyImage.id)?.rotation).toBe(Number(expected));
    await expect(angleInput).toBeEnabled();
  }

  // Losing capture can send the real pointerup outside the map.
  const rotating = (await scene()).objects.find(item => item.id === 'smooth-path')!;
  const rotateCenter = await screenAt(gm, rotating.x + rotating.width / 2, rotating.y + rotating.height / 2);
  await gm.mouse.click(rotateCenter.x, rotateCenter.y);
  const rotateHandle = gm.getByTestId('map-object-rotate');
  const handleCenter = await rotateHandle.boundingBox(); assert.ok(handleCenter);
  await gm.mouse.move(handleCenter.x + handleCenter.width / 2, handleCenter.y + handleCenter.height / 2);
  const viewport = gm.getByTestId('map-viewport');
  await viewport.evaluate(element => {
    element.addEventListener('pointerdown', event => element.setAttribute('data-test-pointer-id', String((event as PointerEvent).pointerId)), { once: true });
  });
  await gm.mouse.down();
  await gm.mouse.move(rotateCenter.x + 34, rotateCenter.y + 34); await frames(gm);
  assert.notEqual(await rotation(gm, rotating.id), rotating.rotation);
  const beforePivot = await rotation(gm, rotating.id);
  await gm.mouse.move(rotateCenter.x, rotateCenter.y); await frames(gm);
  await gm.mouse.move(rotateCenter.x - 34, rotateCenter.y - 34); await frames(gm);
  assert.equal(await rotation(gm, rotating.id), beforePivot, 'passing through the pivot does not flip the object');
  const beforeCaptureLoss = patches.length;
  await viewport.evaluate(viewport => {
    const pointerId = Number(viewport.getAttribute('data-test-pointer-id'));
    const captured = [viewport, viewport.querySelector('svg')!].find(element => element.hasPointerCapture(pointerId));
    if (!captured) throw new Error('Expected the map to capture the pressed pointer');
    captured.releasePointerCapture(pointerId);
  });
  await gm.mouse.move(5, 5); await gm.mouse.up();
  await gm.mouse.move(rotateCenter.x, rotateCenter.y - 34);
  await expect.poll(() => rotation(gm, rotating.id)).toBe(rotating.rotation);
  await expect(gm.getByTestId('map-draw-stroke-width')).toBeEnabled();
  assert.equal(patches.length, beforeCaptureLoss, 'an interrupted rotation must not save');
  for (const interruption of ['pointermove', 'pointercancel', 'blur']) {
    await gm.mouse.move(handleCenter.x + handleCenter.width / 2, handleCenter.y + handleCenter.height / 2);
    await gm.mouse.down(); await gm.mouse.move(rotateCenter.x + 34, rotateCenter.y + 34); await frames(gm);
    assert.notEqual(await rotation(gm, rotating.id), rotating.rotation);
    await viewport.evaluate((element, type) => {
      if (type === 'blur') { window.dispatchEvent(new Event('blur')); return; }
      const pointerId = Number(element.getAttribute('data-test-pointer-id'));
      element.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId, buttons: 0, pointerType: 'mouse' }));
    }, interruption);
    await expect.poll(() => rotation(gm, rotating.id)).toBe(rotating.rotation);
    await gm.mouse.up();
    assert.equal(patches.length, beforeCaptureLoss);
  }
  console.log('Feedback: normalized rotation, direct input and interrupted pointer gestures passed.');

  const sameCellStart = await screenAt(gm, 4400, 2200), sameCellEnd = await screenAt(gm, 4450, 2250);
  await gm.getByTestId('map-tool-line').click();
  const beforeSameCell = (await scene()).version;
  await gm.mouse.move(sameCellStart.x, sameCellStart.y); await gm.mouse.down();
  await gm.mouse.move(sameCellEnd.x, sameCellEnd.y); await frames(gm); await gm.mouse.up();
  await expect(gm.getByTestId('map-draw-stroke-width')).toBeEnabled();
  assert.equal((await scene()).version, beforeSameCell, 'a snapped line with identical endpoints is not saved');

  await gm.getByTestId('map-grid-toggle').uncheck();
  await gm.getByTestId('map-tool-select').click();
  const text = (await scene()).objects.find(item => item.id === 'growing-text')!;
  const textAt = await screenAt(gm, text.x + text.width / 2, text.y + text.height / 2); await gm.mouse.click(textAt.x, textAt.y); await frames(gm);
  const originalFont = await screenFont(gm, '[data-testid="map-object-growing-text"] text');
  const resize = await gm.getByTestId('map-object-resize').boundingBox(); assert.ok(resize);
  await gm.mouse.move(resize.x + resize.width / 2, resize.y + resize.height / 2); await gm.mouse.down();
  await gm.mouse.move(resize.x + resize.width / 2 + text.width * scale * .25, resize.y + resize.height / 2 + text.height * scale * .25); await frames(gm);
  assert.ok(await screenFont(gm, '[data-testid="map-object-growing-text"] text') > originalFont * 1.2);
  await gm.mouse.up(); await expect.poll(async () => (await scene()).objects.find(item => item.id === text.id)!.fontSize!).toBeGreaterThan(180);
  await expect(gm.getByTestId('map-object-font-size')).toBeEnabled();
  await gm.getByTestId('map-object-font-size').fill('300'); await gm.getByTestId('map-object-font-size').blur();
  await expect.poll(async () => (await scene()).objects.find(item => item.id === text.id)!.fontSize).toBe(300);
  await expect(player.getByTestId('map-object-growing-text').locator('text')).toHaveAttribute('font-size', '300');
  await gm.getByTestId('map-undo').click(); await expect.poll(async () => (await scene()).objects.find(item => item.id === text.id)!.fontSize!).toBeLessThan(300);
  await gm.getByTestId('map-redo').click(); await expect.poll(async () => (await scene()).objects.find(item => item.id === text.id)!.fontSize).toBe(300);
  const beforeContent = (await scene()).objects.find(item => item.id === text.id)!;
  await gm.getByTestId('map-object-text').fill('첫 번째 줄을 길게 입력했습니다.\n둘째 줄');
  await gm.getByTestId('map-object-text').blur();
  await expect.poll(async () => (await scene()).objects.find(item => item.id === text.id)!.text).toBe('첫 번째 줄을 길게 입력했습니다.\n둘째 줄');
  const grown = (await scene()).objects.find(item => item.id === text.id)!;
  assert.ok(grown.width > beforeContent.width && grown.height > beforeContent.height);
  const metrics = await gm.getByTestId('map-object-growing-text').evaluate(element => {
    const box = element.querySelector('rect')!, glyphs = element.querySelector('text')!.getBBox();
    return { width: Number(box.getAttribute('width')), height: Number(box.getAttribute('height')), glyphWidth: glyphs.width, glyphHeight: glyphs.height };
  });
  assert.ok(metrics.width >= metrics.glyphWidth && metrics.width - metrics.glyphWidth < 300);
  assert.ok(metrics.height >= metrics.glyphHeight && metrics.height - metrics.glyphHeight < 350);
  await gm.getByTestId('map-object-text').fill('가'); await gm.getByTestId('map-object-text').blur();
  await expect.poll(async () => (await scene()).objects.find(item => item.id === text.id)!.text).toBe('가');
  const shrunk = (await scene()).objects.find(item => item.id === text.id)!;
  assert.ok(shrunk.width < grown.width && shrunk.height < grown.height);
  await expect(player.getByTestId('map-object-growing-text').locator('rect')).toHaveAttribute('width', String(shrunk.width));
  await gm.getByTestId('map-object-font-size').fill('100'); await gm.getByTestId('map-object-font-size').blur();
  await expect.poll(async () => (await scene()).objects.find(item => item.id === text.id)!.fontSize).toBe(100);
  const smaller = (await scene()).objects.find(item => item.id === text.id)!;
  assert.ok(smaller.width < shrunk.width && smaller.height < shrunk.height);
  await gm.getByTestId('map-object-text').fill('커지는 글자'); await gm.getByTestId('map-object-text').blur();
  await expect.poll(async () => (await scene()).objects.find(item => item.id === text.id)!.text).toBe('커지는 글자');
  await gm.getByTestId('map-tool-text').click(); await gm.getByTestId('map-draw-font-size').fill('32');
  const newTextAt = await screenAt(gm, 4400, 1800); await gm.mouse.click(newTextAt.x, newTextAt.y);
  await gm.getByTestId('map-text-input').fill('고해상도 텍스트'); await gm.getByTestId('map-text-input').press('Enter');
  await expect.poll(async () => (await scene()).objects.filter(item => item.type === 'text').length).toBe(2);
  const created = (await scene()).objects.find(item => item.type === 'text' && item.id !== text.id)!;
  assert.ok(Math.abs(await screenFont(gm, `[data-testid="map-object-${created.id}"] text`) - 32) < .1);
  await gm.getByTestId('map-tool-line').click(); await gm.getByTestId('map-draw-stroke-width').fill('256');
  const lineStart = await screenAt(gm, 4500, 2600), lineEnd = await screenAt(gm, 5200, 2600);
  await gm.mouse.move(lineStart.x, lineStart.y); await gm.mouse.down(); await gm.mouse.move(lineEnd.x, lineEnd.y); await gm.mouse.up();
  await expect.poll(async () => (await scene()).objects.find(item => !objects.some(old => old.id === item.id) && item.type === 'line')?.strokeWidth).toBe(256);
  await expect(gm.getByTestId('map-object-stroke-width')).toBeEnabled();
  await expect(gm.getByTestId('map-object-stroke-width')).toHaveAttribute('max', '256');
  await expect(gm.getByTestId('map-object-stroke-width')).toHaveValue('256');
  const thickLine = (await scene()).objects.find(item => !objects.some(old => old.id === item.id) && item.type === 'line')!;
  assert.equal(thickLine.opacity, 1);
  await expect(gm.getByTestId(`map-object-${thickLine.id}`).locator('polyline').first()).toHaveCSS('stroke-width', '256px');
  await gm.getByTestId('map-object-stroke-width').fill('12'); await gm.getByTestId('map-object-stroke-width').blur();
  await expect.poll(async () => (await scene()).objects.find(item => item.id === thickLine.id)?.strokeWidth).toBe(12);
  await gm.getByTestId('map-draw-stroke-width').fill('12');
  const horizontalX = gm.getByTestId('map-object-x');
  await horizontalX.fill('4600'); await horizontalX.blur();
  await expect.poll(async () => (await scene()).objects.find(item => item.id === thickLine.id)?.x).toBe(4600);
  const horizontal = (await scene()).objects.find(item => item.id === thickLine.id)!;
  assert.equal(horizontal.height, 0);
  assert.deepEqual(horizontal.points, thickLine.points!.map(point => ({ x: point.x + (4600 - thickLine.x), y: point.y })));

  const bottom = await screenAt(gm, 4900, 3400), top = await screenAt(gm, 4900, 2800);
  await gm.mouse.move(bottom.x, bottom.y); await gm.mouse.down(); await gm.mouse.move(top.x, top.y); await gm.mouse.up();
  await expect.poll(async () => (await scene()).objects.filter(item => item.type === 'line').length).toBe(3);
  const vertical = (await scene()).objects.find(item => item.type === 'line' && item.width === 0)!;
  assert.ok(vertical.points && vertical.points[0]!.y > vertical.points[1]!.y);
  await gm.getByTestId('map-object-height').fill('800'); await gm.getByTestId('map-object-height').blur();
  await expect.poll(async () => (await scene()).objects.find(item => item.id === vertical.id)?.height).toBe(800);
  const longer = (await scene()).objects.find(item => item.id === vertical.id)!;
  assert.equal(longer.width, 0);
  assert.ok(longer.points!.every(point => point.x === longer.x));
  assert.ok(Math.abs(longer.points![0]!.y - (longer.y + 800)) < .001 && Math.abs(longer.points![1]!.y - longer.y) < .001);
  console.log('Feedback: adjustable/resizable text, high-resolution creation, undo/redo, and maximum stroke persistence passed.');

  // The existing character choice controls both chat and dice; no selection uses the nickname.
  for (const [page, session] of [[gm, gmSession], [player, playerSession]] as const) {
    await expect(page.getByLabel('메시지 발신자')).toHaveCount(0);
    await expect(page.getByLabel('판정 캐릭터')).toHaveValue('');
    await page.getByLabel('채팅과 주사위 입력').fill(`${session.participant.nickname}의 메시지`); await page.getByLabel('채팅과 주사위 입력').press('Enter');
    await expect.poll(async () => (await snapshot()).messages.at(-1)?.sender).toBe(session.participant.nickname);
    assert.equal((await snapshot()).messages.at(-1)?.characterId, null);
    await page.getByLabel('판정 캐릭터').selectOption(character.id);
    await page.getByLabel('채팅과 주사위 입력').fill('캐릭터의 메시지'); await page.getByLabel('채팅과 주사위 입력').press('Enter');
    await expect.poll(async () => (await snapshot()).messages.at(-1)?.characterId).toBe(character.id);
    await page.getByLabel('판정 캐릭터').selectOption('');
    await page.getByLabel('채팅과 주사위 입력').fill('/r 1d6'); await page.getByLabel('채팅과 주사위 입력').press('Enter');
    await expect.poll(async () => (await snapshot()).messages.at(-1)?.kind).toBe('roll');
    assert.equal((await snapshot()).messages.at(-1)?.sender, session.participant.nickname);
    await expect(page.getByLabel('판정 캐릭터')).toHaveValue('');
  }

  await expect(gm.locator('.prep-gm-notes')).toHaveAttribute('open', '');
  const note = gm.getByLabel('GM 장면 메모'), originalHeight = (await note.boundingBox())!.height;
  await note.fill('메모 입력\n'.repeat(1500));
  assert.equal((await note.boundingBox())!.height, originalHeight);
  assert.ok(await note.evaluate(element => element.scrollHeight > element.clientHeight));
  await note.evaluate(element => { element.style.height = '20000px'; });
  assert.ok((await note.boundingBox())!.height <= 280);
  await note.blur(); await expect.poll(async () => (await scene()).gmNotes).toBe('메모 입력\n'.repeat(1500));
  await expect(player.getByLabel('GM 장면 메모')).toHaveCount(0);
  await gm.locator('.rail-tabs').getByRole('button', { name: '인물 시트', exact: true }).click();
  await gm.locator('.character-card').filter({ hasText: characterData.name }).click();
  const characterNote = gm.locator('.sheet-gm-note textarea'); await characterNote.fill('인물 메모\n'.repeat(500));
  await characterNote.evaluate(element => { element.style.height = '20000px'; });
  assert.ok((await characterNote.boundingBox())!.height <= 280);
  await characterNote.blur();
  await expect.poll(async () => (await snapshot()).characters.find(item => item.id === character.id)?.gmNotes).toBe('인물 메모\n'.repeat(500));
  await gm.screenshot({ path: join(artifacts, 'map-feedback-gm-note.png'), fullPage: true });
  await gm.getByRole('button', { name: '시트 닫기', exact: true }).click();
  await gm.locator('.rail-tabs').getByRole('button', { name: '기록', exact: true }).click();
  await gm.getByTestId('map-tool-select').click(); await gm.getByTestId('map-fit-view').click(); await frames(gm);
  await gm.screenshot({ path: join(artifacts, 'map-feedback-high-resolution.png'), fullPage: true });

  // Automatic ownership is visible in the inspector and updates on character transfers.
  await expect(player.getByTestId(`map-token-${token.id}`)).toHaveClass(/movable/);
  const tokenCenter = await screenAt(gm, 5500, 4000); await gm.mouse.click(tokenCenter.x, tokenCenter.y);
  await expect(gm.getByTestId('map-token-character')).toHaveValue(character.id);
  await expect(gm.getByTestId('map-token-owner')).toBeDisabled();
  await expect(gm.getByTestId('map-token-owner')).toHaveValue(playerSession.participant.id);
  const currentCharacter = (await snapshot()).characters.find(item => item.id === character.id)!;
  await api(prefix + `/characters/${character.id}`, gmSession.token, { version: currentCharacter.version, ownerId: null, requestId: randomUUID() }, 'PATCH');
  await expect(player.getByTestId(`map-token-${token.id}`)).toHaveClass(/read-only/);
  await expect(gm.getByTestId('map-token-owner')).toHaveValue('');
  const tokenBefore = (await scene()).tokens.find(item => item.id === token.id)!;
  await gm.mouse.move(tokenCenter.x, tokenCenter.y); await gm.mouse.down(); await gm.mouse.move(tokenCenter.x + 12, tokenCenter.y + 8); await gm.mouse.up();
  await expect.poll(async () => (await scene()).tokens.find(item => item.id === token.id)!.x).toBeGreaterThan(tokenBefore.x);

  // Restore the exact whole-map download directly, then select multiple individual map ZIPs.
  const another = await api<Scene>(prefix + '/scenes', gmSession.token, { name: '두 번째 불러오기 장면', requestId: randomUUID() });
  await expect(gm.locator('.scene-item')).toHaveCount(2);
  await gm.locator('.map-file-menu summary').click();
  const downloaded = gm.waitForEvent('download');
  await gm.getByRole('button', { name: '전체 맵 다운로드', exact: true }).click();
  const collectionPath = join(artifacts, 'map-feedback-all.maps.zip'); await (await downloaded).saveAs(collectionPath);
  const collection = decodeMapImports([new Uint8Array(await readFile(collectionPath))]);
  assert.equal(collection.length, 2);
  await gm.getByLabel('맵 파일 불러오기').setInputFiles(collectionPath);
  const review = gm.getByRole('dialog', { name: '맵 가져오기 검토' });
  await expect(review.locator('.map-import-scenes li')).toHaveCount(2);
  await review.getByRole('button', { name: '맵 가져오기', exact: true }).click();
  await expect(gm.locator('.scene-item')).toHaveCount(4);
  const restored = (await snapshot()).scenes.filter(item => item.id !== made.id && item.id !== another.id);
  assert.equal(restored.length, 2);
  assert.ok(restored.some(item => item.backgroundAssetId && item.objects.some(object => object.type === 'text')));
  assert.equal((await snapshot()).activeSceneId, made.id);
  const singleDownloads = await Promise.all([made, another].map(async item => {
    const response = await fetch(base + '/api' + prefix + `/scenes/${item.id}/export`, { headers: { Authorization: `Bearer ${gmSession.token}` } });
    assert.ok(response.ok); return { name: item.id + '.cocmap.zip', mimeType: 'application/zip', buffer: Buffer.from(await response.arrayBuffer()) };
  }));
  await gm.getByLabel('맵 파일 불러오기').setInputFiles(singleDownloads);
  await expect(review.locator('.map-import-scenes li')).toHaveCount(2);
  await review.getByRole('button', { name: '맵 가져오기', exact: true }).click();
  await expect(gm.locator('.scene-item')).toHaveCount(6);
  await gm.locator('.map-file-menu summary').click();
  await gm.setViewportSize({ width: 1600, height: 900 });
  await note.evaluate(element => { element.style.height = ''; });
  await gm.locator('.prep-rail').evaluate(element => { element.scrollTop = 0; });
  for (const locator of [gm.locator('.scene-list'), gm.locator('.token-assign'), note]) {
    const box = (await locator.boundingBox())!, rail = (await gm.locator('.prep-rail').boundingBox())!;
    assert.ok(box.y >= rail.y && box.y + box.height <= rail.y + rail.height + 1, 'scene list, token controls and notes fit together');
  }
  await expect(gm.locator('.prep-rail').getByText('전체 맵 다운로드')).toHaveCount(0);
  await gm.screenshot({ path: join(artifacts, 'map-workflow-sidebar.png'), fullPage: true });
  assert.deepEqual(errors, []);
  console.log('Feedback PASS: high-resolution drawing, smooth transforms, automatic text sizing, unified sender, automatic ownership, batch map restore and simultaneous sidebar sections.');
} finally {
  await browser?.close(); await server.close();
  await rm(dataDir, { recursive: true, force: true });
}
