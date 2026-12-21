const { join } = require('node:path');
const { homedir } = require('node:os');

// Keep saves separate from Downloads and from the executable being upgraded.
const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
process.env.COC_DATA_DIR ||= join(local, 'CoC', 'data');

try {
  require('./apps/server/dist/index.cjs');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
process.once('beforeExit', code => {
  if (code && process.stdin.isTTY) {
    console.error('종료하려면 Enter 키를 누르세요.');
    process.stdin.once('data', () => process.stdin.pause());
  }
});
