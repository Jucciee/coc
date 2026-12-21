import assert from 'node:assert/strict';
import { createServer as createStaticServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve, extname, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { chromium, expect } from '@playwright/test';
import { createServer } from '../apps/server/src/server.ts';
import { parseCharacterFile } from '@coc/character-format';
import { unzipSync } from 'fflate';
import { decodeMapBundle, encodeMapBundle } from '@coc/map-format';
import type { RoomSnapshot, TunnelStatus } from '@coc/shared';

const artifacts = resolve('tests/artifacts');
await mkdir(artifacts, { recursive: true });
const dataDir = await mkdtemp(join(tmpdir(), 'coc-browser-'));
let tunnelStatus: TunnelStatus = { state: 'off' };
const server = createServer({ dataDir, host: '127.0.0.1', port: 0, tunnel: {
  status: () => tunnelStatus,
  async start() { tunnelStatus = { state: 'ready', url: 'https://browser-smoke-room.trycloudflare.com' }; },
  stop() { tunnelStatus = { state: 'off' }; }
} });
await new Promise<void>(done => server.httpServer.listen(0, '127.0.0.1', done));
const address = server.httpServer.address();
assert.ok(address && typeof address !== 'string');
const base = `http://127.0.0.1:${address.port}`;
const staticRoot = resolve('apps/character-builder/dist');
// Host at a repository-like subpath, independently from the GM process.
const staticServer = createStaticServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url || '/', 'http://localhost').pathname);
    if (!path.startsWith('/repo/')) { res.writeHead(404).end(); return; }
    const file = resolve(staticRoot, path.slice(6) || 'index.html');
    if (!file.startsWith(staticRoot + sep) && file !== join(staticRoot, 'index.html')) { res.writeHead(403).end(); return; }
    const mime = ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' } as Record<string, string>)[extname(file)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime }); res.end(await readFile(file));
  } catch { res.writeHead(404).end(); }
});
await new Promise<void>(done => staticServer.listen(0, '127.0.0.1', done));
const staticAddress = staticServer.address();
assert.ok(staticAddress && typeof staticAddress !== 'string');
const builderUrl = `http://127.0.0.1:${staticAddress.port}/repo/`;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
const pageErrors: string[] = [];
const consoleErrors: string[] = [];
const watch = (page: import('@playwright/test').Page) => {
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => pageErrors.push(`${page.url()}\n${error.stack || error.message}`));
  page.on('console', message => { if (message.type() === 'error' && !message.location().url.includes('favicon.ico')) consoleErrors.push(message.text()); });
};
try {
  browser = await chromium.launch({ channel: process.env.COC_TEST_BROWSER || 'msedge', headless: true });
  const builderContext = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  const builder = await builderContext.newPage(); watch(builder);
  await builder.goto(builderUrl);
  await builder.locator('.identity-fields').getByLabel('이름', { exact: true }).fill('브라우저 탐사자');
  await builder.getByLabel('직업', { exact: true }).fill('탐정');
  const investment = builder.locator('.budget-strip > span').filter({ hasText: '현재 투자' }).locator('b');
  await expect(investment).toHaveText('0');
  await builder.getByLabel('기능 최대값', { exact: true }).fill('80');
  await builder.getByLabel('관찰력 기능값').fill('99');
  await expect(builder.getByLabel('관찰력 기능값')).toHaveValue('80');
  await builder.getByLabel('신념과 사상', { exact: true }).fill('약속을 지킨다.');
  await builder.getByRole('button', { name: /인물 추가/ }).click();
  await builder.locator('.relationship-item .field-row input').nth(0).fill('서진');
  await builder.locator('.relationship-item .field-row input').nth(1).fill('동료');
  await builder.locator('.relationship-item textarea').fill('지난 조사에서 생명을 구해 준 동료.');
  await expect.poll(() => builder.locator('.editor-layout').evaluate(element => getComputedStyle(element).display)).toBe('grid');
  await builder.getByRole('button', { name: '시작 배분 도움' }).click();
  await expect.poll(async () => Number(await builder.getByLabel('관찰력 기능값').inputValue())).toBeGreaterThan(25);
  const allocated = Number(await investment.innerText());
  const totalBudget = await builder.locator('.budget-strip > span b').allTextContents();
  assert.ok(allocated <= Number(totalBudget[0]) + Number(totalBudget[1]));
  await builder.getByRole('button', { name: '시작 배분 도움' }).click();
  await expect(investment).toHaveText(String(allocated));
  const observation = Number(await builder.getByLabel('관찰력 기능값').inputValue());
  await builder.getByLabel('관찰력 기능값').fill(String(observation - 5));
  await expect(investment).toHaveText(String(allocated - 5));
  await builder.getByLabel('관찰력 기능값').fill(String(observation));
  await expect(investment).toHaveText(String(allocated));
  await expect.poll(() => builder.evaluate(() => JSON.parse(localStorage.getItem('coc-character-builder-draft-v1') || '{}').name)).toBe('브라우저 탐사자');
  const downloaded = builder.waitForEvent('download');
  await builder.getByRole('button', { name: '시트 파일 저장', exact: true }).click();
  const sheetFile = join(artifacts, 'browser-character.coc.json');
  await (await downloaded).saveAs(sheetFile);
  const character = parseCharacterFile(await readFile(sheetFile, 'utf8'));
  assert.equal(character.character.name, '브라우저 탐사자');
  assert.equal(character.character.maxSkillValue, 80);
  assert.equal(character.character.backgroundDetails?.beliefs, '약속을 지킨다.');
  assert.equal(character.character.relationships?.[0].person, '서진');
  await builder.screenshot({ path: join(artifacts, 'builder-desktop.png'), fullPage: false });
  builder.once('dialog', dialog => dialog.accept());
  await builder.getByRole('button', { name: '새 기록', exact: true }).click();
  await expect(builder.locator('.identity-fields').getByLabel('이름', { exact: true })).toHaveValue('');
  await builder.locator('input[type=file][accept*="application/json"]').setInputFiles(sheetFile);
  await builder.getByRole('button', { name: '이 시트로 바꾸기' }).click();
  await expect(builder.locator('.identity-fields').getByLabel('이름', { exact: true })).toHaveValue('브라우저 탐사자');
  await expect.poll(() => builder.evaluate(() => JSON.parse(localStorage.getItem('coc-character-builder-draft-v1') || '{}').name)).toBe('브라우저 탐사자');
  await builder.reload();
  await expect(builder.locator('.identity-fields').getByLabel('이름', { exact: true })).toHaveValue('브라우저 탐사자');

  const gmContext = await browser.newContext({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
  await gmContext.addInitScript(() => {
    // Plain HTTP over LAN lacks randomUUID, but keeps getRandomValues.
    Object.defineProperty(globalThis.crypto, 'randomUUID', { value: undefined });
  });
  const gm = await gmContext.newPage(); watch(gm);
  await gm.goto(base);
  await gm.getByLabel('진행자 이름').fill('브라우저 GM');
  await gm.getByLabel(/^새 암호/).fill('browser-password-123');
  await gm.getByRole('button', { name: '서버 설정', exact: true }).click();
  const tunnelSwitch = gm.getByRole('switch', { name: 'Cloudflare 터널 사용', exact: true });
  await expect(tunnelSwitch).not.toBeChecked();
  await tunnelSwitch.press('Space');
  await expect(tunnelSwitch).toBeChecked();
  await expect(gm.locator('.tunnel-url')).toHaveText('https://browser-smoke-room.trycloudflare.com');
  await gm.reload();
  await expect(tunnelSwitch).toBeChecked();
  await tunnelSwitch.uncheck();
  await expect(gm.locator('.tunnel-state')).toHaveAttribute('data-state', 'off');
  await gm.getByLabel('새 방 이름').fill('안개 속 서재');
  await gm.getByRole('button', { name: '방 만들기' }).click();
  await expect(gm.locator('.connection-state')).toContainText('실시간 연결');
  await gm.getByTitle('새 장면', { exact: true }).click();
  await expect(gm.locator('.scene-item')).toHaveCount(1);
  await gm.getByRole('button', { name: '참가자에게 공개' }).click();
  const backgroundData = await gm.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 960; canvas.height = 640;
    const context = canvas.getContext('2d')!; context.fillStyle = '#435c49'; context.fillRect(0,0,960,640); context.strokeStyle = '#dbbb72'; context.lineWidth = 12; context.strokeRect(6,6,948,628);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  const backgroundFile = join(artifacts, 'map-background.png');
  await writeFile(backgroundFile, Buffer.from(backgroundData, 'base64'));
  await gm.getByTestId('map-background-upload').setInputFiles(backgroundFile);
  await expect(gm.getByTestId('map-canvas')).toHaveAttribute('viewBox', '0 0 960 640');
  await expect(gm.locator('.map-stage image').first()).toHaveAttribute('preserveAspectRatio', 'none');
  const stored = await gm.evaluate(() => JSON.parse(localStorage.getItem('coc-tabletop-session-v1') || '{}'));
  const roomId = new URL(gm.url()).searchParams.get('room')!;
  const api = async <T = any,>(path: string, token = stored.token, body?: unknown, method = body ? 'POST' : 'GET'): Promise<T> => {
    const response = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    assert.ok(response.ok, await response.clone().text()); return response.json() as Promise<T>;
  };
  const note = gm.getByLabel('GM 장면 메모', { exact: true });
  const changeSceneNote = async (gmNotes: string) => {
    const { scenes: [scene] } = await api<RoomSnapshot>(`/api/rooms/${roomId}/state`);
    return api(`/api/rooms/${roomId}/scenes/${scene.id}`, stored.token, {
      version: scene.version, scene: { ...scene, gmNotes }, requestId: randomUUID()
    }, 'PATCH');
  };
  await changeSceneNote('다른 탭에서 먼저 저장한 메모');
  await expect(note).toHaveValue('다른 탭에서 먼저 저장한 메모');
  await note.fill('이 탭의 새 초안');
  await changeSceneNote('다른 탭에서 다시 저장한 메모');
  await expect(gm.getByRole('button', { name: '저장된 메모 보기' })).toBeVisible();
  await note.blur();
  await expect(note).toHaveValue('이 탭의 새 초안');
  assert.equal((await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].gmNotes, '다른 탭에서 다시 저장한 메모');
  await gm.getByRole('button', { name: '저장된 메모 보기' }).click();
  await expect(note).toHaveValue('다른 탭에서 다시 저장한 메모');
  const invite = await api<{ invite: string }>(`/api/rooms/${roomId}/invite`, stored.token, {});
  const playerContext = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  const player = await playerContext.newPage(); watch(player);
  await player.goto(base);
  await expect(player.getByRole('heading', { name: '조사에 참여하기' })).toBeVisible();
  await player.getByRole('button', { name: '진행자 로그인', exact: true }).click();
  await expect(player.getByRole('heading', { name: '진행자 로그인', exact: true })).toBeVisible();
  await player.getByRole('button', { name: '초대 코드로 참여' }).click();
  await player.getByLabel('초대 코드 또는 링크').fill(invite.invite);
  await player.getByLabel('플레이어 이름', { exact: true }).fill('브라우저 플레이어');
  await player.getByRole('button', { name: '방에 참여', exact: true }).click();
  await expect(player.locator('.connection-state')).toContainText('실시간 연결');
  await expect(player.getByRole('switch', { name: 'Cloudflare 터널 사용', exact: true })).toHaveCount(0);
  await player.locator('.rail-tabs').getByRole('button', { name: '인물 시트', exact: true }).click();
  await player.locator('.roster-import input[type=file]').setInputFiles(sheetFile);
  await player.getByRole('button', { name: '이 캐릭터 가져오기' }).click();
  await expect(player.locator('.character-roster .approval-tag.pending')).toHaveCount(1);
  await gm.locator('.rail-tabs').getByRole('button', { name: '인물 시트', exact: true }).click();
  await gm.locator('.character-card').filter({ hasText: '브라우저 탐사자' }).click();
  const gmSheetName = gm.locator('.character-window .identity-fields').getByLabel('이름', { exact: true });
  await gmSheetName.fill('아직 저장하지 않은 시트 이름');
  await gm.getByRole('button', { name: '시트 승인', exact: true }).click();
  await expect(gmSheetName).toHaveValue('아직 저장하지 않은 시트 이름');
  await gmSheetName.fill('브라우저 탐사자');
  await expect(player.locator('.character-roster .approval-tag.approved')).toHaveCount(1);
  await expect(player.locator('.character-window')).toBeVisible();
  const sheetBox = await player.locator('.character-window').boundingBox();
  assert.ok(sheetBox && sheetBox.width >= 900);
  const resizeBox = await player.getByTitle('시트 창 크기 조절').boundingBox();
  assert.ok(resizeBox);
  await player.mouse.move(resizeBox.x + 10, resizeBox.y + 10); await player.mouse.down();
  await player.mouse.move(resizeBox.x - 110, resizeBox.y - 50, { steps: 5 }); await player.mouse.up();
  await expect.poll(async () => (await player.locator('.character-window').boundingBox())!.width).toBeLessThan(sheetBox.width);
  const resizedWidth = (await player.locator('.character-window').boundingBox())!.width;
  await player.getByRole('button', { name: '시트 창 크기 조절 (방향키)', exact: true }).press('ArrowRight');
  await expect.poll(async () => (await player.locator('.character-window').boundingBox())!.width).toBe(resizedWidth + 16);
  await player.getByRole('button', { name: '관찰력 판정', exact: true }).click();
  await expect(player.locator('.sheet-roll-result')).toContainText(/성공|실패/);
  await expect(player.locator('.sheet-roll-result')).toBeInViewport();
  await player.screenshot({ path: join(artifacts, 'character-window.png') });
  const hpCurrent = player.locator('.pool-field').filter({ hasText: '체력' }).locator('input').first();
  await hpCurrent.fill('7');
  await player.getByRole('button', { name: '시트 변경 저장', exact: true }).click();
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).characters[0].data.hp.current).toBe(7);
  const updatedDownload = player.waitForEvent('download');
  await player.getByTitle('시트 파일 저장', { exact: true }).click();
  const updatedSheetFile = join(artifacts, 'updated-character.coc.json');
  await (await updatedDownload).saveAs(updatedSheetFile);
  assert.equal(parseCharacterFile(await readFile(updatedSheetFile, 'utf8')).character.hp.current, 7);
  await player.locator('.roster-import input[type=file]').setInputFiles(sheetFile);
  await player.getByRole('button', { name: '선택한 시트 업데이트', exact: true }).click();
  await expect(player.getByRole('dialog', { name: '시트 가져오기 검토' })).toHaveCount(0);
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).characters[0].data.hp.current).toBe(character.character.hp.current);
  await player.locator('.roster-import input[type=file]').setInputFiles(updatedSheetFile);
  await player.getByRole('button', { name: '선택한 시트 업데이트', exact: true }).click();
  await expect(player.getByRole('dialog', { name: '시트 가져오기 검토' })).toHaveCount(0);
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).characters[0].data.hp.current).toBe(7);
  await expect(player.locator('.character-card')).toHaveCount(1);
  await expect(player.locator('.character-roster .approval-tag.approved')).toHaveCount(1);
  await builder.locator('input[type=file][accept*="application/json"]').setInputFiles(updatedSheetFile);
  await builder.getByRole('button', { name: '이 시트로 바꾸기' }).click();
  await expect(builder.locator('.pool-field').filter({ hasText: '체력' }).locator('input').first()).toHaveValue('7');
  await expect.poll(() => builder.evaluate(() => JSON.parse(localStorage.getItem('coc-character-builder-draft-v1') || '{}').hp?.current)).toBe(7);
  const approved = await api<RoomSnapshot>(`/api/rooms/${roomId}/state`);
  const characterId = approved.characters[0].id;
  const ownerId = approved.characters[0].ownerId!;
  await gm.getByRole('button', { name: '시트 닫기', exact: true }).click();
  await player.getByRole('button', { name: '시트 닫기', exact: true }).click();
  await gm.locator('.token-assign select').nth(0).selectOption(characterId);
  await expect(gm.getByLabel('토큰 소유자')).toBeDisabled();
  await expect(gm.getByLabel('토큰 소유자')).toHaveValue(ownerId);
  await gm.getByRole('button', { name: '토큰 만들기', exact: true }).click();
  await expect(player.locator('.map-token')).toHaveCount(1);
  await gm.getByTestId('map-grid-toggle').uncheck();
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].grid.enabled).toBe(false);
  const before = (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].tokens[0];
  await player.locator('.map-token').scrollIntoViewIfNeeded();
  await expect(player.locator('.map-token > circle:not(.map-resize-handle)')).toBeInViewport();
  await expect.poll(() => player.evaluate(() => document.documentElement.scrollHeight <= innerHeight + 1)).toBe(true);
  const box = await player.locator('.map-token > circle:not(.map-resize-handle)').boundingBox();
  assert.ok(box);
  await player.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await player.mouse.down();
  await player.mouse.move(box.x + box.width / 2 + 70, box.y + box.height / 2 + 45, { steps: 6 });
  await expect.poll(async () => player.locator('.map-token').getAttribute('transform')).not.toBe(`translate(${before.x},${before.y})`);
  assert.equal((await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].tokens[0].x, before.x, 'token movement is local until mouse release');
  await player.mouse.up();
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].tokens[0].x).not.toBe(before.x);
  const moved = (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].tokens[0];
  assert.ok(Math.abs(moved.x % 50) > .01, 'hidden grid does not snap a moved token');
  const drag = async (page: import('@playwright/test').Page, locator: import('@playwright/test').Locator, dx: number, dy: number) => {
    const at = await locator.boundingBox(); assert.ok(at);
    if (await locator.getAttribute('data-testid') === 'map-object-resize') assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.getAttribute('data-testid'), { x: at.x + at.width / 2, y: at.y + at.height / 2 }), 'map-object-resize', 'resize handle stays above overlapping tokens');
    await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2); await page.mouse.down();
    await page.mouse.move(at.x + at.width / 2 + dx, at.y + at.height / 2 + dy, { steps: 6 }); await page.mouse.up();
  };
  const boardBeforeNotice = await player.locator('.board-host').boundingBox();
  await player.route('**/scenes/*/tokens/*', async route => {
    assert.ok(!('size' in route.request().postDataJSON()), 'player movement sends position only');
    await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: '이 토큰을 이동할 수 없습니다.' }) });
  }, { times: 1 });
  await drag(player, player.locator('.map-token > circle:not(.map-resize-handle)'), 42, 23);
  await expect(player.locator('.workspace-toast')).toContainText('이 토큰을 이동할 수 없습니다');
  await expect(player.locator('.map-token')).toHaveAttribute('transform', `translate(${moved.x},${moved.y})`);
  let releaseSync!: () => void, snapshotCaptured!: () => void;
  const syncRelease = new Promise<void>(resolve => { releaseSync = resolve; });
  const syncCaptured = new Promise<void>(resolve => { snapshotCaptured = resolve; });
  await player.route('**/api/rooms/*/state', async route => {
    const response = await route.fetch();
    const body = await response.body(); snapshotCaptured();
    await syncRelease; await route.fulfill({ response, body });
  }, { times: 1 });
  await player.getByTitle('동기화', { exact: true }).click();
  await syncCaptured;
  const privateToken = await api<any>(`/api/rooms/${roomId}/scenes/${approved.activeSceneId}/tokens`, stored.token, { name: 'GM 소품', x: 120, y: 120, requestId: randomUUID() });
  await expect(player.locator('.map-token.read-only')).toHaveCount(1);
  releaseSync();
  await expect(player.locator('.workspace-toast')).toContainText('최신 상태를 불러왔습니다.');
  await expect(player.getByTestId(`map-token-${moved.id}`)).toHaveAttribute('transform', `translate(${moved.x},${moved.y})`);
  await expect(player.locator('.map-token.read-only')).toHaveCount(1);
  assert.deepEqual(await player.locator('.board-host').boundingBox(), boardBeforeNotice, 'notifications and sync do not move the workspace');
  await drag(player, player.getByTestId(`map-token-${privateToken.id}`).locator(':scope > circle').first(), 30, 30);
  await expect(player.getByTestId(`map-token-${privateToken.id}`)).toHaveAttribute('transform', 'translate(120,120)');
  const latestForDelete = (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0];
  await api(`/api/rooms/${roomId}/scenes/${latestForDelete.id}`, stored.token, { version: latestForDelete.version, scene: { ...latestForDelete, tokens: latestForDelete.tokens.filter(token => token.id !== privateToken.id) }, requestId: randomUUID() }, 'PATCH');
  await expect(player.getByTestId(`map-token-${privateToken.id}`)).toHaveCount(0);

  await gm.getByTestId('map-tool-line').click();
  const canvasBox = await gm.getByTestId('map-canvas').boundingBox(); assert.ok(canvasBox);
  await gm.mouse.move(canvasBox.x + 95, canvasBox.y + 85); await gm.mouse.down();
  await gm.mouse.move(canvasBox.x + 275, canvasBox.y + 205, { steps: 5 }); await gm.mouse.up();
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].objects.filter(object => object.type === 'line').length).toBe(1);
  await gm.getByTestId('map-tool-pen').click();
  const penBox = await gm.getByTestId('map-canvas').boundingBox(); assert.ok(penBox);
  await gm.mouse.move(penBox.x + 65, penBox.y + 270); await gm.mouse.down();
  await gm.mouse.move(penBox.x + 150, penBox.y + 310, { steps: 4 });
  await gm.mouse.move(penBox.x + 210, penBox.y + 270, { steps: 4 }); await gm.mouse.up();
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].objects.filter(object => object.type === 'path').length).toBe(1);
  await expect(gm.getByTestId('map-tool-pen')).toHaveClass('selected');
  await expect(gm.getByTestId('map-tool-pen')).toBeEnabled();
  await gm.mouse.move(penBox.x + 300, penBox.y + 270); await gm.mouse.down();
  await gm.mouse.move(penBox.x + 380, penBox.y + 310, { steps: 4 }); await gm.mouse.up();
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].objects.filter(object => object.type === 'path').length).toBe(2);
  const mapPoint = (x: number, y: number) => gm.getByTestId('map-canvas').evaluate((svg, point) => {
    const at = (svg as SVGSVGElement).createSVGPoint(); at.x = point.x; at.y = point.y;
    const screen = at.matrixTransform((svg as SVGSVGElement).getScreenCTM()!); return { x: screen.x, y: screen.y };
  }, { x, y });
  await gm.getByTestId('map-tool-rect').click();
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].objects.filter(object => object.type === 'rect').length).toBe(0);
  const rectStart = await mapPoint(360, 80), rectEnd = await mapPoint(520, 180);
  await gm.mouse.move(rectStart.x, rectStart.y); await gm.mouse.down();
  await gm.mouse.move(rectEnd.x, rectEnd.y, { steps: 6 }); await gm.mouse.up();
  await expect(gm.getByTestId('map-object-resize')).toHaveCount(1);
  const rectBefore = (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].objects.find(object => object.type === 'rect')!;
  assert.ok(Math.abs(rectBefore.x - 360) < 1 && Math.abs(rectBefore.y - 80) < 1, 'rectangle is created at the dragged position');
  await expect(gm.getByTestId('map-tool-rect')).toBeEnabled();
  await gm.getByTestId('map-tool-select').click();
  const scenePatches: string[] = [];
  gm.on('request', request => { if (request.method() === 'PATCH' && new URL(request.url()).pathname === `/api/rooms/${roomId}/scenes/${approved.activeSceneId}`) scenePatches.push(request.postData() || ''); });
  const rectCenter = await mapPoint(rectBefore.x + rectBefore.width / 2, rectBefore.y + rectBefore.height / 2);
  await gm.mouse.move(rectCenter.x, rectCenter.y); await gm.mouse.down();
  await gm.mouse.move(rectCenter.x + 36, rectCenter.y + 21, { steps: 10 });
  await expect.poll(() => gm.getByTestId(`map-object-${rectBefore.id}`).locator('rect').first().getAttribute('x')).not.toBe(String(rectBefore.x));
  assert.equal((await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].objects.find(o => o.id === rectBefore.id)!.x, rectBefore.x);
  assert.equal(scenePatches.length, 0, 'object preview does not send network mutations');
  await gm.mouse.up();
  await expect.poll(() => scenePatches.length).toBe(1);
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].objects.find(o => o.id === rectBefore.id)!.x).toBeGreaterThan(rectBefore.x);
  await expect(gm.getByTestId('map-tool-rect')).toBeEnabled();
  await drag(gm, gm.getByTestId('map-object-resize'), 45, 35);
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].objects.find(object => object.id === rectBefore.id)!.width).toBeGreaterThan(rectBefore.width);
  await gm.getByTestId('map-object-rotation').fill('45');
  await gm.getByTestId('map-object-rotation').blur();
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].objects.find(o => o.id === rectBefore.id)!.rotation).toBe(45);
  await expect(gm.getByTestId('map-object-rotate')).toBeInViewport();
  await expect(gm.getByTestId('map-object-rotation')).toBeEnabled();
  await drag(gm, gm.getByTestId('map-object-rotate'), -45, 30);
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].objects.find(o => o.id === rectBefore.id)!.rotation).not.toBe(45);
  await gm.getByTestId('map-object-opacity').fill('0.72');
  await gm.getByTestId('map-object-opacity').blur();
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].objects.find(o => o.id === rectBefore.id)!.opacity).toBe(.72);
  await expect(player.getByTestId(`map-object-${rectBefore.id}`)).toHaveCSS('opacity', '0.72');
  const firstPath = (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].objects.find(o => o.type === 'path')!;
  const pathPick = await mapPoint(firstPath.x + firstPath.width / 2, firstPath.y + firstPath.height / 2);
  await gm.mouse.click(pathPick.x, pathPick.y);
  await expect(gm.getByTestId(`map-object-${firstPath.id}`)).toHaveClass(/selected/);
  await gm.getByTestId('map-tool-text').click();
  const textAt = await mapPoint(700, 160);
  await gm.mouse.click(textAt.x, textAt.y);
  await gm.getByTestId('map-text-input').fill('선택한 위치의 메모');
  await gm.getByTestId('map-text-input').press('Enter');
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].objects.find(o => o.type === 'text')?.text).toBe('선택한 위치의 메모');
  const textObject = (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].objects.find(o => o.type === 'text')!;
  const textScene = (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0];
  assert.ok(Math.abs(textObject.x - Math.min(700, textScene.width - textObject.width)) < 1 && Math.abs(textObject.y - 160) < 1, 'auto-sized text shifts inward at the map edge');
  await gm.getByTestId('map-tool-select').click();
  const tokenCircle = await gm.getByTestId(`map-token-${moved.id}`).locator(':scope > circle:not(.map-resize-handle)').boundingBox(); assert.ok(tokenCircle);
  await gm.mouse.click(tokenCircle.x + tokenCircle.width / 2, tokenCircle.y + tokenCircle.height / 2);
  await expect(gm.getByTestId('map-token-resize')).toHaveCount(1);
  await expect(gm.getByTestId('map-tool-rect')).toBeEnabled();
  assert.equal(moved.size, 112, 'default tokens are large enough to operate');
  const tokenFontBefore = Number(await gm.getByTestId(`map-token-${moved.id}`).locator('.map-token-name').getAttribute('font-size'));
  await drag(gm, gm.getByTestId('map-token-resize'), 20, 0);
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).scenes[0].tokens[0].size).toBeGreaterThan(moved.size);
  await expect.poll(async () => Number(await gm.getByTestId(`map-token-${moved.id}`).locator('.map-token-name').getAttribute('font-size'))).toBeGreaterThan(tokenFontBefore);
  await gm.getByTestId('map-zoom-reset').click();
  const viewportBox = await gm.getByTestId('map-viewport').boundingBox(); assert.ok(viewportBox);
  await gm.mouse.move(viewportBox.x + viewportBox.width / 2, viewportBox.y + viewportBox.height / 2);
  await gm.keyboard.down('Control'); await gm.mouse.wheel(0, -120); await gm.keyboard.up('Control');
  await expect(gm.getByTestId('map-zoom-value')).toHaveText('112%');
  await gm.getByTestId('map-zoom-reset').click();
  for (let i = 0; i < 10; i++) await gm.getByTestId('map-zoom-in').click();
  await expect(gm.getByTestId('map-zoom-value')).toHaveText('311%');
  await gm.getByTestId('map-tool-hand').click();
  await gm.getByTestId('map-viewport').evaluate(element => { element.scrollLeft = 180; element.scrollTop = 150; });
  const panStart = { x: viewportBox.x + viewportBox.width / 2, y: viewportBox.y + 200 };
  await gm.mouse.move(panStart.x, panStart.y); await gm.mouse.down();
  await gm.mouse.move(panStart.x + 70, panStart.y + 65, { steps: 7 }); await gm.mouse.up();
  await expect.poll(() => gm.getByTestId('map-viewport').evaluate(element => element.scrollTop)).toBeLessThan(150);
  await gm.getByTestId('map-viewport').evaluate(element => { element.scrollTop = 0; element.scrollLeft = 0; });
  const mapTop = await gm.getByTestId('map-canvas').boundingBox(); const viewTop = await gm.getByTestId('map-viewport').boundingBox(); assert.ok(mapTop && viewTop && mapTop.y >= viewTop.y, 'zoom retains access to the top of the map');
  assert.equal(await gm.getByTestId('map-canvas').evaluate(svg => !svg.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))), true);
  await gm.getByTestId('map-zoom-reset').click();
  await gm.getByTestId('map-tool-select').click();
  await expect(gm.locator('.map-board-tools .map-scene-settings')).toHaveCount(1);
  await expect(gm.locator('.prep-rail .scene-config')).toHaveCount(0);

  const newScene = await api<import('@coc/shared').Scene>(`/api/rooms/${roomId}/scenes`, stored.token, { name: '다음 장면', requestId: randomUUID() });
  await expect(gm.locator('.scene-item')).toHaveCount(2);
  await gm.locator('.scene-item').filter({ hasText: '다음 장면' }).click();
  await gm.getByRole('button', { name: '참가자에게 공개', exact: true }).click();
  await expect(player.locator('.map-token')).toHaveCount(0);
  await gm.locator('.scene-item').filter({ hasText: '새 장면' }).click();
  await gm.getByRole('button', { name: '참가자에게 공개', exact: true }).click();
  await expect(player.locator('.map-token')).toHaveCount(1);
  const mapsDownload = gm.waitForEvent('download');
  await gm.locator('.map-file-menu summary').click();
  await gm.getByRole('button', { name: '전체 맵 다운로드', exact: true }).click();
  const allMapsFile = join(artifacts, 'all-maps.zip'); await (await mapsDownload).saveAs(allMapsFile);
  const allMaps = unzipSync(new Uint8Array(await readFile(allMapsFile)));
  assert.equal(Object.keys(allMaps).filter(name => name.endsWith('.cocmap.zip')).length, 2);
  const exportedScenes = Object.entries(allMaps).filter(([name]) => name.endsWith('.cocmap.zip')).map(([, bytes]) => decodeMapBundle(bytes));
  assert.ok(exportedScenes.some(bundle => Object.keys(bundle.assets).length === 1 && bundle.manifest.scene.objects.some(object => object.type === 'path')));
  assert.ok(exportedScenes.some(bundle => bundle.manifest.scene.name === newScene.name));
  await gm.locator('.map-file-menu summary').click();
  const prepSize = await gm.locator('.prep-rail').boundingBox(); assert.ok(prepSize);
  await gm.getByTitle('장면 패널 접기', { exact: true }).click();
  await expect(gm.locator('.prep-rail')).toBeHidden();
  await gm.getByTitle('장면 패널 펼치기', { exact: true }).click();
  await expect(gm.locator('.prep-rail')).toBeVisible();
  const recordSize = await gm.locator('.record-rail').boundingBox(); assert.ok(recordSize);
  await drag(gm, gm.getByRole('separator', { name: '기록 패널 너비' }), -70, 0);
  await expect.poll(async () => (await gm.locator('.record-rail').boundingBox())!.width).toBeGreaterThan(recordSize.width);
  await gm.getByTitle('기록·인물 패널 접기', { exact: true }).click();
  await expect(gm.locator('.record-rail')).toBeHidden();
  await gm.getByTitle('기록·인물 패널 펼치기', { exact: true }).click();
  await player.locator('.rail-tabs').getByRole('button', { name: '기록', exact: true }).click();
  await player.locator('.message-compose textarea').fill('브라우저에서 보낸 메시지');
  await player.getByRole('button', { name: '메시지 전송', exact: true }).click();
  await gm.locator('.rail-tabs').getByRole('button', { name: '기록', exact: true }).click();
  await expect(gm.locator('.log-entry').filter({ hasText: '브라우저에서 보낸 메시지' })).toHaveCount(1);
  await player.getByLabel('판정 캐릭터').selectOption(characterId);
  await player.getByRole('button', { name: '관찰력 판정', exact: true }).click();
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).messages.filter(message => message.kind === 'roll').length).toBeGreaterThan(0);
  await player.getByLabel('판정 능력치', { exact: true }).selectOption('str');
  await expect(player.getByRole('button', { name: '근력 STR 판정', exact: true })).toBeVisible();
  await player.getByRole('button', { name: '근력 STR 판정', exact: true }).click();
  await player.getByLabel('채팅과 주사위 입력').fill('/r 2d6+3');
  await player.getByRole('button', { name: '메시지 전송', exact: true }).click();
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).messages.filter(message => message.roll && 'expression' in message.roll && message.roll.expression === '2d6+3').length).toBe(1);
  // Persist the action, then simulate a truncated acknowledgement. Retrying
  // must return the same stored roll rather than generate a second result.
  const retryIds: string[] = [];
  const interruptedRollPath = '**/api/rooms/*/rolls';
  await player.route(interruptedRollPath, async route => {
    retryIds.push(route.request().postDataJSON().requestId);
    const response = await route.fetch();
    assert.equal(response.status(), 201);
    await route.fulfill({ response, body: '{' });
  }, { times: 1 });
  await player.getByLabel('채팅과 주사위 입력').fill('3d6+2');
  await player.getByRole('button', { name: '메시지 전송', exact: true }).click();
  await expect(player.getByText(/확정 여부를 확인할 수 없습니다/)).toBeVisible();
  await player.route(interruptedRollPath, async route => {
    retryIds.push(route.request().postDataJSON().requestId);
    await route.continue();
  }, { times: 1 });
  await player.getByRole('button', { name: '메시지 전송', exact: true }).click();
  await expect.poll(() => retryIds.length).toBe(2);
  assert.equal(retryIds[0], retryIds[1]);
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).messages.filter(message => message.roll && 'expression' in message.roll && message.roll.expression === '3d6+2').length).toBe(1);

  // Play an actual uploaded WAV in both authenticated browsers.
  const wav = Buffer.alloc(44 + 8000 * 2 * 30);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVE', 8); wav.write('fmt ', 12); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 0; i < 8000 * 30; i++) wav.writeInt16LE(Math.round(Math.sin(i * Math.PI * 2 * 220 / 8000) * 500), 44 + i * 2);
  const wavFile = join(artifacts, '안개 속 음악.wav'); await writeFile(wavFile, wav);
  await gm.locator('.bgm-settings > summary').click();
  await gm.getByTestId('bgm-upload').setInputFiles(wavFile);
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).bgm?.source?.type).toBe('upload');
  await player.getByRole('button', { name: 'BGM 소리 켜기', exact: true }).click();
  for (const page of [gm, player]) {
    await expect.poll(() => page.getByTestId('bgm-audio').evaluate(audio => (audio as HTMLAudioElement).duration)).toBe(30);
    await expect.poll(() => page.getByTestId('bgm-audio').evaluate(audio => !(audio as HTMLAudioElement).paused && (audio as HTMLAudioElement).currentTime > .1)).toBe(true);
  }
  await expect(player.locator('.bgm-settings')).toHaveCount(0);
  await gm.getByLabel('전체 BGM 음량', { exact: true }).fill('0.4');
  await gm.getByLabel('전체 BGM 음량', { exact: true }).blur();
  await expect.poll(() => player.getByTestId('bgm-audio').evaluate(audio => (audio as HTMLAudioElement).volume)).toBe(.4);
  await gm.getByRole('button', { name: 'BGM 일시정지', exact: true }).click();
  for (const page of [gm, player]) await expect.poll(() => page.getByTestId('bgm-audio').evaluate(audio => (audio as HTMLAudioElement).paused)).toBe(true);
  await gm.getByLabel('BGM 재생 위치', { exact: true }).fill('8'); await gm.getByLabel('BGM 재생 위치', { exact: true }).blur();
  await expect.poll(() => player.getByTestId('bgm-audio').evaluate(audio => (audio as HTMLAudioElement).currentTime)).toBe(8);
  await gm.getByRole('button', { name: 'BGM 재생', exact: true }).click();
  await expect.poll(() => player.getByTestId('bgm-audio').evaluate(audio => !(audio as HTMLAudioElement).paused)).toBe(true);

  // Deterministic YouTube API adapter: verify iframe placement and synchronized
  // commands without depending on an external video's network/embed availability.
  const installYoutubeStub = () => {
      const target = window as any;
      target.__ytCalls = [];
      target.YT = { Player: class {
        frame: HTMLIFrameElement; options: any; playing = false; position = 0; startedAt = 0;
        constructor(host: HTMLElement, options: any) {
          this.options = options;
          this.frame = document.createElement('iframe'); this.frame.width = '200'; this.frame.height = '200';
          this.frame.src = `https://www.youtube.com/embed/${options.videoId}?enablejsapi=1`; host.replaceWith(this.frame);
          target.__ytPlayer = this; setTimeout(() => options.events.onReady({ target: this }), 5);
        }
        playVideo() { if (!this.playing) { this.playing = true; this.startedAt = Date.now(); } target.__ytCalls.push('play'); this.options.events.onStateChange({ data: 1, target: this }); }
        pauseVideo() { this.position = this.getCurrentTime(); this.playing = false; target.__ytCalls.push('pause'); }
        seekTo(value: number) { this.position = value; this.startedAt = Date.now(); target.__ytCalls.push('seek'); }
        setVolume(value: number) { target.__ytVolume = value; }
        getDuration() { return 300; }
        getPlayerState() { return this.playing ? 1 : 2; }
        getCurrentTime() { return this.position + (this.playing ? (Date.now() - this.startedAt) / 1000 : 0); }
        getIframe() { return this.frame; }
        destroy() { this.playing = false; this.frame.remove(); }
      } };
  };
  for (const page of [gm, player]) {
    await page.route('https://www.youtube.com/embed/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>BGM test frame</title>' }));
    await page.addInitScript(installYoutubeStub);
    await page.evaluate(installYoutubeStub);
  }
  await gm.getByLabel('유튜브 BGM 링크', { exact: true }).fill('https://youtu.be/M7lc1UVf-VE');
  await gm.getByRole('button', { name: '링크 적용', exact: true }).click();
  for (const page of [gm, player]) {
    await expect(page.getByTestId('bgm-youtube-hidden').locator('iframe')).toHaveAttribute('src', /embed\/M7lc1UVf-VE/);
    await expect.poll(() => page.evaluate(() => (window as any).__ytPlayer.playing)).toBe(true);
    const hidden = await page.getByTestId('bgm-youtube-hidden').boundingBox(); assert.ok(hidden && hidden.x + hidden.width < 0);
    await expect.poll(() => page.getByTestId('bgm-audio').evaluate(audio => (audio as HTMLAudioElement).paused)).toBe(true);
  }
  await gm.getByRole('button', { name: 'BGM 일시정지', exact: true }).click();
  await expect.poll(() => player.evaluate(() => (window as any).__ytPlayer.playing)).toBe(false);
  await gm.getByRole('button', { name: 'BGM 재생', exact: true }).click();
  await expect.poll(() => player.evaluate(() => (window as any).__ytPlayer.playing)).toBe(true);
  await player.getByRole('button', { name: '내 BGM 소리 끄기', exact: true }).click();
  await expect(player.getByTestId('bgm-youtube-hidden').locator('iframe')).toHaveCount(0);
  assert.equal((await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).bgm?.playing, true, 'local mute preserves the room playback state');
  await player.getByRole('button', { name: 'BGM 소리 켜기', exact: true }).click();
  await expect.poll(() => player.evaluate(() => (window as any).__ytPlayer.playing)).toBe(true);
  await gm.getByRole('button', { name: 'BGM 정지', exact: true }).click();
  await expect.poll(() => player.evaluate(() => (window as any).__ytPlayer.playing)).toBe(false);
  await gm.locator('.bgm-settings > summary').click();
  await gm.getByTestId('map-draw-layer').selectOption('gm');
  await gm.getByTestId('map-object-upload').setInputFiles(backgroundFile);
  const privateImage = gm.locator('.map-object[data-map-layer="gm"]');
  await expect(privateImage.getByTestId('map-gm-marker')).toHaveCount(1);
  const privateImageId = (await privateImage.getAttribute('data-testid'))!;
  await expect(player.getByTestId(privateImageId)).toHaveCount(0);
  await gm.getByLabel('새 토큰 레이어').selectOption('gm');
  await gm.getByRole('button', { name: '토큰 만들기', exact: true }).click();
  const gmOnlyToken = gm.locator('.map-token[data-map-layer="gm"]');
  await expect(gmOnlyToken.getByTestId('map-gm-marker')).toHaveCount(1);
  const gmOnlyTokenId = (await gmOnlyToken.getAttribute('data-testid'))!;
  await expect(player.getByTestId(gmOnlyTokenId)).toHaveCount(0);
  const gmLayerToggle = gm.getByTestId('map-show-gm-layer');
  await gmLayerToggle.uncheck();
  await expect(gmOnlyToken).toHaveCount(0);
  await expect(privateImage).toHaveCount(0);
  await gmLayerToggle.press('Space');
  await expect(gmOnlyToken).toHaveCount(1);
  await privateImage.focus();
  await expect(gm.getByTestId('map-layer-select')).toHaveValue('gm');
  await gm.screenshot({ path: join(artifacts, 'tabletop-desktop.png'), fullPage: false });
  await gm.getByTestId('map-layer-select').selectOption('public');
  await expect(player.getByTestId(privateImageId)).toHaveAttribute('data-map-layer', 'public');
  await expect(gm.getByTestId('map-draw-layer')).toHaveValue('gm');
  for (const width of [320, 375, 414, 768]) {
    for (const page of [gm, player, builder]) {
      await page.setViewportSize({ width, height: 844 });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    }
  }
  await player.setViewportSize({ width: 390, height: 844 });
  await player.getByRole('tab', { name: '기록', exact: true }).click();
  await expect(player.locator('.message-compose textarea')).toBeInViewport();
  await expect.poll(() => player.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await player.screenshot({ path: join(artifacts, 'tabletop-mobile.png'), fullPage: false });
  await builder.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => builder.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await builder.screenshot({ path: join(artifacts, 'builder-mobile.png'), fullPage: false });
  await player.setViewportSize({ width: 1440, height: 1000 });
  await player.locator('.rail-tabs').getByRole('button', { name: '인물 시트', exact: true }).click();
  await player.locator('.character-card').click();
  const deleteButton = player.getByRole('button', { name: '인물 삭제', exact: true });
  await deleteButton.click();
  const deleteDialog = player.getByRole('dialog', { name: '인물 삭제 확인' });
  await expect(deleteDialog.getByRole('button', { name: '취소', exact: true })).toBeFocused();
  await player.keyboard.press('Tab');
  await expect(deleteDialog.getByRole('button', { name: '삭제하기', exact: true })).toBeFocused();
  await player.keyboard.press('Escape');
  await expect(deleteDialog).toHaveCount(0);
  await expect(deleteButton).toBeFocused();
  assert.equal((await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).characters.length, 1);
  await player.getByRole('button', { name: '인물 삭제', exact: true }).click();
  await player.getByRole('dialog', { name: '인물 삭제 확인' }).getByRole('button', { name: '삭제하기', exact: true }).click();
  await expect(player.locator('.character-card')).toHaveCount(0);
  await expect(player.locator('.character-window')).toHaveCount(0);
  const afterCharacterDelete = await api<RoomSnapshot>(`/api/rooms/${roomId}/state`);
  assert.equal(afterCharacterDelete.characters.length, 0);
  assert.ok(afterCharacterDelete.scenes.every(scene => !scene.tokens.some(token => token.characterId === characterId)));
  assert.ok(afterCharacterDelete.messages.length >= 5, 'deletion preserves historical messages and rolls');

  // Review a portable map, explicitly replace the live scene, then round-trip its default zoom.
  await gm.setViewportSize({ width: 1600, height: 1000 });
  const target = afterCharacterDelete.scenes.find(scene => scene.id === afterCharacterDelete.activeSceneId)!;
  const replacement = encodeMapBundle({
    manifest: {
      format: 'coc-map', schemaVersion: 1,
      scene: { ...target, name: '교체할 관측소', defaultZoom: .75, backgroundAssetId: 'preview-image', tokens: [], objects: [
        { id: 'floor', type: 'rect', x: 100, y: 100, width: 160, height: 100, color: '#597958', rotation: 0, text: '', layer: 'public' },
        { id: 'secret', type: 'text', x: 150, y: 150, width: 160, height: 40, color: '#d8ab61', rotation: 0, text: '비밀 표식', layer: 'gm' }
      ] },
      assets: { 'preview-image': { path: 'assets/preview.png', mime: 'image/png' } }
    },
    assets: { 'preview-image': await readFile(backgroundFile) }
  });
  await gm.locator('.map-file-menu summary').click();
  await gm.getByLabel('맵 파일 불러오기').setInputFiles({ name: 'replacement.cocmap.zip', mimeType: 'application/zip', buffer: Buffer.from(replacement) });
  const importDialog = gm.getByRole('dialog', { name: '맵 가져오기 검토' });
  const preview = importDialog.getByTestId('map-import-preview');
  await expect(preview.locator('image')).toHaveCount(1);
  await expect(preview.getByText('비밀 표식')).toHaveCount(1);
  await importDialog.getByRole('checkbox', { name: /미리보기에 GM 전용 표시/ }).uncheck();
  await expect(preview.getByText('비밀 표식')).toHaveCount(0);
  await importDialog.getByLabel('가져올 위치').selectOption(target.id);
  const replaceButton = importDialog.getByRole('button', { name: '기존 장면 교체', exact: true });
  await expect(replaceButton).toBeDisabled();
  await importDialog.getByRole('checkbox', { name: /기존 맵/ }).check();
  await gm.screenshot({ path: join(artifacts, 'tabletop-map-import-preview.png') });
  await replaceButton.click();
  await expect(importDialog).toHaveCount(0);
  await expect(gm.getByTestId('map-zoom-value')).toHaveText('75%');
  await expect(player.getByTestId('map-canvas')).toHaveAttribute('aria-label', /교체할 관측소/);
  await expect(player.getByTestId('map-zoom-value')).toHaveText('75%');
  await expect(player.locator('.map-object[data-map-layer="gm"]')).toHaveCount(0);
  const portableResponse = await fetch(base + `/api/rooms/${roomId}/scenes/${target.id}/export`, { headers: { Authorization: `Bearer ${stored.token}` } });
  assert.equal(decodeMapBundle(new Uint8Array(await portableResponse.arrayBuffer())).manifest.scene.defaultZoom, .75);
  await gm.locator('.map-scene-settings summary').click();
  await gm.getByLabel('기본 배율 (%)').fill('90');
  await gm.getByRole('button', { name: '장면 설정 적용' }).click();
  await expect(player.getByTestId('map-zoom-value')).toHaveText('90%');

  // Opening the GM desk keeps both rooms available, and an explicit invite switches a saved player session.
  const roomListLink = gm.getByRole('link', { name: '방 목록', exact: true });
  await roomListLink.click();
  await expect(gm.locator('.saved-rooms button')).toHaveCount(1);
  await gm.getByLabel('새 방 이름').fill('새 조사실');
  await gm.getByRole('button', { name: '방 만들기', exact: true }).click();
  await expect(gm.locator('.room-ident strong')).toHaveText('새 조사실');
  const secondRoomId = new URL(gm.url()).searchParams.get('room')!;
  assert.notEqual(secondRoomId, roomId);
  await expect(gm.locator('.scene-item')).toHaveCount(0);
  await expect(player.getByTestId('map-canvas')).toHaveAttribute('aria-label', /교체할 관측소/);
  const nextInvite = await api<{ url: string }>(`/api/rooms/${secondRoomId}/invite`, stored.token, {});
  await roomListLink.click();
  await expect(gm.locator('.saved-rooms button')).toHaveCount(2);
  await gm.locator('.saved-rooms').getByRole('button', { name: /안개 속 서재/ }).click();
  await expect(gm.getByTestId('map-canvas')).toHaveAttribute('aria-label', /교체할 관측소/);

  let blockedWebSockets = 0;
  let polls = 0;
  await player.routeWebSocket(/\/socket\.io\//, socket => { blockedWebSockets++; socket.close(); });
  player.on('request', request => {
    if (request.url().includes('/socket.io/') && request.url().includes('transport=polling')) polls++;
  });
  await player.goto(nextInvite.url);
  await expect(player.getByRole('heading', { name: '조사에 참여하기' })).toBeVisible();
  await player.getByLabel('플레이어 이름', { exact: true }).fill('새 조사실 참가자');
  await player.getByRole('button', { name: '방에 참여', exact: true }).click();
  await expect(player.locator('.connection-state')).toContainText('실시간 연결');
  assert.equal(new URL(player.url()).searchParams.get('room'), secondRoomId);
  assert.equal(new URL(player.url()).searchParams.has('invite'), false);
  await api(`/api/rooms/${secondRoomId}/messages`, stored.token, { text: '폴링 연결 확인', requestId: randomUUID() });
  await expect(player.locator('.log-entry')).toHaveCount(1);
  await expect(player.locator('.log-entry')).toContainText('폴링 연결 확인');
  await expect.poll(() => blockedWebSockets).toBeGreaterThan(0);
  assert.ok(polls > 0);
  console.log('Browser PASS: visual map import and explicit replacement, default zoom, multiple room selection, and polling with WebSocket blocked.');
  // The standalone site remains usable with the entire GM process stopped.
  await gm.context().close();
  await player.context().close();
  await server.close();
  await builder.reload();
  await expect(builder.locator('.identity-fields').getByLabel('이름', { exact: true })).toHaveValue('브라우저 탐사자');
  assert.deepEqual(pageErrors, [], 'browser JS runtime errors');
  assert.equal(consoleErrors.filter(error => /status of 403/.test(error)).length, 1, 'one intentionally refused token move');
  const unexpectedConsoleErrors = consoleErrors.filter(error => !/favicon|ERR_CONNECTION_REFUSED|net::ERR_EMPTY_RESPONSE|WebSocket|Failed to load resource: net::ERR_CONNECTION_RESET|status of 403/.test(error));
  assert.deepEqual(unexpectedConsoleErrors, [], 'browser console errors');
  console.log('Browser PASS: bounded stable skill investment, join/GM entry, sheets and deletion, local drag/release-save/rollback, persistent drawing and placement, rotation/opacity/path picking, token text scaling, zoom/pan/top access, full-map ZIP, rails, selected ability/chat dice/retry, actual uploaded WAV playback/sync and mocked YouTube iframe commands, 320/375/414/768 layouts, standalone builder after GM shutdown.');
} catch (error) {
  console.error('Browser runtime errors:', pageErrors);
  console.error('Browser console errors:', consoleErrors.slice(-8));
  if (browser) {
    let index = 0;
    for (const context of browser.contexts()) for (const page of context.pages()) {
      await page.screenshot({ path: join(artifacts, `failure-${index++}.png`), fullPage: false }).catch(() => {});
    }
  }
  throw error;
} finally {
  await browser?.close();
  await server.close().catch(() => {});
  await new Promise<void>(done => staticServer.close(() => done()));
  await rm(dataDir, { recursive: true, force: true });
}
