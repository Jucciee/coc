import { resolve } from 'node:path';
import { createServer } from './server.js';

const dataDir = resolve(process.env.COC_DATA_DIR || './data');
const server = createServer({ dataDir });
server.httpServer.once('error', err => {
  const detail = (err as NodeJS.ErrnoException).code === 'EADDRINUSE'
    ? `포트 ${process.env.COC_PORT ?? 3000}을(를) 사용할 수 없습니다. COC_PORT에 비어 있는 포트를 지정하세요.`
    : (err as Error).message;
  console.error(`CoC 서버를 시작하지 못했습니다: ${detail}`);
  void server.close().finally(() => { process.exitCode = 1; });
});
server.httpServer.listen(Number(process.env.COC_PORT ?? 3000), process.env.COC_HOST ?? '127.0.0.1', () => {
  const address = server.httpServer.address();
  const port = typeof address === 'object' && address ? address.port : Number(process.env.COC_PORT ?? 3000);
  console.log(`CoC server listening on ${process.env.COC_HOST ?? '127.0.0.1'}:${port} (data: ${dataDir})`);
});
const stop = () => { void server.close().then(() => process.exit(0)); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
