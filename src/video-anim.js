/* 透明视频演员：待机、工作、庆祝各用一段 60fps VP9 + Alpha WebM，解码与逐帧显示由浏览器完成，不经过画布。
   videoCue 决定“第几毫秒该演哪一段”，是纯函数；createVideo 负责装载、淡化与启停。
   三段素材常驻内存并预先停在起始帧，确认画面就绪后才登场或淡入，因此不会出现黑帧或空白。 */

const { abs, max, min } = Math;

export const FADE_MS = 160;

/* 庆祝素材只有 1.8 秒，4.8 秒内演两轮：完整演一遍，回到待机喘口气，再从蓄力处跳一次，最后以待机收尾。
   at 是开演时刻（毫秒），from 是素材内的起点（秒）。每轮在播完前 FADE_MS 开始淡出，不会停在末帧。 */
export const ROUNDS = [{ at: 0, from: 0 }, { at: 2500, from: .2 }];

export function videoCue(anim, ms, { clips, fps }) {
  if (anim !== 'celebrate') return { clip: anim, round: 0 };
  const length = clips.celebrate.frames / fps;
  for (const [round, { at, from }] of ROUNDS.entries()) {
    if (ms < at) return { clip: 'idle', round, next: from };
    if (ms < at + (length - from) * 1000 - FADE_MS) return { clip: 'celebrate', round, at: from + (ms - at) / 1000 };
  }
  return { clip: 'idle', round: 0, next: 0 };
}

// 交叉淡化的下一步。各段权重之和保持为 1，配合叠加混合，过渡中途人物不会变透明。
export function crossfade(weights, lead, step) {
  const before = weights[lead], after = min(1, before + step), rest = before < 1 ? (1 - after) / (1 - before) : 0;
  return Object.fromEntries(Object.entries(weights).map(([name, weight]) => [name, name === lead ? after : weight * rest]));
}

// 双脚离地高度，0 为落地，1 为最高点。hop 每 0.1 秒一个采样，单位为素材像素。
export function liftAt(hop, seconds) {
  if (!hop) return 0;
  const at = max(0, seconds * 10), i = Math.floor(at), low = hop[i] ?? 0;
  return (low + ((hop[i + 1] ?? 0) - low) * (at - i)) / max(...hop);
}

export const videoAssets = manifest => Object.values(manifest.clips).map(clip => clip.asset);

/* ───────────── 素材来源 ───────────── */

// 内联在页面中的视频是 data: 地址；桌面版的素材是 dual-forge-asset:// 直链，由浏览器边读边播；其余经 createVideoFetcher 读取，得到 Blob。
export const isInline = source => String(source ?? '').startsWith('data:video/');
export const isDirectUrl = source => /^dual-forge-asset:\/\//.test(source ?? '');

function decode(base64) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(base64);
  const text = atob(base64), bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

/* 宿主限制面板不超过 10 MiB，视频因此不随页面下发，而是用 app_get_asset 分片读取。
   whenConnected() 在宿主连接成功后兑现、失败时拒绝；call(name, args) 返回工具的结构化结果。
   同一素材只读取一次，并发请求共用结果；失败的不缓存，下次可以重试。 */
export function createVideoFetcher({ whenConnected, call }) {
  const cache = new Map();
  async function read(key, offset) {
    try {
      return await call('app_get_asset', { key, offset });
    } catch (error) {
      if (!/未知工具|unknown tool|tool\b.*not found/i.test(error?.message)) throw error;
      throw new Error('MCP 服务还是旧版本，没有 app_get_asset 工具，请重启 dual-forge 服务后重新打开面板', { cause: error });
    }
  }
  async function pull(key) {
    await whenConnected();
    const parts = [];
    let offset = 0, total, type;
    do {
      const piece = await read(key, offset), bytes = decode(piece.assetChunk), end = offset + bytes.length;
      total ??= piece.totalBytes;
      type ??= piece.mimeType;
      // 每片都要首尾相接，最后一片恰好到达总长度，缺片、错位或读取途中文件被替换都不会拼出残缺的视频。
      if (piece.offset !== offset || piece.totalBytes !== total || !bytes.length || (piece.nextOffset ?? total) !== end) {
        throw new Error('素材 ' + key + ' 不完整：读到 ' + end + ' / ' + total + ' 字节');
      }
      parts.push(bytes);
      offset = piece.nextOffset;
    } while (offset !== null);
    return new Blob(parts, { type });
  }
  return key => {
    if (!cache.has(key)) cache.set(key, pull(key).catch(error => {
      cache.delete(key);
      throw error;
    }));
    return cache.get(key);
  };
}

/* ───────────── 装载 ───────────── */

const toBlob = uri => new Blob([decode(uri.slice(uri.indexOf(',') + 1))], { type: uri.slice(5, uri.indexOf(';')) });
const toDataUri = blob => new Promise((done, fail) => {
  const reader = new FileReader();
  reader.onload = () => done(reader.result);
  reader.onerror = () => fail(reader.error);
  reader.readAsDataURL(blob);
});
// 首帧解码完成即为就绪。
const open = (video, src) => new Promise((done, fail) => {
  video.onloadeddata = () => done();
  video.onerror = () => fail(new Error('视频无法解码：' + (video.error?.message || '未知原因')));
  video.src = src;
  video.load();
});
async function openBlob(video, source) {
  const url = URL.createObjectURL(isInline(source) ? toBlob(source) : source);
  try {
    await open(video, url);
    return url;
  } catch {
    URL.revokeObjectURL(url);
    return '';
  }
}
/* 优先使用 Blob 地址。宿主的 CSP 可能不放行 blob:，四张卡片同时装载时由最先开始的一段探路，其余各段等它的结果，
   失败后全部改用 data: 地址，不会逐段触发 CSP 报错。 */
let blobs;
async function openAsset(video, source) {
  if (isDirectUrl(source)) {
    await open(video, source);
    return '';
  }
  const attempt = !blobs || await blobs ? openBlob(video, source) : '';
  blobs ??= attempt.then(Boolean);
  const url = await attempt;
  if (!url) await open(video, isInline(source) ? source : await toDataUri(source));
  return url;
}

function createScreen() {
  const video = document.createElement('video');
  Object.assign(video, { muted: true, defaultMuted: true, playsInline: true, preload: 'auto', disablePictureInPicture: true, disableRemotePlayback: true, tabIndex: -1 });
  video.style.opacity = 0;
  return video;
}

/* ───────────── 播放 ───────────── */

// resolveAsset 按键给出素材，可以是内联的 data: 地址、桌面版直链，也可以是读取 Blob 的 Promise。
export async function createVideo({ manifest, assets, resolveAsset = key => assets[key], host, screen = createScreen, load = openAsset }) {
  const { width, height, clips, feetY, contentBounds: box } = manifest;
  // 三段动作合起来的人物范围，样式据此缩放，头顶到脚底始终完整入镜（见 app.css 的 .reel）。
  const size = { w: width, h: height, under: height * (1 - feetY), tall: height * (feetY - box.y), span: width * 2 * max(.5 - box.x, box.x + box.width - .5) };
  for (const [name, value] of Object.entries(size)) host.style.setProperty('--' + name, Math.round(value * 10) / 10);
  const reel = document.createElement('span'), floor = document.createElement('i'), film = document.createElement('span');
  Object.assign(reel, { className: 'reel' });
  Object.assign(floor, { className: 'floor' });
  Object.assign(film, { className: 'film' });
  reel.append(floor, film);

  const layers = {}, urls = [];
  let gone = false;
  function destroy() {
    gone = true;
    for (const { video } of Object.values(layers)) {
      video.onerror = video.onloadeddata = null;
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
    for (const url of urls.splice(0)) URL.revokeObjectURL(url);
    reel.remove();
  }
  try {
    for (const [name, clip] of Object.entries(clips)) {
      const video = screen(name);
      video.loop = clip.loop;
      layers[name] = { name, video, loop: clip.loop, weight: 0, id: '' };
      film.append(video);
      const url = await load(video, await resolveAsset(clip.asset));
      if (url) urls.push(url);
    }
  } catch (error) {
    destroy();
    throw error;
  }
  host.append(reel);

  let anim = 'idle', ms = 0, act = 0, lead = null, running = false, blocked = false, air = 0;

  function roll({ video }) {
    if (!running || blocked || !video.paused || video.ended) return;
    video.play()?.catch(error => { if (error.name === 'NotAllowedError') blocked = true; });     // 下次恢复播放时再试
  }
  // 画面已停在需要的位置才算就绪；at 缺省表示循环素材，从哪里接都可以。
  function cued({ video }, at) {
    if (video.seeking || video.readyState < 2) return false;
    if (at === undefined || abs(video.currentTime - at) < .1) return true;
    video.currentTime = at;
    return false;
  }

  return {
    play(next, elapsed = 0) {
      anim = next;
      ms = elapsed * 1000;
      act++;
    },
    setRunning(on) {
      running = on;
      blocked = false;
      for (const layer of Object.values(layers)) {
        if (!on) layer.video.pause();
        else if (layer === lead || layer.weight) roll(layer);
      }
    },
    render(dt) {
      if (gone) return;
      const cue = videoCue(anim, ms, manifest), wanted = layers[cue.clip], id = wanted.loop ? cue.clip : [cue.clip, act, cue.round].join();
      // 同一段素材要从头重演时，先退回待机再倒带。
      const next = wanted.id !== id && wanted.weight && !wanted.loop ? layers.idle : wanted;
      if (next !== lead && cued(next, next === wanted ? cue.at : undefined)) lead = next;
      if (lead === wanted) {
        // 等待画面就绪期间不计时，动作总是从头演起。庆祝以素材自身的进度为准，页面卡顿后也能及时收尾，不会定格在末帧。
        const round = ROUNDS[cue.round];
        ms = wanted.loop || lead.id !== id ? ms + dt * 1000 : max(ms, round.at + (lead.video.currentTime - round.from) * 1000);
        lead.id = id;
      }
      if (!lead) return;

      // 首次登场与静态立绘在同一帧交接，直接完整显示；此后才逐步淡化。
      const shown = Object.values(layers).some(layer => layer.weight);
      const weights = crossfade(Object.fromEntries(Object.values(layers).map(layer => [layer.name, layer.weight])), lead.name, shown ? dt * 1000 / FADE_MS : 1);
      for (const layer of Object.values(layers)) {
        const weight = weights[layer.name] < .004 ? 0 : weights[layer.name], { video } = layer;
        if (weight !== layer.weight) {
          layer.weight = weight;
          video.style.opacity = weight;
          // 退场后倒回下一次的起点，再次登场时画面已经备好。
          if (!weight) {
            video.pause();
            video.currentTime = layer.loop ? 0 : cue.next ?? 0;
          }
        }
        if (weight || layer === lead) roll(layer);
      }
      const { celebrate } = layers, lift = celebrate.weight ? liftAt(clips.celebrate.hop, celebrate.video.currentTime) * celebrate.weight : 0;
      if (abs(lift - air) > .01 || (!lift && air)) floor.style.setProperty('--air', Math.round((air = lift) * 100) / 100);
    },
    destroy
  };
}
