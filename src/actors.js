/* 立绘动画舞台。每个引擎在 app.js 的 ACTORS 中登记一份全身透明视频的清单，解码与逐帧显示见 video-anim.js。
   这里负责方案的选择与记忆、按需加载，以及动画的启停。
   视频准备好之前一直显示静态立绘，加载失败时保持不变，不会出现空白卡片。 */

import { createVideo, isDirectUrl, isInline, videoAssets } from './video-anim.js';

// sprite 是 60fps 全身动画，fx 是静态立绘加光效的备用方案。
export const MODES = ['sprite', 'fx'];
const storeKey = engine => 'dual-forge.' + engine + '-portrait-mode';

// 沙箱 iframe 中读取 localStorage 本身就可能抛错，因此传入取值函数，失败时只保存在内存里。
export function createModeStore(engine, storage = () => window.localStorage) {
  let memory = MODES[0];
  try {
    const saved = storage().getItem(storeKey(engine));
    if (MODES.includes(saved)) memory = saved;
    else if (saved !== null) storage().setItem(storeKey(engine), memory);     // 已下线的方案（如 live2d）改为默认方案
  } catch { /* 使用默认方案 */ }
  return {
    get: () => memory,
    set(mode) {
      if (!MODES.includes(mode)) return;
      memory = mode;
      try { storage().setItem(storeKey(engine), mode); } catch { /* 本次会话内仍然有效 */ }
    }
  };
}

const isReady = source => isInline(source) || isDirectUrl(source);
// 三段素材齐全才能使用全身动画，每一段在 assets 中内联或给出桌面版直链，或列在可以向宿主读取的 videoKeys 中。
export const playable = (videos, assets, videoKeys = []) => videoAssets(videos).every(key => isReady(assets[key]) || videoKeys.includes(key));

/* card 用来判断是否在视口内；lens 是取景框，视频放在其中。
   fetchAsset 读取 videoKeys 中不在 assets 里的素材，返回 Blob 的 Promise；没有提供时只使用内联素材与直链。
   onChange(live) 在登场、退场等状态更新时调用，live 表示画面已经就绪，可以换下静态立绘并改用全身布局。 */
export function createActors({ card, lens, assets, videos, videoKeys, fetchAsset, onChange }) {
  const host = document.createElement('span');
  host.className = 'actor';
  host.setAttribute('aria-hidden', 'true');
  lens.append(host);

  // missed 表示素材没有读到，与无法解码不同，重新选用、换回皮肤或重新连接后会再试。
  let ready = playable(videos, assets, fetchAsset ? videoKeys : []), missed = false, mode = 'fx', enabled = false, seen = true, gone = false;
  let film = null, loading = null, live = false, frame = 0, before = 0;
  let act = { anim: 'idle', take: 0, since: performance.now() };

  const resolveAsset = key => isReady(assets[key]) ? assets[key] : fetchAsset(key).catch(error => {
    missed = true;
    throw error;
  });
  function load() {
    loading ??= createVideo({ manifest: videos, resolveAsset, host }).then(loaded => {
      if (gone) return loaded.destroy();
      film = loaded;
      update();
    }).catch(error => {
      if (gone) return;
      if (missed) loading = null;
      else ready = false;
      console.warn('角色动画加载失败，已改用静态立绘 ' + videos.engine + '：' + error.message, error);
      update();
    });
  }

  function update() {
    if (gone) return;
    const wanted = ready && !missed && enabled && mode === 'sprite';
    if (wanted && !film) load();
    if (live !== (wanted && !!film)) {
      halt();
      live = !live;
      if (live) {
        film.play(act.anim, (performance.now() - act.since) / 1000);     // 接着当前动作的进度演
        before = 0;
        paint(performance.now());     // 先备好第一帧再换下静态立绘，没有空白的一瞬
      }
    }
    onChange(live);
    toggle();
  }
  function retry() {
    missed = false;
    update();
  }
  function halt() {
    cancelAnimationFrame(frame);
    frame = 0;
    film?.setRunning(false);
  }
  function toggle() {
    if (!live || !seen || document.hidden) return halt();
    if (frame) return;
    film.setRunning(true);
    before = 0;
    frame = requestAnimationFrame(loop);
  }
  function loop(now) {
    frame = requestAnimationFrame(loop);
    paint(now);
  }
  function paint(now) {
    film.render(before ? Math.min(.05, Math.max(0, (now - before) / 1000)) : 0);
    before = now;
  }

  const watcher = new IntersectionObserver(entries => {
    seen = entries.at(-1).isIntersecting;
    toggle();
  }, { rootMargin: '120px' });
  watcher.observe(card);
  document.addEventListener('visibilitychange', toggle);

  return {
    available: name => name === 'fx' || ready,
    retry,
    setMode(next) { mode = next; retry(); },
    setEnabled(next) { if (enabled !== next) { enabled = next; retry(); } },
    // 与 .quota-card 的 data-anim 同步。take 变化表示从头重播。
    play(anim, take) {
      if (anim === act.anim && (anim !== 'celebrate' || take === act.take)) return;
      act = { anim, take, since: performance.now() };
      if (live) film.play(anim);
    },
    // 面板关闭时停止循环并释放视频占用的内存。
    destroy() {
      if (gone) return;
      halt();
      gone = true;
      watcher.disconnect();
      document.removeEventListener('visibilitychange', toggle);
      film?.destroy();
    }
  };
}
