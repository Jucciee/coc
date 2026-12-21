import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { isSea } from 'node:sea';
import { createServer } from './server.js';
import { createQuickTunnel } from './quick-tunnel.js';

const dataDir = resolve(process.env.COC_DATA_DIR || './data');
const startTunnel = process.argv.includes('--tunnel');
const host = startTunnel ? '127.0.0.1' : (process.env.COC_HOST ?? '127.0.0.1');
const port = Number(process.env.COC_PORT ?? 3000);
const server = createServer({ dataDir, host, port, tunnel: createQuickTunnel(dataDir), startTunnel });

server.httpServer.once('error', err => {
  const detail = (err as NodeJS.ErrnoException).code === 'EADDRINUSE'
    ? `포트 ${port}을(를) 사용할 수 없습니다. COC_PORT에 비어 있는 포트를 지정하세요.`
    : (err as Error).message;
  console.error(`CoC 서버를 시작하지 못했습니다: ${detail}`);
  void server.close().finally(() => { process.exitCode = 1; });
});
server.httpServer.listen(port, host, () => {
  const address = server.httpServer.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  console.log(`CoC server listening on ${host}:${actualPort} (data: ${dataDir})`);
  const protocol = !startTunnel && process.env.COC_TLS_CERT ? 'https' : 'http';
  const url = `${protocol}://127.0.0.1:${actualPort}/?gm=1`;
  if (host === '127.0.0.1' || host === '0.0.0.0') {
    console.log(`GM 화면 ${url}`);
    if (isSea() && !process.argv.includes('--no-browser')) {
      const explorer = resolve(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
      spawn(explorer, [url], { stdio: 'ignore', windowsHide: true })
        .on('error', () => console.warn('브라우저에서 위 주소를 열어 주세요.')).unref();
    }
  }
  if (isSea()) console.log('서버를 종료하려면 Ctrl+C를 누르세요.');
});
const stop = () => {
  void server.close().then(() => process.exit(0));
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
process.once('SIGHUP', stop);
process.once('disconnect', stop);
