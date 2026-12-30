import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const root = resolve(import.meta.dirname, '..');
export function fixture() {
  const cache = join(root, '.cache');
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(join(cache, 'test-'));
  const cli = join(root, 'test', 'fixture.cmd');
  const env = {
    ...process.env,
    DUAL_FORGE_TEST_NODE: process.execPath,
    CODEX_BIN: cli, CLAUDE_BIN: cli, GROK_BIN: cli, GEMINI_BIN: cli,
    PLUGIN_DATA: join(dir, 'data'), USERPROFILE: dir, HOME: dir,
    TEMP: dir, TMP: dir, APPDATA: dir, LOCALAPPDATA: dir
  };
  return { dir, env };
}
