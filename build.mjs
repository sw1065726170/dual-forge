import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = dirname(fileURLToPath(import.meta.url));
const IMAGE_TYPES = { '.webp': 'image/webp', '.png': 'image/png' };
const MAX_APP_BYTES = 10 * 1024 * 1024;
function characterAssets() {
  const dir = join(root, 'assets/characters');
  const images = Object.create(null), videos = [];
  if (!existsSync(dir)) return { images, videos };
  const names = readdirSync(dir, { withFileTypes: true })
    .filter(file => file.isFile())
    .map(file => file.name).sort();
  for (const name of names) {
    const ext = extname(name).toLowerCase();
    const key = name.slice(0, -ext.length);
    if (ext === '.webm') videos.push(key);
    else if (IMAGE_TYPES[ext]) {
      const data = readFileSync(join(dir, name)).toString('base64');
      images[key] = 'data:' + IMAGE_TYPES[ext] + ';base64,' + data;
    }
  }
  return { images, videos };
}

const files = ['src/app.js', 'assets/logo.svg', 'src/app.css', 'src/panel.html'];
const missing = files.filter(file => !existsSync(join(root, file)));
if (missing.length) throw new Error('缺少前端构建文件 ' + missing.join(', ') + '，请补齐后运行 npm run build。');

const read = file => readFileSync(join(root, file), 'utf8');
const result = await build({
  entryPoints: [join(root, 'src/app.js')],
  bundle: true, platform: 'browser', format: 'esm', target: 'es2022',
  minify: true, write: false, legalComments: 'none',
  plugins: [{
    name: 'local-modules',
    setup(builder) {
      // Avoid enumerating parent directories outside PLUGIN_ROOT.
      builder.onResolve({ filter: /.*/ }, ({ path, importer }) => {
        const resolved = isAbsolute(path) ? path : path.startsWith('.')
          ? createRequire(importer).resolve(path)
          : fileURLToPath(import.meta.resolve(path));
        const browser = resolved.replace(/index\.node\.js$/, 'index.browser.js');
        return { path: existsSync(browser) ? browser : resolved, namespace: 'local' };
      });
      builder.onLoad({ filter: /.*/, namespace: 'local' }, ({ path }) => ({
        contents: readFileSync(path, 'utf8'), loader: path.endsWith('.json') ? 'json' : 'js'
      }));
    }
  }]
});
const escapeScript = text => text.replace(/<\/script/gi, match => '<\\/' + match.slice(2));
const js = escapeScript(result.outputFiles[0].text);
const { images, videos } = characterAssets();
const style = '<style>' + read('src/app.css') + '</style>';
const script = '<script>window.__DUAL_FORGE_ASSETS__=' + escapeScript(JSON.stringify(images)) + ';' +
  'window.__DUAL_FORGE_VIDEO_ASSETS__=' + escapeScript(JSON.stringify(videos)) + ';</script>' +
  '<script type="module">' + js + '</script>';
const panel = read('src/panel.html').replaceAll('<!--logo-->', () => read('assets/logo.svg'));
const html = /<html\b/i.test(panel)
  ? panel.replace(/<\/head>/i, () => style + '</head>').replace(/<\/body>/i, () => script + '</body>')
  : ['<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>AI 娘派遣所</title>', style, '</head><body><div id="root">',
    panel, '</div>', script, '</body></html>'].join('\n');
const htmlBytes = Buffer.byteLength(html);
if (htmlBytes > MAX_APP_BYTES) {
  throw new Error(`dist/app.html 体积 ${htmlBytes} 字节，超出上限 ${MAX_APP_BYTES} 字节（10 MiB）`);
}
mkdirSync(join(root, 'dist'), { recursive: true });
writeFileSync(join(root, 'dist/app.html'), html);
console.log('Built dist/app.html (' + htmlBytes + ' bytes)');
