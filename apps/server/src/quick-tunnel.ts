import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import type { TunnelStatus } from '@coc/shared';

const RELEASE_API = 'https://api.github.com/repos/cloudflare/cloudflared/releases/latest';
const MAX_DOWNLOAD = 100 * 1024 * 1024;

export function quickTunnelUrl(line: string): string | undefined {
  const match = /(?:^|[\s|"'])(https:\/\/(?!api\.|www\.)(?:[a-z0-9-]{1,63})\.trycloudflare\.com)(?=$|[\s|"'])/i.exec(line);
  return match?.[1].toLowerCase();
}

async function getCloudflared(cache: string, signal: AbortSignal): Promise<string> {
  const executable = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const explicit = process.env.COC_CLOUDFLARED?.trim();
  if (explicit) {
    if (!existsSync(resolve(explicit))) throw new Error('COC_CLOUDFLARED에 지정한 실행 파일을 찾을 수 없습니다.');
    return resolve(explicit);
  }
  const bundled = resolve(import.meta.dirname, '../../../runtime', executable);
  const installed = [bundled, ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map(folder => join(folder, executable))].find(path => existsSync(path));
  if (installed) return installed;

  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'ia32' ? '386' : undefined;
  if (process.platform !== 'win32' || !arch) throw new Error('cloudflared를 설치하거나 COC_CLOUDFLARED에 실행 파일 경로를 지정하세요.');
  const assetName = `cloudflared-windows-${arch}.exe`;
  const cached = join(cache, assetName);
  if (existsSync(cached)) return cached;

  console.log('[터널] Cloudflare 공식 cloudflared를 내려받습니다.');
  const releaseResponse = await fetch(RELEASE_API, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
  if (!releaseResponse.ok) throw new Error('Cloudflare 출시 정보를 불러오지 못했습니다.');
  const release = await releaseResponse.json() as { assets: { name: string; size: number; digest?: string; browser_download_url: string }[] };
  const asset = release.assets?.find(item => item.name === assetName);
  const digest = asset?.digest;
  if (!asset || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_DOWNLOAD || !digest || !/^sha256:[0-9a-f]{64}$/.test(digest) ||
      !asset.browser_download_url.startsWith('https://github.com/cloudflare/cloudflared/releases/download/')) {
    throw new Error('공식 cloudflared 파일과 SHA-256을 확인하지 못했습니다.');
  }
  const download = await fetch(asset.browser_download_url, { signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
  if (!download.ok) throw new Error('cloudflared를 내려받지 못했습니다.');
  const bytes = Buffer.from(await download.arrayBuffer());
  if (bytes.byteLength !== asset.size || `sha256:${createHash('sha256').update(bytes).digest('hex')}` !== digest) {
    throw new Error('cloudflared 파일의 SHA-256이 공식 출시 정보와 일치하지 않습니다.');
  }
  const staged = join(cache, randomUUID() + '.download');
  try {
    await writeFile(staged, bytes, { flag: 'wx', signal });
    await rename(staged, cached);
  } finally {
    await unlink(staged).catch(() => {});
  }
  return cached;
}

export function createQuickTunnel(dataDir: string) {
  let status: TunnelStatus = { state: 'off' };
  type TunnelRun = { controller: AbortController; child?: ChildProcess };
  let active: TunnelRun | undefined;

  async function start(origin: string) {
    if (active) return;
    const run: TunnelRun = { controller: new AbortController() };
    active = run;
    const { controller } = run;
    const { signal } = controller;
    status = { state: 'starting' };
    const fail = (message: string) => {
      if (active !== run) return;
      active = undefined;
      status = { state: 'offline' };
      controller.abort();
      run.child?.kill();
      console.error(`[터널] ${message} 로컬 서버는 계속 실행합니다.`);
    };
    const cache = join(dataDir, '.cloudflared');
    try {
      await mkdir(cache, { recursive: true });
      const binary = await getCloudflared(cache, signal);
      const config = join(cache, 'quick.yml');
      await writeFile(config, '{}\n', { signal });
      signal.throwIfAborted();
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^TUNNEL_/i.test(key)));
      const child = run.child = spawn(binary, ['tunnel', '--config', config, '--no-autoupdate', '--protocol', 'http2', '--url', origin],
        { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let candidate: string | undefined;
      const onLine = (line: string) => {
        candidate ??= quickTunnelUrl(line);
        console.log(`[cloudflared] ${line}`);
      };
      for (const stream of [child.stdout!, child.stderr!]) createInterface({ input: stream }).on('line', onLine);
      child.once('error', err => fail(err.message));
      child.once('exit', code => fail(`cloudflared가 종료됐습니다 (${code ?? 'signal'}).`));

      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        if (candidate && await healthResponds(candidate, signal)) {
          signal.throwIfAborted();
          status = { state: 'ready', url: candidate };
          console.log(`[터널] 접속 확인: ${candidate}`);
          return;
        }
        await delay(1000, undefined, { signal });
      }
      throw new Error('공개 주소의 응답을 확인하지 못했습니다. Cloudflare 연결과 방화벽의 TCP 7844 아웃바운드를 확인하세요.');
    } catch (err) {
      fail((err as Error).message);
    }
  }

  return {
    status: () => status,
    start,
    stop() {
      const previous = active;
      active = undefined;
      status = { state: 'off' };
      previous?.controller.abort();
      previous?.child?.kill();
    }
  };
}

export type QuickTunnel = ReturnType<typeof createQuickTunnel>;

async function healthResponds(origin: string, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]), redirect: 'error' });
    return response.ok && (await response.json() as { ok?: boolean }).ok === true;
  } catch {
    return false;
  }
}
