import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import { build } from 'esbuild';
import { files, assetURL } from './protocol.mjs';

const here = file => resolve(import.meta.dirname, file);
const source = file => here('../' + file);
const read = file => readFileSync(source(file), 'utf8').replace(/\r\n?/g, '\n');
const digest = (data, format = 'hex') => createHash('sha256').update(data).digest(format);
const dirs = ['app-lib', 'resources/characters', 'build', 'dist'];
for (const dir of dirs) mkdirSync(here(dir), { recursive: true });

const modules = readdirSync(source('lib')).filter(name => name.endsWith('.mjs'));
for (const name of readdirSync(here('app-lib'))) {
  if (name.endsWith('.mjs') && !modules.includes(name)) unlinkSync(here('app-lib/' + name));
}
for (const name of modules) copyFileSync(source('lib/' + name), here('app-lib/' + name));

const assets = {};
for (const name of files) {
  const from = source('assets/characters/' + name);
  const to = here('resources/characters/' + name);
  copyFileSync(from, to);
  const original = readFileSync(from), copy = readFileSync(to);
  if (original.length !== copy.length || !original.equals(copy)) throw new Error('资源校验失败 ' + name);
  if (name.endsWith('.webp') && (copy.toString('ascii', 0, 4) !== 'RIFF' ||
      copy.toString('ascii', 8, 16) !== 'WEBPVP8X' || !(copy[20] & 0x10))) {
    throw new Error('需要带透明通道的 WebP ' + name);
  }
  assets[basename(name, extname(name))] = assetURL(name);
  console.log(name, copy.length, digest(copy));
}
for (const name of readdirSync(here('resources/characters'))) {
  if (/\.(png|webp|webm)$/i.test(name) && !files.includes(name)) throw new Error('白名单外资源 ' + name);
}

const logo = read('assets/logo.svg');
function makeIcon() {
  const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
  const directory = Buffer.alloc(6 + sizes.length * 16);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(sizes.length, 4);
  let offset = directory.length;
  const images = sizes.map((size, i) => {
    const png = new Resvg(logo, { fitTo: { mode: 'width', value: size } }).render().asPng();
    const pos = 6 + 16 * i;
    directory[pos] = directory[pos + 1] = size === 256 ? 0 : size;
    directory.writeUInt16LE(1, pos + 4);
    directory.writeUInt16LE(32, pos + 6);
    directory.writeUInt32LE(png.length, pos + 8);
    directory.writeUInt32LE(offset, pos + 12);
    offset += png.length;
    return png;
  });
  writeFileSync(here('build/icon.ico'), Buffer.concat([directory, ...images]));
}
makeIcon();
if (process.argv.includes('--assets-only')) process.exit(0);

const appJS = read('src/app.js');
if (!appJS.includes('dualForgeDesktop')) throw new Error('等待 src/app.js 接入 dualForgeDesktop 后再打包');
const result = await build({
  absWorkingDir: import.meta.dirname,
  stdin: { contents: appJS, sourcefile: 'app.js', resolveDir: source('src') },
  alias: { '@modelcontextprotocol/ext-apps': fileURLToPath(import.meta.resolve('@modelcontextprotocol/ext-apps')) },
  bundle: true, platform: 'browser', format: 'esm', target: 'es2022',
  minify: true, write: false, legalComments: 'none'
});
const script = ('window.__DUAL_FORGE_ASSETS__=' + JSON.stringify(assets) +
  ';\nwindow.__DUAL_FORGE_VIDEO_ASSETS__=[];\n' + result.outputFiles[0].text)
  .replace(/<\/script/gi, '<\\/script');
const policy = [
  "default-src 'none'", "base-uri 'none'", "form-action 'none'",
  "script-src 'sha256-" + digest(script, 'base64') + "'", "style-src 'unsafe-inline'",
  'img-src dual-forge-asset://characters', 'media-src dual-forge-asset://characters',
  'connect-src dual-forge-asset://characters'
].join('; ');
const head = '<meta http-equiv="Content-Security-Policy" content="' + policy + '">\n<style>' + read('src/app.css') + '</style>';
const html = read('src/panel.html')
  .replaceAll('<!--logo-->', () => logo)
  .replace(/<title>.*?<\/title>/, '<title>AI 娘派遣所 · Dual Forge</title>')
  .replace('</head>', () => head + '\n</head>')
  .replace('</body>', () => '<script type="module">' + script + '</script>\n</body>');
if (!html.includes(script) || !html.includes(head) || /data:(?:image\/(?:webp|png)|video\/webm);base64,/i.test(html)) {
  throw new Error('面板模板或资源内联检查失败');
}
writeFileSync(here('dist/index.html'), html);
console.log('Built dist/index.html', Buffer.byteLength(html), 'bytes');
