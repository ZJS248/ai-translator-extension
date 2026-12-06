/**
 * MV3 Service Worker 启动逻辑（模块化源码由 tools/build.js 打包进 dist/background.js）。
 *
 * 关键规范：MV3 要求所有 Chrome 事件监听器必须在顶层同步注册（不能放在 await 之后），
 * 否则 Service Worker 被唤醒派发首次右键点击/消息时监听器尚未挂载，导致第一次点击无响应。
 */
(function () {
  'use strict';
  const NS = self.AITranslatorExt;

  // 1. 同步注册所有运行时与菜单事件监听器
  NS.messageRouter.setupStreamPorts();
  NS.messageRouter.setupOcrStreamPorts();
  NS.messageRouter.setupFreeTranslatePorts();

  self.chrome.runtime.onInstalled.addListener(() => {
    NS.contextMenus.createMenus(true);
  });

  self.chrome.runtime.onStartup.addListener(() => {
    NS.contextMenus.createMenus(true);
    // 浏览器启动时从最高优先级（#1）开始重新检测，恢复上线的高优先级服务
    if (NS.messageRouter && typeof NS.messageRouter.redetectProviders === 'function') {
      NS.messageRouter.redetectProviders({ timeoutMs: 6000 }).catch(() => {});
    }
  });

  self.chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    return NS.messageRouter.handleMessage(message, sender, sendResponse);
  });

  self.chrome.contextMenus.onClicked.addListener((info, tab) => {
    NS.contextMenus.handleContextClick(info, tab);
  });

  // 2. 异步预热 IndexedDB（cacheStore 内部操作均自带懒等待 db()，不阻塞事件接收）
  NS.cacheStore.init().catch((err) => {
    NS.logger.warn('IndexedDB init failed', err);
  });

  NS.logger.log('background service worker ready');
})();
