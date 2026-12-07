'use strict';

/**
 * 局域网 Web 编辑器 API 适配层：
 * - 在 Electron 桌面编辑器中，preload.js 已注入 window.api，本文件直接退出。
 * - 在普通浏览器中，通过同源 HTTP REST API 实现与 preload.js 一致的 window.api 接口。
 */
(function () {
  if (window.api) return;

  const ACCEPT_MAP = {
    video: 'video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov,.mkv,.avi,.m4v',
    image: 'image/*,.png,.jpg,.jpeg,.gif,.webp,.bmp,.svg',
    website: '.html,.htm,text/html',
  };

  async function requestJson(url, options) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(options?.headers || {}) },
      ...options,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      throw new Error((data && data.error) || `请求失败（HTTP ${res.status}）`);
    }
    return data;
  }

  function uploadMedia(file, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/media/upload');
      xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name || 'media'));
      xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
      if (typeof onProgress === 'function') {
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) onProgress(e.loaded, e.total);
        };
      }
      xhr.onload = () => {
        let data = null;
        try {
          data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
        } catch {
          data = null;
        }
        if (xhr.status >= 200 && xhr.status < 300 && data && data.path) {
          resolve(data);
        } else {
          reject(new Error((data && data.error) || `上传失败（HTTP ${xhr.status}）`));
        }
      };
      xhr.onerror = () => reject(new Error('网络错误，上传失败'));
      xhr.onabort = () => reject(new Error('上传已取消'));
      xhr.send(file);
    });
  }

  function pickLocalFile(type) {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = ACCEPT_MAP[type] || '*/*';
      input.style.display = 'none';
      document.body.appendChild(input);

      let settled = false;
      const done = (file) => {
        if (settled) return;
        settled = true;
        window.removeEventListener('focus', onFocus);
        input.remove();
        resolve(file || null);
      };
      const onFocus = () => {
        // 对话框取消时部分浏览器不触发 cancel 事件，focus 回到页面后兜底清理
        setTimeout(() => {
          if (!settled) done(input.files && input.files[0]);
        }, 350);
      };

      input.addEventListener('change', () => done(input.files && input.files[0]));
      input.addEventListener('cancel', () => done(null));
      window.addEventListener('focus', onFocus);
      input.click();
    });
  }

  window.api = {
    isWeb: true,
    getPathForFile: () => null,
    mediaUrl(src) {
      const s = String(src || '').trim();
      if (!s) return '';
      if (/^(https?|rtsp|rtsps|rtmp|rtmps|data|blob):/i.test(s) || s.startsWith('/api/')) {
        return s;
      }
      return `/api/media/file?path=${encodeURIComponent(s)}`;
    },
    uploadMedia,
    async openMediaDialog(type, onProgress) {
      const file = await pickLocalFile(type);
      if (!file) return null;
      const uploaded = await uploadMedia(file, onProgress);
      return uploaded.path;
    },
    listDisplayRegions: () => requestJson('/api/displays/layout'),
    describeDisplayLayout: () => requestJson('/api/displays/describe'),
    matchDisplayRegion: (canvas) =>
      requestJson('/api/displays/match', { method: 'POST', body: JSON.stringify(canvas || {}) }),
    openStream: (source) =>
      requestJson('/api/streams/open', { method: 'POST', body: JSON.stringify({ source }) }),
    listProjects: () => requestJson('/api/projects'),
    getActiveProject: () => requestJson('/api/projects/active'),
    loadProject: (id) => requestJson(`/api/projects/${encodeURIComponent(id)}`),
    createProject: (opts) =>
      requestJson('/api/projects', { method: 'POST', body: JSON.stringify(opts || {}) }),
    saveProject: (project) =>
      requestJson(`/api/projects/${encodeURIComponent(project.id)}`, {
        method: 'PUT',
        body: JSON.stringify(project),
      }),
    setActiveProject: (id, transition) =>
      requestJson(`/api/projects/${encodeURIComponent(id)}/activate`, {
        method: 'POST',
        body: JSON.stringify(transition != null ? { transition } : {}),
      }),
    listTransitions: async () => {
      const res = await requestJson('/api/transitions');
      return res?.transitions || [];
    },
    getTransitionSetting: () => requestJson('/api/settings/transition'),
    setTransitionSetting: (t) =>
      requestJson('/api/settings/transition', { method: 'POST', body: JSON.stringify(t || {}) }),
    getWebInfo: () => requestJson('/api/info'),
    setWebPort: (port) =>
      requestJson('/api/settings/web-port', { method: 'POST', body: JSON.stringify({ port }) }),
    openExternal: (url) => window.open(url, '_blank', 'noopener'),
    quit: () => {},
    openEditor: () => {},
    onProjectChanged: () => {},
    onOpenWebSettings: () => {},
  };
})();
