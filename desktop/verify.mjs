import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractFile, listPackage } from '@electron/asar';
import { files, assetURL } from './protocol.mjs';

const root = import.meta.dirname;
const out = join(root, 'release/win-unpacked');
const asar = join(out, 'resources/app.asar');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const read = name => readFileSync(join(root, name));
const packaged = name => readFileSync(join(out, name));

const entries = listPackage(asar).map(name => name.replaceAll('\\', '/'));
assert(entries.includes('/node_modules/ajv/package.json'));
assert(!entries.some(name => /\.(png|webm|webp)$/i.test(name)));
for (const name of readdirSync(join(root, '../lib')).filter(file => file.endsWith('.mjs'))) {
  assert(read('../lib/' + name).equals(extractFile(asar, 'app-lib/' + name)), name);
}
const html = extractFile(asar, 'dist/index.html').toString('utf8');
assert.equal(html, read('dist/index.html').toString('utf8'));
assert(!/data:(image|video)\/[^;,]+;base64,/i.test(html));
assert(html.includes('window.__DUAL_FORGE_VIDEO_ASSETS__=[]'));

const icon = read('build/icon.ico');
const exe = packaged('DualForge.exe');
const iconSizes = [];
for (let i = 0; i < icon.readUInt16LE(4); i++) {
  const pos = 6 + i * 16, start = icon.readUInt32LE(pos + 12);
  const png = icon.subarray(start, start + icon.readUInt32LE(pos + 8));
  const size = icon[pos] || 256;
  assert(png.readUInt32BE(16) === size && png.readUInt32BE(20) === size && exe.includes(png));
  iconSizes.push(size);
}
assert(iconSizes.includes(256));
assert.deepEqual(readdirSync(join(out, 'resources/characters')).sort(), [...files].sort());
const characters = files.map(name => {
  const image = name.endsWith('.webp');
  const original = read('../assets/characters/' + name);
  const copy = read('resources/characters/' + name);
  const final = packaged('resources/characters/' + name);
  assert(original.equals(copy) && original.equals(final) && html.includes(assetURL(name)), name);
  const info = image ? { width: final.readUIntLE(24, 3) + 1, height: final.readUIntLE(27, 3) + 1 } : {};
  return { name, ...info, bytes: final.length, sha256: sha256(final), identicalToSource: true };
});
const totalBytes = readdirSync(out, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).reduce((sum, file) => sum + statSync(join(file.parentPath, file.name)).size, 0);
const report = {
  executable: { name: 'DualForge.exe', bytes: exe.length, sha256: sha256(exe), iconSizes },
  totalBytes, htmlBytes: Buffer.byteLength(html), characters
};
writeFileSync(join(root, 'release/verification.json'), JSON.stringify(report, null, 2) + '\n');
console.log('Verified app.asar, embedded icons and all 21 original assets.', totalBytes, 'bytes');
