import { resolve } from 'node:path';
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
  if (startTunnel) console.log(`[터널] GM 화면 http://127.0.0.1:${actualPort}/?gm=1`);
});
const stop = () => {
  void server.close().then(() => process.exit(0));
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
process.once('SIGHUP', stop);
process.once('disconnect', stop);
