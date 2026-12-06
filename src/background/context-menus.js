/**
 * 右键菜单。只新增扩展自己的菜单项，不覆盖浏览器原有右键功能。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});
  const logger = NS.logger;

  const CONTENT_FILES = [
    'src/utils/hash.js',
    'src/utils/logger.js',
    'src/utils/dom-utils.js',
    'src/storage/defaults.js',
    'src/translation/lang-codes.js',
    'src/translation/builtin-ai.js',
    'src/translation/prompts.js',
    'src/translation/output-parser.js',
    'src/translation/priority-queue.js',
    'src/translation/task-queue.js',
    'src/content/site-rules.js',
    'src/content/page-scanner.js',
    'src/content/mutation-watcher.js',
    'src/content/visibility-watcher.js',
    'src/content/image-capture.js',
    'src/content/content-controller.js',
    'src/content/content-script.js'
  ];

  const injectingTabs = new Set();
  const tabViewMode = new Map();
  let menuCreatePromise = null;

  function createOne(spec) {
    try {
      chrome.contextMenus.create(spec, () => {
        // 菜单已存在等错误不影响其它菜单。
        void chrome.runtime.lastError;
      });
    } catch (e) { /* ignore */ }
  }

  function createMenus(force) {
    // boot / onInstalled / onStartup 可能并发触发；force=true（如 onInstalled）时强制重建。
    if (menuCreatePromise && !force) return menuCreatePromise;
    menuCreatePromise = new Promise((resolve) => {
      try {
        chrome.contextMenus.removeAll(() => {
          void chrome.runtime.lastError;
          // 单匹配场景（选中文本/图片/视频）直接出现在一级菜单，不嵌套父级菜单；
          // 多匹配场景（普通网页右键）由浏览器自动归入二级，避免出现三级菜单。
          createOne({
            id: 'translate-selection',
            title: '翻译 "%s"',
            contexts: ['selection']
          });
          createOne({
            id: 'translate-image',
            title: '翻译图片中的文字',
            contexts: ['image']
          });
          createOne({
            id: 'translate-video',
            title: '翻译视频画面文字',
            contexts: ['video']
          });
          createOne({
            id: 'translate-page',
            title: '翻译当前网页',
            contexts: ['page']
          });
          createOne({
            id: 'toggle-original',
            title: '显示原文 / 恢复译文',
            contexts: ['page']
          });
          resolve();
        });
      } catch (e) {
        resolve();
      }
    });
    return menuCreatePromise;
  }

  function sendToTab(tabId, message) {
    return new Promise((resolve) => {
      try {
        chrome.tabs.sendMessage(tabId, message, (resp) => {
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, __error: err.message });
          else resolve(resp || {});
        });
      } catch (err) {
        resolve({ ok: false, __error: err && err.message ? err.message : String(err) });
      }
    });
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  async function ensureContentScript(tabId) {
    if (!tabId) return false;
    const ping = await sendToTab(tabId, { type: 'ping' });
    if (ping && ping.ok) return true;

    if (injectingTabs.has(tabId)) {
      for (let i = 0; i < 20; i += 1) {
        await sleep(150);
        const retry = await sendToTab(tabId, { type: 'ping' });
        if (retry && retry.ok) return true;
      }
      return false;
    }

    injectingTabs.add(tabId);
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: false },
        files: CONTENT_FILES
      });
      for (let i = 0; i < 20; i += 1) {
        await sleep(120);
        const ping = await sendToTab(tabId, { type: 'ping' });
        if (ping && ping.ok) return true;
      }
      return false;
    } catch (err) {
      logger.warn('content script injection failed', tabId, err);
      return false;
    } finally {
      injectingTabs.delete(tabId);
    }
  }

  async function handleContextClick(info, tab) {
    if (!info || !tab || !tab.id) return;
    const menuId = info.menuItemId;

    if (menuId === 'translate-image' || menuId === 'translate-video') {
      try {
        await ensureContentScript(tab.id);
        await NS.ocrService.prepareJobFromContext(info, tab);
      } catch (err) {
        logger.error('image context handler failed', err);
      }
      return;
    }

    const ready = await ensureContentScript(tab.id);
    if (!ready) {
      logger.warn('content script not available for context action', tab.url);
      try {
        await chrome.tabs.sendMessage(tab.id, { type: 'translatePage' });
      } catch (e) { /* ignore */ }
      return;
    }

    const sendWithRetry = async (msg) => {
      const resp = await sendToTab(tab.id, msg);
      if (resp && resp.__error) {
        const retriedReady = await ensureContentScript(tab.id);
        if (retriedReady) {
          return sendToTab(tab.id, msg);
        }
      }
      return resp;
    };

    switch (menuId) {
      case 'translate-page':
        await sendWithRetry({ type: 'translatePage' });
        break;
      case 'translate-selection':
        await sendWithRetry({ type: 'translateSelection', text: (info.selectionText || '').slice(0, 50000) });
        break;
      case 'toggle-original':
        await sendWithRetry({ type: 'toggleView' });
        break;
      default:
        break;
    }
  }

  function setTabViewMode(tabId, mode) {
    tabViewMode.set(tabId, mode);
    try {
      chrome.contextMenus.update('toggle-original', {
        title: mode === 'original' ? '恢复译文' : '查看原文'
      }, () => {
        void chrome.runtime.lastError;
      });
    } catch (e) { /* menu may not exist yet */ }
  }

  NS.contextMenus = {
    createMenus,
    handleContextClick,
    setTabViewMode,
    ensureContentScript,
    sendToTab
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
