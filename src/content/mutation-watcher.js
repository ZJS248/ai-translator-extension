/**
 * MutationObserver：debounce + throttle + 去重 + 排除区域早剪枝。
 *
 * 防循环设计：
 * 1. 控制器把每个已处理的 Text Node 放入 WeakMap，插入/修改时先查记录。
 * 2. 写入 nodeValue 时控制器设置 record.expectedText 为写入值。
 * 3. 回调到达后，节点若与 expectedText 一致则忽略；站点自身修改才会进入变更处理。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});

  class MutationWatcher {
    constructor(options) {
      this.onMutations = options.onMutations || (() => {});
      this.onRoots = options.onRoots || (() => {});
      this.shouldIgnoreNode = options.shouldIgnoreNode || null;
      this.debounceMs = Number(options.debounceMs) || 180;
      this.maxWaitMs = Number(options.maxWaitMs) || 600;
      this.observer = null;
      this._timer = null;
      this._firstScheduled = 0;
      this._textNodes = new Set();
      this._roots = new Set();
      this._running = false;
    }

    start() {
      if (this._running) return;
      const body = root.document && root.document.body;
      if (!body || typeof root.MutationObserver === 'undefined') return;
      this.observer = new root.MutationObserver((mutations) => this._onMutations(mutations));
      this.observer.observe(body, {
        childList: true,
        subtree: true,
        characterData: true
      });
      this._running = true;
    }

    stop() {
      this._running = false;
      if (this.observer) this.observer.disconnect();
      this.observer = null;
      if (this._timer) clearTimeout(this._timer);
      this._timer = null;
      this._textNodes.clear();
      this._roots.clear();
    }

    _isIgnored(node) {
      if (!node) return true;
      const el = node.nodeType === 1 ? node : node.parentElement;
      if (el && typeof el.closest === 'function') {
        try {
          if (el.closest('[data-ai-translator-overlay]')) return true;
        } catch (e) { /* ignore */ }
      }
      if (this.shouldIgnoreNode) {
        try {
          if (this.shouldIgnoreNode(node)) return true;
        } catch (e) { /* ignore */ }
      }
      return false;
    }

    _onMutations(mutations) {
      let addedAny = false;
      for (const mutation of mutations) {
        if (this._isIgnored(mutation.target)) continue;
        if (mutation.type === 'childList') {
          for (const added of mutation.addedNodes) {
            if (this._isIgnored(added)) continue;
            if (added.nodeType === 3) {
              if (added.nodeValue && added.nodeValue.trim()) {
                this._textNodes.add(added);
                addedAny = true;
              }
            } else if (added.nodeType === 1) {
              this._roots.add(added);
              addedAny = true;
            }
          }
        } else if (mutation.type === 'characterData') {
          const target = mutation.target;
          if (target && target.nodeType === 3) {
            this._textNodes.add(target);
            addedAny = true;
          }
        }
      }
      if (addedAny) this._schedule();
    }

    _schedule() {
      const now = Date.now();
      if (!this._timer) this._firstScheduled = now;
      if (this._timer) clearTimeout(this._timer);
      const elapsed = now - this._firstScheduled;
      const delay = Math.max(50, this.debounceMs - elapsed);
      this._timer = setTimeout(() => this._flush(), this.maxWaitMs ? Math.min(delay, this.maxWaitMs) : delay);
    }

    _flush() {
      this._timer = null;
      if (!this._running) return;
      const textNodes = Array.from(this._textNodes);
      const roots = Array.from(this._roots);
      this._textNodes.clear();
      this._roots.clear();
      if (textNodes.length) {
        try { this.onMutations(textNodes); } catch (e) { if (NS.logger) NS.logger.error('mutation onMutations error', e); }
      }
      if (roots.length) {
        try { this.onRoots(roots); } catch (e) { if (NS.logger) NS.logger.error('mutation onRoots error', e); }
      }
    }
  }

  NS.mutation = { MutationWatcher };
})(typeof globalThis !== 'undefined' ? globalThis : this);
