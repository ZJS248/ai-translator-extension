/**
 * background 消息路由。翻译 API 调用、缓存读写、设置读写、优先级顺延与重新检测全部在这里完成。
 * 内容脚本只发送 batchId + 文本，永远拿不到 apiKey。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});
  const { settings: settingsLib, apiClient, cacheStore, prompts, logger, contextMenus, ocrService } = NS;

  let settingsCache = null;
  let settingsCacheAt = 0;

  // 运行时服务健康状态：providerId -> { status: 'ok'|'failed', error, latencyMs, checkedAt }
  const providerHealth = new Map();

  function setProviderHealth(providerId, patch) {
    if (!providerId) return;
    const prev = providerHealth.get(providerId) || {};
    providerHealth.set(providerId, {
      status: patch.status || prev.status || 'unknown',
      error: patch.error !== undefined ? String(patch.error || '') : (prev.error || ''),
      latencyMs: patch.latencyMs !== undefined ? Number(patch.latencyMs) || 0 : (prev.latencyMs || 0),
      checkedAt: patch.checkedAt || Date.now()
    });
  }

  function getHealthSnapshot() {
    const out = {};
    for (const [id, info] of providerHealth.entries()) {
      out[id] = { ...info };
    }
    return out;
  }

  async function broadcastSettingsUpdated() {
    try {
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs || []) {
        if (tab && tab.id && /^https?:\/\//i.test(tab.url || '')) {
          contextMenus.sendToTab(tab.id, { type: 'settingsUpdated' });
        }
      }
    } catch (e) { /* ignore */ }
  }

  async function getSettings(force) {
    const now = Date.now();
    if (!force && settingsCache && now - settingsCacheAt < 3000) return settingsCache;
    try {
      const data = await chrome.storage.local.get('settings');
      settingsCache = settingsLib.sanitize(data.settings);
    } catch (err) {
      logger.warn('chrome.storage.local 不可用，使用内存设置', err);
      settingsCache = settingsCache || settingsLib.sanitize({});
    }
    settingsCacheAt = Date.now();
    return settingsCache;
  }

  async function saveSettings(raw) {
    const clean = settingsLib.sanitize(raw);
    try {
      await chrome.storage.local.set({ settings: clean });
    } catch (err) {
      logger.warn('保存设置到 chrome.storage.local 失败，仅保存在内存', err);
    }
    settingsCache = clean;
    settingsCacheAt = Date.now();
    return clean;
  }

  async function switchActiveProvider(providerId, healthPatch) {
    if (healthPatch && providerId) {
      setProviderHealth(providerId, healthPatch);
    }
    const cur = await getSettings(true);
    let clean = cur;
    if (providerId && cur.activeProviderId !== providerId) {
      clean = await saveSettings({ ...cur, activeProviderId: providerId });
      await broadcastSettingsUpdated();
    }
    return {
      settings: clean,
      publicSettings: settingsLib.toPublicSettings(clean),
      providerHealth: getHealthSnapshot()
    };
  }

  /**
   * 从最高优先级（#1）开始依次探测，直到找到第一个可用服务并设为当前激活服务。
   */
  async function redetectProviders(options) {
    options = options || {};
    const timeoutMs = Number(options.timeoutMs) || 8000;
    const settings = await getSettings(true);
    const list = Array.isArray(settings.providers) ? settings.providers : [];
    const results = [];

    for (const p of list) {
      providerHealth.delete(p.id);
    }

    for (const p of list) {
      const probe = await apiClient.probeProvider(settings, p, { timeoutMs });
      results.push(probe);
      if (probe.ok) {
        setProviderHealth(p.id, { status: 'ok', error: '', latencyMs: probe.latencyMs });
        let clean = settings;
        if (settings.activeProviderId !== p.id) {
          clean = await saveSettings({ ...settings, activeProviderId: p.id });
        }
        await broadcastSettingsUpdated();
        return {
          ok: true,
          activeProviderId: p.id,
          activeProviderName: p.name,
          results,
          settings: clean,
          publicSettings: settingsLib.toPublicSettings(clean),
          providerHealth: getHealthSnapshot()
        };
      }
      setProviderHealth(p.id, { status: 'failed', error: probe.error, latencyMs: probe.latencyMs });
    }

    await broadcastSettingsUpdated();
    return {
      ok: false,
      error: '所有翻译服务均不可用：\n' + results.map((r) => `• ${r.name}: ${r.error}`).join('\n'),
      results,
      settings,
      publicSettings: settingsLib.toPublicSettings(settings),
      providerHealth: getHealthSnapshot()
    };
  }

  function replyOk(sendResponse, data) {
    try { sendResponse({ ok: true, ...(data || {}) }); } catch (e) { /* ignore */ }
  }

  function replyError(sendResponse, err) {
    const text = err && err.message ? err.message : String(err || '未知错误');
    try { sendResponse({ ok: false, __error: text }); } catch (e) { /* ignore */ }
  }

  function handleMessage(message, sender, sendResponse) {
    if (!message || !message.type) return false;

    if (message.type === 'ping') {
      replyOk(sendResponse);
      return false;
    }

    Promise.resolve()
      .then(async () => {
        switch (message.type) {
          case 'settings.get':
            return { settings: await getSettings(true), providerHealth: getHealthSnapshot() };
          case 'settings.save': {
            const clean = await saveSettings(message.settings);
            await broadcastSettingsUpdated();
            return { settings: clean, providerHealth: getHealthSnapshot() };
          }
          case 'settings.setActiveProvider': {
            const cur = await getSettings(true);
            const clean = await saveSettings({ ...cur, activeProviderId: message.providerId });
            await broadcastSettingsUpdated();
            return {
              settings: clean,
              publicSettings: settingsLib.toPublicSettings(clean),
              providerHealth: getHealthSnapshot()
            };
          }
          case 'settings.getPublic':
            return {
              settings: settingsLib.toPublicSettings(await getSettings(true)),
              providerHealth: getHealthSnapshot()
            };
          case 'provider.getHealth':
            return { providerHealth: getHealthSnapshot() };
          case 'provider.redetect':
            return redetectProviders({ timeoutMs: message.timeoutMs || 8000 });
          case 'provider.applyProbeResults': {
            const results = Array.isArray(message.results) ? message.results : [];
            const cur = await getSettings(true);
            if (message.replace !== false) {
              for (const p of cur.providers || []) {
                providerHealth.delete(p.id);
              }
            }
            for (const r of results) {
              if (!r || !r.id) continue;
              setProviderHealth(r.id, {
                status: r.ok ? 'ok' : 'failed',
                error: r.ok ? '' : (r.error || '不可用'),
                latencyMs: r.latencyMs || 0
              });
            }
            let clean = cur;
            if (message.activeProviderId && cur.activeProviderId !== message.activeProviderId) {
              clean = await saveSettings({ ...cur, activeProviderId: message.activeProviderId });
            }
            await broadcastSettingsUpdated();
            return {
              settings: clean,
              publicSettings: settingsLib.toPublicSettings(clean),
              providerHealth: getHealthSnapshot()
            };
          }
          case 'provider.markFailedAndFallback': {
            const cur = await getSettings(true);
            const failedId = message.failedProviderId || cur.activeProviderId;
            setProviderHealth(failedId, { status: 'failed', error: message.error || '不可用' });
            if (!cur.autoFallback) {
              return { ok: false, exhausted: true, error: message.error || '服务不可用', providerHealth: getHealthSnapshot() };
            }
            const candidates = settingsLib.getFallbackOrder(cur, failedId).filter((p) => p.id !== failedId);
            if (!candidates.length) {
              await broadcastSettingsUpdated();
              return { ok: false, exhausted: true, error: message.error || '没有更低优先级的备用服务', providerHealth: getHealthSnapshot() };
            }
            const next = candidates[0];
            const switched = await switchActiveProvider(next.id);
            return {
              ok: true,
              exhausted: false,
              fallbackProvider: { id: next.id, name: next.name, type: next.type },
              ...switched
            };
          }
          case 'translation.test': {
            const cur = await getSettings(true);
            const target = message.provider
              || (message.providerId ? settingsLib.getProviderById(cur, message.providerId) : settingsLib.getActiveProvider(cur));
            try {
              const result = await apiClient.testConnection(cur, {
                providerId: message.providerId,
                provider: message.provider,
                timeoutMs: message.timeoutMs
              });
              if (target && target.id) {
                setProviderHealth(target.id, { status: 'ok', error: '', latencyMs: result.latencyMs || 0 });
              }
              return { ...result, providerHealth: getHealthSnapshot() };
            } catch (err) {
              if (target && target.id) {
                setProviderHealth(target.id, { status: 'failed', error: (err && err.message) || String(err) });
              }
              throw err;
            }
          }

          case 'cache.getPageRecords':
            return cacheStore.getPageRecords(message.pageKey, message.cursor, message.limit);
          case 'cache.lookupByHashes':
            return { records: await cacheStore.lookupByHashes(message.domain, message.hashes, message.lang) };
          case 'cache.saveRecords':
            return cacheStore.saveRecords(message);
          case 'cache.getPageMeta':
            return { meta: await cacheStore.getPageMeta(message.pageKey) };
          case 'cache.clearPage': {
            const result = await cacheStore.clearPage(message.pageKey);
            try {
              if (sender && sender.tab && sender.tab.id) {
                contextMenus.sendToTab(sender.tab.id, { type: 'pageCacheCleared' });
              }
            } catch (e) { /* ignore */ }
            return result;
          }
          case 'cache.clearDomain':
            return cacheStore.clearDomain(message.domain);
          case 'cache.clearAll':
            return cacheStore.clearAll();
          case 'cache.getStats':
            return cacheStore.getCacheStats();

          case 'state.report':
            if (sender && sender.tab && sender.tab.id && message.state) {
              contextMenus.setTabViewMode(sender.tab.id, message.state.viewMode);
            }
            return { ok: true };

          case 'ocr.getPending':
            return { job: await ocrService.getPendingJob(message.jobId) };
          case 'ocr.translate':
            return ocrService.translateJob(message.jobId);
          case 'ocr.clear':
            ocrService.cancelJob(message.jobId);
            await ocrService.clearPendingJob(message.jobId);
            return { ok: true };
          case 'ocr.resize': {
            await ocrService.saveWindowSize(message.width, message.height);
            return { ok: true };
          }

          case 'popup.getState':
          case 'popup.getQueueDetail':
          case 'tab.getState':
          case 'tab.translatePage':
          case 'tab.showOriginal':
          case 'tab.showTranslated':
          case 'tab.stopTranslation':
          case 'tab.clearPageCache':
            return routeTabAction(message);

          default:
            return { ok: false, __error: '未知消息类型: ' + message.type };
        }
      })
      .then((result) => replyOk(sendResponse, result))
      .catch((err) => {
        logger.error('message handler error', message.type, err);
        replyError(sendResponse, err);
      });
    return true;
  }

  async function routeTabAction(message) {
    let tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    let tab = tabs && tabs[0];
    if (!tab || !tab.id || !/^https?:\/\//i.test(tab.url || '')) {
      const fallback = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      const better = (fallback || []).find((t) => t && t.id && /^https?:\/\//i.test(t.url || ''));
      tab = better || tab;
    }
    if (!tab || !tab.id) {
      if (message.type === 'popup.getState' || message.type === 'tab.getState') {
        return {
          ok: true,
          unsupported: true,
          pageUrl: '',
          pageTitle: '(没有可翻译的普通网页)',
          status: 'idle',
          error: '当前没有活动的一般网页标签页（焦点可能在 DevTools 或扩展窗口）。'
        };
      }
      throw new Error('找不到可操作的一般网页标签页。请先切换到要翻译的页面再试。');
    }
    const typeMap = {
      'popup.getState': 'getState',
      'popup.getQueueDetail': 'getQueueDetail',
      'tab.getState': 'getState',
      'tab.translatePage': 'translatePage',
      'tab.showOriginal': 'showOriginal',
      'tab.showTranslated': 'showTranslated',
      'tab.stopTranslation': 'stopTranslation',
      'tab.clearPageCache': 'clearPageCache'
    };
    const contentType = typeMap[message.type] || 'getState';
    const ready = await contextMenus.ensureContentScript(tab.id);
    if (!ready) {
      if (message.type === 'popup.getState' || message.type === 'tab.getState') {
        return {
          ok: true,
          unsupported: true,
          pageUrl: tab.url || '',
          pageTitle: tab.title || '',
          status: 'idle',
          error: '此页面不支持内容脚本（chrome:// 或扩展商店页面）'
        };
      }
      throw new Error('无法在此页面注入内容脚本（可能是 chrome:// 或受保护页面）');
    }
    const resp = await contextMenus.sendToTab(tab.id, { type: contentType });
    if (resp && resp.__error) throw new Error(resp.__error);
    return resp;
  }

  function isUserAbort(err, signal) {
    return !!(signal && signal.aborted) || !!(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
  }

  /* ---------------- 流式翻译 Port ---------------- */

  function setupOcrStreamPorts() {
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== 'ocr-translate') return;
      let jobId = null;
      let settled = false;

      const send = (msg) => {
        try { port.postMessage(msg); } catch (e) { /* ignore */ }
      };

      port.onMessage.addListener(async (message) => {
        if (!message || message.type !== 'translate' || !message.jobId) return;
        if (jobId) return;
        if (settled) return;
        jobId = String(message.jobId);
        try {
          const result = await NS.ocrService.translateJob(jobId, {
            onDelta: (delta) => {
              if (!delta) return;
              send({ type: 'delta', delta: String(delta) });
            },
            onReasoning: (delta, totalChars) => {
              if (!delta) return;
              send({ type: 'reasoning', delta: String(delta), total: Number(totalChars) || 0 });
            }
          }, {
            showOriginal: message.showOriginal !== false
          });
          settled = true;
          send({ type: 'done', ...result });
        } catch (err) {
          settled = true;
          send({
            type: 'done',
            ok: false,
            error: (err && err.message) ? err.message : String(err),
            code: (err && err.code) || 'OCR_ERROR'
          });
        }
      });

      port.onDisconnect.addListener(() => {
        if (jobId) {
          NS.ocrService.cancelJob(jobId);
          jobId = null;
        }
      });
    });
  }

  /**
   * 自由翻译 Port（Popup 输入框）：粘贴任意文本或图片，流式翻译（支持高优先级失败自动顺延）。
   */
  function setupFreeTranslatePorts() {
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== 'free-translate') return;
      let abortController = null;
      let settled = false;

      const send = (msg) => {
        try { port.postMessage(msg); } catch (e) { /* ignore */ }
      };

      port.onMessage.addListener(async (message) => {
        if (!message || !message.type) return;
        if (settled || abortController) return;

        const settings = await getSettings(true);
        abortController = new AbortController();
        const signal = abortController.signal;
        const onDelta = (delta) => {
          if (delta) send({ type: 'delta', delta: String(delta) });
        };
        const onReasoning = (delta, total) => {
          if (delta) send({ type: 'reasoning', delta: String(delta), total: Number(total) || 0 });
        };

        try {
          let result;
          if (message.type === 'image') {
            if (!message.dataUrl) throw new Error('缺少图片数据');
            result = await apiClient.ocrTranslateImage(settings, message.dataUrl, message.targetLanguage || settings.targetLanguage, {
              signal,
              stream: true,
              onDelta,
              onReasoning,
              showOriginal: message.showOriginal !== false
            });
          } else {
            const text = String(message.text || '').trim();
            if (!text) throw new Error('缺少要翻译的文本');
            const candidates = settings.autoFallback
              ? settingsLib.getFallbackOrder(settings, settings.activeProviderId)
              : [settingsLib.getActiveProvider(settings)];
            const errors = [];
            let succeeded = false;

            for (let i = 0; i < candidates.length; i += 1) {
              if (signal.aborted) break;
              const cand = candidates[i];
              if (cand.type === settingsLib.PROVIDER_TYPES.BUILTIN_AI && !(NS.builtinAI && NS.builtinAI.isAvailable())) {
                const msg = 'Service Worker 环境不支持 BuiltinAI';
                setProviderHealth(cand.id, { status: 'failed', error: msg });
                errors.push(`${cand.name}: ${msg}`);
                continue;
              }
              try {
                if (cand.type === settingsLib.PROVIDER_TYPES.OPENAI) {
                  result = await apiClient.translateSingle(settings, text, {
                    provider: cand,
                    stream: true,
                    maxTokens: Math.max(1024, Math.min(8000, settings.maxTokens * 2)),
                    timeoutMs: cand.timeoutMs || settings.timeoutMs,
                    signal,
                    onDelta,
                    onReasoning
                  });
                } else {
                  result = await apiClient.translateSingle(settings, text, {
                    provider: cand,
                    signal
                  });
                }
                setProviderHealth(cand.id, { status: 'ok', error: '' });
                if (i > 0) {
                  await switchActiveProvider(cand.id);
                }
                succeeded = true;
                break;
              } catch (err) {
                if (isUserAbort(err, signal)) throw err;
                const msg = (err && err.message) ? err.message : String(err);
                setProviderHealth(cand.id, { status: 'failed', error: msg });
                errors.push(`${cand.name}: ${msg}`);
              }
            }

            if (!succeeded) {
              throw new Error(errors.length > 1 ? `高优先级接口不可用，已顺延尝试但全部失败：\n${errors.join('\n')}` : (errors[0] || '翻译失败'));
            }
          }
          settled = true;
          send({ type: 'done', ok: true, result: result.fullText || '' });
        } catch (err) {
          settled = true;
          send({
            type: 'done',
            ok: false,
            error: (err && err.message) ? err.message : String(err),
            code: (err && err.code) || 'TRANSLATE_ERROR'
          });
        }
      });

      port.onDisconnect.addListener(() => {
        if (abortController) {
          try { abortController.abort(); } catch (e) { /* ignore */ }
          abortController = null;
        }
      });
    });
  }

  function setupStreamPorts() {
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== 'translation-stream') return;
      let abortController = null;
      let currentBatch = null;

      port.onMessage.addListener(async (message) => {
        if (!message) return;
        if (message.type === 'cancel') {
          if (abortController) abortController.abort();
          return;
        }
        if (message.type !== 'translateBatch') return;
        if (currentBatch) {
          try { port.postMessage({ type: 'error', batchId: message.batchId, error: '该 Port 已有翻译任务在运行' }); } catch (e) { /* ignore */ }
          return;
        }
        currentBatch = message.batchId;
        abortController = new AbortController();
        const batchId = message.batchId;
        const items = Array.isArray(message.items) ? message.items.slice(0, 2000) : [];
        if (!items.length) {
          try { port.postMessage({ type: 'error', batchId, error: '翻译批次为空' }); } catch (e) { /* ignore */ }
          currentBatch = null;
          abortController = null;
          return;
        }

        let progressBuffer = '';
        let progressTimer = null;
        let lastPost = 0;
        let sentPartial = false;
        const postProgress = () => {
          if (!progressBuffer) return;
          const delta = progressBuffer;
          progressBuffer = '';
          sentPartial = true;
          try { port.postMessage({ type: 'progress', batchId, delta }); } catch (e) { /* ignore */ }
        };
        const onDelta = (delta) => {
          progressBuffer += delta;
          const now = Date.now();
          if (now - lastPost >= 25) {
            lastPost = now;
            postProgress();
          } else if (!progressTimer) {
            progressTimer = setTimeout(() => {
              progressTimer = null;
              lastPost = Date.now();
              postProgress();
            }, 30);
          }
        };
        let reasoningTotal = 0;
        let reasoningPending = '';
        let lastReasoningPost = 0;
        const onReasoning = (delta, totalChars) => {
          reasoningTotal = totalChars;
          reasoningPending += delta;
          const now = Date.now();
          if (now - lastReasoningPost >= 300 || !lastReasoningPost) {
            lastReasoningPost = now;
            const added = reasoningPending;
            reasoningPending = '';
            try { port.postMessage({ type: 'reasoning', batchId, added, total: reasoningTotal }); } catch (e) { /* ignore */ }
          }
        };

        try {
          const settings = await getSettings(true);
          const candidates = settings.autoFallback
            ? settingsLib.getFallbackOrder(settings, settings.activeProviderId)
            : [settingsLib.getActiveProvider(settings)];

          const errors = [];
          let finished = false;

          for (let i = 0; i < candidates.length; i += 1) {
            if (abortController.signal.aborted) {
              const abortErr = new Error('任务已取消');
              abortErr.name = 'AbortError';
              throw abortErr;
            }
            const cand = candidates[i];
            progressBuffer = '';
            if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
            sentPartial = false;

            if (cand.type === settingsLib.PROVIDER_TYPES.BUILTIN_AI && !(NS.builtinAI && NS.builtinAI.isAvailable())) {
              if (message.clientHasBuiltinAI) {
                await switchActiveProvider(cand.id);
                try { port.postMessage({ type: 'delegateBuiltinAI', batchId, providerId: cand.id }); } catch (e) { /* ignore */ }
                finished = true;
                break;
              }
              const msg = '当前环境不支持 BuiltinAI';
              setProviderHealth(cand.id, { status: 'failed', error: msg });
              errors.push(`${cand.name}: ${msg}`);
              continue;
            }

            try {
              if (cand.type === settingsLib.PROVIDER_TYPES.OPENAI) {
                const result = await apiClient.translateBatch(settings, items, {
                  provider: cand,
                  onDelta,
                  onReasoning,
                  signal: abortController.signal,
                  timeoutMs: cand.timeoutMs || settings.timeoutMs
                });
                if (progressTimer) clearTimeout(progressTimer);
                postProgress();
                setProviderHealth(cand.id, { status: 'ok', error: '' });
                if (i > 0) {
                  await switchActiveProvider(cand.id);
                  try { port.postMessage({ type: 'providerSwitched', batchId, providerId: cand.id, providerName: cand.name }); } catch (e) { /* ignore */ }
                }
                try {
                  port.postMessage({ type: 'done', batchId, fullText: result.fullText || '' });
                } catch (e) { /* ignore */ }
              } else {
                const result = await apiClient.translateBatch(settings, items, {
                  provider: cand,
                  signal: abortController.signal,
                  onEntries: (entries) => {
                    if (entries && entries.length) {
                      sentPartial = true;
                      try { port.postMessage({ type: 'entries', batchId, entries }); } catch (e) { /* ignore */ }
                    }
                  }
                });
                if (progressTimer) clearTimeout(progressTimer);
                setProviderHealth(cand.id, { status: 'ok', error: '' });
                if (i > 0) {
                  await switchActiveProvider(cand.id);
                  try { port.postMessage({ type: 'providerSwitched', batchId, providerId: cand.id, providerName: cand.name }); } catch (e) { /* ignore */ }
                }
                const fallbackEntries = [];
                if (result && result.entries) {
                  for (const [id, text] of result.entries) fallbackEntries.push({ id, text });
                }
                try {
                  port.postMessage({
                    type: 'done',
                    batchId,
                    fullText: '',
                    structured: true,
                    entries: fallbackEntries,
                    missing: (result && result.missing) || []
                  });
                } catch (e) { /* ignore */ }
              }
              finished = true;
              break;
            } catch (err) {
              if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
              progressBuffer = '';
              if (isUserAbort(err, abortController.signal)) {
                throw err;
              }
              const msg = (err && err.message) ? err.message : String(err);
              setProviderHealth(cand.id, { status: 'failed', error: msg });
              errors.push(`${cand.name}: ${msg}`);
              if (sentPartial) {
                try { port.postMessage({ type: 'resetBatch', batchId }); } catch (e) { /* ignore */ }
              }
            }
          }

          if (!finished) {
            throw new Error(
              errors.length > 1
                ? `高优先级接口不可用，已顺延尝试但全部失败：\n${errors.join('\n')}`
                : (errors[0] || '翻译失败')
            );
          }
        } catch (err) {
          if (progressTimer) clearTimeout(progressTimer);
          try {
            port.postMessage({
              type: 'error',
              batchId,
              error: (err && err.message) ? err.message : String(err),
              code: (err && err.code) || (isUserAbort(err, abortController.signal) ? 'ABORT_ERR' : 'API_ERROR'),
              status: (err && err.status) || 0
            });
          } catch (e) { /* ignore */ }
        } finally {
          currentBatch = null;
          abortController = null;
        }
      });

      port.onDisconnect.addListener(() => {
        if (abortController) abortController.abort();
        abortController = null;
        currentBatch = null;
      });
    });
  }

  NS.messageRouter = {
    handleMessage,
    setupStreamPorts,
    setupOcrStreamPorts,
    setupFreeTranslatePorts,
    getSettings,
    redetectProviders,
    getHealthSnapshot,
    switchActiveProvider
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
