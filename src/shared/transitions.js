'use strict';

/**
 * 可插拔转场动画注册框架：主进程、播放器、编辑器三端共用（零外部依赖）。
 *
 * 扩展方式：
 *   registerTransition('my-effect', {
 *     label: '自定义特效',
 *     run(outgoingEl, incomingEl, { duration, easing }) {
 *       // 返回 Web Animations API 的 Animation 数组
 *       return [incomingEl.animate([...], { duration, easing, fill: 'both' })];
 *     },
 *   });
 */
(function () {
  const DEFAULT_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
  const DEFAULT_DURATION = 600;
  const DEFAULT_TRANSITION = Object.freeze({
    type: 'fade',
    duration: DEFAULT_DURATION,
    easing: DEFAULT_EASING,
  });

  const registry = new Map();

  function registerTransition(id, def) {
    const key = String(id || '').trim();
    if (!key || !def || typeof def.run !== 'function') {
      throw new Error('无效的转场注册定义');
    }
    registry.set(key, {
      id: key,
      label: String(def.label || key),
      run: def.run,
    });
  }

  /* ---------------- 内置 11 种大屏转场效果 ---------------- */

  registerTransition('none', {
    label: '无转场（硬切）',
    run() {
      return [];
    },
  });

  registerTransition('fade', {
    label: '交叉淡入淡出',
    run(outgoing, incoming, { duration, easing }) {
      const anims = [];
      if (outgoing) {
        outgoing.style.zIndex = '1';
        anims.push(
          outgoing.animate([{ opacity: 1 }, { opacity: 0 }], {
            duration,
            easing,
            fill: 'both',
          }),
        );
      }
      incoming.style.zIndex = '2';
      anims.push(
        incoming.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration,
          easing,
          fill: 'both',
        }),
      );
      return anims;
    },
  });

  registerTransition('fade-black', {
    label: '黑场过渡',
    run(outgoing, incoming, { duration }) {
      const anims = [];
      const half = Math.max(80, Math.round(duration / 2));
      if (outgoing) {
        outgoing.style.zIndex = '1';
        anims.push(
          outgoing.animate(
            [
              { opacity: 1, offset: 0 },
              { opacity: 0, offset: 0.48 },
              { opacity: 0, offset: 1 },
            ],
            { duration, easing: 'ease-in-out', fill: 'both' },
          ),
        );
      }
      incoming.style.zIndex = '2';
      anims.push(
        incoming.animate(
          [
            { opacity: 0, offset: 0 },
            { opacity: 0, offset: 0.52 },
            { opacity: 1, offset: 1 },
          ],
          { duration: Math.max(duration, half * 2), easing: 'ease-in-out', fill: 'both' },
        ),
      );
      return anims;
    },
  });

  function makeSlide(id, label, inFrom, outTo) {
    registerTransition(id, {
      label,
      run(outgoing, incoming, { duration, easing }) {
        const anims = [];
        if (outgoing) {
          outgoing.style.zIndex = '1';
          anims.push(
            outgoing.animate(
              [{ transform: 'translate3d(0, 0, 0)' }, { transform: outTo }],
              { duration, easing, fill: 'both' },
            ),
          );
        }
        incoming.style.zIndex = '2';
        anims.push(
          incoming.animate(
            [{ transform: inFrom }, { transform: 'translate3d(0, 0, 0)' }],
            { duration, easing, fill: 'both' },
          ),
        );
        return anims;
      },
    });
  }

  makeSlide('slide-left', '向左推入', 'translate3d(100%, 0, 0)', 'translate3d(-100%, 0, 0)');
  makeSlide('slide-right', '向右推入', 'translate3d(-100%, 0, 0)', 'translate3d(100%, 0, 0)');
  makeSlide('slide-up', '向上推入', 'translate3d(0, 100%, 0)', 'translate3d(0, -100%, 0)');
  makeSlide('slide-down', '向下推入', 'translate3d(0, -100%, 0)', 'translate3d(0, 100%, 0)');

  registerTransition('wipe-left', {
    label: '向左擦除',
    run(outgoing, incoming, { duration, easing }) {
      if (outgoing) outgoing.style.zIndex = '1';
      incoming.style.zIndex = '2';
      return [
        incoming.animate(
          [{ clipPath: 'inset(0 0 0 100%)' }, { clipPath: 'inset(0 0 0 0)' }],
          { duration, easing, fill: 'both' },
        ),
      ];
    },
  });

  registerTransition('wipe-right', {
    label: '向右擦除',
    run(outgoing, incoming, { duration, easing }) {
      if (outgoing) outgoing.style.zIndex = '1';
      incoming.style.zIndex = '2';
      return [
        incoming.animate(
          [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }],
          { duration, easing, fill: 'both' },
        ),
      ];
    },
  });

  registerTransition('zoom-fade', {
    label: '轻缩放融合',
    run(outgoing, incoming, { duration, easing }) {
      const anims = [];
      if (outgoing) {
        outgoing.style.zIndex = '1';
        anims.push(
          outgoing.animate(
            [
              { opacity: 1, transform: 'scale(1)' },
              { opacity: 0, transform: 'scale(0.95)' },
            ],
            { duration, easing, fill: 'both' },
          ),
        );
      }
      incoming.style.zIndex = '2';
      anims.push(
        incoming.animate(
          [
            { opacity: 0, transform: 'scale(1.06)' },
            { opacity: 1, transform: 'scale(1)' },
          ],
          { duration, easing, fill: 'both' },
        ),
      );
      return anims;
    },
  });

  registerTransition('iris', {
    label: '圆形中心扩散',
    run(outgoing, incoming, { duration, easing }) {
      if (outgoing) outgoing.style.zIndex = '1';
      incoming.style.zIndex = '2';
      return [
        incoming.animate(
          [
            { clipPath: 'circle(0% at 50% 50%)' },
            { clipPath: 'circle(125% at 50% 50%)' },
          ],
          { duration, easing, fill: 'both' },
        ),
      ];
    },
  });

  /* ---------------- 查询与参数归一化 ---------------- */

  function listTransitions() {
    return Array.from(registry.values()).map(({ id, label }) => ({ id, label }));
  }

  function getTransition(type) {
    return registry.get(String(type || '').trim()) || registry.get('fade');
  }

  function hasTransition(type) {
    return registry.has(String(type || '').trim());
  }

  function clampDuration(val, fallback = DEFAULT_DURATION) {
    if (val == null || val === '') return fallback;
    const n = Math.round(Number(val));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(100, Math.min(5000, n));
  }

  /**
   * 归一化转场配置。
   * - 支持简写字符串（如 'slide-left'）或对象（{ type, duration, easing }）
   * - allowInherit=true 时允许 'inherit'（用于项目级配置继承全局默认）
   */
  function normalizeTransition(input, { fallback = DEFAULT_TRANSITION, allowInherit = false } = {}) {
    if (input == null) {
      return allowInherit ? { type: 'inherit' } : { ...DEFAULT_TRANSITION, ...fallback };
    }
    const obj = typeof input === 'string' ? { type: input } : input;
    if (!obj || typeof obj !== 'object') {
      return allowInherit ? { type: 'inherit' } : { ...DEFAULT_TRANSITION, ...fallback };
    }
    const rawType = String(obj.type || '').trim();
    if (allowInherit && (!rawType || rawType === 'inherit')) {
      return { type: 'inherit' };
    }
    const type = registry.has(rawType) ? rawType : fallback.type || DEFAULT_TRANSITION.type;
    const duration =
      type === 'none'
        ? 0
        : clampDuration(obj.duration, fallback.duration || DEFAULT_DURATION);
    const easing =
      typeof obj.easing === 'string' && obj.easing.trim()
        ? obj.easing.trim()
        : fallback.easing || DEFAULT_EASING;
    return { type, duration, easing };
  }

  /** 按优先级解析最终转场：单次覆盖（WS/API） > 项目级设置 > 全局默认 */
  function resolveTransition({ override, project, global } = {}) {
    const base = normalizeTransition(global, { fallback: DEFAULT_TRANSITION });
    let effective = base;
    if (project && project.transition) {
      const pt = normalizeTransition(project.transition, { fallback: base, allowInherit: true });
      if (pt.type !== 'inherit') effective = pt;
    }
    if (override != null) {
      const ov = typeof override === 'string' ? { type: override } : override;
      if (ov && typeof ov === 'object') {
        const rawType = String(ov.type || '').trim();
        if (rawType && registry.has(rawType)) {
          effective = normalizeTransition(ov, { fallback: effective });
        } else if (ov.duration != null) {
          effective = normalizeTransition({ ...effective, duration: ov.duration }, { fallback: effective });
        }
      }
    }
    return effective;
  }

  const api = {
    DEFAULT_TRANSITION,
    DEFAULT_DURATION,
    DEFAULT_EASING,
    registerTransition,
    listTransitions,
    getTransition,
    hasTransition,
    normalizeTransition,
    resolveTransition,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.ScreenTransitions = api;
})();
