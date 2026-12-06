/**
 * 内容脚本入口：消息路由。所有 API Key 均在 background，内容脚本永远接触不到。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});
  const logger = NS.logger;
  const { ContentController } = NS.contentController;

  // 每个 frame 单例，避免扩展重载或脚本重复注入时出现双队列。
  const existing = root.__AI_TRANSLATOR_CONTROLLER__;
  let controller;
  if (existing && typeof existing.getState === 'function') {
    controller = existing;
  } else {
    controller = new ContentController();
    root.__AI_TRANSLATOR_CONTROLLER__ = controller;
  }

  const boot = controller.init().catch((err) => {
    logger.error('content controller init failed', err);
  });

  function errorText(err) {
    return (err && err.message) ? err.message : String(err || '未知错误');
  }

  if (root.chrome && root.chrome.runtime && root.chrome.runtime.onMessage) {
    root.chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!message || !message.type) return false;
      // 重要：chrome 的 sendResponse 不能直接传 Promise（会被序列化成空对象 {}），
      // 异步结果必须在 then/catch 里手动调用 sendResponse。
      const reply = (promise) => {
        Promise.resolve(promise)
          .then((data) => { try { sendResponse(data || {}); } catch (e) { /* ignore */ } })
          .catch((err) => { try { sendResponse({ ok: false, __error: errorText(err) }); } catch (e) { /* ignore */ } });
      };
      switch (message.type) {
        case 'ping':
          sendResponse({ ok: true, ready: true });
          return false;

        case 'getState':
          sendResponse(controller.getState());
          return false;

        case 'getQueueDetail':
          sendResponse(controller.getQueueDetail());
          return false;

        case 'translatePage':
          reply(boot.then(() => controller.translatePage()));
          return true;

        case 'clearPageCache':
          reply(boot.then(() => controller.clearPageCache()));
          return true;

        case 'translateSelection': {
          reply(boot.then(() => controller.translateSelection(message.text || '')));
          return true;
        }

        case 'showOriginal':
          controller.setViewMode('original');
          sendResponse({ ok: true, viewMode: 'original' });
          return false;

        case 'showTranslated':
          controller.setViewMode('translated');
          sendResponse({ ok: true, viewMode: 'translated' });
          return false;

        case 'toggleView': {
          const viewMode = controller.toggleView();
          sendResponse({ ok: true, viewMode });
          return false;
        }

        case 'stopTranslation':
          reply(boot.then(() => controller.stopTranslation()));
          return true;

        case 'settingsUpdated':
          reply(boot.then(async () => {
            const prev = controller.publicSettings || {};
            const resp = await controller._send({ type: 'settings.getPublic' });
            const next = NS.settings.sanitizePublic(resp && resp.settings ? resp.settings : {});
            if (prev.activeProviderId !== next.activeProviderId || prev.targetLanguage !== next.targetLanguage) {
              if (controller.memoryCache) controller.memoryCache.clear();
            }
            controller.publicSettings = next;
            logger.setDebug(controller.publicSettings.debug);
            controller.viewMode = controller.publicSettings.defaultView === 'original' ? 'original' : 'translated';
            if (controller.queue) controller.queue.concurrency = controller._effectiveConcurrency();
            controller.setViewMode(controller.viewMode);
            return { ok: true };
          }));
          return true;

        case 'image.capture':
          if (message.mediaType === 'video') {
            reply(NS.imageCapture.captureVideoFrame(message.srcUrl || ''));
          } else {
            reply(NS.imageCapture.captureImageByUrl(message.srcUrl || ''));
          }
          return true;

        case 'image.rect':
          // 同步结果，直接应答。
          sendResponse(NS.imageCapture.getImageRectByUrl(message.srcUrl || ''));
          return false;

        default:
          return false;
      }
    });
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
