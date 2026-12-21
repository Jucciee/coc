import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';

if (process.platform !== 'win32') throw new Error('Run this packaging command on Windows to include the Windows Node runtime.');
const root = resolve(import.meta.dirname, '..');
for (const file of ['apps/server/dist/index.js', 'apps/tabletop/dist/index.html', 'apps/character-builder/dist/index.html']) {
  if (!existsSync(join(root, file))) throw new Error('First run npm run build. Missing: ' + file);
}
const target = join(root, 'release', 'coc-windows-' + new Date().toISOString().replace(/[:.]/g, '-'));
await mkdir(join(target, 'runtime'), { recursive: true });
for (const dir of ['apps/server/dist', 'apps/tabletop/dist', 'apps/character-builder/dist']) await cp(join(root, dir), join(target, dir), { recursive: true });
await cp(process.execPath, join(target, 'runtime', 'node.exe'));
for (const file of ['Start-CoC.ps1', 'Start-CoC.cmd', 'Start-CoC-Tunnel.cmd', '.env.example', 'Caddyfile.example', 'README.md', 'PLAN.md', 'IMPLEMENTATION.md', 'VALIDATION.md', 'REVISIONS.md', 'MAP_AUTHORING.md']) await cp(join(root, file), join(target, file));
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
await writeFile(join(target, 'package.json'), JSON.stringify({ name: 'coc-portable-server', version, private: true, type: 'module', dependencies: { express: '^5.1.0', 'socket.io': '^4.8.1', fflate: '^0.8.2' } }, null, 2));
const npmCli = process.env.npm_execpath;
if (!npmCli || !existsSync(npmCli)) throw new Error('Invoke through npm run package:windows so npm can assemble production dependencies.');
const install = spawnSync(process.execPath, [npmCli, 'install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', join(root, '.cache', 'npm')], { cwd: target, stdio: 'inherit' });
if (install.status !== 0) throw new Error('Production dependency installation failed. Package retained at ' + target);
console.log('\nPortable Windows package ready: ' + target);
console.log('Copy this folder, then double-click Start-CoC.cmd. Preserve the data folder or COC_DATA_DIR on updates.');
console.log('Manage Cloudflare Quick Tunnel from the GM screen.');
