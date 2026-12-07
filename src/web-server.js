'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { listDisplayRegions, pickDisplayRegion, describeDisplayLayout } = require('./display');
const { acceptWebSocket } = require('./ws');
const {
  listTransitions,
  hasTransition,
  resolveTransition,
} = require('./shared/transitions');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
};

const MEDIA_EXTS = new Set([
  '.mp4', '.webm', '.mov', '.mkv', '.avi', '.m4v',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg',
  '.html', '.htm',
]);

const STATIC_ROUTES = {
  '/': path.join(__dirname, 'editor', 'editor.html'),
  '/index.html': path.join(__dirname, 'editor', 'editor.html'),
  '/editor.html': path.join(__dirname, 'editor', 'editor.html'),
  '/editor.css': path.join(__dirname, 'editor', 'editor.css'),
  '/editor.js': path.join(__dirname, 'editor', 'editor.js'),
  '/web-api.js': path.join(__dirname, 'editor', 'web-api.js'),
  '/shared/codecs.js': path.join(__dirname, 'shared', 'codecs.js'),
  '/shared/stream.js': path.join(__dirname, 'shared', 'stream.js'),
  '/shared/transitions.js': path.join(__dirname, 'shared', 'transitions.js'),
};

const MAX_JSON_BYTES = 5 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

function isVirtualAdapter(name) {
  return /vethernet|wsl|virtual|vmware|vbox|docker|hyper-v|loopback|tailscale|zerotier/i.test(
    String(name || ''),
  );
}

function ipPriority(ip, ifaceName) {
  let score = 0;
  if (isVirtualAdapter(ifaceName)) score += 100;
  if (/^192\.168\./.test(ip)) score += 1;
  else if (/^10\./.test(ip)) score += 2;
  else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) score += 3;
  else score += 10;
  return score;
}

/** 列出本机可用的局域网 IPv4 地址（优先物理网卡私网段） */
function listLanIps() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    for (const info of entries || []) {
      const isV4 = info.family === 'IPv4' || info.family === 4;
      if (!isV4 || info.internal) continue;
      if (/^169\.254\./.test(info.address)) continue;
      candidates.push({ ip: info.address, score: ipPriority(info.address, name) });
    }
  }
  candidates.sort((a, b) => a.score - b.score || a.ip.localeCompare(b.ip));
  const seen = new Set();
  const ips = [];
  for (const c of candidates) {
    if (!seen.has(c.ip)) {
      seen.add(c.ip);
      ips.push(c.ip);
    }
  }
  return ips;
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_JSON_BYTES) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('JSON 格式无效'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sanitizeUploadFilename(rawName) {
  let decoded = String(rawName || '').trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    /* 保留原值 */
  }
  const baseName = path.basename(decoded.replace(/\\/g, '/'));
  const ext = path.extname(baseName).toLowerCase();
  if (!MEDIA_EXTS.has(ext)) return null;
  const stem = path
    .basename(baseName, ext)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 48) || 'media';
  const stamp = Date.now().toString(36);
  const rand = crypto.randomBytes(3).toString('hex');
  return `${stamp}-${rand}-${stem}${ext}`;
}

function serveFileWithRange(req, res, filePath) {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.statusCode = 404;
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const size = stat.size;
    const range = req.headers.range;

    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
      if (!m) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        res.end();
        return;
      }
      let start = m[1] ? Number(m[1]) : 0;
      let end = m[2] ? Number(m[2]) : size - 1;
      if (!m[1] && m[2]) {
        start = Math.max(0, size - Number(m[2]));
        end = size - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        res.end();
        return;
      }
      end = Math.min(end, size - 1);
      res.writeHead(206, {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': end - start + 1,
        'Cache-Control': 'no-cache',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) res.statusCode = 500;
        res.end();
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Content-Length': size,
      'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
    stream.pipe(res);
  });
}

/**
 * 局域网 Web 编辑器服务：
 * - 复用 src/editor/ 静态页面，提供 REST API 与实时预览代理
 * - 素材上传到 store.mediaDir（主控机本地文件），播放器可直接播放
 * - 媒体预览支持 HTTP Range，仅允许访问上传目录与项目引用路径
 */
class WebEditorServer {
  constructor({ store, streamService, getDisplays, onProjectChanged, onServerChanged }) {
    this.store = store;
    this.streamService = streamService;
    this.getDisplays = getDisplays;
    this.onProjectChanged = onProjectChanged || (() => {});
    this.onServerChanged = onServerChanged || (() => {});
    this.server = null;
    this.sockets = new Set();
    this.wsClients = new Set();
    this._wsHeartbeat = null;
    this.port = 0;
    this.fallbackFrom = null;
  }

  _startHeartbeat() {
    if (this._wsHeartbeat) return;
    this._wsHeartbeat = setInterval(() => {
      for (const ws of this.wsClients) {
        if (!ws.alive) {
          ws.close(1001, 'Heartbeat timeout');
          this.wsClients.delete(ws);
          continue;
        }
        ws.alive = false;
        ws.ping();
      }
    }, 30000);
    if (typeof this._wsHeartbeat.unref === 'function') this._wsHeartbeat.unref();
  }

  _stopHeartbeat() {
    if (this._wsHeartbeat) {
      clearInterval(this._wsHeartbeat);
      this._wsHeartbeat = null;
    }
  }

  _projectSummary(p, activeId) {
    if (!p) return null;
    return {
      id: p.id,
      name: p.name,
      canvas: p.canvas,
      transition: p.transition || null,
      componentCount:
        typeof p.componentCount === 'number'
          ? p.componentCount
          : Array.isArray(p.components)
            ? p.components.length
            : 0,
      updatedAt: p.updatedAt,
      active: p.id === activeId,
    };
  }

  /** 向所有已连接的第三方 WebSocket 客户端广播当前激活项目变更 */
  notifyProjectChanged(transition) {
    if (!this.wsClients.size) return;
    const active = this.store.readActiveProject();
    const activeId = active ? active.id : null;
    const payload = {
      type: 'event',
      event: 'project.changed',
      data: {
        activeProjectId: activeId,
        project: this._projectSummary(active, activeId),
        transition:
          transition ||
          resolveTransition({ project: active, global: this.store.getTransition() }),
      },
    };
    for (const ws of this.wsClients) {
      ws.sendJson(payload);
    }
  }

  _handleUpgrade(req, socket, head) {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      pathname = '/';
    }
    if (pathname !== '/ws' && pathname !== '/ws/') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return;

    this.wsClients.add(ws);
    ws.on('close', () => this.wsClients.delete(ws));
    ws.on('message', (raw) => this._handleWsMessage(ws, raw));

    const active = this.store.readActiveProject();
    ws.sendJson({
      type: 'event',
      event: 'connected',
      data: {
        activeProjectId: active ? active.id : null,
        actions: ['projects.list', 'projects.active', 'projects.switch', 'transitions.list', 'ping'],
      },
    });
  }

  _handleWsMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      ws.sendJson({
        type: 'response',
        id: null,
        action: null,
        ok: false,
        error: '消息必须为有效的 JSON 字符串',
      });
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      ws.sendJson({
        type: 'response',
        id: null,
        action: null,
        ok: false,
        error: '消息必须为 JSON 对象',
      });
      return;
    }

    const reqId = msg.id ?? null;
    const action = String(msg.action || msg.type || '').trim();
    const replyOk = (data) => ws.sendJson({ type: 'response', id: reqId, action, ok: true, data });
    const replyErr = (error) =>
      ws.sendJson({ type: 'response', id: reqId, action, ok: false, error });

    if (action === 'ping') {
      replyOk({ time: new Date().toISOString() });
      return;
    }

    if (action === 'projects.list' || action === 'list') {
      const active = this.store.readActiveProject();
      const activeId = active ? active.id : null;
      const projects = this.store.listProjects().map((p) => this._projectSummary(p, activeId));
      replyOk({ activeProjectId: activeId, projects });
      return;
    }

    if (action === 'projects.active' || action === 'active') {
      const active = this.store.readActiveProject();
      const activeId = active ? active.id : null;
      replyOk({
        activeProjectId: activeId,
        project: this._projectSummary(active, activeId),
      });
      return;
    }

    if (action === 'transitions.list') {
      replyOk({
        defaultTransition: this.store.getTransition(),
        transitions: listTransitions(),
      });
      return;
    }

    if (action === 'projects.switch' || action === 'projects.activate' || action === 'switch') {
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      const rawProjectId = msg.projectId ?? params.projectId ?? params.id;
      const rawName = msg.name ?? params.name;
      const rawTransition = msg.transition ?? params.transition;
      let target = null;

      if (rawTransition != null) {
        const tType =
          typeof rawTransition === 'string'
            ? rawTransition.trim()
            : rawTransition && typeof rawTransition === 'object' && rawTransition.type != null
              ? String(rawTransition.type).trim()
              : '';
        if (tType && !hasTransition(tType)) {
          replyErr(`不支持的转场效果: ${tType}`);
          return;
        }
      }

      if (rawProjectId != null && String(rawProjectId).trim()) {
        const pid = String(rawProjectId).trim();
        if (/[\\/]|\.\./.test(pid)) {
          replyErr('无效的项目 ID');
          return;
        }
        target = this.store.loadProject(pid);
        if (!target) {
          replyErr('项目不存在');
          return;
        }
      } else if (rawName != null && String(rawName).trim()) {
        const name = String(rawName).trim();
        const found = this.store.listProjects().find((p) => p.name === name);
        if (!found) {
          replyErr(`未找到名称为「${name}」的项目`);
          return;
        }
        target = this.store.loadProject(found.id);
        if (!target) {
          replyErr('项目不存在');
          return;
        }
      } else {
        replyErr('请提供 projectId 或 name 参数');
        return;
      }

      const effective = resolveTransition({
        override: rawTransition,
        project: target,
        global: this.store.getTransition(),
      });
      this.store.setActiveProjectId(target.id);
      replyOk({
        activeProjectId: target.id,
        project: this._projectSummary(target, target.id),
        transition: effective,
      });
      this.onProjectChanged({
        transition: rawTransition != null ? effective : undefined,
        forceTransition: rawTransition != null,
      });
      return;
    }

    replyErr(`不支持的指令: ${action || '(空)'}`);
  }

  _bind(port) {
    return new Promise((resolve, reject) => {
      const sockets = new Set();
      const srv = http.createServer((req, res) => {
        this._handleRequest(req, res).catch((err) => {
          const status = err && err.status ? err.status : 500;
          if (!res.headersSent) {
            sendJson(res, status, { error: err?.message || '服务器内部错误' });
          } else {
            res.end();
          }
        });
      });
      srv.on('upgrade', (req, socket, head) => this._handleUpgrade(req, socket, head));
      srv.on('connection', (sock) => {
        sockets.add(sock);
        sock.on('close', () => sockets.delete(sock));
      });
      srv.once('error', (err) => reject(err));
      srv.listen(port, '0.0.0.0', () => {
        const actualPort = srv.address().port;
        resolve({ server: srv, sockets, port: actualPort });
      });
    });
  }

  _closeInstance(srv, sockets) {
    if (!srv) return Promise.resolve();
    return new Promise((resolve) => {
      srv.close(() => resolve());
      for (const sock of sockets || []) {
        try {
          sock.destroy();
        } catch {
          /* 忽略 */
        }
      }
    });
  }

  /** 启动服务：指定端口冲突时自动回退到随机可用端口，确保局域网编辑可用 */
  async start(port) {
    if (this.server) return this.getInfo();
    const target = Number.isInteger(port) && port >= 0 ? port : this.store.getWebPort();
    let bound;
    let fallbackFrom = null;
    try {
      bound = await this._bind(target);
    } catch (err) {
      if (target !== 0 && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
        fallbackFrom = target;
        bound = await this._bind(0);
      } else {
        throw err;
      }
    }
    this.server = bound.server;
    this.sockets = bound.sockets;
    this.port = bound.port;
    this.fallbackFrom = fallbackFrom;
    this._startHeartbeat();
    this.onServerChanged(this.getInfo());
    return this.getInfo();
  }

  /** 切换监听端口并持久化到 settings.json；若新端口冲突则保持原服务不受影响 */
  async changePort(nextPort) {
    const port = Math.round(Number(nextPort));
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw Object.assign(new Error('端口必须在 1024–65535 之间'), { status: 400 });
    }
    if (port === this.port && !this.fallbackFrom) {
      this.store.setWebPort(port);
      return this.getInfo();
    }

    let bound;
    try {
      bound = await this._bind(port);
    } catch (err) {
      if (err.code === 'EADDRINUSE') {
        throw Object.assign(new Error(`端口 ${port} 已被占用`), { status: 409 });
      }
      if (err.code === 'EACCES') {
        throw Object.assign(new Error(`无权监听端口 ${port}`), { status: 403 });
      }
      throw err;
    }

    const oldServer = this.server;
    const oldSockets = this.sockets;
    this.server = bound.server;
    this.sockets = bound.sockets;
    this.port = bound.port;
    this.fallbackFrom = null;
    this.store.setWebPort(port);
    const info = this.getInfo();
    this.onServerChanged(info);

    // 延迟关闭旧监听：让触发切换端口的 HTTP 响应能够完整返回给浏览器
    setTimeout(() => {
      this._closeInstance(oldServer, oldSockets);
    }, 250);
    return info;
  }

  async stop() {
    this._stopHeartbeat();
    for (const ws of this.wsClients) {
      ws.close(1001, 'Server shutting down');
    }
    this.wsClients.clear();
    const srv = this.server;
    const socks = this.sockets;
    this.server = null;
    this.sockets = new Set();
    this.port = 0;
    await this._closeInstance(srv, socks);
  }

  getUrls() {
    if (!this.port) return [];
    const ips = listLanIps();
    const urls = ips.map((ip) => `http://${ip}:${this.port}`);
    if (!urls.length) urls.push(`http://127.0.0.1:${this.port}`);
    return urls;
  }

  getInfo() {
    const urls = this.getUrls();
    const wsUrls = urls.map((u) => `${u.replace(/^http/i, 'ws')}/ws`);
    return {
      port: this.port,
      configuredPort: this.store.getWebPort(),
      fallbackFrom: this.fallbackFrom,
      urls,
      primaryUrl: urls[0] || (this.port ? `http://127.0.0.1:${this.port}` : ''),
      localUrl: this.port ? `http://127.0.0.1:${this.port}` : '',
      wsUrls,
      primaryWsUrl: wsUrls[0] || (this.port ? `ws://127.0.0.1:${this.port}/ws` : ''),
      localWsUrl: this.port ? `ws://127.0.0.1:${this.port}/ws` : '',
      hostName: os.hostname(),
    };
  }

  async _handleUpload(req, res) {
    this.store.ensure();
    const rawName = req.headers['x-filename'];
    const safeName = sanitizeUploadFilename(rawName);
    if (!safeName) {
      sendJson(res, 400, { error: '不支持的文件类型（仅支持视频、图片或 HTML 文件）' });
      return;
    }
    const destPath = path.join(this.store.mediaDir, safeName);
    const out = fs.createWriteStream(destPath);
    let size = 0;
    let aborted = false;

    await new Promise((resolve, reject) => {
      const cleanup = () => {
        req.unpipe(out);
        out.destroy();
        const unlink = () => {
          try {
            fs.unlinkSync(destPath);
          } catch {
            /* 忽略 */
          }
        };
        if (out.closed) unlink();
        else out.once('close', unlink);
      };

      req.on('data', (chunk) => {
        if (aborted) return;
        size += chunk.length;
        if (size > MAX_UPLOAD_BYTES) {
          aborted = true;
          cleanup();
          reject(Object.assign(new Error('文件体积超过 2GB 限制'), { status: 413 }));
          req.destroy();
        }
      });
      req.on('aborted', () => {
        if (aborted) return;
        aborted = true;
        cleanup();
        reject(Object.assign(new Error('上传已中断'), { status: 499 }));
      });
      req.on('error', (err) => {
        if (aborted) return;
        aborted = true;
        cleanup();
        reject(err);
      });
      out.on('error', (err) => {
        if (aborted) return;
        aborted = true;
        cleanup();
        reject(err);
      });
      out.on('finish', () => {
        if (!aborted) resolve();
      });
      req.pipe(out);
    });

    sendJson(res, 200, {
      path: destPath,
      filename: safeName,
      size,
      url: `/api/media/file?path=${encodeURIComponent(destPath)}`,
    });
  }

  async _handleRequest(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    const parsed = new URL(req.url || '/', 'http://localhost');
    const pathname = parsed.pathname;

    // 静态页面与前端脚本
    if ((method === 'GET' || method === 'HEAD') && STATIC_ROUTES[pathname]) {
      serveFileWithRange(req, res, STATIC_ROUTES[pathname]);
      return;
    }

    // 基础信息与端口设置
    if (method === 'GET' && pathname === '/api/info') {
      sendJson(res, 200, this.getInfo());
      return;
    }
    if (method === 'POST' && pathname === '/api/settings/web-port') {
      const body = await readJsonBody(req);
      const info = await this.changePort(body.port);
      sendJson(res, 200, info);
      return;
    }
    if (method === 'GET' && pathname === '/api/transitions') {
      sendJson(res, 200, {
        defaultTransition: this.store.getTransition(),
        transitions: listTransitions(),
      });
      return;
    }
    if (method === 'GET' && pathname === '/api/settings/transition') {
      sendJson(res, 200, this.store.getTransition());
      return;
    }
    if (method === 'POST' && pathname === '/api/settings/transition') {
      const body = await readJsonBody(req);
      sendJson(res, 200, this.store.setTransition(body));
      return;
    }

    // 显示器布局
    if (method === 'GET' && pathname === '/api/displays/layout') {
      sendJson(res, 200, listDisplayRegions(this.getDisplays()));
      return;
    }
    if (method === 'GET' && pathname === '/api/displays/describe') {
      sendJson(res, 200, describeDisplayLayout(this.getDisplays()));
      return;
    }
    if (method === 'POST' && pathname === '/api/displays/match') {
      const body = await readJsonBody(req);
      sendJson(res, 200, pickDisplayRegion(this.getDisplays(), body));
      return;
    }

    // 项目管理
    if (method === 'GET' && pathname === '/api/projects') {
      sendJson(res, 200, this.store.listProjects());
      return;
    }
    if (method === 'GET' && pathname === '/api/projects/active') {
      sendJson(res, 200, this.store.readActiveProject());
      return;
    }
    if (method === 'POST' && pathname === '/api/projects') {
      const opts = await readJsonBody(req);
      const project = this.store.createProject(opts || {});
      this.store.setActiveProjectId(project.id);
      this.onProjectChanged();
      sendJson(res, 200, project);
      return;
    }

    const isSafeId = (id) => !!id && !/[\\/]|\.\./.test(id);

    const activateMatch = /^\/api\/projects\/([^/]+)\/activate$/.exec(pathname);
    if (method === 'POST' && activateMatch) {
      const id = decodeURIComponent(activateMatch[1]);
      if (!isSafeId(id)) {
        sendJson(res, 400, { error: '无效的项目 ID' });
        return;
      }
      const body = await readJsonBody(req);
      const transition = body && body.transition != null ? body.transition : undefined;
      this.store.setActiveProjectId(id);
      this.onProjectChanged({ transition, forceTransition: transition != null });
      sendJson(res, 200, this.store.readActiveProject());
      return;
    }

    const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
    if (projectMatch) {
      const id = decodeURIComponent(projectMatch[1]);
      if (!isSafeId(id)) {
        sendJson(res, 400, { error: '无效的项目 ID' });
        return;
      }
      if (method === 'GET') {
        const data = this.store.loadProject(id);
        if (!data) {
          sendJson(res, 404, { error: '项目不存在' });
          return;
        }
        sendJson(res, 200, data);
        return;
      }
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const saved = this.store.saveProject({ ...body, id });
        this.store.setActiveProjectId(saved.id);
        this.onProjectChanged();
        sendJson(res, 200, saved);
        return;
      }
    }

    // 媒体上传与预览（支持 Range）
    if (method === 'POST' && pathname === '/api/media/upload') {
      await this._handleUpload(req, res);
      return;
    }
    if ((method === 'GET' || method === 'HEAD') && pathname === '/api/media/file') {
      const filePath = parsed.searchParams.get('path') || '';
      const ext = path.extname(filePath).toLowerCase();
      if (!MEDIA_EXTS.has(ext) || !this.store.isAllowedMediaPath(filePath)) {
        res.statusCode = 403;
        res.end('Forbidden');
        return;
      }
      serveFileWithRange(req, res, path.resolve(filePath));
      return;
    }

    // 流媒体拉流与代理
    if (method === 'POST' && pathname === '/api/streams/open') {
      const body = await readJsonBody(req);
      const info = await this.streamService.open(body.source);
      if (!info) {
        sendJson(res, 200, null);
        return;
      }
      sendJson(res, 200, { url: `/api/streams/s/${info.key}` });
      return;
    }
    const streamMatch = /^\/api\/streams\/s\/([a-f0-9]+)$/.exec(pathname);
    if (method === 'GET' && streamMatch) {
      this.streamService.pipeStream(streamMatch[1], req, res);
      return;
    }

    res.statusCode = 404;
    res.end('Not Found');
  }
}

module.exports = { WebEditorServer, listLanIps };
