/**
 * 内容脚本总控制器：扫描、缓存、批处理队列、DOM 替换、视图切换、动态 DOM 与选区翻译。
 * DOM 安全原则：只修改 Text.nodeValue，不重写 innerHTML、不替换元素。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});
  const { dom, hash, logger, settings: settingsLib, outputParser, translation, pageScanner, mutation, visibility } = NS;
  const { TranslationTaskQueue } = translation;
  const { StreamingJsonlParser, parseFullOutput } = outputParser;

  const CACHE_LOAD_PAGE_SIZE = 800;
  const CACHE_SAVE_DEBOUNCE = 700;
  const CACHE_SAVE_BATCH = 40;

  function now() {
    return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function errorMessage(err) {
    if (!err) return '未知错误';
    if (typeof err === 'string') return err;
    return err.message || String(err);
  }

  function splitLongText(text, maxLength) {
    const limit = Math.max(200, Number(maxLength) || 6000);
    const out = [];
    let rest = String(text || '');
    while (rest.length > limit) {
      let cut = -1;
      const windowStart = Math.floor(limit * 0.45);
      const slice = rest.slice(0, limit);
      const punct = /[。！？!?；;\n](?=[^。！？!?；;\n]*$)/g;
      let m;
      while ((m = punct.exec(slice)) !== null) {
        if (m.index >= windowStart) cut = m.index + 1;
      }
      if (cut < 0) {
        const lastSpace = slice.lastIndexOf(' ');
        if (lastSpace >= windowStart) cut = lastSpace + 1;
      }
      if (cut <= 0 || cut > limit) cut = limit;
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    if (rest) out.push(rest);
    return out;
  }

  /**
   * 按原始换行符和每行前后空白（缩进、行尾空格、空行）拆分文本，
   * 只把每行核心内容作为待翻译片段，拼回时由扩展严格还原原始格式。
   */
  function buildFormatLayout(text, maxLength) {
    const raw = String(text || '');
    const layout = [];
    const parts = [];
    const tokens = raw.split(/(\r?\n)/);

    for (let i = 0; i < tokens.length; i += 1) {
      const seg = tokens[i];
      if (!seg) continue;
      if (seg === '\n' || seg === '\r\n') {
        layout.push({ type: 'literal', text: seg });
        continue;
      }
      if (!seg.trim()) {
        layout.push({ type: 'literal', text: seg });
        continue;
      }
      const m = seg.match(/^(\s*)([\s\S]*?)(\s*)$/);
      const leading = m ? m[1] : '';
      const core = m ? m[2] : seg;
      const trailing = m ? m[3] : '';
      if (leading) layout.push({ type: 'literal', text: leading });

      const chunks = splitLongText(core, maxLength);
      for (const chunk of chunks) {
        const cm = chunk.match(/^(\s*)([\s\S]*?)(\s*)$/);
        const cLead = cm ? cm[1] : '';
        const cCore = cm ? cm[2] : chunk;
        const cTrail = cm ? cm[3] : '';
        if (cLead) layout.push({ type: 'literal', text: cLead });
        if (cCore) {
          const partIndex = parts.length;
          parts.push(cCore);
          layout.push({ type: 'part', partIndex });
        }
        if (cTrail) layout.push({ type: 'literal', text: cTrail });
      }

      if (trailing) layout.push({ type: 'literal', text: trailing });
    }

    return { layout, parts };
  }

  /**
   * 按 buildFormatLayout 生成的结构拼回译文，完整还原换行与缩进。
   * stopAtMissing=true 时用于流式渲染，遇到未就绪片段即停止，避免提前输出孤立空白。
   */
  function assembleLayout(layout, getPartText, options) {
    options = options || {};
    const stopAtMissing = !!options.stopAtMissing;
    let out = '';
    let pendingLiteral = '';
    let complete = true;
    let hasPart = false;

    for (const seg of layout || []) {
      if (seg.type === 'literal') {
        pendingLiteral += seg.text;
        continue;
      }
      const raw = getPartText(seg.partIndex);
      const valid = raw !== undefined && raw !== null && String(raw).trim().length > 0;
      if (!valid) {
        complete = false;
        if (stopAtMissing) break;
        continue;
      }
      hasPart = true;
      out += pendingLiteral + String(raw).trim();
      pendingLiteral = '';
    }

    if (complete && hasPart) {
      out += pendingLiteral;
    }
    return { text: out, complete: complete && hasPart };
  }

  function isAbortError(err) {
    return !!(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
  }

  class ContentController {
    constructor() {
      this.pageKey = hash.normalizeUrl(root.location.href);
      this.domain = hash.domainOf(root.location.href);
      this.pageUrl = root.location.href;
      this.pageTitle = (root.document && root.document.title) || '';

      this.publicSettings = null;
      this.siteRule = NS.siteRules ? NS.siteRules.getRuleForUrl(this.pageUrl) : null;
      this.queue = null;
      this.queueStarted = false;

      this.viewMode = 'translated';
      this.sessionActive = false;
      this.scanning = false;
      this.initialScanStarted = false;
      this.lastError = '';

      this.stats = { detected: 0, translated: 0, pending: 0, failed: 0, hidden: 0, cacheHits: 0, needVisible: 0 };
      // "已检测"去重：页面所有文本节点（含中文/隐藏/无需翻译），同一节点多次扫描只计一次。
      this._detectedNodes = new WeakSet();

      this.nodeRecords = new WeakMap();
      this.recordsById = new Map();
      this.hashCache = new Map();
      this.fingerprintCache = new Map();
      this.memoryCache = new Map();
      this.itemsById = new Map();
      this.pendingItems = [];
      this.inflightTasks = new Map();
      this.knownOriginalHashes = new Set();
      this._scanVisCache = null;

      this.recordCounter = 0;
      this.itemCounter = 0;
      this.batchCounter = 0;
      this.scanGeneration = 0;
      this.scanAbort = null;

      this.pendingFlushTimer = null;
      this.cacheSaveBuffer = [];
      this.cacheSaveTimer = null;
      this.dynamicRoots = [];
      this.dynamicRootsTimer = null;
      this.dynamicScanRunning = false;
      this.stateReportTimer = null;

      this.mutationWatcher = null;
      this.visibilityWatcher = null;
      this.selectionOverlay = null;
      this.selectionAbort = null;
      this.lazyWatcher = null;   // 视口懒翻译观察器
      this.lazyPending = new Map(); // el -> Set<record>，等待滚动接近后入队

      // ---- SPA 导航 ----
      this.lastNavUrl = root.location.href;   // 上次感知到的 URL
      this._navHooked = false;                // history patch / 事件监听只装一次
      this._navHandling = false;              // 导航重置串行锁
      this._navPending = false;
      this._navRescanTimer = null;            // 导航后的补偿扫描定时器
      this._replacedAt = new WeakMap();       // node -> lastMs：站点反复重置节点的节流记录
    }

    /* ------------------------------------------------------------------ */
    /* 初始化                                                              */
    /* ------------------------------------------------------------------ */
    async init() {
      try {
        const resp = await this._send({ type: 'settings.getPublic' });
        this.publicSettings = settingsLib.sanitizePublic(resp && resp.settings ? resp.settings : {});
      } catch (err) {
        this.publicSettings = settingsLib.sanitizePublic({});
        logger.warn('读取公开设置失败，使用默认值', err);
      }
      logger.setDebug(this.publicSettings.debug);
      this.siteRule = NS.siteRules ? NS.siteRules.getRuleForUrl(this.pageUrl) : null;
      this.viewMode = this.publicSettings.defaultView === 'original' ? 'original' : 'translated';

      this._createQueue();
      this._initWatchers();

      await this._loadCacheForPage();

      // 低优先级后台扫描：恢复缓存、建立文本统计。若用户开启“自动翻译新增内容”，
      // 页面加载后即进入活动翻译状态。
      if (this.publicSettings.autoTranslateNew) {
        this.sessionActive = true;
      }
      if (this.sessionActive) this.queue.start();

      this._scheduleInitialScan();
      this._setupNavDetection();
      this._notifyState(true);
    }

    /* ------------------------------------------------------------------ */
    /* SPA 导航检测：页内跳转（pushState/popstate/hashchange）             */
    /* ------------------------------------------------------------------ */

    /**
     * 挂接导航检测：
     * 1) patch history.pushState / replaceState —— SPA 用它做客户端路由，原生事件不会触发；
     * 2) 监听 popstate / hashchange / pageshow —— 前进后退与 hash 路由。
     * 检测到 URL 变化后走 _handlePageNavigation() 完整重置。
     */
    _setupNavDetection() {
      if (this._navHooked) return;
      this._navHooked = true;
      const self = this;
      const detect = () => self._checkNavigation();
      try {
        const hist = root.history;
        if (hist) {
          for (const name of ['pushState', 'replaceState']) {
            const orig = hist[name];
            if (typeof orig !== 'function') continue;
            hist[name] = function (...args) {
              const ret = orig.apply(this, args);
              // 微任务后再检测：确保 location.href 已更新
              Promise.resolve().then(detect);
              return ret;
            };
          }
        }
      } catch (e) { /* 私有/隔离环境可能禁止改写 history，忽略 */ }
      if (root.addEventListener) {
        root.addEventListener('popstate', detect);
        root.addEventListener('hashchange', detect);
        root.addEventListener('pageshow', detect);
      }
      // 兜底轮询：某些站点用 location 赋值或 service worker 重定向，事件监听不到。
      // 300ms 间隔做字符串比较，开销可忽略。
      if (typeof root.setInterval === 'function') {
        root.setInterval(() => {
          const href = root.location ? root.location.href : '';
          if (href && href !== self.lastNavUrl) self._checkNavigation();
        }, 300);
      }
    }

    _checkNavigation() {
      const href = root.location ? root.location.href : '';
      if (!href || href === this.lastNavUrl) return;
      this.lastNavUrl = href;
      // 串行化：导航处理是异步的，快速连续跳转时不并发交错
      if (this._navHandling) {
        this._navPending = true;
        return;
      }
      this._navHandling = true;
      const run = async () => {
        try {
          await this._handlePageNavigation();
        } finally {
          this._navHandling = false;
          if (this._navPending) {
            this._navPending = false;
            this._checkNavigation();
          }
        }
      };
      run();
    }

    /**
     * SPA 页内跳转：完整重置页面状态后再重新扫描。
     * 原则：宁可把当前页当"新页面"，也不让旧页面的记录/任务/缓存残留污染新页面。
     */
    async _handlePageNavigation() {
      const url = root.location.href;
      logger.log('page navigation detected:', url);

      // 1. 中止一切进行中的工作
      if (this.scanAbort) {
        try { this.scanAbort.abort(); } catch (e) { /* ignore */ }
        this.scanAbort = null;
      }
      this._abortSelection();
      if (this.pendingFlushTimer) {
        root.clearTimeout(this.pendingFlushTimer);
        this.pendingFlushTimer = null;
      }
      if (this.dynamicRootsTimer) {
        root.clearTimeout(this.dynamicRootsTimer);
        this.dynamicRootsTimer = null;
      }
      this.dynamicRoots = [];

      // 2. 停队列并清空（旧页面任务全部作废，避免"一直翻译停不下来"）
      if (this.queue) {
        try { await this.queue.stop(); } catch (e) { /* ignore */ }
      }

      // 3. 更新页面身份
      this.pageKey = hash.normalizeUrl(url);
      this.domain = hash.domainOf(url);
      this.pageUrl = url;
      this.pageTitle = (root.document && root.document.title) || '';
      this.siteRule = NS.siteRules ? NS.siteRules.getRuleForUrl(url) : null;

      // 4. 清空旧页面的全部运行状态
      this.nodeRecords = new WeakMap();
      this.recordsById = new Map();
      this.itemsById = new Map();
      this.pendingItems = [];
      this.inflightTasks.clear();
      this.hashCache = new Map();
      this.fingerprintCache = new Map();
      this.memoryCache = new Map();
      this.knownOriginalHashes = new Set();
      this._scanVisCache = null;
      this.cacheSaveBuffer = [];
      if (this.cacheSaveTimer) {
        root.clearTimeout(this.cacheSaveTimer);
        this.cacheSaveTimer = null;
      }
      this.lazyPending = new Map();
      if (this.lazyWatcher) {
        try { this.lazyWatcher.disconnect(); } catch (e) { /* ignore */ }
        this.lazyWatcher = null;
      }
      if (this.visibilityWatcher) {
        try { this.visibilityWatcher.clear(); } catch (e) { /* ignore */ }
      }
      this.stats = { detected: 0, translated: 0, pending: 0, failed: 0, hidden: 0, cacheHits: 0, needVisible: 0 };
      this._detectedNodes = new WeakSet();
      this.recordCounter = 0;
      this.itemCounter = 0;
      this.batchCounter = 0;
      this.scanGeneration = 0;
      this.initialScanStarted = false;
      this.scanning = false;

      // 5. 重新加载新页面缓存、恢复队列，再触发全页扫描
      await this._loadCacheForPage();
      if (this.queueStarted) {
        if (this.sessionActive) this.queue.start();
      } else {
        this._createQueue();
        if (this.sessionActive) this.queue.start();
      }
      this._scheduleInitialScan();
      // 补偿扫描：SPA 跳转后新页面内容常是异步渲染（React/Vue 路由切换），
      // 首次扫描可能扑空。延迟再扫一次，让 detected/pending 尽快反映新页面真实规模。
      // 已有节点会被去重（nodeRecords），重复扫描开销可忽略。
      if (this._navRescanTimer) root.clearTimeout(this._navRescanTimer);
      this._navRescanTimer = root.setTimeout(() => {
        this._navRescanTimer = null;
        // 会话激活时这次也让新节点入队，避免"待翻译 0"持续到用户手动点翻译
        this.scanPage({ source: 'nav-rescan', enqueue: this._shouldAutoEnqueue(), priorityBase: 95000 });
      }, 800);
      this._notifyState(true);
      logger.log('page navigation reset done, pageKey =', this.pageKey);
    }

    _effectiveConcurrency() {
      const s = this.publicSettings || {};
      const base = Math.max(1, Number(s.maxConcurrency) || 2);
      const type = s.activeProviderType || 'openai';
      if (type === 'microsoft' || type === 'google') return Math.max(base, 4);
      if (type === 'builtin-ai') return Math.max(base, 3);
      return base;
    }

    _effectiveFlushDelay() {
      const type = (this.publicSettings && this.publicSettings.activeProviderType) || 'openai';
      return type === 'openai' ? 100 : 40;
    }

    _effectiveBatchConfig() {
      const s = this.publicSettings || {};
      const type = s.activeProviderType || 'openai';
      const maxChars = Math.max(200, Number(s.maxTextLength) || 6000);
      const maxItems = Math.max(1, Number(s.batchSize) || 40);
      if (type === 'microsoft' || type === 'google' || type === 'builtin-ai') {
        return {
          maxItems: Math.min(maxItems, 25),
          maxChars: Math.min(maxChars, 4000)
        };
      }
      // OpenAI 首屏首包适当收紧，避免首屏等待过长或超长批被截断
      if (this.batchCounter < 2) {
        return {
          maxItems: Math.min(maxItems, 15),
          maxChars: Math.min(maxChars, 2500)
        };
      }
      return { maxItems, maxChars };
    }

    _createQueue() {
      this.queue = new TranslationTaskQueue({
        concurrency: this._effectiveConcurrency(),
        maxRetries: 3,
        backoffBase: 600,
        executeTask: (task, signal) => this.executeBatch(task, signal),
        onTaskDone: (task, result) => {
          this.inflightTasks.delete(task.id);
          this._handleTaskMissing(task, result && result.missing ? result.missing : []);
          if (this.stats.failed === 0) this.lastError = '';
          this._flushPendingSoon(30);
          this._notifyState();
        },
        onTaskFinalError: (task, err) => {
          this.inflightTasks.delete(task.id);
          this._rollbackTaskPartials(task);
          this._markTaskFailed(task, err);
          this.lastError = `翻译请求失败：${errorMessage(err)}`;
          logger.warn('task final error', task.id, err);
          this._notifyState(true);
        },
        onTaskAttemptError: (task, err, attempt) => {
          this.lastError = `翻译请求失败（第 ${attempt} 次重试中）：${errorMessage(err)}`;
          this._rollbackTaskPartials(task);
          this._notifyState(true);
        },
        onIdle: () => {
          if (this.sessionActive && this.stats.pending === 0 && !this.scanning) {
            this._notifyState(true);
          }
        }
      });
      this.queueStarted = true;
    }

    _initWatchers() {
      this.mutationWatcher = new mutation.MutationWatcher({
        debounceMs: 180,
        maxWaitMs: 600,
        shouldIgnoreNode: (node) => !!(this.publicSettings && dom.findExcludedAncestor(node, this.publicSettings, this.siteRule)),
        onMutations: (textNodes) => this._handleMutatedTextNodes(textNodes),
        onRoots: (roots) => this._scanDynamicRootsSoon(roots)
      });
      this.mutationWatcher.start();

      this.visibilityWatcher = new visibility.VisibilityWatcher({
        intervalMs: 1200,
        chunkSize: 200,
        onVisible: (entry) => this._handleHiddenCandidateVisible(entry)
      });
      this.visibilityWatcher.start();

      this._initWakeTriggers();
    }

    /**
     * 唤醒触发器：滚动 / 缩放 / 点击 / 回车往往意味着用户展开了折叠内容
     * （details、手风琴、Tab 等）或滚到了未翻译区域。这些操作本身不产生 DOM
     * 文本变更，MutationObserver 感知不到；与其干等可见性轮询（最长 1.2s+），
     * 不如用低频去抖立即触发一次隐藏候选检查。检查本身分片 + 空闲调度，
     * 且 checkNow 内部有节流，成本可控。
     */
    _initWakeTriggers() {
      if (this._wakeTriggersInstalled) return;
      this._wakeTriggersInstalled = true;
      let timer = null;
      const kick = () => {
        if (timer) return;
        timer = root.setTimeout(() => {
          timer = null;
          // 没有隐藏候选或懒观察目标时什么都不做，几乎零开销。
          if (this.visibilityWatcher && this.visibilityWatcher.size) {
            this.visibilityWatcher.checkNow();
          }
        }, 180);
      };
      const doc = root.document;
      root.addEventListener('scroll', kick, { passive: true, capture: true });
      root.addEventListener('resize', kick, { passive: true });
      if (doc && doc.addEventListener) {
        doc.addEventListener('click', kick, true);
        doc.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') kick();
        }, true);
      }
    }

    _scheduleInitialScan() {
      if (this.initialScanStarted) return;
      this.initialScanStarted = true;
      // 入队策略跟随"是否会自动翻译"（自动翻译新增内容 或 会话激活），
      // 而不是写死 autoTranslateNew —— 否则 SPA 跳转后重扫只检测不入队，待翻译恒为 0。
      const run = () => this.scanPage({ source: 'init', enqueue: this._shouldAutoEnqueue(), priorityBase: 100000 });
      if (typeof root.requestIdleCallback === 'function') {
        root.requestIdleCallback(run, { timeout: 2500 });
      } else {
        root.setTimeout(run, 350);
      }
    }

    /* ------------------------------------------------------------------ */
    /* 运行时消息转发                                                      */
    /* ------------------------------------------------------------------ */
    _send(message) {
      return new Promise((resolve, reject) => {
        let settled = false;
        const done = (err, value) => {
          if (settled) return;
          settled = true;
          root.clearTimeout(timer);
          if (err) reject(err);
          else resolve(value);
        };
        const timer = root.setTimeout(() => done(new Error('后台响应超时')), 15000);
        try {
          if (!root.chrome || !root.chrome.runtime || !root.chrome.runtime.sendMessage) {
            done(new Error('chrome.runtime 不可用'));
            return;
          }
          root.chrome.runtime.sendMessage(message, (resp) => {
            const err = root.chrome.runtime.lastError;
            if (err) {
              done(new Error(err.message));
              return;
            }
            if (resp && resp.__error) {
              done(new Error(resp.__error));
              return;
            }
            done(null, resp || {});
          });
        } catch (err) {
          done(err);
        }
      });
    }

    /* ------------------------------------------------------------------ */
    /* 缓存                                                                */
    /* ------------------------------------------------------------------ */
    async _loadCacheForPage() {
      if (!this.publicSettings.cacheEnabled) return;
      let cursor = '';
      let guard = 0;
      try {
        while (guard < 100) {
          guard += 1;
          const resp = await this._send({ type: 'cache.getPageRecords', pageKey: this.pageKey, cursor });
          const records = (resp && resp.records) || [];
          for (const rec of records) {
            if (!rec || !rec.originalHash || !rec.original || !rec.translated) continue;
            if (rec.lang && rec.lang !== this.publicSettings.targetLanguage) continue;
            this._addCacheRecord(rec);
          }
          if (!resp || !resp.hasMore || !resp.nextCursor) break;
          cursor = resp.nextCursor;
        }
        logger.debug('page cache loaded', this.hashCache.size, this.fingerprintCache.size);
      } catch (err) {
        logger.warn('load page cache failed', err);
      }
    }

    _addCacheRecord(rec) {
      const existingHash = this.hashCache.get(rec.originalHash);
      if (!existingHash || (rec.updatedAt || 0) >= (existingHash.updatedAt || 0)) {
        this.hashCache.set(rec.originalHash, rec);
      }
      if (rec.fingerprint) {
        const existingFp = this.fingerprintCache.get(rec.fingerprint);
        if (!existingFp || (rec.updatedAt || 0) >= (existingFp.updatedAt || 0)) {
          this.fingerprintCache.set(rec.fingerprint, rec);
        }
      }
    }

    _lookupCache(originalText, originalHash, fingerprint) {
      if (!this.publicSettings.cacheEnabled) return null;
      let rec = this.hashCache.get(originalHash);
      if (!rec && fingerprint) rec = this.fingerprintCache.get(fingerprint);
      if (!rec) return null;
      // 多重策略命中也必须校验原文完全一致，防止页面内容变化时错误套用旧译文。
      if (String(rec.original || '') !== String(originalText || '')) return null;
      if (rec.lang && rec.lang !== this.publicSettings.targetLanguage) return null;
      return rec;
    }

    _scheduleCacheSave(record) {
      if (!this.publicSettings.cacheEnabled || !record || !record.translatedCore) return;
      this.cacheSaveBuffer.push(record);
      if (this.cacheSaveBuffer.length >= CACHE_SAVE_BATCH) this._flushCacheSave();
      else if (!this.cacheSaveTimer) {
        this.cacheSaveTimer = root.setTimeout(() => this._flushCacheSave(), CACHE_SAVE_DEBOUNCE);
      }
    }

    _flushCacheSave() {
      if (this.cacheSaveTimer) {
        root.clearTimeout(this.cacheSaveTimer);
        this.cacheSaveTimer = null;
      }
      if (!this.cacheSaveBuffer.length) return;
      const batch = this.cacheSaveBuffer.splice(0, CACHE_SAVE_BATCH * 2);
      const records = batch.map((r) => this._recordToCachePayload(r)).filter(Boolean);
      if (records.length) {
        this._send({
          type: 'cache.saveRecords',
          pageKey: this.pageKey,
          pageUrl: this.pageUrl,
          domain: this.domain,
          pageTitle: this.pageTitle,
          lang: this.publicSettings.targetLanguage,
          model: this.publicSettings.model,
          records
        }).catch((err) => {
          logger.warn('save cache failed', err);
          // 保存失败时把记录放回，下一次翻译完成或定时器会再次尝试。
          this.cacheSaveBuffer.push(...batch);
          if (this.cacheSaveBuffer.length > 500) this.cacheSaveBuffer.length = 500;
        });
      }
    }

    _recordToCachePayload(record) {
      if (!record || !record.originalCore || !record.translatedCore) return null;
      return {
        id: hash.cyrb53(`${this.pageKey}::${record.originalHash}::${record.fingerprint || ''}`, 3),
        pageKey: this.pageKey,
        pageUrl: this.pageUrl,
        domain: this.domain,
        original: record.originalCore,
        translated: record.translatedCore,
        originalHash: record.originalHash,
        fingerprint: record.fingerprint,
        lang: this.publicSettings.targetLanguage,
        model: this.publicSettings.model,
        createdAt: record.createdAt || Date.now(),
        updatedAt: Date.now(),
        state: 'translated'
      };
    }

    _getElementMetrics(element) {
      if (!element) return { visible: false, rect: null };
      if (this._scanVisCache && this._scanVisCache.has(element)) {
        return this._scanVisCache.get(element);
      }
      const visible = dom.isNodeVisible(element);
      let rect = null;
      if (visible && element.getBoundingClientRect) {
        try { rect = element.getBoundingClientRect(); } catch (e) { rect = null; }
      }
      const metrics = { visible, rect };
      if (this._scanVisCache) this._scanVisCache.set(element, metrics);
      return metrics;
    }

    /* ------------------------------------------------------------------ */
    /* 扫描与节点处理                                                      */
    /* ------------------------------------------------------------------ */
    async scanPage(options) {
      options = options || {};
      const body = root.document && root.document.body;
      if (!body) return;
      if (this.scanAbort) this.scanAbort.abort();
      const abort = new AbortController();
      this.scanAbort = abort;
      this.scanGeneration += 1;
      const generation = this.scanGeneration;
      this.scanning = true;
      this._notifyState(true);

      const enqueue = options.enqueue !== undefined ? options.enqueue : this._shouldAutoEnqueue();
      const priorityBase = Number(options.priorityBase) || 0;
      const roots = NS.siteRules ? NS.siteRules.resolveScanRoots(root.document, this.siteRule) : [body];
      this._scanVisCache = new WeakMap();

      try {
        await pageScanner.scanTextNodes(roots, {
          settings: this.publicSettings,
          siteRule: this.siteRule,
          chunkSize: options.chunkSize || 200,
          timeBudget: 12,
          signal: abort.signal,
          onNode: (node) => this.processTextNode(node, { enqueue, priorityBase }),
          onBatch: () => {
            // 每个时间片结束后清空布局缓存，避免跨帧滚动后 rect 过期
            this._scanVisCache = new WeakMap();
            if (enqueue) this._flushPendingSoon(this._effectiveFlushDelay());
          }
        });
      } catch (err) {
        if (!isAbortError(err)) logger.warn('scan page error', err);
      } finally {
        this._scanVisCache = null;
        if (generation === this.scanGeneration) {
          this.scanning = false;
        }
      }

      if (enqueue) {
        this._activateIdleRecords();
        this._flushPending();
      }
      this._notifyState(true);
    }

    /**
     * 处理一个候选文本节点。所有 DOM 写入都只经过 renderRecord -> node.nodeValue。
     */
    processTextNode(node, options) {
      options = options || {};
      if (!node || node.nodeType !== 3 || !node.isConnected) return true;
      const existing = this.nodeRecords.get(node);
      if (existing) return this._handleKnownNode(node, existing, options);

      const split = dom.splitTextWithWhitespace(node.nodeValue);
      if (!split.core || !split.core.trim()) return true;
      // 已检测 = 页面所有文本节点（含中文/无需翻译/纯数字等），同一节点只计一次。
      if (this._detectedNodes && !this._detectedNodes.has(node)) {
        this._detectedNodes.add(node);
        this.stats.detected += 1;
      }
      if (!dom.isLikelyNaturalLanguage(split.core, this.publicSettings.targetLanguage)) return true;
      // 已是目标语言（如目标中文时的纯中文节点）：翻译纯属浪费算力，直接忽略。
      if (!dom.needsTranslation(split.core, this.publicSettings.targetLanguage)) return true;

      const originalHash = hash.hashText(split.core);
      const fingerprint = dom.computeFingerprint(node);
      this.knownOriginalHashes.add(originalHash);

      const record = {
        id: `n${++this.recordCounter}`,
        node,
        originalCore: split.core,
        originalFull: split.full,
        leading: split.leading,
        trailing: split.trailing,
        originalHash,
        fingerprint,
        translatedCore: null,
        status: 'idle',
        currentState: 'original',
        expectedText: split.full,
        createdAt: Date.now(),
        updatedAt: 0,
        partCount: 1,
        parts: null,
        isPartial: false,
        fromCache: false,
        cacheId: null,
        lastError: ''
      };

      this.nodeRecords.set(node, record);
      this.recordsById.set(record.id, record);

      const element = node.parentElement;
      const metrics = this._getElementMetrics(element);
      if (metrics.visible) {
        // 可见且需要翻译的外文节点总数（含缓存命中/待翻/懒翻译/失败），
        // "待翻译" = needVisible − translated − failed。
        this.stats.needVisible += 1;
      } else {
        record.status = 'hidden';
        this.stats.hidden += 1;
        this.visibilityWatcher.add({ record, element, node });
        return true;
      }

      const cached = this._lookupCache(split.core, originalHash, fingerprint);
      const memCached = !cached && this.memoryCache ? this.memoryCache.get(originalHash) : null;
      if (cached) {
        record.translatedCore = String(cached.translated || '');
        record.fromCache = true;
        record.cacheId = cached.id;
        record.status = 'translated';
        record.currentState = 'original';
        this.stats.translated += 1;
        this.stats.cacheHits += 1;
        this.renderRecord(record);
        return true;
      }
      if (memCached && memCached.originalCore === split.core && memCached.translatedCore) {
        record.translatedCore = memCached.translatedCore;
        record.fromCache = true;
        record.status = 'translated';
        record.currentState = 'original';
        this.stats.translated += 1;
        this.stats.cacheHits += 1;
        this.renderRecord(record);
        this._scheduleCacheSave(record);
        return true;
      }

      if (options.enqueue !== false && (this.sessionActive || this.publicSettings.autoTranslateNew)) {
        this._queueRecordByVisibility(record, element, metrics.rect);
      } else {
        record.status = 'idle';
      }
      return true;
    }

    _handleKnownNode(node, record, options) {
      if (!node.isConnected) {
        this._markRecordStale(record);
        return true;
      }
      if (node.nodeValue === record.expectedText) return true;
      // 站点自身修改了已处理的文本节点（React 受控文本等）。旧记录不再代表当前内容，
      // 移除后作为新文本重新处理；旧缓存保留。
      // 防抖：站点频繁重渲染（SPA 跳转后计数/时间戳每帧刷新等）会反复把译文节点
      // 改回原文再改回，不加保护就会进入"翻译 -> 站点重置 -> 重建 -> 翻译"死循环。
      const now = Date.now();
      const lastReplaced = this._replacedAt && this._replacedAt.get(node);
      if (lastReplaced && now - lastReplaced < 2000) {
        // 2 秒内同一节点再次变化：认定是站点自己的抖动。更新期望值避免反复触发，
        // 但不新建记录、不重新翻译；等稳定后再走正常流程。
        record.expectedText = node.nodeValue;
        return true;
      }
      if (this._replacedAt) this._replacedAt.set(node, now);
      this._replaceRecordForChangedNode(node, record);
      return this.processTextNode(node, options);
    }

    _replaceRecordForChangedNode(node, record) {
      const oldStatus = record.status;
      this._unobserveLazy(node, record);
      if (oldStatus === 'translated') this.stats.translated = Math.max(0, this.stats.translated - 1);
      else if (oldStatus === 'failed') this.stats.failed = Math.max(0, this.stats.failed - 1);
      else if (oldStatus === 'hidden') this.stats.hidden = Math.max(0, this.stats.hidden - 1);
      else this.stats.pending = Math.max(0, this.stats.pending - 1);
      this.recordsById.delete(record.id);
      this.nodeRecords.delete(node);
      // 注意：stale/替换时不减 detected —— "已检测"是页面累计文本规模（含中文等），
      // 由 _detectedNodes 去重，只有页面导航重置才清空。
      // 可见记录被移除时要同步 needVisible（隐藏记录从未计入 needVisible）。
      if (oldStatus !== 'hidden') this.stats.needVisible = Math.max(0, this.stats.needVisible - 1);
      if (oldStatus === 'hidden' && this.visibilityWatcher) {
        this.visibilityWatcher.remove({ record });
      }
    }

    _markRecordStale(record) {
      if (!record || !this.recordsById.has(record.id)) return;
      this.recordsById.delete(record.id);
      this._unobserveLazy(record.node, record);
      if (record.status === 'translated') this.stats.translated = Math.max(0, this.stats.translated - 1);
      else if (record.status === 'failed') this.stats.failed = Math.max(0, this.stats.failed - 1);
      else if (record.status === 'hidden') this.stats.hidden = Math.max(0, this.stats.hidden - 1);
      else this.stats.pending = Math.max(0, this.stats.pending - 1);
      // 不减 detected：同 _replaceRecordForChangedNode 的说明。
      // 可见记录移除时同步 needVisible。
      if (record.status !== 'hidden') this.stats.needVisible = Math.max(0, this.stats.needVisible - 1);
      if (this.nodeRecords.get(record.node) === record) this.nodeRecords.delete(record.node);
      if (record.status === 'hidden' && this.visibilityWatcher) this.visibilityWatcher.remove({ record });
    }

    _priorityForElement(element, base, cachedRect) {
      base = base || 0;
      if (!element || (!cachedRect && !element.getBoundingClientRect)) return base + 1000000;
      try {
        const rect = cachedRect || element.getBoundingClientRect();
        if (!rect || (rect.width <= 0 && rect.height <= 0)) return base + 1000000;
        const vh = root.innerHeight || 800;
        // 视口内节点优先级最高（0..1000），其次是视口下方，最后是视口上方
        if (rect.bottom > 0 && rect.top < vh) {
          return base + Math.max(0, rect.top);
        }
        if (rect.top >= vh) {
          return base + 10000 + (rect.top - vh);
        }
        return base + 50000 + Math.abs(rect.bottom);
      } catch (e) {
        return base + 1000000;
      }
    }

    /**
     * 是否处于"当前视口附近"（上下各扩约 0.8 屏）。视口外的内容走懒翻译，
     * 等滚动接近时再入队，避免为用户根本没看到的几千个节点浪费算力。
     */
    _nearViewport(el, cachedRect) {
      try {
        const r = cachedRect || (el && el.getBoundingClientRect && el.getBoundingClientRect());
        if (!r) return true;
        const vh = root.innerHeight || 800;
        return r.bottom > -vh * 0.8 && r.top < vh * 1.8;
      } catch (e) {
        return true;
      }
    }

    /**
     * 活跃会话下统一入队入口：视口附近立即翻译；远处注册懒观察，
     * 滚动接近时自动入队（保持视口优先顺序）。
     */
    _queueRecordByVisibility(record, el, cachedRect) {
      if (!this.sessionActive && !this.publicSettings.autoTranslateNew) {
        record.status = 'idle';
        return false;
      }
      if (this._nearViewport(el, cachedRect) || typeof IntersectionObserver !== 'function') {
        this.stats.pending += 1;
        record.lastError = '';
        this._enqueueRecord(record, this._priorityForElement(el, 0, cachedRect));
        return true;
      }
      record.status = 'idle';
      this._observeLazy(el, record);
      return false;
    }

    _ensureLazyWatcher() {
      if (this.lazyWatcher || typeof IntersectionObserver !== 'function') return;
      this.lazyWatcher = new IntersectionObserver((entries) => {
        let woke = false;
        for (const entry of entries) {
          // 必须先判断 isIntersecting：首次 observe 时对视口外节点也会回调 isIntersecting=false，
          // 只有真正进入视口后才能取消观察并唤醒对应记录。
          if (!entry.isIntersecting) continue;
          this.lazyWatcher.unobserve(entry.target);
          const set = this.lazyPending.get(entry.target);
          this.lazyPending.delete(entry.target);
          if (!set || !set.size) continue;
          if (!this.sessionActive) continue;
          for (const record of set) {
            if (!record || !this.recordsById.has(record.id)) continue;
            if (record.status !== 'idle') continue;
            if (!record.node || !record.node.parentElement) continue;
            woke = true;
            this.stats.pending += 1;
            record.lastError = '';
            this._enqueueRecord(record, this._priorityForElement(record.node.parentElement));
          }
        }
        if (woke) this._flushPendingSoon(this._effectiveFlushDelay());
      }, { rootMargin: '80% 0px' });
    }

    _observeLazy(el, record) {
      if (!el || !record) return;
      this._ensureLazyWatcher();
      if (!this.lazyWatcher) {
        // 环境不支持 IntersectionObserver：退回立即翻译。
        this.stats.pending += 1;
        record.lastError = '';
        this._enqueueRecord(record, this._priorityForElement(el));
        return;
      }
      let set = this.lazyPending.get(el);
      if (!set) {
        set = new Set();
        this.lazyPending.set(el, set);
        this.lazyWatcher.observe(el);
      }
      set.add(record);
    }

    _unobserveLazy(node, record) {
      const el = node && node.parentElement;
      if (!el) return;
      const set = this.lazyPending.get(el);
      if (!set) return;
      if (record) {
        set.delete(record);
        if (set.size > 0) return;
      }
      this.lazyPending.delete(el);
      try { if (this.lazyWatcher) this.lazyWatcher.unobserve(el); } catch (e) { /* ignore */ }
    }

    /* ------------------------------------------------------------------ */
    /* 队列 / 批处理                                                       */
    /* ------------------------------------------------------------------ */
    _shouldAutoEnqueue() {
      if (!this.publicSettings) return false;
      if (this.publicSettings.autoTranslateNew) return true;
      // 用户已显式启动本页翻译会话（处于"显示译文"状态）：
      // 展开/滚动新进入可视区的内容一律自动翻译，对齐浏览器自带翻译的行为。
      // autoTranslateDynamic 只影响未开启会话时后台动态内容的自动翻译。
      return !!this.sessionActive;
    }

    _enqueueRecord(record, priority) {
      if (!record || record.status === 'translated') return;
      if (record.status === 'failed') {
        this.stats.failed = Math.max(0, this.stats.failed - 1);
        this.stats.pending += 1;
      } else if (record.status !== 'pending' && record.status !== 'translating' && record.status !== 'idle') {
        return;
      }
      record.status = 'pending';
      record.lastError = '';
      if (record.partCount > 1 && record.parts && record.parts.size) record.parts.clear();

      const layoutPlan = buildFormatLayout(record.originalCore, this.publicSettings.maxTextLength);
      const parts = layoutPlan.parts.length ? layoutPlan.parts : [record.originalCore];
      record.layout = layoutPlan.parts.length ? layoutPlan.layout : [{ type: 'part', partIndex: 0 }];
      record.partCount = parts.length;
      record.parts = new Map();

      for (let i = 0; i < parts.length; i += 1) {
        const item = {
          id: `i${++this.itemCounter}`,
          recordId: record.id,
          partIndex: i,
          partCount: parts.length,
          text: parts[i],
          priority: priority === undefined ? 100000 : priority + i,
          order: this.itemCounter,
          record
        };
        this.itemsById.set(item.id, item);
        this.pendingItems.push(item);
      }
      const { maxItems } = this._effectiveBatchConfig();
      if (this.pendingItems.length >= maxItems && this.queueStarted && this.sessionActive) {
        this._flushPending();
      } else {
        this._flushPendingSoon(this._effectiveFlushDelay());
      }
    }

    _activateIdleRecords() {
      const idle = Array.from(this.recordsById.values()).filter((r) => r.status === 'idle');
      for (const record of idle) {
        if (!record.node || !record.node.isConnected) {
          this._markRecordStale(record);
          continue;
        }
        const el = record.node.parentElement;
        if (!el || !dom.isNodeVisible(el)) continue;
        this._queueRecordByVisibility(record, el);
      }
    }

    _retryFailedRecords() {
      const failed = Array.from(this.recordsById.values()).filter((r) => r.status === 'failed');
      for (const record of failed) {
        if (!record.node || !record.node.isConnected) {
          this._markRecordStale(record);
          continue;
        }
        const el = record.node.parentElement;
        if (!el || !dom.isNodeVisible(el)) continue;
        this._queueRecordByVisibility(record, el);
      }
    }

    _flushPendingSoon(delay) {
      if (this.pendingFlushTimer) return;
      this.pendingFlushTimer = root.setTimeout(() => {
        this.pendingFlushTimer = null;
        this._flushPending();
      }, delay === undefined ? 150 : delay);
    }

    _flushPending() {
      if (this.pendingFlushTimer) {
        root.clearTimeout(this.pendingFlushTimer);
        this.pendingFlushTimer = null;
      }
      if (!this.pendingItems.length || !this.queueStarted || !this.sessionActive) {
        if (!this.sessionActive) this.pendingItems = [];
        return;
      }
      const items = this.pendingItems.filter((item) => {
        const r = item.record;
        return r && r.node && r.node.isConnected && (r.status === 'pending' || r.status === 'translating');
      });
      this.pendingItems = [];

      items.sort((a, b) => (a.priority - b.priority) || (a.order - b.order));
      const { maxItems, maxChars } = this._effectiveBatchConfig();
      const dedupByText = new Map();
      let batch = [];
      let chars = 0;

      const pushBatch = () => {
        if (!batch.length) return;
        const task = {
          id: `b${++this.batchCounter}`,
          items: batch,
          _wireById: new Map(batch.map((it) => [it.id, it])),
          priority: batch.reduce((s, it) => s + it.priority, 0) / batch.length,
          parseRecovery: 0,
          createdAt: Date.now()
        };
        this.inflightTasks.set(task.id, task);
        this.queue.enqueue(task, task.priority);
        batch = [];
        chars = 0;
      };

      for (const item of items) {
        const r = item.record;
        // 优先命中会话内内存缓存（例如刚刚翻完的相同短语）
        if (item.partCount <= 1 && this.memoryCache) {
          const mem = this.memoryCache.get(r.originalHash);
          if (mem && mem.originalCore === r.originalCore && mem.translatedCore) {
            if (r.status !== 'translated') {
              this.stats.pending = Math.max(0, this.stats.pending - 1);
              this.stats.translated += 1;
              this.stats.cacheHits += 1;
            }
            r.translatedCore = mem.translatedCore;
            r.fromCache = true;
            r.status = 'translated';
            r.isPartial = false;
            r.updatedAt = Date.now();
            this.renderRecord(r);
            this._scheduleCacheSave(r);
            continue;
          }
        }

        // 同批次相同原文去重：只发一条请求，译文回填给所有订阅节点
        if (item.partCount <= 1 && dedupByText.has(item.text)) {
          dedupByText.get(item.text).subscribers.push(item);
          continue;
        }

        const wireItem = { ...item, subscribers: [item] };
        if (item.partCount <= 1) dedupByText.set(item.text, wireItem);

        const itemChars = wireItem.text.length;
        if (batch.length && (batch.length >= maxItems || chars + itemChars > maxChars)) pushBatch();
        batch.push(wireItem);
        chars += itemChars;
      }
      pushBatch();
    }

    async _runWindowBuiltinAI(task, signal, onEntry) {
      try {
        const res = await NS.builtinAI.translateBatch(task.items, this.publicSettings.targetLanguage, {
          signal,
          concurrency: 3,
          onEntry: (entry) => {
            if (!entry) return;
            try { onEntry({ id: entry.id, text: String(entry.text || '') }, true); } catch (err) { logger.warn('onEntry error', err); }
          }
        });
        return {
          entries: (res && res.entries) || new Map(),
          fullText: '',
          missing: (res && res.missing) || []
        };
      } catch (err) {
        if (isAbortError(err) || (signal && signal.aborted)) throw err;
        if (this.publicSettings && this.publicSettings.autoFallback !== false) {
          try {
            const resp = await this._send({
              type: 'provider.markFailedAndFallback',
              failedProviderId: 'builtin-ai',
              error: errorMessage(err)
            });
            if (resp && resp.ok && !resp.exhausted && resp.publicSettings) {
              this.publicSettings = settingsLib.sanitizePublic(resp.publicSettings);
              if (this.queue) this.queue.concurrency = this._effectiveConcurrency();
              this._rollbackTaskPartials(task);
              return this._runStreamPort(task, signal, onEntry);
            }
          } catch (fallbackErr) {
            logger.warn('builtin-ai fallback failed', fallbackErr);
          }
        }
        throw err;
      }
    }

    /**
     * 通过 Port 或浏览器内置 AI 执行批量翻译（支持高优先级不可用时自动顺延）。
     * @param {Function} [onReasoning] 收到模型思维链增量时回调 (addedText:string, totalChars:number)
     * @returns Promise<{entries:Map, fullText:string, missing:string[]}>
     */
    _runPortTranslation(task, signal, onEntry, onReasoning) {
      if (this.publicSettings
        && this.publicSettings.activeProviderType === 'builtin-ai'
        && NS.builtinAI
        && NS.builtinAI.isAvailable()) {
        return this._runWindowBuiltinAI(task, signal, onEntry);
      }
      return this._runStreamPort(task, signal, onEntry, onReasoning);
    }

    _runStreamPort(task, signal, onEntry, onReasoning) {
      return new Promise((resolve, reject) => {
        let port;
        try {
          port = root.chrome.runtime.connect({ name: 'translation-stream' });
        } catch (err) {
          reject(err);
          return;
        }
        const knownIds = new Set(task.items.map((it) => it.id));
        let parser = new StreamingJsonlParser(knownIds);
        const structuredEntries = new Map();
        const emitted = new Set();
        let settled = false;

        const finish = (value, isError) => {
          if (settled) return;
          settled = true;
          try { if (signal && signal.removeEventListener) signal.removeEventListener('abort', onAbort); } catch (e) { /* ignore */ }
          if (isError) reject(value);
          else resolve(value);
        };
        const onAbort = () => {
          const err = new Error('任务已取消');
          err.name = 'AbortError';
          finish(err, true);
          try { port.postMessage({ type: 'cancel', batchId: task.id }); } catch (e) { /* ignore */ }
          try { port.disconnect(); } catch (e) { /* ignore */ }
        };

        port.onMessage.addListener((msg) => {
          if (!msg || msg.batchId !== task.id) return;
          if (msg.type === 'resetBatch') {
            parser = new StreamingJsonlParser(knownIds);
            structuredEntries.clear();
            emitted.clear();
            this._rollbackTaskPartials(task);
            return;
          }
          if (msg.type === 'providerSwitched') {
            if (this.publicSettings) {
              this.publicSettings.activeProviderId = msg.providerId || this.publicSettings.activeProviderId;
              this.publicSettings.activeProviderName = msg.providerName || this.publicSettings.activeProviderName;
            }
            return;
          }
          if (msg.type === 'delegateBuiltinAI') {
            settled = true;
            try { if (signal && signal.removeEventListener) signal.removeEventListener('abort', onAbort); } catch (e) { /* ignore */ }
            try { port.disconnect(); } catch (e) { /* ignore */ }
            this._runWindowBuiltinAI(task, signal, onEntry).then(resolve, reject);
            return;
          }
          if (msg.type === 'reasoning') {
            if (onReasoning) {
              try { onReasoning(String(msg.added || ''), Number(msg.total) || 0); } catch (err) { /* ignore */ }
            }
            return;
          }
          if (msg.type === 'entries' && Array.isArray(msg.entries)) {
            for (const e of msg.entries) {
              if (!e || !knownIds.has(e.id) || emitted.has(e.id)) continue;
              const text = String(e.text || '');
              emitted.add(e.id);
              structuredEntries.set(e.id, text);
              try { onEntry({ id: e.id, text }, true); } catch (err) { logger.warn('onEntry error', err); }
            }
            return;
          }
          if (msg.type === 'progress') {
            const delta = String(msg.delta || '');
            if (delta) {
              const updates = parser.push(delta);
              for (const e of updates) {
                if (emitted.has(e.id)) continue;
                if (!e.partial) emitted.add(e.id);
                try { onEntry({ id: e.id, text: String(e.text || '') }, false); } catch (err) { logger.warn('onEntry error', err); }
              }
            }
          } else if (msg.type === 'done') {
            if (msg.structured) {
              if (Array.isArray(msg.entries)) {
                for (const e of msg.entries) {
                  if (!e || !knownIds.has(e.id)) continue;
                  const text = String(e.text || '');
                  if (!structuredEntries.has(e.id)) structuredEntries.set(e.id, text);
                  if (!emitted.has(e.id)) {
                    emitted.add(e.id);
                    try { onEntry({ id: e.id, text }, true); } catch (err) { logger.warn('onEntry error', err); }
                  }
                }
              }
              const missing = Array.from(knownIds).filter((id) => !structuredEntries.has(id));
              finish({ entries: structuredEntries, fullText: '', missing });
              try { port.disconnect(); } catch (e) { /* ignore */ }
              return;
            }
            const fullText = String(msg.fullText || '');
            const finalUpdates = parser.finalize();
            for (const e of finalUpdates) {
              if (emitted.has(e.id)) continue;
              emitted.add(e.id);
              try { onEntry(e, true); } catch (err) { logger.warn('onEntry error', err); }
            }
            const entries = new Map(parser.getAll());
            try {
              const fallback = parseFullOutput(fullText, knownIds);
              for (const [id, text] of fallback.entries) {
                if (!entries.has(id)) entries.set(id, text);
              }
            } catch (e) { /* ignore */ }
            for (const [id, text] of entries) {
              if (!emitted.has(id)) {
                emitted.add(id);
                try { onEntry({ id, text }, true); } catch (err) { logger.warn('onEntry error', err); }
              }
            }
            const missing = Array.from(knownIds).filter((id) => !entries.has(id));
            finish({ entries, fullText, missing });
            try { port.disconnect(); } catch (e) { /* ignore */ }
          } else if (msg.type === 'error') {
            const err = new Error(msg.error || '翻译 API 返回错误');
            err.code = msg.code || 'API_ERROR';
            finish(err, true);
            try { port.disconnect(); } catch (e) { /* ignore */ }
          }
        });

        port.onDisconnect.addListener(() => {
          if (settled) return;
          let msg = '后台连接已断开（Service Worker 可能重启）';
          try {
            if (root.chrome && root.chrome.runtime && root.chrome.runtime.lastError) {
              msg = root.chrome.runtime.lastError.message || msg;
            }
          } catch (e) { /* ignore */ }
          const err = new Error(msg);
          err.code = 'PORT_DISCONNECTED';
          finish(err, true);
        });

        if (signal) signal.addEventListener('abort', onAbort);
        try {
          port.postMessage({
            type: 'translateBatch',
            batchId: task.id,
            clientHasBuiltinAI: !!(NS.builtinAI && NS.builtinAI.isAvailable()),
            items: task.items.map((it) => ({ id: it.id, text: it.text }))
          });
        } catch (err) {
          finish(err, true);
        }
      });
    }

    /**
     * 执行一个翻译任务：流式进度中实时 render，完成后最终落盘。
     */
    async executeBatch(task, signal) {
      if (!task || !task.items || !task.items.length) return { missing: [] };
      if (this.queue && this.queue._stopped) {
        const err = new Error('翻译队列已停止');
        err.name = 'AbortError';
        throw err;
      }
      if (!task._wireById) {
        task._wireById = new Map(task.items.map((it) => [it.id, it]));
      }
      const knownIds = new Set(task.items.map((it) => it.id));
      const { entries, missing } = await this._runPortTranslation(task, signal, (entry, final) => {
        this._applyEntry(task, entry, final);
      });

      for (const wireItem of task.items) {
        if (!entries.has(wireItem.id) || !String(entries.get(wireItem.id) || '').trim()) continue;
        const subs = wireItem.subscribers || [wireItem];
        for (const sub of subs) {
          this._finalizeRecordIfComplete(sub.record, task);
        }
      }

      const finalMissing = Array.from(knownIds).filter((id) => {
        return !entries.has(id) || !String(entries.get(id) || '').trim();
      });
      return { missing: finalMissing.length ? finalMissing : missing };
    }

    _applyEntry(task, entry, final) {
      const wireItem = (task && task._wireById && task._wireById.get(entry.id)) || this.itemsById.get(entry.id);
      if (!wireItem) return;
      const text = String(entry.text || '');
      if (!text.trim()) return;
      const subs = wireItem.subscribers || [wireItem];
      for (const item of subs) {
        if (!item || !item.record) continue;
        const record = item.record;
        if (record.status === 'translated') continue;
        if (record.status === 'failed') {
          this.stats.failed = Math.max(0, this.stats.failed - 1);
          this.stats.pending += 1;
        }
        record.status = 'translating';
        record.lastError = '';
        if (item.partCount <= 1) {
          const assembled = record.layout && record.layout.length > 1
            ? assembleLayout(record.layout, () => text, { stopAtMissing: true }).text
            : text;
          record.translatedCore = assembled;
          record.isPartial = !final;
          this.renderRecord(record);
          if (final && this.memoryCache && record.originalHash) {
            this.memoryCache.set(record.originalHash, { originalCore: record.originalCore, translatedCore: assembled });
          }
        } else {
          if (!record.parts) record.parts = new Map();
          record.parts.set(item.partIndex, text);
          const assembled = record.layout
            ? assembleLayout(record.layout, (idx) => record.parts.get(idx), { stopAtMissing: true })
            : null;
          if (assembled && assembled.text) {
            record.translatedCore = assembled.text;
            record.isPartial = assembled.complete ? !final : true;
            this.renderRecord(record);
          }
        }
      }
    }

    _finalizeRecordIfComplete(record, task) {
      if (!record || record.status === 'translated') return;
      let finalText = null;
      if (record.partCount <= 1) {
        if (record.translatedCore && record.translatedCore.trim()) {
          finalText = record.layout && record.layout.length > 1
            ? assembleLayout(record.layout, () => record.translatedCore, { stopAtMissing: false }).text
            : record.translatedCore.trim();
        }
      } else if (record.layout) {
        const assembled = assembleLayout(record.layout, (idx) => record.parts && record.parts.get(idx), { stopAtMissing: false });
        if (!assembled.complete) return;
        finalText = assembled.text;
      } else {
        const parts = [];
        for (let i = 0; i < record.partCount; i += 1) {
          const p = record.parts && record.parts.get(i);
          if (p === undefined || p === null || !String(p).trim()) return;
          parts.push(String(p).trim());
        }
        finalText = parts.join('');
      }
      if (!finalText || !finalText.trim()) return;
      if (record.status !== 'translated') {
        this.stats.pending = Math.max(0, this.stats.pending - 1);
        this.stats.translated += 1;
      }
      record.translatedCore = finalText;
      record.status = 'translated';
      record.isPartial = false;
      record.updatedAt = Date.now();
      record.currentState = 'original';
      if (this.memoryCache && record.partCount <= 1 && record.originalHash) {
        this.memoryCache.set(record.originalHash, { originalCore: record.originalCore, translatedCore: finalText });
      }
      this.renderRecord(record);
      this._scheduleCacheSave(record);
    }

    _handleTaskMissing(task, missingIds) {
      if (!missingIds || !missingIds.length) return;
      const missingItems = [];
      for (const id of missingIds) {
        const wireItem = (task && task._wireById && task._wireById.get(id)) || this.itemsById.get(id);
        if (!wireItem) continue;
        const subs = (wireItem.subscribers || [wireItem]).filter((s) => s && s.record && s.record.status !== 'translated');
        if (!subs.length) continue;
        missingItems.push({ ...subs[0], subscribers: subs });
      }
      if (!missingItems.length) return;

      if ((task.parseRecovery || 0) < 2) {
        const recovery = {
          id: `b${++this.batchCounter}`,
          items: missingItems,
          _wireById: new Map(missingItems.map((it) => [it.id, it])),
          priority: (task.priority || 0) + 50,
          parseRecovery: (task.parseRecovery || 0) + 1,
          createdAt: Date.now()
        };
        this.inflightTasks.set(recovery.id, recovery);
        this.queue.enqueue(recovery, recovery.priority);
        logger.warn('batch missing entries, recovery scheduled', task.id, missingIds.length);
        return;
      }

      const affected = new Set();
      for (const item of missingItems) {
        for (const sub of (item.subscribers || [item])) {
          if (sub && sub.record) affected.add(sub.record);
        }
      }
      for (const record of affected) {
        if (record.status === 'translated') continue;
        record.status = 'failed';
        record.translatedCore = null;
        record.isPartial = false;
        if (record.parts) record.parts.clear();
        this.stats.pending = Math.max(0, this.stats.pending - 1);
        this.stats.failed += 1;
        record.lastError = '模型输出缺少对应节点 ID 或输出为空';
        this.renderRecord(record);
      }
      if (affected.size) this.lastError = `${affected.size} 个片段因模型输出格式不完整而失败`;
    }

    _taskRecords(task) {
      const records = new Set();
      if (!task || !Array.isArray(task.items)) return records;
      for (const it of task.items) {
        for (const sub of (it.subscribers || [it])) {
          if (sub && sub.record) records.add(sub.record);
        }
      }
      return records;
    }

    _rollbackTaskPartials(task) {
      if (!task) return;
      for (const record of this._taskRecords(task)) {
        if (!record || record.status === 'translated' || record.status === 'failed') continue;
        record.translatedCore = null;
        record.isPartial = false;
        if (record.parts) record.parts.clear();
        record.status = 'pending';
        this.renderRecord(record);
      }
    }

    _markTaskFailed(task, err) {
      for (const record of this._taskRecords(task)) {
        if (!record || record.status === 'translated') continue;
        if (record.status === 'failed') continue;
        record.status = 'failed';
        record.translatedCore = null;
        record.isPartial = false;
        if (record.parts) record.parts.clear();
        this.stats.pending = Math.max(0, this.stats.pending - 1);
        this.stats.failed += 1;
        record.lastError = errorMessage(err);
        this.renderRecord(record);
      }
    }

    /* ------------------------------------------------------------------ */
    /* DOM 渲染（唯一写入口）                                              */
    /* ------------------------------------------------------------------ */
    renderRecord(record) {
      if (!record || !record.node || !record.node.isConnected) {
        if (record) this._markRecordStale(record);
        return;
      }
      const node = record.node;
      let desired;
      if (this.viewMode === 'original' || !record.translatedCore) {
        desired = record.originalFull;
        record.currentState = 'original';
      } else {
        desired = record.leading + record.translatedCore + record.trailing;
        record.currentState = 'translated';
      }
      if (node.nodeValue === desired) {
        record.expectedText = desired;
        return;
      }
      try {
        node.nodeValue = desired;
        record.expectedText = desired;
      } catch (err) {
        logger.warn('render node failed', err, record.id);
      }
    }

    setViewMode(mode) {
      this.viewMode = mode === 'original' ? 'original' : 'translated';
      for (const record of this.recordsById.values()) {
        this.renderRecord(record);
      }
      this._notifyState(true);
    }

    toggleView() {
      this.setViewMode(this.viewMode === 'original' ? 'translated' : 'original');
      return this.viewMode;
    }

    showOriginal() {
      this.setViewMode('original');
      return { ok: true, viewMode: 'original' };
    }

    showTranslated() {
      this.setViewMode('translated');
      return { ok: true, viewMode: 'translated' };
    }

    /* ------------------------------------------------------------------ */
    /* 对外操作                                                            */
    /* ------------------------------------------------------------------ */
    async translatePage() {
      if (!this.publicSettings) await this.init();
      this.sessionActive = true;
      if (!this.queueStarted || !this.queue) this._createQueue();
      this.queue.start();
      this._retryFailedRecords();
      this._activateIdleRecords();
      this._flushPending();
      await this.scanPage({ source: 'user', enqueue: true, priorityBase: 0 });
      this._notifyState(true);
    }

    /**
     * 仅清除本页翻译缓存（内存 + IndexedDB 持久层），并把已翻译节点复位为原文。
     * 不自动重新翻译；需要重译时用户再点「翻译当前网页」。
     */
    async clearPageCache() {
      this.hashCache.clear();
      this.fingerprintCache.clear();
      if (this.memoryCache) this.memoryCache.clear();
      if (this.cacheSaveTimer) {
        root.clearTimeout(this.cacheSaveTimer);
        this.cacheSaveTimer = null;
      }
      this.cacheSaveBuffer = [];
      try {
        await this._send({ type: 'cache.clearPage', pageKey: this.pageKey });
      } catch (err) {
        logger.warn('clear page cache failed', err);
      }

      // 停掉进行中的任务，避免旧结果写回复位后的节点。
      await this.stopTranslation();
      this.lastError = '';

      const records = Array.from(this.recordsById.values());
      for (const record of records) {
        if (!record || !record.node) continue;
        if (!record.node.isConnected) continue;
        if (record.status === 'translated') this.stats.translated = Math.max(0, this.stats.translated - 1);
        else if (record.status === 'failed') this.stats.failed = Math.max(0, this.stats.failed - 1);
        else if (record.status === 'hidden') {
          this.stats.hidden = Math.max(0, this.stats.hidden - 1);
          // 清缓存会把 hidden 也复位为 idle，补计 needVisible（它之前是 hidden 未计入）
          this.stats.needVisible += 1;
        }
        else this.stats.pending = Math.max(0, this.stats.pending - 1);
        record.translatedCore = null;
        record.isPartial = false;
        record.fromCache = false;
        record.cacheId = null;
        record.lastError = '';
        if (record.parts) record.parts.clear();
        record.status = 'idle';
        record.currentState = 'original';
        this.renderRecord(record);
      }
      this._notifyState(true);
      return { ok: true };
    }

    async stopTranslation() {
      this._abortSelection();
      if (this.scanAbort) this.scanAbort.abort();
      this.sessionActive = false;
      this.pendingItems = [];
      if (this.pendingFlushTimer) {
        root.clearTimeout(this.pendingFlushTimer);
        this.pendingFlushTimer = null;
      }
      const tasks = Array.from(this.inflightTasks.values());
      for (const task of tasks) this._rollbackTaskPartials(task);
      if (this.queue) await this.queue.stop();
      this.lastError = '翻译已停止';
      this._notifyState(true);
    }

    _abortSelection() {
      if (this.selectionAbort) {
        try { this.selectionAbort.abort(); } catch (e) { /* ignore */ }
        this.selectionAbort = null;
      }
    }

    _sleepCancellable(ms, signal) {
      return new Promise((resolve) => {
        if (signal && signal.aborted) { resolve(); return; }
        const timer = root.setTimeout(() => {
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          root.clearTimeout(timer);
          resolve();
        };
        if (signal) signal.addEventListener('abort', onAbort);
      });
    }

    _readLiveSelectionText() {
      try {
        const sel = root.getSelection ? root.getSelection() : null;
        const raw = sel ? sel.toString() : '';
        if (raw && raw.trim()) return raw;
      } catch (e) { /* ignore */ }
      try {
        const el = root.document && root.document.activeElement;
        if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')
          && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number'
          && el.selectionEnd > el.selectionStart) {
          return String(el.value || '').slice(el.selectionStart, el.selectionEnd);
        }
      } catch (e) { /* ignore */ }
      return '';
    }

    async translateSelection(preferredText) {
      // Chrome/Edge 右键菜单传入的 info.selectionText 会自动剥离所有换行符并压缩空白，
      // 因此优先读取页面实时的 window.getSelection().toString() 以保留真实换行和缩进。
      const fallback = String(preferredText || '');
      const live = this._readLiveSelectionText();
      let text = fallback;
      if (live.trim()) {
        if (!fallback.trim()) {
          text = live;
        } else {
          const normLive = live.replace(/\s+/g, ' ').trim();
          const normFallback = fallback.replace(/\s+/g, ' ').trim();
          if (normLive === normFallback || (fallback.length >= 50000 && normLive.startsWith(normFallback))) {
            text = live;
          }
        }
      }
      if (!text.trim()) {
        this.lastError = '未选中任何文本';
        this._notifyState(true);
        return { ok: false, error: this.lastError };
      }

      // 同一时间只允许一个选区翻译任务；新任务取消旧任务。
      this._abortSelection();
      const abortController = new AbortController();
      this.selectionAbort = abortController;
      const signal = abortController.signal;

      const overlay = this._showSelectionOverlay(text);
      overlay.onCancel = () => abortController.abort();

      // 关键：按换行与每行前后空白把选区拆成独立翻译条目，译文再按原始布局拼回，
      // 严格保留换行、空行和缩进，不依赖模型自觉。
      const { layout, parts: textParts } = buildFormatLayout(text, this.publicSettings.maxTextLength);
      const stamp = Date.now();
      const items = textParts.map((chunk, idx) => ({
        id: `sel-${stamp}-${idx}`,
        recordId: null,
        partIndex: idx,
        partCount: textParts.length,
        text: chunk,
        priority: idx,
        order: idx,
        translated: undefined,
        record: null
      }));
      const task = { id: `sel-${stamp}`, items, priority: 0, parseRecovery: 0 };

      /**
       * 按布局重排译文。stopAtMissing=true 时只输出连续完成的前缀（流式显示）。
       */
      const joinLayout = (stopAtMissing, entriesMap) => {
        const res = assembleLayout(layout, (partIndex) => {
          const item = items[partIndex];
          if (!item) return undefined;
          const fromEntry = entriesMap ? entriesMap.get(item.id) : undefined;
          return (fromEntry !== undefined && fromEntry !== null) ? String(fromEntry) : item.translated;
        }, { stopAtMissing });
        return res.text;
      };

      let attempt = 0;
      let lastErr = null;
      while (attempt <= 3) {
        if (signal.aborted) break;
        try {
          const { entries, missing } = await this._runPortTranslation(task, signal, (entry) => {
            // 流式：partial / 完整条目都实时更新浮层。
            const idx = items.findIndex((it) => it.id === entry.id);
            if (idx >= 0) {
              items[idx].translated = entry.text;
            }
            overlay.updateTranslation(joinLayout(true));
          }, (addedText, totalChars) => {
            overlay.setThinking(addedText, totalChars);
          });
          if (signal.aborted) throw this._makeAbortError();
          const parts = joinLayout(false, entries);
          if (!parts.trim() || missing.length) throw new Error('模型没有返回完整译文');
          overlay.finish(parts);
          this.selectionAbort = null;
          return { ok: true, translated: parts };
        } catch (err) {
          lastErr = err;
          if (signal.aborted || isAbortError(err)) {
            overlay.setError('翻译已停止。');
            this.selectionAbort = null;
            return { ok: false, error: '翻译已停止', aborted: true };
          }
          attempt += 1;
          if (attempt > 3) break;
          overlay.setError(`翻译失败，正在重试 ${attempt}/3：${errorMessage(err)}`);
          await this._sleepCancellable(Math.min(8000, 500 * Math.pow(2, attempt - 1)), signal);
        }
      }
      this.selectionAbort = null;
      if (signal.aborted) {
        overlay.setError('翻译已停止。');
        return { ok: false, error: '翻译已停止', aborted: true };
      }
      overlay.setError(`翻译失败（已重试 ${attempt - 1 < 0 ? 0 : attempt} 次）：${errorMessage(lastErr)}\n可关闭浮层后重新选择文本再试。`);
      this.lastError = `选中文本翻译失败：${errorMessage(lastErr)}`;
      this._notifyState(true);
      return { ok: false, error: this.lastError };
    }

    _makeAbortError() {
      const err = new Error('任务已停止');
      err.name = 'AbortError';
      return err;
    }

    /* ------------------------------------------------------------------ */
    /* 选区翻译浮层                                                        */
    /* ------------------------------------------------------------------ */
    _showSelectionOverlay(originalText) {
      if (this.selectionOverlay && this.selectionOverlay.host && this.selectionOverlay.host.isConnected) {
        this.selectionOverlay.host.remove();
      }
      const host = root.document.createElement('div');
      host.setAttribute('data-ai-translator-overlay', '1');
      host.style.cssText = 'all:initial;position:fixed;z-index:2147483646;max-width:420px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;';
      const shadow = host.attachShadow({ mode: 'open' });
      const style = root.document.createElement('style');
      style.textContent = `
        :host{all:initial}
        .card{box-sizing:border-box;background:#fff;color:#111;border:1px solid #d6d9e0;border-radius:10px;box-shadow:0 12px 34px rgba(0,0,0,.22);padding:12px;font:13px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-height:calc(100vh - 16px);overflow:auto;resize:both;min-width:320px;min-height:150px;max-width:min(1600px,96vw);display:flex;flex-direction:column}
        .head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;cursor:move;user-select:none;touch-action:none;flex:0 0 auto}
        .head:active{filter:brightness(0.97)}
        .title{font-weight:600;color:#0b57d0}
        .x{cursor:pointer;border:none;background:#f1f3f7;border-radius:6px;width:24px;height:24px;line-height:22px;padding:0}
        details.orig-block{margin-bottom:8px;background:#f7f8fa;border-radius:6px;padding:6px 8px;flex:0 0 auto}
        details.orig-block>summary{cursor:pointer;color:#666;font-size:12px;user-select:none;list-style:none}
        details.orig-block>summary::-webkit-details-marker{display:none}
        details.orig-block>summary::before{content:'▸ ';}
        details.orig-block[open]>summary::before{content:'▾ ';}
        .orig{max-height:150px;overflow:auto;white-space:pre-wrap;color:#444;margin-top:6px;padding-right:4px}
        details.think-block{margin-bottom:8px;background:#fffaf0;border:1px solid #f0e2c4;border-radius:6px;padding:6px 8px;flex:0 0 auto}
        details.think-block:not([open]){padding:6px 8px}
        details.think-block>summary{cursor:pointer;color:#8a6d1a;font-size:12px;user-select:none;list-style:none}
        details.think-block>summary::-webkit-details-marker{display:none}
        details.think-block>summary::before{content:'🧠 '}
        .think-body{max-height:180px;overflow:auto;white-space:pre-wrap;color:#7a6a45;font-size:12px;line-height:1.5;margin-top:6px}
        .trans{flex:1 1 auto;min-height:120px;overflow:auto;background:#eef6ff;border-radius:6px;padding:8px;white-space:pre-wrap;color:#0b2545}
        .err{color:#b3261e;white-space:pre-wrap;flex:0 0 auto}
        .meta{color:#666;font-size:12px;margin-top:6px;margin-bottom:4px;flex:0 0 auto}
      `;
      const card = root.document.createElement('div');
      card.className = 'card';
      const head = root.document.createElement('div');
      head.className = 'head';
      const title = root.document.createElement('div');
      title.className = 'title';
      title.textContent = 'AI 翻译选中文本';
      const close = root.document.createElement('button');
      close.className = 'x';
      close.textContent = '✕';
      close.title = '停止并关闭';
      let cancelHandler = null;
      const origBlock = root.document.createElement('details');
      origBlock.className = 'orig-block';
      const origSummary = root.document.createElement('summary');
      origSummary.textContent = `原文（${originalText.length} 字，点击展开）`;
      const orig = root.document.createElement('div');
      orig.className = 'orig';
      orig.textContent = originalText;
      origBlock.append(origSummary, orig);

      // 思考过程：模型输出思维链时实时贴出，支持折叠；译文开始后自动收起。
      const thinkBlock = root.document.createElement('details');
      thinkBlock.className = 'think-block';
      const thinkSummary = root.document.createElement('summary');
      thinkSummary.textContent = '思考过程';
      const thinkBody = root.document.createElement('div');
      thinkBody.className = 'think-body';
      thinkBlock.append(thinkSummary, thinkBody);

      const transLabel = root.document.createElement('div');
      transLabel.className = 'meta';
      transLabel.textContent = '译文（流式更新，点 ✕ 可停止，按住标题栏可拖动）';
      const trans = root.document.createElement('div');
      trans.className = 'trans';
      trans.textContent = '翻译中…';
      const err = root.document.createElement('div');
      err.className = 'err';
      card.append(head, origBlock, thinkBlock, transLabel, trans, err);
      head.append(title, close);
      shadow.append(style, card);
      close.addEventListener('click', () => {
        if (cancelHandler) { try { cancelHandler(); } catch (e) { /* ignore */ } }
        host.remove();
      });

      let rect = null;
      try {
        const sel = root.getSelection();
        if (sel && sel.rangeCount) {
          const r = sel.getRangeAt(0).getBoundingClientRect();
          if (r && (r.width || r.height)) rect = r;
        }
      } catch (e) { /* ignore */ }
      if (!rect) rect = { top: Math.max(80, root.innerHeight / 3), left: Math.max(16, root.innerWidth / 4), bottom: 0, right: 0 };

      // 先挂载，量出实际尺寸后再定位：优先放在选区下方；放不下翻转到上方；
      // 上下都放不下则贴视口边缘，保证卡片永远完整可见。
      host.style.visibility = 'hidden';
      (root.document.body || root.document.documentElement).appendChild(host);
      const margin = 8;
      const vw = Math.max(240, root.innerWidth || 900);
      const vh = Math.max(200, root.innerHeight || 600);
      const place = () => {
        let cardW = 436;
        let cardH = 280;
        try {
          const cr = card.getBoundingClientRect();
          if (cr && cr.width > 0) {
            cardW = cr.width;
            cardH = Math.min(cr.height, vh - margin * 2);
          }
        } catch (e) { /* ignore */ }
        let left = rect.left || margin;
        left = Math.min(Math.max(margin, left), Math.max(margin, vw - cardW - margin));
        const anchorBottom = (rect.bottom && rect.bottom > 0) ? rect.bottom : (rect.top || 80);
        const anchorTop = (rect.top && rect.top > 0) ? rect.top : anchorBottom - 20;
        let top = anchorBottom + margin;
        if (top + cardH > vh - margin) {
          const above = anchorTop - margin - cardH;
          top = above >= margin ? above : Math.max(margin, vh - margin - cardH);
        }
        host.style.left = left + 'px';
        host.style.top = top + 'px';
      };
      place();
      host.style.visibility = '';

      // 记住用户拉伸后的卡片尺寸；下次打开选区翻译时自动恢复。
      try {
        if (root.chrome && root.chrome.storage && root.chrome.storage.local) {
          const SIZE_KEY = 'selectionOverlaySize';
          root.chrome.storage.local.get(SIZE_KEY, (d) => {
            const s = d && d[SIZE_KEY];
            if (s && Number(s.width) >= 320 && Number(s.height) >= 150) {
              card.style.width = Math.round(Number(s.width)) + 'px';
              card.style.height = Math.round(Number(s.height)) + 'px';
              try { place(); } catch (e) { /* ignore */ }
            }
          });
          let sizeSaveTimer = null;
          if (typeof ResizeObserver === 'function') {
            const ro = new ResizeObserver(() => {
              if (sizeSaveTimer) clearTimeout(sizeSaveTimer);
              sizeSaveTimer = setTimeout(() => {
                try {
                  const r = card.getBoundingClientRect();
                  if (r.width >= 320 && r.height >= 150) {
                    root.chrome.storage.local.set({
                      [SIZE_KEY]: { width: Math.round(r.width), height: Math.round(r.height) }
                    }, () => {});
                  }
                } catch (e) { /* ignore */ }
              }, 500);
            });
            ro.observe(card);
          }
        }
      } catch (e) { /* ignore */ }

      // 标题栏拖动。
      let dragState = null;
      head.addEventListener('pointerdown', (ev) => {
        if (ev.target === close) return;
        const hr = host.getBoundingClientRect();
        dragState = { dx: ev.clientX - hr.left, dy: ev.clientY - hr.top };
        try { head.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
        ev.preventDefault();
      });
      head.addEventListener('pointermove', (ev) => {
        if (!dragState) return;
        const x = Math.min(Math.max(4, ev.clientX - dragState.dx), Math.max(4, vw - 60));
        const y = Math.min(Math.max(4, ev.clientY - dragState.dy), Math.max(4, vh - 40));
        host.style.left = x + 'px';
        host.style.top = y + 'px';
      });
      const endDrag = () => { dragState = null; };
      head.addEventListener('pointerup', endDrag);
      head.addEventListener('pointercancel', endDrag);

      const TRANSLATE_LABEL = '译文（流式更新，点 ✕ 可停止，按住标题栏可拖动）';
      const THINK_TAIL_LIMIT = 4000; // 只保留最近 4000 字，防止超长思维链撑爆 DOM
      let thinkingShown = false;
      let thinkTotal = 0;
      let thinkingActive = false;
      const showTranslateLabel = () => {
        if (thinkingShown) {
          thinkingShown = false;
          transLabel.textContent = TRANSLATE_LABEL;
        }
        if (thinkingActive) {
          // 译文开始输出：自动收起思考过程，仍可点击展开查看。
          thinkingActive = false;
          thinkBlock.open = false;
        }
      };
      const overlay = {
        host,
        trans,
        err,
        set onCancel(fn) { cancelHandler = fn; },
        get onCancel() { return cancelHandler; },
        /** 模型思维链增量：贴出思考过程原文，自动展开并滚动到底部。 */
        setThinking(addedText, totalChars) {
          if (addedText) {
            thinkingActive = true;
            thinkBlock.open = true;
            thinkTotal = totalChars || (thinkTotal + addedText.length);
            thinkSummary.textContent = `思考过程（${thinkTotal} 字）`;
            const merged = thinkBody.textContent + addedText;
            thinkBody.textContent = merged.length > THINK_TAIL_LIMIT
              ? '…' + merged.slice(-THINK_TAIL_LIMIT)
              : merged;
            thinkBody.scrollTop = thinkBody.scrollHeight;
          } else {
            thinkingShown = true;
            transLabel.textContent = `⏳ 模型思考中…（译文将在思考结束后流式输出，点 ✕ 可停止）`;
          }
        },
        updateTranslation(text) {
          if (text) {
            showTranslateLabel();
            trans.textContent = text;
          }
        },
        finish(text) {
          showTranslateLabel();
          if (thinkTotal > 0) {
            thinkSummary.textContent = `思考过程（共 ${thinkTotal} 字，点击查看）`;
          }
          if (text) trans.textContent = text;
          else trans.textContent = '(空译文)';
        },
        setError(message) {
          err.textContent = message || '';
        }
      };
      this.selectionOverlay = overlay;
      return overlay;
    }

    /* ------------------------------------------------------------------ */
    /* 动态 DOM                                                            */
    /* ------------------------------------------------------------------ */
    _handleMutatedTextNodes(textNodes) {
      if (!textNodes || !textNodes.length) return;
      for (const node of textNodes) {
        if (!node || !node.isConnected) continue;
        if (node.nodeType !== 3 || !node.nodeValue || !node.nodeValue.trim()) continue;
        if (dom.findExcludedAncestor(node, this.publicSettings, this.siteRule)) continue;
        const existing = this.nodeRecords.get(node);
        if (existing) {
          if (node.nodeValue !== existing.expectedText) {
            this._handleKnownNode(node, existing, { enqueue: this._shouldAutoEnqueue() });
          }
          continue;
        }
        // 新增节点：低优先级处理，避免与全页扫描竞争。
        this.processTextNode(node, { enqueue: this._shouldAutoEnqueue(), priorityBase: 50000 });
      }
      this._flushPendingSoon(this._effectiveFlushDelay());
    }

    _scanDynamicRootsSoon(roots) {
      if (!roots || !roots.length) return;
      const existingSet = new Set(this.dynamicRoots);
      for (const r of roots) {
        if (!r || !r.isConnected || existingSet.has(r)) continue;
        if (r.nodeType === 1 && (dom.shouldExcludeElement(r, this.publicSettings, this.siteRule) || dom.isEditableElement(r))) continue;
        if (dom.findExcludedAncestor(r, this.publicSettings, this.siteRule)) continue;
        if (this.dynamicRoots.some((prev) => prev && prev.isConnected && prev.contains && prev.contains(r))) continue;
        existingSet.add(r);
        this.dynamicRoots.push(r);
      }
      if (!this.dynamicRoots.length) return;
      if (this.dynamicRootsTimer) root.clearTimeout(this.dynamicRootsTimer);
      this.dynamicRootsTimer = root.setTimeout(() => {
        this.dynamicRootsTimer = null;
        this._runDynamicScans();
      }, 150);
    }

    async _runDynamicScans() {
      if (this.dynamicScanRunning) return;
      this.dynamicScanRunning = true;
      this._scanVisCache = new WeakMap();
      try {
        while (this.dynamicRoots.length) {
          const current = this.dynamicRoots.splice(0, 20).filter((sub) => sub && sub.isConnected);
          if (!current.length) continue;
          await pageScanner.scanTextNodes(current, {
            settings: this.publicSettings,
            siteRule: this.siteRule,
            chunkSize: 160,
            timeBudget: 12,
            onNode: (node) => this.processTextNode(node, { enqueue: this._shouldAutoEnqueue(), priorityBase: 60000 })
          });
          this._scanVisCache = new WeakMap();
          this._flushPending();
          await pageScanner.yieldToUI();
        }
      } finally {
        this._scanVisCache = null;
        this.dynamicScanRunning = false;
        this._notifyState(true);
      }
    }

    _handleHiddenCandidateVisible(entry) {
      const record = entry.record;
      if (!record || !this.recordsById.has(record.id)) {
        if (entry) this.visibilityWatcher.remove(entry);
        return;
      }
      if (record.status !== 'hidden') return;
      const node = record.node;
      if (!node || !node.isConnected) {
        this._markRecordStale(record);
        return;
      }
      this.stats.hidden = Math.max(0, this.stats.hidden - 1);
      // 隐藏 -> 可见：计入"可见需翻译"数
      this.stats.needVisible += 1;
      const el = node.parentElement;
      record.status = 'idle';
      if (this._shouldAutoEnqueue() && el) {
        this._queueRecordByVisibility(record, el);
      }
      this._notifyState();
    }

    /* ------------------------------------------------------------------ */
    /* 状态                                                                */
    /* ------------------------------------------------------------------ */
    getState() {
      let status = 'idle';
      const queueActive = this.queue ? this.queue.activeCount : 0;
      const queueSize = this.queue ? this.queue.size : 0;
      // 待翻译 = 可见且需要翻译、还没翻译完成的节点数（needVisible - 已翻译 - 失败）。
      // 与 stats.pending（已入队数）区分；隐藏节点不计入（滚动可见后自动加入）。
      const remaining = Math.max(0, this.stats.needVisible - this.stats.translated - this.stats.failed);
      if (this.scanning) status = 'scanning';
      else if (queueActive > 0 || queueSize > 0) status = 'translating';
      else if (this.stats.failed > 0 && this.sessionActive) status = 'error';
      else if (this.sessionActive && remaining === 0) status = 'completed';
      return {
        ok: true,
        pageUrl: this.pageUrl,
        pageTitle: this.pageTitle,
        pageKey: this.pageKey,
        domain: this.domain,
        status,
        viewMode: this.viewMode,
        sessionActive: this.sessionActive,
        detected: this.stats.detected,
        translated: this.stats.translated,
        pending: this.stats.pending,
        remaining,
        needVisible: this.stats.needVisible,
        failed: this.stats.failed,
        hidden: this.stats.hidden,
        cacheHits: this.stats.cacheHits,
        queueSize,
        queueActive,
        lastError: this.lastError,
        settings: {
          activeProviderId: this.publicSettings && this.publicSettings.activeProviderId,
          activeProviderType: this.publicSettings && this.publicSettings.activeProviderType,
          activeProviderName: this.publicSettings && this.publicSettings.activeProviderName,
          activeProviderBadge: this.publicSettings && this.publicSettings.activeProviderBadge,
          autoFallback: !!(this.publicSettings && this.publicSettings.autoFallback),
          providersSummary: (this.publicSettings && this.publicSettings.providersSummary) || [],
          targetLanguage: this.publicSettings && this.publicSettings.targetLanguage,
          model: this.publicSettings && this.publicSettings.model,
          streaming: this.publicSettings && this.publicSettings.streaming,
          autoTranslateDynamic: this.publicSettings && this.publicSettings.autoTranslateDynamic,
          autoTranslateNew: this.publicSettings && this.publicSettings.autoTranslateNew,
          cacheEnabled: this.publicSettings && this.publicSettings.cacheEnabled
        }
      };
    }

    /**
     * 队列明细：进行中 / 等待中任务列表，供弹窗二级页面展示。
     * 只返回轻量摘要（条数、字符数、原文预览），不携带完整文本。
     */
    getQueueDetail() {
      const summarize = (task) => {
        if (!task || !Array.isArray(task.items) || !task.items.length) return null;
        let chars = 0;
        let preview = '';
        for (const it of task.items) {
          const t = String((it && it.text) || '');
          chars += t.length;
          if (!preview && t.trim()) preview = t.trim();
        }
        return {
          id: task.id,
          items: task.items.length,
          chars,
          attempt: Number(task.attempt) || 0,
          preview: preview.length > 120 ? preview.slice(0, 120) + '…' : preview
        };
      };
      const active = Array.from(this.inflightTasks.values()).map(summarize).filter(Boolean);
      const waiting = (this.queue && this.queue.snapshotWaiting ? this.queue.snapshotWaiting() : [])
        .map(summarize).filter(Boolean);
      return {
        ok: true,
        active,
        waiting,
        buffered: this.pendingItems.length, // 尚未打包成批的待翻译条目
        sessionActive: !!this.sessionActive
      };
    }

    _notifyState(force) {
      const state = this.getState();
      if (this.stateReportTimer) return;
      const send = () => {
        this.stateReportTimer = null;
        try {
          if (root.chrome && root.chrome.runtime && root.chrome.runtime.sendMessage) {
            root.chrome.runtime.sendMessage({ type: 'state.report', state }, () => {
            void root.chrome.runtime.lastError;
          });
          }
        } catch (e) { /* ignore */ }
      };
      if (force) send();
      else {
        this.stateReportTimer = root.setTimeout(send, 250);
      }
    }
  }

  NS.contentController = { ContentController, buildFormatLayout, assembleLayout };
})(typeof globalThis !== 'undefined' ? globalThis : this);
