'use strict';

const viewport = document.getElementById('viewport');
const hint = document.getElementById('hint');
const Transitions = window.ScreenTransitions;

let currentProject = null;
let activeLayer = viewport.querySelector('.stage-layer');
let outgoingLayer = null;
let activeTransition = null;
let renderSeq = 0;

const transitionState = {
  lastType: 'none',
  lastDuration: 0,
  count: 0,
  running: false,
};
window.__playerTransitionState = transitionState;

/** 把配置里的 source（绝对路径或 URL）转成渲染器可用的 URL */
function toDisplayUrl(src) {
  const s = String(src || '').trim();
  if (!s) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return s; // 任意协议（http/file/rtsp…）原样放行
  let p = s.replace(/\\/g, '/');
  if (!/^\//.test(p)) p = '/' + p;
  return encodeURI('file://' + p);
}

function transformOf(c) {
  const sx = c.mirrorX ? -1 : 1;
  const sy = c.mirrorY ? -1 : 1;
  return `rotate(${Number(c.rotation) || 0}deg) scaleX(${sx}) scaleY(${sy})`;
}

/** 网页内容缩放：iframe 布局放大 1/z 倍再视觉缩回 z 倍，等效页面缩放 */
function applyWebZoom(frame, c) {
  const z = Math.max(0.25, Math.min(4, Number(c.web?.zoom) || 1));
  frame.style.width = (100 / z) + '%';
  frame.style.height = (100 / z) + '%';
  frame.style.transformOrigin = 'top left';
  frame.style.transform = `scale(${z})`;
}

/** 填充模式：contain 保持比例 / fill 拉伸 / cover 裁剪（默认） */
function fitOf(c) {
  return ['contain', 'fill', 'cover'].includes(c.fit) ? c.fit : 'cover';
}

function buildComponent(c) {
  const el = document.createElement('div');
  el.className = 'comp';
  el.style.left = (Number(c.x) || 0) + 'px';
  el.style.top = (Number(c.y) || 0) + 'px';
  el.style.width = Math.max(1, Number(c.width) || 1) + 'px';
  el.style.height = Math.max(1, Number(c.height) || 1) + 'px';
  el.style.zIndex = String(Number(c.zIndex) || 0);
  el.style.transform = transformOf(c);

  const url = toDisplayUrl(c.source);
  let media;
  if (c.type === 'video') {
    media = document.createElement('video');
    media.autoplay = true;
    media.loop = true;
    media.playsInline = true;
    media.preload = 'auto';
    const video = c.video || {};
    media.muted = video.muted !== false;
    media.volume = Math.max(0, Math.min(1, Number(video.volume) || 0));
    media.style.objectFit = fitOf(c);
    if (window.StreamVideo && window.StreamVideo.isStreamUrl(c.source)) {
      media.dataset.stream = '1';
      window.StreamVideo.attach(media, c.source);
    } else {
      media.src = url;
      media.addEventListener('canplay', () => {
        media.play().catch(() => {});
      });
    }
  } else if (c.type === 'image') {
    media = document.createElement('img');
    media.src = url;
    media.draggable = false;
    media.style.objectFit = fitOf(c);
  } else if (c.type === 'website') {
    media = document.createElement('iframe');
    media.src = url;
    media.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups');
    media.setAttribute('scrolling', 'no');
    applyWebZoom(media, c);
  } else {
    return null;
  }
  el.appendChild(media);
  return el;
}

function fitStageEl(stageEl, proj) {
  if (!stageEl || !proj || !proj.canvas) return;
  const cw = proj.canvas.width;
  const ch = proj.canvas.height;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  stageEl.style.width = cw + 'px';
  stageEl.style.height = ch + 'px';

  // 自动模式（画布即全部显示器联合区域）：始终按窗口精确铺满，1:1 映射
  // 窗口尺寸与画布接近（已按显示器区域铺满）同理：精确填满，消除居中留白偏移
  const isAuto = !!proj.canvas.auto;
  const nearW = Math.abs(vw - cw) <= Math.max(8, Math.round(cw * 0.02));
  const nearH = Math.abs(vh - ch) <= Math.max(8, Math.round(ch * 0.02));
  if (isAuto || (nearW && nearH)) {
    stageEl.style.transform = `translate(0px, 0px) scale(${vw / cw}, ${vh / ch})`;
    return;
  }

  // 回退：单屏等比缩放（保持画面比例）
  const s = Math.min(vw / cw, vh / ch);
  const ox = (vw - cw * s) / 2;
  const oy = (vh - ch * s) / 2;
  stageEl.style.transform = `translate(${ox}px, ${oy}px) scale(${s})`;
}

function fitAllStages() {
  if (activeLayer && activeLayer._project) {
    fitStageEl(activeLayer.querySelector('.stage'), activeLayer._project);
  }
  if (outgoingLayer && outgoingLayer._project) {
    fitStageEl(outgoingLayer.querySelector('.stage'), outgoingLayer._project);
  }
}

function createStageLayer(proj) {
  const layer = document.createElement('div');
  layer.className = 'stage-layer';
  layer._project = proj;

  const stageEl = document.createElement('div');
  stageEl.className = 'stage';
  const components = Array.isArray(proj.components) ? proj.components : [];
  components
    .slice()
    .sort((a, b) => (Number(a.zIndex) || 0) - (Number(b.zIndex) || 0))
    .forEach((c) => {
      const el = buildComponent(c);
      if (el) stageEl.appendChild(el);
    });
  layer.appendChild(stageEl);
  fitStageEl(stageEl, proj);
  return { layer, stageEl };
}

function destroyLayer(layer) {
  if (!layer) return;
  layer.querySelectorAll('video').forEach((v) => {
    try {
      v.pause();
      v.removeAttribute('src');
      v.load();
    } catch {
      /* 忽略 */
    }
  });
  layer.remove();
}

function promoteStageId(layer) {
  viewport.querySelectorAll('#stage').forEach((el) => el.removeAttribute('id'));
  const st = layer && layer.querySelector('.stage');
  if (st) st.id = 'stage';
}

/** 离场层音量平滑淡出，避免切换时声音突兀截断 */
function fadeOutAudio(layer, duration) {
  const videos = Array.from(layer.querySelectorAll('video')).filter(
    (v) => !v.muted && v.volume > 0,
  );
  if (!videos.length || duration <= 0) return () => {};
  const starts = videos.map((v) => v.volume);
  const t0 = performance.now();
  let rafId = 0;
  let stopped = false;

  const step = (now) => {
    if (stopped) return;
    const p = Math.min(1, (now - t0) / duration);
    videos.forEach((v, i) => {
      try {
        v.volume = Math.max(0, starts[i] * (1 - p));
      } catch {
        /* 忽略 */
      }
    });
    if (p < 1) rafId = requestAnimationFrame(step);
  };
  rafId = requestAnimationFrame(step);
  return () => {
    stopped = true;
    if (rafId) cancelAnimationFrame(rafId);
  };
}

/** 等待新层图片/本地视频首帧就绪，带超时兜底防止卡死 */
function waitLayerReady(stageEl, timeoutMs = 400) {
  const waits = [];
  stageEl.querySelectorAll('img').forEach((img) => {
    if (img.complete) return;
    waits.push(
      new Promise((resolve) => {
        const done = () => resolve();
        img.addEventListener('load', done, { once: true });
        img.addEventListener('error', done, { once: true });
        if (typeof img.decode === 'function') {
          img.decode().then(done, done);
        }
      }),
    );
  });
  stageEl.querySelectorAll('video').forEach((v) => {
    if (v.dataset.stream === '1' || v.readyState >= 2) return;
    waits.push(
      new Promise((resolve) => {
        const done = () => resolve();
        v.addEventListener('loadeddata', done, { once: true });
        v.addEventListener('canplay', done, { once: true });
        v.addEventListener('error', done, { once: true });
      }),
    );
  });
  if (!waits.length) return Promise.resolve();
  return Promise.race([
    Promise.all(waits),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

function cancelActiveTransition() {
  if (!activeTransition) return;
  const t = activeTransition;
  activeTransition = null;
  t.cancel();
}

function clearResetStyles(layer) {
  if (!layer) return;
  layer.style.zIndex = '';
  layer.style.opacity = '';
  layer.style.transform = '';
  layer.style.clipPath = '';
  layer.style.visibility = '';
}

function parsePayload(payload) {
  if (!payload) return { project: null, transition: null, forceTransition: false };
  if ('project' in payload) {
    return {
      project: payload.project || null,
      transition: payload.transition || null,
      forceTransition: !!payload.forceTransition,
    };
  }
  return { project: payload, transition: null, forceTransition: false };
}

async function render(payload) {
  const { project: next, transition: rawTransition, forceTransition } = parsePayload(payload);
  const seq = ++renderSeq;
  cancelActiveTransition();

  if (!next || !next.canvas) {
    currentProject = null;
    if (outgoingLayer) {
      destroyLayer(outgoingLayer);
      outgoingLayer = null;
    }
    if (!activeLayer) {
      activeLayer = document.createElement('div');
      activeLayer.className = 'stage-layer active';
      const st = document.createElement('div');
      st.id = 'stage';
      st.className = 'stage';
      activeLayer.appendChild(st);
      viewport.appendChild(activeLayer);
    } else {
      activeLayer._project = null;
      const st = activeLayer.querySelector('.stage');
      if (st) st.innerHTML = '';
      promoteStageId(activeLayer);
    }
    hint.textContent = '未配置项目 — 右键托盘图标选择「编辑」创建项目';
    hint.style.display = 'block';
    return;
  }

  hint.style.display = 'none';

  const prevProject = currentProject;
  const isSwitch = !!(prevProject && prevProject.id && prevProject.id !== next.id);
  const effective = Transitions
    ? Transitions.normalizeTransition(rawTransition || next.transition, {
        fallback: Transitions.DEFAULT_TRANSITION,
      })
    : { type: 'none', duration: 0, easing: 'ease' };
  const shouldAnimate =
    !!activeLayer &&
    (isSwitch || forceTransition) &&
    effective.type !== 'none' &&
    effective.duration > 0 &&
    !!Transitions;

  const { layer: incomingLayer, stageEl: incomingStage } = createStageLayer(next);

  // 无转场或同项目热更新：直接替换当前层
  if (!shouldAnimate) {
    const old = activeLayer;
    currentProject = next;
    activeLayer = incomingLayer;
    activeLayer.classList.add('active');
    viewport.appendChild(incomingLayer);
    promoteStageId(incomingLayer);
    if (old && old !== incomingLayer) destroyLayer(old);
    if (outgoingLayer) {
      destroyLayer(outgoingLayer);
      outgoingLayer = null;
    }
    fitAllStages();
    updatePlacementHint(next);
    return;
  }

  // 双缓冲转场：新层先透明挂载等待首帧就绪，再与旧层并行执行转场动画
  incomingLayer.style.opacity = '0';
  incomingLayer.style.zIndex = '0';
  viewport.appendChild(incomingLayer);
  // 立即把 #stage 切到入场层，保证外部查询与布局尺寸读取一致
  promoteStageId(incomingLayer);

  await waitLayerReady(incomingStage, 400);
  if (seq !== renderSeq) {
    // 预加载期间又触发了新的切换：丢弃过期入场层
    destroyLayer(incomingLayer);
    return;
  }

  const prevLayer = activeLayer;
  outgoingLayer = prevLayer;
  activeLayer = incomingLayer;
  currentProject = next;
  incomingLayer.style.opacity = '';
  fitAllStages();
  updatePlacementHint(next);

  const def = Transitions.getTransition(effective.type);
  const stopAudioFade = fadeOutAudio(prevLayer, effective.duration);
  let anims = [];
  try {
    anims =
      def.run(prevLayer, incomingLayer, {
        duration: effective.duration,
        easing: effective.easing,
      }) || [];
  } catch {
    anims = [];
  }

  transitionState.lastType = effective.type;
  transitionState.lastDuration = effective.duration;
  transitionState.count += 1;
  transitionState.running = true;

  let finished = false;
  let guardTimer = null;
  const finalize = () => {
    if (finished) return;
    finished = true;
    if (guardTimer) {
      clearTimeout(guardTimer);
      guardTimer = null;
    }
    stopAudioFade();
    anims.forEach((a) => {
      try {
        a.cancel();
      } catch {
        /* 忽略 */
      }
    });
    if (prevLayer && prevLayer !== activeLayer) destroyLayer(prevLayer);
    if (outgoingLayer === prevLayer) outgoingLayer = null;
    clearResetStyles(incomingLayer);
    incomingLayer.classList.add('active');
    transitionState.running = false;
    if (activeTransition && activeTransition.seq === seq) {
      activeTransition = null;
    }
  };

  activeTransition = { seq, cancel: finalize };

  if (!anims.length) {
    finalize();
    return;
  }

  // 兜底定时器：窗口隐藏/被遮挡时 Chromium 会节流动画回调，确保离场层与视频资源必定释放
  await Promise.race([
    Promise.all(
      anims.map((a) => (a && a.finished ? a.finished.catch(() => {}) : Promise.resolve())),
    ),
    new Promise((resolve) => {
      guardTimer = setTimeout(resolve, effective.duration + 120);
    }),
  ]);
  finalize();
}

/** 画布未匹配到显示器区域时给出诊断提示，便于排查排列/缩放设置 */
async function updatePlacementHint(proj) {
  if (!proj || !proj.canvas || proj.canvas.auto) return; // 自动模式恒铺满联合区域，无需匹配
  try {
    const matched = await window.api.matchDisplayRegion(proj.canvas);
    if (matched) return;
    const regions = await window.api.listDisplayRegions();
    const names = regions.map((r) => r.label).join('、') || '未检测到显示器';
    hint.textContent = `画布 ${proj.canvas.width}×${proj.canvas.height} 未匹配显示器区域（检测到：${names}），当前按单屏缩放显示`;
    hint.style.display = 'block';
  } catch {
    /* 忽略诊断失败 */
  }
}

window.addEventListener('resize', fitAllStages);

window.api.getActiveProject().then((p) => render({ project: p, transition: { type: 'none', duration: 0 } }));
window.api.onProjectChanged(render);
