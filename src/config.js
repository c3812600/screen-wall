'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DEFAULT_TRANSITION, normalizeTransition } = require('./shared/transitions');

const DEFAULT_WEB_PORT = 18800;

function nowIso() {
  return new Date().toISOString();
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

/**
 * 存储布局（位于 app.getPath('userData')）：
 *   settings.json          { activeProjectId }
 *   projects/<id>.json     项目文件
 *
 * 项目文件 schema (version 1)：
 * {
 *   version: 1, id, name,
 *   canvas: { width, height, auto?, layout? }   // auto=自动模式（按显示器联合布局），layout 为布局快照
 *   components: [{
 *     id, type: 'video'|'image'|'website', source,
 *     x, y, width, height, rotation, mirrorX, mirrorY, zIndex, locked,
 *     fit: 'cover'|'contain'|'fill'   // 仅 video/image 填充模式：裁剪(默认)/保持比例/拉伸
 *     video: { muted, volume }        // 仅 video
 *     web: { zoom }                   // 仅 website，页面缩放（1 = 100%）
 *   }],
 *   createdAt, updatedAt
 * }
 */
class ConfigStore {
  constructor(root) {
    this.root = root;
    this.projectsDir = path.join(root, 'projects');
    this.mediaDir = path.join(root, 'media');
    this.settingsPath = path.join(root, 'settings.json');
  }

  ensure() {
    fs.mkdirSync(this.projectsDir, { recursive: true });
    fs.mkdirSync(this.mediaDir, { recursive: true });
    if (!fs.existsSync(this.settingsPath)) this.writeJson(this.settingsPath, {});
  }

  readJson(filePath, fallback) {
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      return fallback;
    }
  }

  writeJson(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  }

  readSettings() {
    return this.readJson(this.settingsPath, {});
  }

  setActiveProjectId(id) {
    const settings = this.readSettings();
    settings.activeProjectId = id || null;
    this.writeJson(this.settingsPath, settings);
  }

  getActiveProjectId() {
    return this.readSettings().activeProjectId || null;
  }

  getWebPort() {
    const raw = this.readSettings().webPort;
    if (raw == null || raw === '') return DEFAULT_WEB_PORT;
    return clampInt(raw, 1024, 65535, DEFAULT_WEB_PORT);
  }

  setWebPort(port) {
    const next = clampInt(port, 1024, 65535, DEFAULT_WEB_PORT);
    const settings = this.readSettings();
    settings.webPort = next;
    this.writeJson(this.settingsPath, settings);
    return next;
  }

  getTransition() {
    return normalizeTransition(this.readSettings().transition, {
      fallback: DEFAULT_TRANSITION,
    });
  }

  setTransition(transition) {
    const next = normalizeTransition(transition, {
      fallback: this.getTransition(),
    });
    const settings = this.readSettings();
    settings.transition = next;
    this.writeJson(this.settingsPath, settings);
    return next;
  }

  /** 判断指定本地路径是否允许被 Web 编辑器预览（上传目录内，或任一项目引用的素材路径） */
  isAllowedMediaPath(filePath) {
    if (!filePath || typeof filePath !== 'string') return false;
    const resolved = path.resolve(filePath);
    const norm = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    const mediaRoot = path.resolve(this.mediaDir);
    const mediaPrefix =
      (process.platform === 'win32' ? mediaRoot.toLowerCase() : mediaRoot) + path.sep;
    if (norm.startsWith(mediaPrefix)) return true;

    this.ensure();
    for (const file of fs.readdirSync(this.projectsDir)) {
      if (!file.endsWith('.json')) continue;
      const p = this.readJson(path.join(this.projectsDir, file), null);
      if (!p || !Array.isArray(p.components)) continue;
      for (const c of p.components) {
        if (!c || typeof c.source !== 'string' || !c.source.trim()) continue;
        if (/^[a-z][a-z0-9+.-]*:/i.test(c.source.trim())) continue;
        const compPath = path.resolve(c.source.trim());
        const compNorm = process.platform === 'win32' ? compPath.toLowerCase() : compPath;
        if (compNorm === norm) return true;
      }
    }
    return false;
  }

  projectPath(id) {
    return path.join(this.projectsDir, `${id}.json`);
  }

  listProjects() {
    this.ensure();
    return fs
      .readdirSync(this.projectsDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => this.readJson(path.join(this.projectsDir, f), null))
      .filter(Boolean)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .map((p) => ({
        id: p.id,
        name: p.name,
        canvas: p.canvas,
        transition: p.transition || null,
        componentCount: Array.isArray(p.components) ? p.components.length : 0,
        updatedAt: p.updatedAt,
      }));
  }

  loadProject(id) {
    if (!id) return null;
    return this.readJson(this.projectPath(id), null);
  }

  readActiveProject() {
    const project = this.loadProject(this.getActiveProjectId());
    if (project) return project;
    // 未指定（或指向已不存在的项目）时回退到最近保存的项目
    const list = this.listProjects();
    return list.length ? this.loadProject(list[0].id) : null;
  }

  createProject({ name, width, height, auto, layout, transition } = {}) {
    this.ensure();
    const canvas = {
      width: clampInt(width, 160, 16384, 1920),
      height: clampInt(height, 90, 16384, 1080),
    };
    if (auto) {
      canvas.auto = true;
      if (layout) canvas.layout = layout;
    }
    const project = {
      version: 1,
      id: crypto.randomUUID(),
      name: String(name || '未命名项目').trim().slice(0, 60) || '未命名项目',
      canvas,
      components: [],
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    if (transition) {
      const norm = normalizeTransition(transition, { fallback: DEFAULT_TRANSITION, allowInherit: true });
      if (norm.type !== 'inherit') project.transition = norm;
    }
    this.writeJson(this.projectPath(project.id), project);
    return project;
  }

  saveProject(project) {
    if (!project || !project.id) throw new Error('项目缺少 id');
    const canvas = {
      width: clampInt(project.canvas?.width, 160, 16384, 1920),
      height: clampInt(project.canvas?.height, 90, 16384, 1080),
    };
    if (project.canvas?.auto) {
      canvas.auto = true;
      if (project.canvas.layout) canvas.layout = project.canvas.layout;
    }
    const saved = {
      version: 1,
      id: String(project.id),
      name: String(project.name || '未命名项目').trim().slice(0, 60) || '未命名项目',
      canvas,
      components: Array.isArray(project.components) ? project.components : [],
      createdAt: project.createdAt || nowIso(),
      updatedAt: nowIso(),
    };
    if (project.transition) {
      const norm = normalizeTransition(project.transition, {
        fallback: DEFAULT_TRANSITION,
        allowInherit: true,
      });
      if (norm.type !== 'inherit') saved.transition = norm;
    }
    this.writeJson(this.projectPath(saved.id), saved);
    return saved;
  }

  deleteProject(id) {
    try {
      fs.unlinkSync(this.projectPath(id));
    } catch {
      /* 忽略 */
    }
  }
}

module.exports = ConfigStore;
