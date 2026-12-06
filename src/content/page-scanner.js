/**
 * 分片页面扫描器。使用 Element+Text TreeWalker 进行子树剪枝（O(1) 跳过排除区域）
 * + requestIdleCallback/setTimeout 时间片调度，避免在 YouTube 等大型 SPA 上卡顿。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});
  const dom = NS.dom;

  function yieldToUI() {
    return new Promise((resolve) => {
      if (typeof root.requestIdleCallback === 'function') {
        root.requestIdleCallback(() => resolve(), { timeout: 120 });
      } else {
        root.setTimeout(resolve, 0);
      }
    });
  }

  function now() {
    return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  }

  function createPrunedWalker(scanRoot, settings, siteRule) {
    return document.createTreeWalker(scanRoot, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node) return NodeFilter.FILTER_REJECT;
        if (node.nodeType === 1) {
          if (dom.shouldExcludeElement(node, settings, siteRule) || dom.isEditableElement(node)) {
            return NodeFilter.FILTER_REJECT; // 整棵排除子树直接剪枝
          }
          return NodeFilter.FILTER_SKIP; // 非排除元素本身不返回，继续遍历子节点
        }
        if (node.nodeType === 3) {
          if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
        return NodeFilter.FILTER_REJECT;
      }
    });
  }

  /**
   * @param {Node|Node[]} rootOrRoots 扫描根节点或根节点数组
   * @param {Object} options
   *   settings     公开设置
   *   siteRule     当前站点规则（rootsSelector / ignoreSelector）
   *   onNode(textNode) 返回 false 可提前终止扫描
   *   onBatch(processedCount, acceptedCount) 每完成一个时间片回调
   *   chunkSize    每片最大文本节点数
   *   timeBudget   每片时间预算 ms
   *   signal       AbortSignal
   */
  async function scanTextNodes(rootOrRoots, options) {
    options = options || {};
    const settings = options.settings || {};
    const siteRule = options.siteRule || null;
    const chunkSize = Math.max(20, Number(options.chunkSize) || 140);
    const timeBudget = Math.max(6, Number(options.timeBudget) || 12);
    const signal = options.signal;

    const roots = Array.isArray(rootOrRoots) ? rootOrRoots : [rootOrRoots];
    if (!roots.length || (signal && signal.aborted)) return { processed: 0, accepted: 0 };

    let processed = 0;
    let accepted = 0;
    let sliceStart = now();
    let sinceYield = 0;
    let stopped = false;

    for (const scanRoot of roots) {
      if (!scanRoot || (signal && signal.aborted) || stopped) break;
      if (scanRoot.nodeType === 1) {
        if (dom.findExcludedAncestor(scanRoot, settings, siteRule)) continue;
      } else if (scanRoot.nodeType === 3) {
        if (!scanRoot.nodeValue || !scanRoot.nodeValue.trim()) continue;
        if (dom.findExcludedAncestor(scanRoot, settings, siteRule)) continue;
        if (options.onNode && options.onNode(scanRoot) === false) break;
        accepted += 1;
        processed += 1;
        continue;
      }

      const walker = createPrunedWalker(scanRoot, settings, siteRule);
      let node = walker.nextNode();
      while (node) {
        if (signal && signal.aborted) { stopped = true; break; }
        if (options.onNode) {
          const shouldContinue = options.onNode(node);
          if (shouldContinue === false) { stopped = true; break; }
        }
        accepted += 1;
        processed += 1;
        sinceYield += 1;
        node = walker.nextNode();

        if (sinceYield >= chunkSize || now() - sliceStart >= timeBudget) {
          sinceYield = 0;
          if (options.onBatch) options.onBatch(processed, accepted);
          await yieldToUI();
          sliceStart = now();
        }
      }
    }

    if (options.onBatch) options.onBatch(processed, accepted);
    return { processed, accepted };
  }

  /**
   * 为 MutationObserver 收集新增子树中的所有候选文本节点（带元素级子树剪枝）。
   */
  function collectTextNodesIn(scanRoot, settings, out, siteRule) {
    out = out || [];
    if (!scanRoot) return out;
    if (dom.findExcludedAncestor(scanRoot, settings, siteRule)) return out;
    const walker = createPrunedWalker(scanRoot, settings, siteRule);
    let node = walker.nextNode();
    while (node) {
      out.push(node);
      node = walker.nextNode();
    }
    return out;
  }

  NS.pageScanner = { scanTextNodes, collectTextNodesIn, yieldToUI };
})(typeof globalThis !== 'undefined' ? globalThis : this);
