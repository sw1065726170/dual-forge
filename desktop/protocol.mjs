import { createReadStream } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';

export const scheme = 'dual-forge-asset';
export const page = scheme + '://app/index.html';
export const origin = scheme + '://app';
export const imageKeys = ['claude', 'gemini', 'gpt', 'grok']
  .flatMap(engine => [engine + '-portrait', engine + '-chibi']).concat('gpt-chibi-derp');
export const videoKeys = ['claude', 'codex', 'gemini', 'grok']
  .flatMap(engine => ['idle', 'working', 'celebrate'].map(action => engine + '-' + action + '-60fps'));
export const files = [...imageKeys.map(k => k + '.webp'), ...videoKeys.map(k => k + '.webm')];
export const assetURL = file => scheme + '://characters/' + file;
// Only literal matches yield a local filename. Never decode or join caller input.
const routes = new Map(files.map(file => [assetURL(file), file]));

function byteRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { start, end } : null;
}

export function createHandler(index, characters) {
  return async ({ url, method, headers }) => {
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    const head = method === 'HEAD';
    const common = { 'X-Content-Type-Options': 'nosniff' };
    try {
      if (url === page) {
        return new Response(head ? null : await readFile(index), {
          headers: { ...common, 'Content-Type': 'text/html; charset=utf-8' }
        });
      }
      const name = routes.get(url);
      if (!name) return new Response(null, { status: 404 });
      const path = join(characters, name);
      const info = await lstat(path);
      if (!info.isFile()) return new Response(null, { status: 404 });
      const { size } = info;
      const responseHeaders = {
        ...common, 'Access-Control-Allow-Origin': origin, 'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range',
        'Accept-Ranges': 'bytes', 'Content-Type': name.endsWith('.webp') ? 'image/webp' : 'video/webm'
      };
      const partial = !head && headers.has('range');
      const range = partial ? byteRange(headers.get('range'), size) : { start: 0, end: size - 1 };
      if (!range) return new Response(null, {
        status: 416, headers: { ...responseHeaders, 'Content-Range': 'bytes */' + size }
      });
      const { start, end } = range;
      if (partial) responseHeaders['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
      responseHeaders['Content-Length'] = String(end - start + 1);
      const stream = head ? null : Readable.toWeb(createReadStream(path, { start, end }));
      return new Response(stream, { status: partial ? 206 : 200, headers: responseHeaders });
    } catch (error) {
      return new Response(null, { status: error.code === 'ENOENT' ? 404 : 500 });
    }
  };
}
