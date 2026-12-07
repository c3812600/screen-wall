'use strict';

const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  nativeImage,
  dialog,
  screen,
  clipboard,
  shell,
} = require('electron');
const path = require('node:path');
const os = require('node:os');
const ConfigStore = require('./config');
const StreamService = require('./streams');
const { WebEditorServer } = require('./web-server');
const { parseAvcCodec, isStreamUrl } = require('./shared/codecs');
const { listTransitions, resolveTransition } = require('./shared/transitions');
const { listDisplayRegions, pickDisplayRegion, describeDisplayLayout } = require('./display');

const SMOKE = process.argv.includes('--smoke-test');
const VERIFY = process.argv.includes('--verify-renderers');
const START_IN_EDITOR = process.argv.includes('--editor');
const HEADLESS = SMOKE || VERIFY;

// 自检模式使用隔离的临时存储：不抢真实配置，也不与运行中的实例争缓存
if (HEADLESS) {
  app.setPath(
    'userData',
    path.join(os.tmpdir(), `screen-wall-${VERIFY ? 'verify' : 'smoke'}-${Date.now()}`),
  );
}

const store = new ConfigStore(app.getPath('userData'));
const streamService = new StreamService();
const webServer = new WebEditorServer({
  store,
  streamService,
  getDisplays: () => screen.getAllDisplays(),
  onProjectChanged: (opts) => broadcastProject(opts),
  onServerChanged: () => updateTrayMenu(),
});

let playerWin = null;
let editorWin = null;
let tray = null;

// 单实例：二次启动时拉起编辑器（自检模式旁路，允许与运行中的实例并存）
const gotLock = HEADLESS ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    openEditor();
  });
}

function windowWebPrefs() {
  return {
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: false,
  };
}

/**
 * 播放器放置：
 * - 找到与画布物理分辨率精确匹配的显示器区域（单屏或无缝拼接）→ 无边框铺满该区域（跨屏）
 * - 无匹配 → 单显示器全屏（回退）
 */
function applyPlayerPlacement() {
  if (HEADLESS || !playerWin || playerWin.isDestroyed()) return;
  const project = store.readActiveProject();
  const canvas = project && project.canvas;

  // 自动模式：铺满全部显示器的联合区域（含方向与错位），1:1 映射
  if (canvas && canvas.auto) {
    const layout = describeDisplayLayout(screen.getAllDisplays());
    if (layout) {
      if (playerWin.isFullScreen()) playerWin.setFullScreen(false);
      playerWin.setBounds(layout.bounds);
      playerWin.setAlwaysOnTop(true);
      return;
    }
  }

  const region = pickDisplayRegion(screen.getAllDisplays(), canvas);
  if (region) {
    if (playerWin.isFullScreen()) playerWin.setFullScreen(false);
    playerWin.setBounds(region.dipBounds);
    playerWin.setAlwaysOnTop(true);
  } else {
    playerWin.setAlwaysOnTop(false);
    if (!playerWin.isFullScreen()) playerWin.setFullScreen(true);
  }
}

/** 启动时的目标显示区域（自动模式 = 联合布局；固定模式 = 匹配的拼接区域） */
function playerStartupRegion() {
  const project = store.readActiveProject();
  const canvas = project && project.canvas;
  if (canvas && canvas.auto) {
    const layout = describeDisplayLayout(screen.getAllDisplays());
    if (layout) return layout.bounds;
    return null;
  }
  const region = pickDisplayRegion(screen.getAllDisplays(), canvas);
  return region ? region.dipBounds : null;
}

function createPlayer() {
  // 先算好最终显示区域再建窗口：避免"隐藏窗口 800×600 先渲染、
  // 真实尺寸后到"导致首帧不可见（启动黑屏）
  const bounds = HEADLESS ? null : playerStartupRegion();
  playerWin = new BrowserWindow({
    show: false,
    fullscreen: !HEADLESS && !bounds,
    ...(bounds ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height } : {}),
    frame: false,
    // 去掉 Windows 隐形边框（WS_THICKFRAME）与缩放框，
    // 否则 setBounds 后实际渲染会整体偏移几个像素
    thickFrame: false,
    resizable: false,
    enableLargerThanScreen: true,
    autoHideMenuBar: true,
    backgroundColor: '#000000',
    title: '屏幕墙',
    webPreferences: windowWebPrefs(),
  });
  const win = playerWin;
  win.loadFile(path.join(__dirname, 'player', 'player.html'));
  win.once('ready-to-show', () => {
    if (!HEADLESS) win.show();
    applyPlayerPlacement();
  });
  // 显示/恢复时重发一次渲染：兜底首次渲染不可见（黑屏）的情况
  win.on('show', () => {
    if (!HEADLESS && playerWin === win && !win.isDestroyed()) {
      win.webContents.send('project:changed', {
        project: store.readActiveProject(),
        transition: { type: 'none', duration: 0 },
      });
    }
  });
  // close 即摘除引用（不等 closed）：showPlayer() 不会拿到正在销毁的窗口，
  // 旧窗口迟到的 closed 也不会误清新窗口的引用
  win.on('close', () => {
    if (playerWin === win) playerWin = null;
  });
  win.on('closed', () => {
    if (playerWin === win) playerWin = null;
  });
  return win;
}

function openEditor() {
  if (editorWin) {
    editorWin.show();
    editorWin.focus();
    return editorWin;
  }
  editorWin = new BrowserWindow({
    show: false,
    width: 1360,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    autoHideMenuBar: true,
    backgroundColor: '#1e1f22',
    title: '屏幕墙 · 编辑器',
    webPreferences: windowWebPrefs(),
  });
  editorWin.loadFile(path.join(__dirname, 'editor', 'editor.html'));
  editorWin.once('ready-to-show', () => {
    if (!HEADLESS) editorWin.show();
  });
  editorWin.on('closed', () => {
    editorWin = null;
    if (!HEADLESS) showPlayer();
  });
  return editorWin;
}

/** 显示播放器：窗口还在则前置，已被关闭则重建（与编辑器行为一致） */
function showPlayer() {
  if (playerWin && !playerWin.isDestroyed()) {
    playerWin.show();
    playerWin.focus();
    return playerWin;
  }
  return createPlayer();
}

function openWebSettings() {
  const existed = !!(editorWin && !editorWin.isDestroyed());
  const win = openEditor();
  if (!win || win.isDestroyed()) return;
  const trigger = () => {
    if (!win.isDestroyed()) win.webContents.send('editor:openWebSettings');
  };
  if (existed && !win.webContents.isLoading()) {
    trigger();
  } else {
    win.webContents.once('did-finish-load', trigger);
  }
}

function updateTrayMenu() {
  if (!tray) return;
  const info = webServer.getInfo();
  const urls = info.urls || [];
  const primaryUrl = info.primaryUrl || '';

  const webItems = [];
  if (primaryUrl) {
    webItems.push({
      label: '在浏览器中打开编辑页',
      click: () => shell.openExternal(primaryUrl),
    });
    if (urls.length <= 1) {
      webItems.push({
        label: `复制局域网地址（${primaryUrl}）`,
        click: () => clipboard.writeText(primaryUrl),
      });
    } else {
      webItems.push({
        label: `局域网地址（${primaryUrl}）`,
        submenu: urls.map((u) => ({
          label: `复制 ${u}`,
          click: () => clipboard.writeText(u),
        })),
      });
    }
  } else {
    webItems.push({ label: '局域网服务启动中…', enabled: false });
  }
  webItems.push({ label: '局域网端口设置…', click: () => openWebSettings() });

  const menu = Menu.buildFromTemplate([
    { label: '编辑…', click: () => openEditor() },
    ...webItems,
    { type: 'separator' },
    { label: '显示播放器', click: () => showPlayer() },
    { type: 'separator' },
    { label: '退出屏幕墙', click: () => app.quit() },
  ]);
  tray.setToolTip(primaryUrl ? `屏幕墙\n局域网编辑：${primaryUrl}` : '屏幕墙');
  tray.setContextMenu(menu);
}

function buildTray() {
  const iconPath = path.join(__dirname, '..', 'assets', 'tray.png');
  let image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) image = nativeImage.createEmpty();
  tray = new Tray(image);
  updateTrayMenu();
  tray.on('double-click', () => openEditor());
}

function broadcastProject(options = {}) {
  const project = store.readActiveProject();
  const transition = resolveTransition({
    override: options.transition,
    project,
    global: store.getTransition(),
  });
  if (playerWin && !playerWin.isDestroyed()) {
    playerWin.webContents.send('project:changed', {
      project,
      transition,
      forceTransition: !!options.forceTransition,
    });
    applyPlayerPlacement();
  }
  webServer.notifyProjectChanged(transition);
}

ipcMain.handle('displays:layout', () => listDisplayRegions(screen.getAllDisplays()));
ipcMain.handle('displays:describe', () => describeDisplayLayout(screen.getAllDisplays()));
ipcMain.handle('displays:match', (_event, canvas) =>
  pickDisplayRegion(screen.getAllDisplays(), canvas),
);
ipcMain.handle('streams:open', (_event, source) => streamService.open(source));

ipcMain.handle('projects:list', () => store.listProjects());
ipcMain.handle('projects:active', () => store.readActiveProject());
ipcMain.handle('projects:load', (_event, id) => store.loadProject(id));
ipcMain.handle('projects:create', (_event, opts) => {
  const project = store.createProject(opts || {});
  store.setActiveProjectId(project.id);
  broadcastProject();
  return project;
});
ipcMain.handle('projects:save', (_event, project) => {
  const saved = store.saveProject(project);
  store.setActiveProjectId(saved.id);
  broadcastProject();
  return saved;
});
ipcMain.handle('projects:setActive', (_event, id, transition) => {
  store.setActiveProjectId(id);
  broadcastProject({ transition, forceTransition: transition != null });
  return store.readActiveProject();
});
ipcMain.handle('transitions:list', () => listTransitions());
ipcMain.handle('settings:getTransition', () => store.getTransition());
ipcMain.handle('settings:setTransition', (_event, t) => store.setTransition(t));

ipcMain.handle('dialog:openMedia', async (_event, type) => {
  // 自检模式返回固定路径，避免弹出真实对话框阻塞自动化
  if (HEADLESS) {
    const ext = type === 'image' ? 'png' : type === 'video' ? 'mp4' : 'html';
    return `C:\\media\\picked-demo.${ext}`;
  }
  const filters =
    type === 'video'
      ? [{ name: '视频', extensions: ['mp4', 'webm', 'mov', 'mkv', 'avi', 'm4v'] }]
      : type === 'image'
        ? [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] }]
        : [
            { name: '网页', extensions: ['html', 'htm'] },
            { name: '所有文件', extensions: ['*'] },
          ];
  const options = {
    properties: ['openFile'],
    filters,
  };
  const result = editorWin
    ? await dialog.showOpenDialog(editorWin, options)
    : await dialog.showOpenDialog(options);
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('web:info', () => webServer.getInfo());
ipcMain.handle('web:setPort', (_event, port) => webServer.changePort(port));
ipcMain.handle('shell:openExternal', (_event, url) => {
  if (/^https?:\/\//i.test(String(url || ''))) return shell.openExternal(url);
  return undefined;
});

ipcMain.on('app:quit', () => app.quit());
ipcMain.on('editor:open', () => openEditor());

/* ---------------- 自检模式 ---------------- */

function startSmoke() {
  setTimeout(() => {
    const ok = Array.isArray(store.listProjects());
    console.log(ok ? 'SMOKE OK' : 'SMOKE FAIL');
    app.exit(ok ? 0 : 1);
  }, 2500);
}

async function startVerify() {
  const problems = [];
  const watch = (win, label) => {
    if (!win) return;
    win.webContents.on('console-message', (event) => {
      const level = event.level ?? event.detail?.level;
      const message = String(event.message ?? event.detail?.message ?? '');
      const isError = level === 3 || level === 'error';
      if (isError || /uncaught|typeerror|referenceerror|is not a function|cannot read/i.test(message)) {
        problems.push(`[${label}] console: ${message}`);
      }
    });
    win.webContents.on('did-fail-load', (_e, code, desc, url) => {
      problems.push(`[${label}] did-fail-load: ${code} ${desc} (${url})`);
    });
    win.webContents.on('render-process-gone', (_e, details) => {
      problems.push(`[${label}] render-process-gone: ${details.reason}`);
    });
  };
  watch(playerWin, 'player');
  watch(editorWin, 'editor');

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const assert = (cond, label) => {
    if (!cond) problems.push(`[assert] ${label}`);
  };

  // 等编辑器 init() 完成
  await wait(2500);

  try {
    // 跨屏匹配算法断言（纯函数，覆盖单屏/拼接/高 DPI/缺口/混合缩放/纵向）
    {
      const two1080 = [
        { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
        { bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
      ];
      const joined = pickDisplayRegion(two1080, { width: 3840, height: 1080 });
      assert(
        !!joined && joined.dipBounds.width === 3840 && joined.dipBounds.height === 1080,
        `双屏拼接 3840×1080 匹配失败: ${JSON.stringify(joined)}`,
      );
      assert(!!pickDisplayRegion(two1080, { width: 1920, height: 1080 }), '单屏 1920×1080 匹配失败');
      assert(pickDisplayRegion(two1080, { width: 2560, height: 1440 }) === null, '尺寸不符时应无匹配');

      const hidpi = [
        { bounds: { x: 0, y: 0, width: 1536, height: 864 }, scaleFactor: 1.25 },
        { bounds: { x: 1536, y: 0, width: 1536, height: 864 }, scaleFactor: 1.25 },
      ];
      assert(!!pickDisplayRegion(hidpi, { width: 3840, height: 1080 }), '高 DPI 拼接匹配失败');

      const gapped = [
        { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
        { bounds: { x: 2000, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
      ];
      assert(pickDisplayRegion(gapped, { width: 3840, height: 1080 }) === null, '存在缺口时不应匹配');

      // 排列偏移 4px（真实环境第二块屏 y=4）应在容差内匹配；大偏移不应匹配
      const nudged = [
        { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
        { bounds: { x: 1920, y: 4, width: 1920, height: 1080 }, scaleFactor: 1 },
      ];
      assert(!!pickDisplayRegion(nudged, { width: 3840, height: 1080 }), '排列偏移 4px 应在容差内匹配');
      const offsetBig = [
        { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
        { bounds: { x: 1920, y: 200, width: 1920, height: 1080 }, scaleFactor: 1 },
      ];
      assert(pickDisplayRegion(offsetBig, { width: 3840, height: 1080 }) === null, '大偏移不应匹配');

      const stacked = [
        { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
        { bounds: { x: 0, y: 1080, width: 1920, height: 1080 }, scaleFactor: 1 },
      ];
      assert(!!pickDisplayRegion(stacked, { width: 1920, height: 2160 }), '纵向拼接匹配失败');

      const regions = listDisplayRegions(two1080);
      assert(regions.length === 3, `双屏应输出 3 个区域（2 单屏 + 1 拼接），实际 ${regions.length}`);

      // 自动模式：联合布局须涵盖方向与错位（横屏 + 竖屏混排场景）
      const layout = describeDisplayLayout([
        { bounds: { x: 0, y: 300, width: 1920, height: 1080 }, scaleFactor: 1 },
        { bounds: { x: 1920, y: 0, width: 1080, height: 1920 }, scaleFactor: 1 },
      ]);
      assert(
        layout && layout.width === 3000 && layout.height === 1920,
        `混排布局联合尺寸应为 3000×1920: ${JSON.stringify(layout)}`,
      );
      assert(
        layout.screens[0].x === 0 && layout.screens[0].y === 300 &&
          layout.screens[1].x === 1920 && layout.screens[1].y === 0,
        `布局坐标归一化错误: ${JSON.stringify(layout.screens)}`,
      );

      // 流媒体：流地址识别与 H.264 codec 解析（avcC → avc1.64001f）
      const fakeInit = Buffer.concat([
        Buffer.from('ftypisom'),
        Buffer.from('avcC'),
        Buffer.from([1, 0x64, 0x00, 0x1f]),
        Buffer.alloc(16),
      ]);
      assert(parseAvcCodec(fakeInit) === 'avc1.64001f', `avcC 解析错误: ${parseAvcCodec(fakeInit)}`);
      assert(parseAvcCodec(Buffer.from('hvcCtest')) === null, '非 H.264 应返回 null');
      assert(
        isStreamUrl('rtsp://admin:pw@192.168.1.1/cam') && isStreamUrl('rtmp://x/y') &&
          !isStreamUrl('C:\\media\\a.mp4') && !isStreamUrl('https://example.com'),
        '流地址识别错误',
      );
    }

    // 正向断言：页面骨架
    const editorDom = await editorWin.webContents.executeJavaScript(`({
      palettes: document.querySelectorAll('.palette-item').length,
      hasCanvas: !!document.getElementById('canvas'),
      hasZoomBar: !!document.getElementById('zoom-bar'),
      hasApi: typeof window.api.saveProject === 'function',
    })`);
    assert(editorDom.palettes === 3, `编辑器组件面板应为 3 项，实际 ${editorDom.palettes}`);
    assert(editorDom.hasCanvas, '编辑器画布不存在');
    assert(editorDom.hasZoomBar, '缩放工具条不存在');
    assert(editorDom.hasApi, 'preload API 未注入');

    // 回归断言：画布显示比例必须等于项目分辨率比例（防 flex 压缩变形）
    const aspect = await editorWin.webContents.executeJavaScript(`(() => {
      const r = document.getElementById('canvas').getBoundingClientRect();
      return { w: r.width, h: r.height };
    })()`);
    assert(aspect.w > 0 && aspect.h > 0, '编辑器画布不可见');
    assert(
      Math.abs(aspect.w / aspect.h - 1920 / 1080) < 0.02,
      `编辑器画布比例失真: ${Math.round(aspect.w)}×${Math.round(aspect.h)}`,
    );

    // 功能断言：滚轮缩放、拖拽平移
    const zoom = await editorWin.webContents.executeJavaScript(`(() => {
      const vp = document.getElementById('viewport');
      const el = document.getElementById('canvas');
      const before = getComputedStyle(el).transform;
      const r = vp.getBoundingClientRect();
      vp.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -120, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
        bubbles: true, cancelable: true,
      }));
      const afterWheel = getComputedStyle(el).transform;
      vp.dispatchEvent(new PointerEvent('pointerdown', {
        button: 0, clientX: r.left + 100, clientY: r.top + 100, bubbles: true, cancelable: true,
      }));
      vp.dispatchEvent(new PointerEvent('pointermove', {
        clientX: r.left + 140, clientY: r.top + 130, bubbles: true, cancelable: true,
      }));
      vp.dispatchEvent(new PointerEvent('pointerup', {
        clientX: r.left + 140, clientY: r.top + 130, bubbles: true, cancelable: true,
      }));
      return { before, afterWheel, afterPan: getComputedStyle(el).transform };
    })()`);
    assert(zoom.afterWheel !== zoom.before, '滚轮缩放未生效');
    assert(zoom.afterPan !== zoom.afterWheel, '拖拽平移未生效');

    // 功能断言：拖放落在鼠标位置、双击直接选素材（HEADLESS 下对话框返回固定路径）
    const dropDbl = await editorWin.webContents.executeJavaScript(`(async () => {
      document.getElementById('zoom-fit').click();
      await new Promise((res) => setTimeout(res, 50));
      const vp = document.getElementById('viewport');
      const r = vp.getBoundingClientRect();
      const dt = new DataTransfer();
      dt.setData('text/plain', JSON.stringify({ kind: 'new', type: 'image' }));
      vp.dispatchEvent(new DragEvent('drop', {
        dataTransfer: dt, clientX: r.left + 200, clientY: r.top + 150,
        bubbles: true, cancelable: true,
      }));
      await new Promise((res) => setTimeout(res, 50));
      const comp = document.querySelector('#canvas .comp');
      // pointerdown 不得被取消：取消会抑制浏览器生成 dblclick（真实环境双击失效的根因）
      const notCancelled = comp.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, cancelable: true, button: 0,
        clientX: r.left + 200, clientY: r.top + 150,
      }));
      comp.dispatchEvent(new PointerEvent('pointerup', {
        bubbles: true, cancelable: true, button: 0,
        clientX: r.left + 200, clientY: r.top + 150,
      }));
      comp.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      await new Promise((res) => setTimeout(res, 150));
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 's', ctrlKey: true, bubbles: true, cancelable: true,
      }));
      await new Promise((res) => setTimeout(res, 300));
      const saved = await window.api.getActiveProject();
      const c = (saved.components || [])[0] || {};
      // 期望坐标 = 编辑器 clientToCanvas 同一公式（初始项目 1920×1080，适应窗口后）
      const vw = vp.clientWidth;
      const vh = vp.clientHeight;
      const s = Math.min((vw - 48) / 1920, (vh - 48) / 1080);
      const ox = (vw - 1920 * s) / 2;
      const oy = (vh - 1080 * s) / 2;
      return {
        notCancelled,
        count: (saved.components || []).length,
        type: c.type,
        x: c.x, y: c.y,
        ex: Math.round((200 - ox) / s - 240),
        ey: Math.round((150 - oy) / s - 135),
        source: c.source,
      };
    })()`);
    assert(dropDbl.notCancelled === true, 'pointerdown 不应被取消（否则浏览器不生成 dblclick）');
    assert(
      dropDbl.count === 1 && dropDbl.type === 'image',
      `拖放后应新增 1 个图片组件: ${JSON.stringify(dropDbl)}`,
    );
    assert(
      Math.abs(dropDbl.x - dropDbl.ex) <= 2 && Math.abs(dropDbl.y - dropDbl.ey) <= 2,
      `拖放位置应落在鼠标处: got ${dropDbl.x},${dropDbl.y} expect ${dropDbl.ex},${dropDbl.ey}`,
    );
    assert(
      String(dropDbl.source).endsWith('picked-demo.png'),
      `双击应直接选素材: ${dropDbl.source}`,
    );

    // 图层断言：新增第二个组件 → 图层面板 2 行；下移一层后该组件变底层（zIndex 归一化 1..n）
    const zTest = await editorWin.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const vp = document.getElementById('viewport');
      const r = vp.getBoundingClientRect();
      const dt = new DataTransfer();
      dt.setData('text/plain', JSON.stringify({ kind: 'new', type: 'image' }));
      vp.dispatchEvent(new DragEvent('drop', {
        dataTransfer: dt, clientX: r.left + 400, clientY: r.top + 300,
        bubbles: true, cancelable: true,
      }));
      await sleep(50);
      const rows = document.querySelectorAll('#layer-list .layer-row').length;
      document.getElementById('p-z-down').click();
      await sleep(50);
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 's', ctrlKey: true, bubbles: true, cancelable: true,
      }));
      await sleep(300);
      const saved = await window.api.getActiveProject();
      const byZ = (saved.components || []).slice().sort((a, b) => a.zIndex - b.zIndex);
      const vw = vp.clientWidth, vh = vp.clientHeight;
      const s = Math.min((vw - 48) / 1920, (vh - 48) / 1080);
      const ox = (vw - 1920 * s) / 2;
      return {
        rows,
        zValues: byZ.map((c) => c.zIndex),
        bottomX: byZ[0] ? byZ[0].x : null,
        expectBottomX: Math.round((400 - ox) / s - 240),
        dump: byZ.map((c) => c.id.slice(-4) + '@x' + c.x + ':z' + c.zIndex).join(' | '),
        sel: (() => {
          const el = document.querySelector('#canvas .comp.selected');
          return el ? el.dataset.id.slice(-4) : null;
        })(),
        dis: document.getElementById('p-z-down').disabled,
      };
    })()`);
    assert(zTest.rows === 2, `图层面板应有 2 行，实际 ${zTest.rows}`);
    assert(zTest.zValues.join(',') === '1,2', `zIndex 应归一化为 1,2，实际 ${zTest.zValues.join(',')}`);
    assert(
      Math.abs(zTest.bottomX - zTest.expectBottomX) <= 2,
      `下移一层后新组件应变底层: ${zTest.bottomX} vs ${zTest.expectBottomX} | dump=${zTest.dump} sel=${zTest.sel} dis=${zTest.dis}`,
    );

    // 锁定断言：锁定后属性禁用、显示标记、拖动不生效
    const lockTest = await editorWin.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const first = document.querySelector('#canvas .comp');
      const id = first.dataset.id;
      const beforeLeft = first.style.left;
      first.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, cancelable: true, button: 0, clientX: 50, clientY: 50,
      }));
      first.dispatchEvent(new PointerEvent('pointerup', {
        bubbles: true, cancelable: true, button: 0, clientX: 50, clientY: 50,
      }));
      await sleep(50);
      document.getElementById('p-lock').click();
      await sleep(80);
      const disabled = document.getElementById('p-x').disabled;
      const lockOn = document.getElementById('p-lock').classList.contains('on');
      const badge = !!document.querySelector('#canvas .comp.locked .lock-badge');
      const layerLockOn = !!document.querySelector('#layer-list .layer-lock.on');
      const cur = document.querySelector('#canvas .comp[data-id="' + id + '"]');
      cur.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, cancelable: true, button: 0, clientX: 300, clientY: 300,
      }));
      cur.dispatchEvent(new PointerEvent('pointermove', {
        bubbles: true, cancelable: true, clientX: 500, clientY: 500,
      }));
      cur.dispatchEvent(new PointerEvent('pointerup', {
        bubbles: true, cancelable: true, clientX: 500, clientY: 500,
      }));
      await sleep(50);
      const afterLeft = document.querySelector('#canvas .comp[data-id="' + id + '"]').style.left;
      return { disabled, lockOn, badge, layerLockOn, beforeLeft, afterLeft };
    })()`);
    assert(
      lockTest.disabled === true && lockTest.lockOn === true,
      `锁定后属性应禁用: ${JSON.stringify(lockTest)}`,
    );
    assert(lockTest.badge && lockTest.layerLockOn, '锁定组件应显示锁定标记并同步图层锁状态');
    assert(
      lockTest.beforeLeft === lockTest.afterLeft,
      `锁定后拖动不应生效: ${lockTest.beforeLeft} -> ${lockTest.afterLeft}`,
    );

    // 快捷键断言：面板点击不添加组件；复制粘贴、撤销、重做
    const kbTest = await editorWin.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const key = (opts) => window.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ bubbles: true, cancelable: true }, opts)));
      const domCount = () => document.querySelectorAll('#canvas .comp').length;
      const before = domCount();
      document.querySelector('.palette-item[data-type="video"]').click();
      await sleep(50);
      const afterClick = domCount();
      const first = document.querySelector('#canvas .comp');
      first.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 40, clientY: 40 }));
      first.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: 40, clientY: 40 }));
      await sleep(30);
      key({ key: 'c', ctrlKey: true });
      key({ key: 'v', ctrlKey: true });
      await sleep(50);
      const afterPaste = domCount();
      key({ key: 'z', ctrlKey: true });
      await sleep(50);
      const afterUndo = domCount();
      key({ key: 'y', ctrlKey: true });
      await sleep(50);
      const afterRedo = domCount();
      return { before, afterClick, afterPaste, afterUndo, afterRedo };
    })()`);
    assert(kbTest.afterClick === kbTest.before, `面板点击不应添加组件: ${JSON.stringify(kbTest)}`);
    assert(kbTest.afterPaste === kbTest.before + 1, `Ctrl+V 应粘贴出新组件: ${JSON.stringify(kbTest)}`);
    assert(kbTest.afterUndo === kbTest.before, `Ctrl+Z 应撤销粘贴: ${JSON.stringify(kbTest)}`);
    assert(kbTest.afterRedo === kbTest.before + 1, `Ctrl+Y 应重做粘贴: ${JSON.stringify(kbTest)}`);

    // 填充模式断言：切换后预览元素 object-fit 同步（选未锁定的图片组件）
    const fitTest = await editorWin.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const comp = document.querySelector('#canvas .comp:not(.locked)');
      const id = comp.dataset.id;
      comp.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 60, clientY: 60 }));
      comp.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: 60, clientY: 60 }));
      await sleep(30);
      document.getElementById('p-fit-contain').click();
      await sleep(30);
      const media = document.querySelector('#canvas .comp[data-id="' + id + '"] img, #canvas .comp[data-id="' + id + '"] video');
      return {
        style: media ? media.style.objectFit : null,
        containOn: document.getElementById('p-fit-contain').classList.contains('on'),
        blockVisible: !document.getElementById('fit-block').hidden,
      };
    })()`);
    assert(
      fitTest.style === 'contain' && fitTest.containOn && fitTest.blockVisible,
      `填充模式切换未生效: ${JSON.stringify(fitTest)}`,
    );

    // 帮助弹窗断言：按钮与 F1 均可打开
    const helpTest = await editorWin.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const dlg = document.getElementById('dlg-help');
      document.getElementById('btn-help').click();
      await sleep(30);
      const openedByButton = dlg.open;
      dlg.close();
      await sleep(30);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F1', bubbles: true, cancelable: true }));
      await sleep(30);
      const openedByKey = dlg.open;
      if (openedByKey) dlg.close();
      return {
        openedByButton,
        openedByKey,
        inToolbar: !!document.querySelector('#toolbar #btn-help'),
        kbdCount: document.querySelectorAll('#dlg-help kbd').length,
      };
    })()`);
    assert(
      helpTest.openedByButton && helpTest.openedByKey && helpTest.inToolbar,
      `快捷键帮助应可打开且入口在工具栏: ${JSON.stringify(helpTest)}`,
    );
    assert(helpTest.kbdCount >= 10, `帮助内容键位标注应齐全: ${JSON.stringify(helpTest)}`);

    // 画布模式断言：自动模式禁用分辨率输入并显示布局信息
    const modeTest = await editorWin.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      document.getElementById('btn-canvas').click();
      await sleep(30);
      document.getElementById('cv-mode-auto').click();
      await sleep(150);
      const disabled = document.getElementById('cv-width').disabled && document.getElementById('cv-height').disabled;
      const autoOn = document.getElementById('cv-mode-auto').classList.contains('on');
      const hint = document.getElementById('cv-screen-hint').textContent;
      document.getElementById('cv-mode-fixed').click();
      await sleep(30);
      const enabled = !document.getElementById('cv-width').disabled;
      document.getElementById('dlg-canvas').close();
      return { disabled, autoOn, hintLen: hint.length, enabled };
    })()`);
    assert(
      modeTest.disabled && modeTest.autoOn && modeTest.hintLen > 5 && modeTest.enabled,
      `画布模式切换未生效: ${JSON.stringify(modeTest)}`,
    );

    // 流服务断言：openStream 返回的地址必须端口就绪且可访问。
    // 回归启动黑屏根因：listen 回调前返回 port 0，渲染端拿失效 URL 无限重试。
    // 此处必须是本进程第一次 openStream（首个流用例），才能覆盖首次调用竞态。
    const streamReady = await editorWin.webContents.executeJavaScript(`(async () => {
      const info = await window.api.openStream('rtsp://127.0.0.1:9/port-check');
      if (!info || !info.url) return null;
      const port = Number(new URL(info.url).port || 0);
      let status = 0;
      try {
        const res = await fetch(info.url);
        status = res.status;
        try { if (res.body) await res.body.cancel(); } catch { /* 忽略 */ }
      } catch {
        status = -1;
      }
      return { port, status };
    })()`);
    assert(
      streamReady && streamReady.port > 0 && streamReady.status === 200,
      `流服务地址未就绪（端口竞态回归）: ${JSON.stringify(streamReady)}`,
    );

    // 流媒体断言：rtsp 来源渲染为流视频（data-stream）且音量设置禁用
    const streamTest = await editorWin.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const vp = document.getElementById('viewport');
      const r = vp.getBoundingClientRect();
      const dt = new DataTransfer();
      dt.setData('text/plain', JSON.stringify({ kind: 'new', type: 'video' }));
      vp.dispatchEvent(new DragEvent('drop', {
        dataTransfer: dt, clientX: r.left + 250, clientY: r.top + 200,
        bubbles: true, cancelable: true,
      }));
      await sleep(60);
      const src = document.getElementById('p-source');
      src.value = 'rtsp://127.0.0.1:9/stream';
      src.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(200);
      const video = document.querySelector('#canvas .comp video');
      return {
        hasVideo: !!video,
        isStream: video ? video.dataset.stream === '1' : false,
        volDisabled: document.getElementById('p-volume').disabled,
      };
    })()`);
    assert(
      streamTest.hasVideo && streamTest.isStream && streamTest.volDisabled,
      `流媒体组件渲染未生效: ${JSON.stringify(streamTest)}`,
    );

    // 功能流程：新建 → 视频 + 网站（页面缩放）保存 → 回读校验
    const flow = await editorWin.webContents.executeJavaScript(`(async () => {
      const created = await window.api.createProject({ name: '流程测试', width: 1000, height: 1000 });
      created.components.push({
        id: 't1', type: 'video', source: 'C:\\\\media\\\\demo.mp4',
        x: 10, y: 20, width: 640, height: 360,
        rotation: 90, mirrorX: true, mirrorY: false, zIndex: 1, locked: true,
        fit: 'fill',
        video: { muted: false, volume: 0.5 }
      });
      created.components.push({
        id: 't2', type: 'website', source: 'https://example.com',
        x: 300, y: 300, width: 800, height: 600,
        rotation: 0, mirrorX: false, mirrorY: false, zIndex: 2,
        web: { zoom: 1.5 }
      });
      const saved = await window.api.saveProject(created);
      const back = await window.api.getActiveProject();
      const c = (back && back.components && back.components[0]) || {};
      const w = (back && back.components && back.components[1]) || {};
      return {
        idKept: saved && saved.id === created.id,
        canvas: !!back && back.canvas.width === 1000 && back.canvas.height === 1000,
        component: c.type === 'video' && c.rotation === 90 && c.mirrorX === true && c.locked === true &&
          c.fit === 'fill' &&
          c.video && c.video.muted === false && c.video.volume === 0.5,
        webZoom: w.type === 'website' && w.web && w.web.zoom === 1.5,
      };
    })()`);
    assert(flow.idKept, '保存后项目 id 应保持一致');
    assert(flow.canvas, '画布分辨率回读不符');
    assert(flow.component, '组件属性（旋转/镜像/音量）回读不符');
    assert(flow.webZoom, '网站页面缩放回读不符');

    // 回归断言：active 指向不存在的项目时，应回退到最近保存的项目
    const fallback = await editorWin.webContents.executeJavaScript(`(async () => {
      await window.api.setActiveProject('no-such-project-id');
      const p = await window.api.getActiveProject();
      return { name: p && p.name };
    })()`);
    assert(fallback.name === '流程测试', `无效 active 应回退到最近项目，实际 ${fallback.name}`);

    // 播放器应收到 project:changed：2 个组件、iframe 缩放生效、画布比例 1:1
    await wait(600);
    const playerDom = await playerWin.webContents.executeJavaScript(`(() => {
      const r = document.getElementById('stage').getBoundingClientRect();
      const f = document.querySelector('#stage iframe');
      const v = document.querySelector('#stage video');
      return {
        comps: document.querySelectorAll('#stage .comp').length,
        hasVideo: !!v,
        videoFit: v ? v.style.objectFit : null,
        iframe: f ? { transform: f.style.transform, width: parseFloat(f.style.width) } : null,
        aspect: r.height > 0 ? r.width / r.height : 0,
      };
    })()`);
    assert(playerDom.comps === 2, `播放器应渲染 2 个组件，实际 ${playerDom.comps}`);
    assert(playerDom.hasVideo, '播放器未渲染 video 元素');
    assert(playerDom.videoFit === 'fill', `播放器视频填充模式应为 fill，实际 ${playerDom.videoFit}`);
    assert(
      playerDom.iframe && playerDom.iframe.transform === 'scale(1.5)' &&
        Math.abs(playerDom.iframe.width - 100 / 1.5) < 0.01,
      `播放器 iframe 页面缩放未生效: ${JSON.stringify(playerDom.iframe)}`,
    );
    assert(
      Math.abs(playerDom.aspect - 1) < 0.02,
      `播放器画布比例失真: ${playerDom.aspect.toFixed(3)}`,
    );

    // 播放器映射模式：窗口≈画布 → 精确填满（坐标 1:1）；差异大 → 等比缩放
    playerWin.setBounds({ x: 0, y: 0, width: 1000, height: 1000 });
    await wait(300);
    const fill = await playerWin.webContents.executeJavaScript(`(() => {
      const r = document.getElementById('stage').getBoundingClientRect();
      return { w: r.width, h: r.height };
    })()`);
    assert(
      Math.abs(fill.w - 1000) <= 2 && Math.abs(fill.h - 1000) <= 2,
      `窗口≈画布时应精确填满: ${JSON.stringify(fill)}`,
    );
    playerWin.setBounds({ x: 0, y: 0, width: 1000, height: 500 });
    await wait(300);
    const boxed = await playerWin.webContents.executeJavaScript(`(() => {
      const r = document.getElementById('stage').getBoundingClientRect();
      return { w: r.width, h: r.height };
    })()`);
    assert(
      Math.abs(boxed.w - 500) <= 2 && Math.abs(boxed.h - 500) <= 2,
      `窗口差异大时应等比缩放: ${JSON.stringify(boxed)}`,
    );

    // 自动模式：保存回读 + 播放器按窗口精确铺满（与画布尺寸不同也 1:1 映射）
    const autoFlow = await editorWin.webContents.executeJavaScript(`(async () => {
      const created = await window.api.createProject({ name: '自动布局', width: 1200, height: 300 });
      created.canvas = {
        width: 1200, height: 300, auto: true,
        layout: { width: 1200, height: 300, screens: [{ x: 0, y: 0, width: 1200, height: 300, label: '显示器1' }] },
      };
      created.components.push({
        id: 'a1', type: 'image', source: 'x.png',
        x: 0, y: 0, width: 100, height: 100,
        rotation: 0, mirrorX: false, mirrorY: false, zIndex: 1, fit: 'cover',
      });
      await window.api.saveProject(created);
      const back = await window.api.getActiveProject();
      return back.canvas;
    })()`);
    assert(
      autoFlow.auto === true && autoFlow.layout && autoFlow.layout.screens.length === 1 && autoFlow.width === 1200,
      `自动布局保存回读不符: ${JSON.stringify(autoFlow)}`,
    );
    await wait(500);
    const autoStage = await playerWin.webContents.executeJavaScript(`(() => {
      const r = document.getElementById('stage').getBoundingClientRect();
      return { w: r.width, h: r.height, vw: window.innerWidth, vh: window.innerHeight };
    })()`);
    assert(
      Math.abs(autoStage.w - autoStage.vw) <= 2 && Math.abs(autoStage.h - autoStage.vh) <= 2,
      `自动模式应按窗口精确铺满: ${JSON.stringify(autoStage)}`,
    );

    // 回归断言：关闭播放器后「显示播放器」应能重建窗口（用返回的新窗口，不碰垂死旧窗口）
    playerWin.close();
    await wait(300);
    const rebuilt = showPlayer();
    await wait(1500);
    const revived =
      rebuilt && !rebuilt.isDestroyed()
        ? await rebuilt.webContents.executeJavaScript(`!!document.getElementById('stage')`)
        : false;
    assert(revived, '关闭播放器后应能通过托盘重建');

    // 局域网 Web 编辑器断言：静态页、REST API、素材上传/Range/防越权、流代理、真实浏览器端保存热更新、端口切换
    {
      const webInfo = webServer.getInfo();
      assert(webInfo.port > 0 && webInfo.localUrl, `Web 服务未就绪: ${JSON.stringify(webInfo)}`);
      const base = webInfo.localUrl;

      // 静态页面与基础信息
      const htmlRes = await fetch(`${base}/`);
      const htmlText = await htmlRes.text();
      assert(
        htmlRes.status === 200 && htmlText.includes('web-api.js') && htmlText.includes('editor.js'),
        `Web 编辑页加载失败: HTTP ${htmlRes.status}`,
      );
      const infoRes = await fetch(`${base}/api/info`);
      const infoJson = await infoRes.json();
      assert(
        infoRes.status === 200 && infoJson.port === webInfo.port && Array.isArray(infoJson.urls),
        `Web 信息接口异常: ${JSON.stringify(infoJson)}`,
      );

      // 素材上传 + 正常预览 + Range 请求 + 越权拦截
      const sampleBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const upRes = await fetch(`${base}/api/media/upload`, {
        method: 'POST',
        headers: {
          'X-Filename': encodeURIComponent('测试图片.png'),
          'Content-Type': 'image/png',
        },
        body: sampleBytes,
      });
      const upJson = await upRes.json();
      assert(
        upRes.status === 200 && upJson.path && upJson.url && upJson.size === sampleBytes.length,
        `素材上传失败: ${upRes.status} ${JSON.stringify(upJson)}`,
      );
      const fileRes = await fetch(`${base}${upJson.url}`);
      const fileBuf = Buffer.from(await fileRes.arrayBuffer());
      assert(
        fileRes.status === 200 && fileBuf.equals(sampleBytes),
        `上传素材回读不符: HTTP ${fileRes.status} len=${fileBuf.length}`,
      );
      const rangeRes = await fetch(`${base}${upJson.url}`, { headers: { Range: 'bytes=0-3' } });
      const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
      assert(
        rangeRes.status === 206 && rangeBuf.length === 4 && rangeBuf[0] === 0x89,
        `素材 Range 预览失败: HTTP ${rangeRes.status} len=${rangeBuf.length}`,
      );
      const denyRes = await fetch(
        `${base}/api/media/file?path=${encodeURIComponent(path.join(__dirname, '..', 'package.json'))}`,
      );
      assert(denyRes.status === 403, `非白名单文件应返回 403，实际 ${denyRes.status}`);

      // RTSP 流代理接口
      const stOpen = await fetch(`${base}/api/streams/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'rtsp://127.0.0.1:9/web-stream-check' }),
      });
      const stInfo = await stOpen.json();
      assert(
        stOpen.status === 200 && stInfo && String(stInfo.url).startsWith('/api/streams/s/'),
        `Web 流代理地址异常: ${JSON.stringify(stInfo)}`,
      );
      const stFeed = await fetch(`${base}${stInfo.url}`);
      assert(stFeed.status === 200, `Web 流转发应返回 200，实际 ${stFeed.status}`);
      try {
        if (stFeed.body) await stFeed.body.cancel();
      } catch {
        /* 忽略 */
      }

      // 真实浏览器窗口（无 preload，纯走 web-api.js）：加载编辑器、保存项目并触发播放器热更新
      const webWin = new BrowserWindow({
        show: false,
        width: 1280,
        height: 800,
        webPreferences: { contextIsolation: true, nodeIntegration: false },
      });
      watch(webWin, 'web-editor');
      await webWin.loadURL(`${base}/`);
      await wait(1200);
      const webCheck = await webWin.webContents.executeJavaScript(`(async () => {
        const isWeb = !!window.api && window.api.isWeb === true;
        const badgeVisible = !document.getElementById('web-badge').hidden;
        const quitHidden = document.getElementById('btn-quit').hidden;
        const browseText = document.getElementById('p-browse').textContent;
        const created = await window.api.createProject({ name: 'Web局域网项目', width: 1280, height: 720 });
        created.components.push({
          id: 'w1', type: 'image', source: ${JSON.stringify(upJson.path)},
          x: 20, y: 30, width: 300, height: 200,
          rotation: 0, mirrorX: false, mirrorY: false, zIndex: 1, fit: 'contain',
        });
        await window.api.saveProject(created);
        return { isWeb, badgeVisible, quitHidden, browseText };
      })()`);
      assert(
        webCheck.isWeb && webCheck.badgeVisible && webCheck.quitHidden && webCheck.browseText === '上传…',
        `Web 编辑器界面状态异常: ${JSON.stringify(webCheck)}`,
      );
      await wait(500);
      const syncedPlayer =
        rebuilt && !rebuilt.isDestroyed()
          ? await rebuilt.webContents.executeJavaScript(`({
              comps: document.querySelectorAll('#stage .comp').length,
              hasImg: !!document.querySelector('#stage img'),
            })`)
          : null;
      assert(
        syncedPlayer && syncedPlayer.comps === 1 && syncedPlayer.hasImg,
        `Web 端保存后播放器应实时热更新: ${JSON.stringify(syncedPlayer)}`,
      );
      webWin.close();

      // 端口切换校验：非法端口返回 400；合法新端口可切换并持久化
      const badPortRes = await fetch(`${base}/api/settings/web-port`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ port: 80 }),
      });
      assert(badPortRes.status === 400, `非法端口应返回 400，实际 ${badPortRes.status}`);

      const newPort = webInfo.port === 18899 ? 18898 : 18899;
      const chgRes = await fetch(`${base}/api/settings/web-port`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ port: newPort }),
      });
      const chgJson = await chgRes.json();
      assert(
        chgRes.status === 200 && chgJson.port === newPort && store.getWebPort() === newPort,
        `端口切换失败: ${chgRes.status} ${JSON.stringify(chgJson)}`,
      );
      const newPing = await fetch(`http://127.0.0.1:${newPort}/api/info`);
      assert(newPing.status === 200, `新端口 ${newPort} 未正常响应: HTTP ${newPing.status}`);

      // WebSocket 远程控制断言：连接、获取项目列表、按 ID 与按名称切换、热更新播放器、事件推送与错误校验
      const wsResult = await editorWin.webContents.executeJavaScript(`(async () => {
        const ws = new WebSocket('ws://127.0.0.1:${newPort}/ws');
        const events = [];
        const pending = new Map();
        ws.addEventListener('message', (ev) => {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'response' && msg.id && pending.has(msg.id)) {
            const fn = pending.get(msg.id);
            pending.delete(msg.id);
            fn(msg);
          } else {
            events.push(msg);
          }
        });
        await new Promise((resolve, reject) => {
          ws.addEventListener('open', resolve, { once: true });
          ws.addEventListener('error', () => reject(new Error('ws open error')), { once: true });
        });
        const call = (payload) => new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('ws timeout: ' + payload.action)), 4000);
          pending.set(payload.id, (res) => { clearTimeout(t); resolve(res); });
          ws.send(JSON.stringify(payload));
        });
        await new Promise((r) => setTimeout(r, 150));

        const listRes = await call({ id: 'l1', action: 'projects.list' });
        const target = (listRes.data?.projects || []).find((p) => p.name === '流程测试');
        const swById = target
          ? await call({ id: 's1', action: 'projects.switch', projectId: target.id })
          : null;
        await new Promise((r) => setTimeout(r, 150));
        const swBad = await call({ id: 's2', action: 'projects.switch', projectId: 'no-such-id' });
        const pingRes = await call({ id: 'p1', action: 'ping' });
        const swByName = await call({ id: 's3', action: 'projects.switch', name: 'Web局域网项目' });
        await new Promise((r) => setTimeout(r, 150));
        ws.close();
        return {
          connectedEvent: events.some((e) => e.type === 'event' && e.event === 'connected'),
          changedCount: events.filter((e) => e.type === 'event' && e.event === 'project.changed').length,
          listOk: !!listRes.ok && (listRes.data?.projects || []).length >= 2,
          swByIdOk: !!(swById && swById.ok && swById.data?.project?.name === '流程测试'),
          swBadRejected: swBad.ok === false,
          pingOk: !!pingRes.ok,
          swByNameOk: !!(swByName && swByName.ok && swByName.data?.project?.name === 'Web局域网项目'),
        };
      })()`);
      assert(wsResult.connectedEvent, `WS 连接事件未收到: ${JSON.stringify(wsResult)}`);
      assert(wsResult.listOk, `WS projects.list 失败: ${JSON.stringify(wsResult)}`);
      assert(wsResult.swByIdOk, `WS 按 projectId 切换失败: ${JSON.stringify(wsResult)}`);
      assert(wsResult.swBadRejected, `WS 不存在的项目应返回 ok:false: ${JSON.stringify(wsResult)}`);
      assert(wsResult.pingOk, `WS ping 失败: ${JSON.stringify(wsResult)}`);
      assert(wsResult.swByNameOk, `WS 按 name 切换失败: ${JSON.stringify(wsResult)}`);
      assert(wsResult.changedCount >= 2, `WS 应收到 project.changed 广播事件: ${JSON.stringify(wsResult)}`);

      // 验证通过 WS 切回「流程测试」时播放器 DOM 实时切换到 2 个组件 + 转场框架断言
      const trApi = await (await fetch(`http://127.0.0.1:${newPort}/api/transitions`)).json();
      assert(
        Array.isArray(trApi.transitions) && trApi.transitions.length >= 11,
        `内置转场数量应不少于 11 个，实际 ${trApi.transitions?.length}`,
      );
      const setTrRes = await fetch(`http://127.0.0.1:${newPort}/api/settings/transition`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'wipe-left', duration: 250 }),
      });
      const setTrJson = await setTrRes.json();
      assert(
        setTrRes.status === 200 && setTrJson.type === 'wipe-left' && setTrJson.duration === 250,
        `全局转场保存失败: ${JSON.stringify(setTrJson)}`,
      );

      // 编辑器「转场效果」弹窗与实时预览断言
      const trDlg = await editorWin.webContents.executeJavaScript(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        document.getElementById('btn-transition').click();
        await sleep(120);
        const dlg = document.getElementById('dlg-transition');
        const opts = document.querySelectorAll('#tr-type option').length;
        const opened = dlg.open;
        if (opened) dlg.close();
        return { opened, opts };
      })()`);
      assert(trDlg.opened && trDlg.opts >= 11, `转场设置弹窗异常: ${JSON.stringify(trDlg)}`);

      // WS transitions.list、非法转场拦截、以及动态指定 slide-left 切回「流程测试」
      const swPlayerCheck = await editorWin.webContents.executeJavaScript(`(async () => {
        const ws = new WebSocket('ws://127.0.0.1:${newPort}/ws');
        const pending = new Map();
        ws.addEventListener('message', (ev) => {
          const m = JSON.parse(ev.data);
          if (m.type === 'response' && m.id && pending.has(m.id)) {
            const fn = pending.get(m.id);
            pending.delete(m.id);
            fn(m);
          }
        });
        await new Promise((resolve, reject) => {
          ws.addEventListener('open', resolve, { once: true });
          ws.addEventListener('error', () => reject(new Error('ws open error')), { once: true });
        });
        const call = (p) => new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('ws timeout')), 4000);
          pending.set(p.id, (r) => { clearTimeout(t); resolve(r); });
          ws.send(JSON.stringify(p));
        });
        const tl = await call({ id: 'tl', action: 'transitions.list' });
        const badTr = await call({ id: 'bt', action: 'projects.switch', name: '流程测试', transition: 'no-such-fx' });
        const okSw = await call({
          id: 'fin',
          action: 'projects.switch',
          name: '流程测试',
          transition: { type: 'slide-left', duration: 220 },
        });
        ws.close();
        return {
          tlOk: !!tl.ok && (tl.data?.transitions || []).length >= 11 && tl.data?.defaultTransition?.type === 'wipe-left',
          badTrRejected: badTr.ok === false,
          swOk: !!okSw.ok && okSw.data?.transition?.type === 'slide-left',
        };
      })()`);
      assert(swPlayerCheck.tlOk, `WS transitions.list 失败: ${JSON.stringify(swPlayerCheck)}`);
      assert(swPlayerCheck.badTrRejected, `WS 非法转场应返回 ok:false: ${JSON.stringify(swPlayerCheck)}`);
      assert(swPlayerCheck.swOk, `WS 指定 slide-left 切换失败: ${JSON.stringify(swPlayerCheck)}`);

      await wait(900);
      const wsPlayerDom =
        rebuilt && !rebuilt.isDestroyed()
          ? await rebuilt.webContents.executeJavaScript(`({
              comps: document.querySelectorAll('#stage .comp').length,
              layers: document.querySelectorAll('.stage-layer').length,
              tr: window.__playerTransitionState,
            })`)
          : null;
      assert(
        wsPlayerDom && wsPlayerDom.comps === 2 && wsPlayerDom.layers === 1,
        `WS 转场结束后播放器应保留 1 个舞台层且含 2 个组件: ${JSON.stringify(wsPlayerDom)}`,
      );
      assert(
        wsPlayerDom && wsPlayerDom.tr && wsPlayerDom.tr.lastType === 'slide-left' && !wsPlayerDom.tr.running,
        `播放器应已执行完成 slide-left 转场: ${JSON.stringify(wsPlayerDom)}`,
      );
    }
  } catch (err) {
    problems.push(`[verify] 执行断言时抛错: ${err && (err.stack || err.message)}`);
  }

  if (problems.length) {
    console.log('VERIFY FAIL');
    for (const p of problems) console.log(' -', p);
    app.exit(1);
  } else {
    console.log('VERIFY OK');
    app.exit(0);
  }
}

app.whenReady().then(async () => {
  store.ensure();
  buildTray();
  try {
    await webServer.start(HEADLESS ? 0 : store.getWebPort());
  } catch (err) {
    console.error('web server start failed:', err);
  }
  createPlayer();

  const active = store.readActiveProject();
  if (!active || START_IN_EDITOR) openEditor();

  if (VERIFY) startVerify();
  else if (SMOKE) startSmoke();
});

app.on('before-quit', () => {
  webServer.stop();
});

// 常驻托盘：关闭所有窗口也不退出
app.on('window-all-closed', () => {});
