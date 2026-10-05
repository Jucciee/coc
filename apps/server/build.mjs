import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const serverDir = fileURLToPath(new URL('.', import.meta.url));
const repoDir = resolve(serverDir, '../..');
await mkdir(resolve(serverDir, 'dist'), { recursive: true });
await build({
  absWorkingDir: repoDir,
  entryPoints: [resolve(serverDir, 'src/index.ts')], bundle: true, platform: 'node', format: 'esm',
  target: 'node24', outfile: resolve(serverDir, 'dist/index.js'), packages: 'external',
  alias: {
    '@coc/shared': resolve(repoDir, 'packages/shared/src/index.ts'),
    '@coc/coc-rules': resolve(repoDir, 'packages/coc-rules/src/index.ts'),
    '@coc/character-format': resolve(repoDir, 'packages/character-format/src/index.ts'),
    '@coc/map-format': resolve(repoDir, 'packages/map-format/src/index.ts')
  },
  external: ['express', 'socket.io', 'fflate']
});
