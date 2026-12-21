import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';

const [major, minor] = process.versions.node.split('.').map(Number);
if (process.platform !== 'win32' || process.arch !== 'x64' || major !== 26 || minor < 12) {
  throw new Error('Build the Windows executable with Node.js 26.12+ (26.x) x64 on Windows.');
}
const root = resolve(import.meta.dirname, '..');
const staging = join(root, '.cache', 'sea');
const output = join(root, 'release', 'CoC-Windows-x64.exe');
await mkdir(staging, { recursive: true });
await mkdir(join(root, 'release'), { recursive: true });

// Keep the same relative paths as the normal build inside Node's read-only SEA filesystem.
const bundle = join(staging, 'server.cjs');
await build({
  entryPoints: [join(root, 'apps/server/dist/index.js')],
  outfile: bundle, platform: 'node', target: 'node26', format: 'cjs', bundle: true,
  define: { 'import.meta.dirname': '__dirname' },
});
const assets = { 'apps/server/dist/index.cjs': bundle };
for (const app of ['tabletop', 'character-builder']) {
  const dist = `apps/${app}/dist`;
  const files = await readdir(join(root, dist), { recursive: true, withFileTypes: true });
  for (const file of files) {
    if (!file.isFile()) continue;
    const path = join(file.parentPath, file.name);
    assets[relative(root, path).replaceAll('\\', '/')] = path;
  }
  if (!assets[`${dist}/index.html`]) throw new Error(`Missing ${dist}/index.html. Run npm run build first.`);
}
const config = join(staging, 'sea.json');
await writeFile(config, JSON.stringify({
  main: join(root, 'scripts/launcher.cjs'), output, assets, useVfs: true,
  disableExperimentalSEAWarning: true, execArgvExtension: 'none',
}));
execFileSync(process.execPath, ['--build-sea', config], { stdio: 'inherit' });
console.log(output);
