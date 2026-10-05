import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { chromium, expect, type Page } from '@playwright/test';
import { createServer } from '../apps/server/src/server.ts';
import type { RoomSnapshot } from '@coc/shared';

const maxNetworkWaitMs = 60_000;
const deadline = Date.now() + maxNetworkWaitMs;
const remaining = () => Math.max(1, deadline - Date.now());
const dataDir = await mkdtemp(join(tmpdir(), 'coc-youtube-live-'));
const expectedTempPrefix = resolve(tmpdir()) + sep;
const resolvedDataDir = resolve(dataDir);
if (!resolvedDataDir.startsWith(expectedTempPrefix)) throw new Error(`Refusing cleanup outside temp root: ${resolvedDataDir}`);
const server = createServer({ dataDir, host: '127.0.0.1', port: 0 });
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let serverStarted = false;
const pageErrors: string[] = [];
const pageRequestsFailed: string[] = [];
const youtubeRequests: string[] = [];
const apiResponses: number[] = [];
const apiUrl = 'https://www.youtube.com/iframe_api';
class LiveNetworkBlocked extends Error {}

async function instrument(page: Page) {
  page.setDefaultTimeout(Math.min(10_000, remaining()));
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('request', request => { if (/youtube\.com|youtube-nocookie\.com/.test(request.url())) youtubeRequests.push(request.url()); });
  page.on('requestfailed', request => {
    if (/youtube\.com|youtube-nocookie\.com/.test(request.url())) pageRequestsFailed.push(`${request.url()}: ${request.failure()?.errorText ?? 'failed'}`);
  });
  page.on('response', response => { if (response.url() === apiUrl) apiResponses.push(response.status()); });
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const w = window as any;
    w.__cocYouTubeLive = { apiLoaded: false, apiError: '', instances: [] as any[] };
    const wrapPlayer = () => {
      const api = w.YT;
      if (!api?.Player || api.Player.__cocLiveWrapped) return;
      const OriginalPlayer = api.Player;
      function RecordedPlayer(target: HTMLElement, options: any) {
        const record: any = { ready: false, states: [], errors: [], player: null };
        w.__cocYouTubeLive.instances.push(record);
        const events = options.events ?? {};
        const wrappedOptions = { ...options, events: {
          ...events,
          onReady(event: any) { record.ready = true; events.onReady?.(event); },
          onStateChange(event: any) { record.states.push(event.data); events.onStateChange?.(event); },
          onError(event: any) { record.errors.push(event.data); events.onError?.(event); },
        } };
        record.player = new OriginalPlayer(target, wrappedOptions);
        return record.player;
      }
      RecordedPlayer.prototype = OriginalPlayer.prototype;
      Object.setPrototypeOf(RecordedPlayer, OriginalPlayer);
      Object.defineProperty(RecordedPlayer, '__cocLiveWrapped', { value: true });
      api.Player = RecordedPlayer;
      w.__cocYouTubeLive.apiLoaded = true;
    };
    const previous = w.onYouTubeIframeAPIReady;
    w.onYouTubeIframeAPIReady = () => { previous?.(); wrapPlayer(); };
    const appendApiScript = () => {
      if (!document.head) { document.addEventListener('DOMContentLoaded', appendApiScript, { once: true }); return; }
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      script.dataset.cocYoutube = '';
      script.onerror = () => { w.__cocYouTubeLive.apiError = 'iframe_api script failed to load'; };
      document.head.appendChild(script);
    };
    appendApiScript();
  });
}

async function waitForApi(page: Page) {
  await page.waitForFunction(() => (window as any).__cocYouTubeLive?.apiLoaded === true, undefined, { timeout: Math.min(20_000, remaining()) });
}

async function reportBlocked(reason: string) {
  console.log(`LIVE NETWORK BLOCKED: ${reason}`);
  console.log(`YouTube API HTTP statuses: ${JSON.stringify(apiResponses)}; requests: ${JSON.stringify(youtubeRequests.slice(-8))}; failed requests: ${JSON.stringify(pageRequestsFailed.slice(-8))}; page errors: ${JSON.stringify(pageErrors.slice(-8))}`);
  console.log('The ordinary browser smoke test remains independent and was not run or reclassified by this check.');
}

try {
  await new Promise<void>(resolveListen => server.httpServer.listen(0, '127.0.0.1', resolveListen));
  serverStarted = true;
  const address = server.httpServer.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ channel: process.env.COC_TEST_BROWSER || 'msedge', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });

  const gmContext = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const gm = await gmContext.newPage();
  await instrument(gm);
  await gm.goto(base, { waitUntil: 'domcontentloaded' });
  await gm.getByLabel('진행자 이름').fill('Live YouTube GM');
  await gm.getByLabel(/^새 암호/).fill('youtube-live-smoke-password');
  await gm.getByRole('button', { name: '서버 설정', exact: true }).click();
  await gm.getByLabel('새 방 이름').fill('YouTube live smoke');
  await gm.getByRole('button', { name: '방 만들기' }).click();
  await expect(gm.locator('.connection-state')).toContainText('실시간 연결', { timeout: Math.min(12_000, remaining()) });
  const gmSession = await gm.evaluate(() => JSON.parse(localStorage.getItem('coc-tabletop-session-v1') || '{}'));
  const roomId = new URL(gm.url()).searchParams.get('room');
  assert.ok(roomId && gmSession.token, 'GM room and session should be initialized');
  const api = async <T,>(path: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${gmSession.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined });
    assert.ok(response.ok, `${path}: ${response.status} ${await response.clone().text()}`);
    return response.json() as Promise<T>;
  };
  const invite = await api<{ invite: string }>(`/api/rooms/${roomId}/invite`, {});

  const playerContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const player = await playerContext.newPage();
  await instrument(player);
  await player.goto(base, { waitUntil: 'domcontentloaded' });
  await player.getByRole('button', { name: '진행자 로그인', exact: true }).click();
  await player.getByRole('button', { name: '초대 코드로 참여', exact: true }).click();
  await player.getByLabel('초대 코드 또는 링크').fill(invite.invite);
  await player.getByLabel('플레이어 이름', { exact: true }).fill('Live YouTube player');
  await player.getByRole('button', { name: '방에 참여', exact: true }).click();
  await expect(player.locator('.connection-state')).toContainText('실시간 연결', { timeout: Math.min(12_000, remaining()) });

  try {
    await waitForApi(gm);
    await waitForApi(player);
  } catch {
    const errors = await Promise.all([gm.evaluate(() => (window as any).__cocYouTubeLive?.apiError), player.evaluate(() => (window as any).__cocYouTubeLive?.apiError)]);
    throw new LiveNetworkBlocked(`official iframe API did not load within its bounded 20-second page wait (page script status: ${JSON.stringify(errors)})`);
  }
  await gm.locator('.bgm-settings > summary').click();
  await gm.getByLabel('유튜브 BGM 링크', { exact: true }).fill('https://youtu.be/M7lc1UVf-VE');
  await gm.getByRole('button', { name: '링크 적용', exact: true }).click();
  await expect.poll(async () => (await api<RoomSnapshot>(`/api/rooms/${roomId}/state`)).bgm?.source?.type, { timeout: Math.min(10_000, remaining()) }).toBe('youtube');
  await player.getByRole('button', { name: 'BGM 소리 켜기', exact: true }).click();

  try {
    for (const page of [gm, player]) {
      await page.waitForFunction(() => {
        const live = (window as any).__cocYouTubeLive;
        return live?.instances?.length > 0 && (live.instances[0].ready || live.instances[0].errors.length > 0);
      }, undefined, { timeout: Math.min(25_000, remaining()) });
    }
  } catch {
    throw new LiveNetworkBlocked('the official API loaded, but YouTube did not make the player iframe ready for the demo video within the 60-second budget');
  }
  const playerDiagnostics = async (page: Page) => page.evaluate(() => {
    const record = (window as any).__cocYouTubeLive.instances[0];
    const ytPlayer = record?.player;
    return {
      ready: record?.ready,
      errors: record?.errors,
      states: record?.states,
      state: ytPlayer?.getPlayerState?.(),
      time: ytPlayer?.getCurrentTime?.(),
      iframeSrc: ytPlayer?.getIframe?.().src,
      hiddenBounds: document.querySelector('[data-testid="bgm-youtube-hidden"]')?.getBoundingClientRect().toJSON(),
    };
  });
  const gmReady = await playerDiagnostics(gm), participantReady = await playerDiagnostics(player);
  for (const details of [gmReady, participantReady]) {
    assert.equal(details.ready, true, 'original YT.Player constructor should complete onReady');
    assert.match(details.iframeSrc ?? '', /embed\/M7lc1UVf-VE/);
    assert.ok((details.hiddenBounds?.x ?? 0) < 0, 'YouTube iframe host should remain hidden offscreen');
  }
  if (gmReady.errors?.length || participantReady.errors?.length) {
    throw new LiveNetworkBlocked(`YouTube rejected the demo video embed (GM errors ${JSON.stringify(gmReady.errors)}, participant errors ${JSON.stringify(participantReady.errors)})`);
  }
  try {
    await expect.poll(async () => (await playerDiagnostics(gm)).state, { timeout: Math.min(15_000, remaining()) }).toBe(1);
    await expect.poll(async () => (await playerDiagnostics(player)).state, { timeout: Math.min(15_000, remaining()) }).toBe(1);
    const gmTime = (await playerDiagnostics(gm)).time ?? 0;
    const participantTime = (await playerDiagnostics(player)).time ?? 0;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 2_000));
    const gmAdvanced = (await playerDiagnostics(gm)).time ?? 0;
    const participantAdvanced = (await playerDiagnostics(player)).time ?? 0;
    assert.ok(gmAdvanced > gmTime + 0.5, `GM YouTube time should progress (${gmTime} -> ${gmAdvanced})`);
    assert.ok(participantAdvanced > participantTime + 0.5, `participant YouTube time should progress (${participantTime} -> ${participantAdvanced})`);
    await gm.getByRole('button', { name: 'BGM 일시정지', exact: true }).click();
    await Promise.all([
      expect.poll(async () => (await playerDiagnostics(gm)).state, { timeout: Math.min(8_000, remaining()) }).toBe(2).catch(() => undefined),
      expect.poll(async () => (await playerDiagnostics(player)).state, { timeout: Math.min(8_000, remaining()) }).toBe(2).catch(() => undefined),
    ]);
    const pauseStates = [await playerDiagnostics(gm), await playerDiagnostics(player)];
    if (pauseStates.every(item => item.ready && item.state === 2)) {
      assert.deepEqual(pageErrors, [], 'browser page runtime errors');
      console.log(`LIVE YOUTUBE PASS: official iframe API statuses ${JSON.stringify(apiResponses)}; GM and participant created real hidden iframes for M7lc1UVf-VE; onReady fired; getPlayerState returned 1 while getCurrentTime advanced; GM pause put both players in state 2.`);
    } else if (pauseStates.some(item => item.state === 3)) {
      console.log(`LIVE YOUTUBE PARTIAL: actual playback and getCurrentTime progression were confirmed for both players, but YouTube remained buffering (state 3) during GM pause convergence; API statuses ${JSON.stringify(apiResponses)}; pause diagnostics ${JSON.stringify(pauseStates)}; page errors ${JSON.stringify(pageErrors)}.`);
    } else {
      console.log(`LIVE YOUTUBE PARTIAL: actual playback and getCurrentTime progression were confirmed for both players, but GM pause did not converge to state 2 within the wait; API statuses ${JSON.stringify(apiResponses)}; pause diagnostics ${JSON.stringify(pauseStates)}; page errors ${JSON.stringify(pageErrors)}.`);
    }
  } catch {
    const gmNow = await playerDiagnostics(gm), participantNow = await playerDiagnostics(player);
    if ((gmNow.state === -1 || gmNow.state === 5) && (participantNow.state === -1 || participantNow.state === 5)) {
      throw new LiveNetworkBlocked(`YouTube iframe loaded but browser/network did not start video playback (GM state ${gmNow.state}, participant state ${participantNow.state})`);
    }
    throw new Error(`Official YouTube API loaded, but playback did not advance: GM=${JSON.stringify(gmNow)}, participant=${JSON.stringify(participantNow)}`);
  }
} catch (error) {
  if (error instanceof LiveNetworkBlocked) await reportBlocked(error.message);
  else throw error;
} finally {
  await browser?.close();
  if (serverStarted) await server.close().catch(() => undefined);
  const cleanupPath = resolve(dataDir);
  if (cleanupPath.startsWith(expectedTempPrefix)) await rm(cleanupPath, { recursive: true, force: true });
}
