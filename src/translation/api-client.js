/**
 * 统一翻译客户端（仅在 background 与设置页测试时运行，持有 API Key）。
 * 支持 4 类后端：
 * - openai:     OpenAI-compatible Chat Completions（含流式 SSE 与多模态 OCR）
 * - builtin-ai: 浏览器内置 AI（Translator & LanguageDetector）
 * - google:     Google 翻译网络接口（免费免 Key，批量聚合 + 逐条兜底对齐）
 * - microsoft:  Microsoft Edge 翻译接口（原生 JSON 数组批量 + JWT Auth 自动降级）
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});
  const settingsLib = NS.settings;
  const langCodes = NS.langCodes;

  class ApiError extends Error {
    constructor(message, options) {
      super(message);
      this.name = 'ApiError';
      options = options || {};
      this.code = options.code || 'API_ERROR';
      this.status = options.status || 0;
      this.detail = options.detail || '';
      this.requestUrl = options.requestUrl || '';
    }
  }

  function normalizeBaseUrl(baseUrl) {
    return settingsLib.normalizeBaseUrl(baseUrl);
  }

  function endpointFor(baseUrl) {
    const base = normalizeBaseUrl(baseUrl);
    if (/\/chat\/completions$/i.test(base)) return base;
    return base + '/chat/completions';
  }

  function isReasoningModelName(model) {
    const m = String(model || '').toLowerCase();
    return /(^|[^a-z0-9])(o1|o3|o4|gpt-5|gpt-oss|reasoning|reasoner)([^a-z0-9]|$)/i.test(m);
  }

  function resolveThinking(settings) {
    const s = settingsLib.sanitize(settings || {});
    let param = s.thinkingParam;
    if (param === 'auto') {
      const m = s.model.toLowerCase();
      if (/(^|[^a-z0-9])(o1|o3|o4|gpt-5)([^a-z0-9]|$)/i.test(m) || /gemini/i.test(m)) param = 'reasoning_effort';
      else if (/qwen|qwq/i.test(m)) param = 'enable_thinking';
      else if (/glm|kimi|thinking|reasoner|deepseek-r1/i.test(m)) param = 'thinking';
      else param = 'none';
    }
    return { enabled: !!(s.thinkingEnabled && param !== 'none'), param, model: s.model };
  }

  function buildMessages(settings, userContent) {
    const messages = [];
    const system = String(settings.systemPrompt || '').trim();
    if (system) messages.push({ role: 'system', content: system });
    messages.push({ role: 'user', content: userContent });
    return messages;
  }

  function buildRequestBody(settings, messages, options) {
    options = options || {};
    const s = settingsLib.sanitize(settings || {});
    const thinking = resolveThinking(s);
    const body = {
      model: options.model || s.model,
      messages
    };

    if (options.stream !== undefined) body.stream = !!options.stream;
    else body.stream = !!s.streaming;

    const openAiReasoningModel = thinking.param === 'reasoning_effort' && isReasoningModelName(thinking.model);
    if (!options.omitTemperature && !openAiReasoningModel) {
      body.temperature = s.temperature;
    }

    const maxTokens = Math.round(Number(options.maxTokens !== undefined ? options.maxTokens : s.maxTokens) || 0);
    if (openAiReasoningModel) {
      body.max_completion_tokens = maxTokens;
    } else {
      body.max_tokens = maxTokens;
    }

    if (thinking.param === 'reasoning_effort') {
      if (thinking.enabled) {
        body.reasoning_effort = 'medium';
      } else {
        const m = String(thinking.model || '').toLowerCase();
        if (/gemini/i.test(m)) body.reasoning_effort = 'none';
        else if (/gpt-5/i.test(m)) body.reasoning_effort = 'minimal';
        else body.reasoning_effort = 'low';
      }
    } else if (thinking.param === 'enable_thinking') {
      body.enable_thinking = thinking.enabled;
    } else if (thinking.param === 'thinking') {
      body.thinking = { type: thinking.enabled ? 'enabled' : 'disabled' };
    } else if (thinking.param === 'chat_template_kwargs') {
      body.chat_template_kwargs = { enable_thinking: thinking.enabled };
    }
    return { body, endpoint: endpointFor(s.baseUrl), settings: s };
  }

  function headersFor(settings) {
    const h = { 'Content-Type': 'application/json' };
    if (settings.apiKey) h['Authorization'] = `Bearer ${settings.apiKey}`;
    return h;
  }

  async function readErrorResponse(res) {
    let text = '';
    let detail = '';
    try {
      text = await res.text();
      detail = text.slice(0, 1200);
      try {
        const json = JSON.parse(text);
        const e = json.error || json;
        detail = (e && (e.message || e.msg || e.error)) || JSON.stringify(e).slice(0, 1200);
      } catch (e) { /* not json */ }
    } catch (e) { /* ignore */ }
    return detail || `HTTP ${res.status} ${res.statusText}`;
  }

  function httpError(res, detail, url) {
    const msg = `API 请求失败（HTTP ${res.status}）\n${detail}`;
    return new ApiError(msg, {
      code: res.status === 401 || res.status === 403 ? 'AUTH_ERROR' : res.status >= 500 ? 'SERVER_ERROR' : 'HTTP_ERROR',
      status: res.status,
      detail,
      requestUrl: url
    });
  }

  function createController(signal, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), Math.max(5000, timeoutMs || 120000));
    let externalHandler = null;
    if (signal) {
      externalHandler = () => controller.abort(signal.reason);
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener('abort', externalHandler);
    }
    return {
      controller,
      cleanup() {
        clearTimeout(timer);
        if (signal && externalHandler) signal.removeEventListener('abort', externalHandler);
      }
    };
  }

  function extractDeltaContent(json) {
    if (!json || typeof json !== 'object') return '';
    const choices = Array.isArray(json.choices) ? json.choices : [];
    if (!choices.length) {
      if (typeof json.response === 'string') return json.response;
      if (typeof json.output_text === 'string') return json.output_text;
      return '';
    }
    const c = choices[0];
    if (c.delta) {
      if (typeof c.delta.content === 'string') return c.delta.content;
      if (typeof c.delta.text === 'string') return c.delta.text;
      if (c.delta.message && typeof c.delta.message.content === 'string') return c.delta.message.content;
    }
    if (c.message) {
      if (typeof c.message.content === 'string') return c.message.content;
      if (Array.isArray(c.message.content)) {
        return c.message.content.map((p) => (p && p.text) ? p.text : '').join('');
      }
    }
    if (typeof c.text === 'string') return c.text;
    return '';
  }

  function extractReasoningDelta(json) {
    if (!json || typeof json !== 'object') return '';
    const choices = Array.isArray(json.choices) ? json.choices : [];
    if (!choices.length) return '';
    const d = choices[0].delta || choices[0].message || {};
    if (typeof d.reasoning_content === 'string') return d.reasoning_content;
    if (typeof d.reasoning === 'string') return d.reasoning;
    return '';
  }

  function providerToSettings(baseSettings, provider) {
    const s = settingsLib.sanitize(baseSettings || {});
    if (!provider) return s;
    return settingsLib.sanitize({
      ...s,
      activeProviderId: provider.id,
      providers: [provider, ...s.providers.filter((p) => p.id !== provider.id)]
    });
  }

  /**
   * OpenAI-compatible Chat Completions 请求。
   */
  async function requestChatCompletion(settings, userContent, options) {
    options = options || {};
    const s = settingsLib.sanitize(settings || {});
    const messages = options.messages || buildMessages(s, userContent);
    const { body, endpoint } = buildRequestBody(s, messages, {
      stream: options.stream !== undefined ? options.stream : s.streaming,
      maxTokens: options.maxTokens,
      omitTemperature: options.omitTemperature,
      model: options.model
    });
    const timeoutMs = Number(options.timeoutMs || s.timeoutMs) || 120000;
    const { controller, cleanup } = createController(options.signal, timeoutMs);

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: headersFor(s),
        body: JSON.stringify(body),
        signal: controller.signal,
        cache: 'no-store'
      });

      if (!res.ok) {
        const detail = await readErrorResponse(res);
        throw httpError(res, detail, endpoint);
      }

      if (!body.stream) {
        let data;
        try {
          data = await res.json();
        } catch (err) {
          throw new ApiError(`API 返回了无法解析的 JSON：${err.message || err}`, { code: 'BAD_JSON', requestUrl: endpoint });
        }
        if (data && data.error) {
          const e = data.error;
          throw new ApiError(String(e.message || e.msg || JSON.stringify(e)), {
            code: 'API_ERROR', status: 0, detail: JSON.stringify(e).slice(0, 1200), requestUrl: endpoint
          });
        }
        const text = extractDeltaContent(data);
        if (!text) {
          throw new ApiError('API 响应中未找到 choices[0].message.content（模型可能未返回文本）', {
            code: 'EMPTY_RESPONSE', detail: JSON.stringify(data).slice(0, 800), requestUrl: endpoint
          });
        }
        return { fullText: text, raw: data };
      }

      if (!res.body || !res.body.getReader) {
        const data = await res.json();
        const text = extractDeltaContent(data);
        if (!text) throw new ApiError('流式 API 未返回可读取内容', { code: 'EMPTY_RESPONSE', requestUrl: endpoint });
        return { fullText: text, raw: data };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let rawText = '';
      let fullText = '';
      let sawAny = false;
      let reasoningChars = 0;

      const processLine = (line) => {
        const l = line.replace(/\r$/, '');
        if (!l.trim() || l.trimStart().startsWith(':')) return;
        let payload = l;
        if (/^data:\s*/i.test(l)) payload = l.replace(/^data:\s*/i, '');
        const trimmed = payload.trim();
        if (!trimmed || trimmed === '[DONE]') return;
        let json = null;
        try {
          json = JSON.parse(trimmed);
        } catch (e) {
          return;
        }
        sawAny = true;
        const rdelta = extractReasoningDelta(json);
        if (rdelta && options.onReasoning) {
          reasoningChars += rdelta.length;
          try { options.onReasoning(rdelta, reasoningChars); } catch (e) { /* ignore */ }
        }
        const delta = extractDeltaContent(json);
        if (delta) {
          fullText += delta;
          if (options.onDelta) {
            try { options.onDelta(delta, fullText); } catch (e) { /* ignore */ }
          }
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const decoded = decoder.decode(value, { stream: true });
        rawText += decoded;
        buffer += decoded;
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          processLine(line);
        }
      }
      const tail = decoder.decode();
      rawText += tail;
      buffer += tail;
      if (buffer.trim()) processLine(buffer);

      if (!fullText && rawText.trim()) {
        try {
          const data = JSON.parse(rawText.trim());
          const text = extractDeltaContent(data);
          if (text) {
            fullText = text;
            if (options.onDelta) {
              try { options.onDelta(text, fullText); } catch (e) { /* ignore */ }
            }
          }
        } catch (e) { /* ignore */ }
      }

      if (!fullText && !sawAny) {
        throw new ApiError('流式 API 未返回任何可解析的 SSE 数据', { code: 'EMPTY_STREAM', requestUrl: endpoint });
      }
      return { fullText, raw: null };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (err && err.name === 'AbortError') {
        throw new ApiError(`请求超时或已中止（${Math.round(timeoutMs / 1000)}s）`, {
          code: 'TIMEOUT', timeoutMs, requestUrl: endpoint
        });
      }
      if (err && err.name === 'TypeError' && /fetch|network|Failed to fetch/i.test(String(err.message || ''))) {
        throw new ApiError(`无法连接到 API：${endpoint}\n请检查 Base URL、服务是否启动、防火墙/证书设置。`, {
          code: 'NETWORK_ERROR', detail: String(err.message || ''), requestUrl: endpoint
        });
      }
      throw new ApiError(err && err.message ? err.message : String(err), {
        code: 'API_ERROR', requestUrl: endpoint
      });
    } finally {
      cleanup();
    }
  }

  /* ======================================================================== */
  /* 并发工具                                                                 */
  /* ======================================================================== */

  async function runConcurrent(tasks, concurrency, workerFn) {
    let cursor = 0;
    const count = Math.min(Math.max(1, concurrency), tasks.length);
    const workers = [];
    for (let i = 0; i < count; i += 1) {
      workers.push((async () => {
        while (cursor < tasks.length) {
          const idx = cursor++;
          await workerFn(tasks[idx], idx);
        }
      })());
    }
    await Promise.all(workers);
  }

  /* ======================================================================== */
  /* 网络 · Microsoft Edge 翻译（参考 kiss-translator microsoft.js）         */
  /* ======================================================================== */

  let edgeAuthCache = { token: '', expiresAt: 0 };

  async function fetchEdgeAuthToken(authUrl, signal, timeoutMs) {
    if (edgeAuthCache.token && Date.now() < edgeAuthCache.expiresAt) {
      return edgeAuthCache.token;
    }
    const { controller, cleanup } = createController(signal, Math.min(timeoutMs || 20000, 20000));
    try {
      const res = await fetch(authUrl || 'https://edge.microsoft.com/translate/auth', {
        method: 'GET',
        signal: controller.signal,
        cache: 'no-store'
      });
      if (!res.ok) throw httpError(res, await readErrorResponse(res), authUrl);
      const token = (await res.text()).trim();
      if (!token) throw new ApiError('Microsoft Edge Auth 返回空令牌', { code: 'AUTH_ERROR', requestUrl: authUrl });
      edgeAuthCache = { token, expiresAt: Date.now() + 8 * 60 * 1000 };
      return token;
    } finally {
      cleanup();
    }
  }

  function parseMicrosoftPayload(data) {
    if (!Array.isArray(data)) return [];
    return data.map((item) => {
      if (item && Array.isArray(item.translations)) {
        return item.translations.map((t) => (t && t.text) || '').join('');
      }
      return '';
    });
  }

  async function requestMicrosoftChunk(texts, toCode, provider, options) {
    options = options || {};
    const base = normalizeBaseUrl(provider.baseUrl || 'https://edge.microsoft.com/translate/translatetext');
    const timeoutMs = Number(options.timeoutMs || provider.timeoutMs) || 30000;
    const sep = base.includes('?') ? '&' : '?';
    const primaryUrl = `${base}${sep}from=&to=${encodeURIComponent(toCode)}&isEnterpriseClient=false`;

    const doPost = async (url, headers, bodyObj) => {
      const { controller, cleanup } = createController(options.signal, timeoutMs);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(bodyObj),
          signal: controller.signal,
          cache: 'no-store'
        });
        if (!res.ok) throw httpError(res, await readErrorResponse(res), url);
        const data = await res.json();
        return parseMicrosoftPayload(data);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        if (err && err.name === 'AbortError') {
          throw new ApiError(`Microsoft 翻译请求超时或已中止`, { code: 'TIMEOUT', requestUrl: url });
        }
        throw new ApiError(`Microsoft 翻译请求失败：${err && err.message ? err.message : err}`, {
          code: 'NETWORK_ERROR', requestUrl: url
        });
      } finally {
        cleanup();
      }
    };

    try {
      return await doPost(primaryUrl, { 'Content-Type': 'application/json' }, texts);
    } catch (err) {
      // 401/403 时自动通过 Edge auth 接口拿临时 JWT 走 api-edge 端点降级
      if (err && (err.status === 401 || err.status === 403)) {
        const isDefaultEdge = /edge\.microsoft\.com/i.test(base);
        const authUrl = options.authUrl || (isDefaultEdge ? 'https://edge.microsoft.com/translate/auth' : '');
        const fallbackBase = options.authFallbackUrl || (isDefaultEdge ? 'https://api-edge.cognitive.microsofttranslator.com/translate' : '');
        if (authUrl && fallbackBase) {
          edgeAuthCache = { token: '', expiresAt: 0 };
          const token = await fetchEdgeAuthToken(authUrl, options.signal, timeoutMs);
          const fSep = fallbackBase.includes('?') ? '&' : '?';
          const fUrl = `${fallbackBase}${fSep}from=&to=${encodeURIComponent(toCode)}&api-version=3.0`;
          return await doPost(
            fUrl,
            { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            texts.map((t) => ({ Text: t }))
          );
        }
      }
      throw err;
    }
  }

  async function translateMicrosoftBatch(settings, items, provider, options) {
    options = options || {};
    const list = Array.isArray(items) ? items : [];
    const entries = new Map();
    if (!list.length) return { entries, missing: [] };

    const toCode = langCodes ? langCodes.toMicrosoftCode(options.targetLanguage || settings.targetLanguage) : 'zh-Hans';
    const chunks = [];
    let current = [];
    let chars = 0;
    for (const item of list) {
      const len = String(item.text || '').length;
      if (current.length && (current.length >= 25 || chars + len > 4500)) {
        chunks.push(current);
        current = [];
        chars = 0;
      }
      current.push(item);
      chars += len;
    }
    if (current.length) chunks.push(current);

    await runConcurrent(chunks, 3, async (chunk) => {
      if (options.signal && options.signal.aborted) {
        const err = new Error('任务已取消');
        err.name = 'AbortError';
        throw err;
      }
      const translatedList = await requestMicrosoftChunk(
        chunk.map((it) => String(it.text || '')),
        toCode,
        provider,
        options
      );
      const emitted = [];
      for (let i = 0; i < chunk.length; i += 1) {
        const t = translatedList[i];
        if (typeof t === 'string' && t.trim()) {
          entries.set(chunk[i].id, t);
          emitted.push({ id: chunk[i].id, text: t });
        }
      }
      if (emitted.length && options.onEntries) {
        try { options.onEntries(emitted); } catch (e) { /* ignore */ }
      }
    });

    const missing = list.filter((it) => !entries.has(it.id)).map((it) => it.id);
    return { entries, missing };
  }

  /* ======================================================================== */
  /* 网络 · Google 翻译（参考 kiss-translator google.js）                      */
  /* ======================================================================== */

  function parseGooglePayload(data) {
    if (!data) return '';
    if (Array.isArray(data.sentences)) {
      return data.sentences.map((s) => (s && s.trans) || '').join('');
    }
    if (Array.isArray(data) && Array.isArray(data[0])) {
      return data[0].map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : '')).join('');
    }
    return '';
  }

  async function requestGoogleTranslate(text, toCode, provider, options) {
    options = options || {};
    const base = normalizeBaseUrl(provider.baseUrl || 'https://translate.googleapis.com/translate_a/single');
    const timeoutMs = Number(options.timeoutMs || provider.timeoutMs) || 30000;
    const sep = base.includes('?') ? '&' : '?';
    const url = `${base}${sep}client=gtx&dt=t&dj=1&ie=UTF-8&oe=UTF-8&sl=auto&tl=${encodeURIComponent(toCode)}`;
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' };
    if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;

    const { controller, cleanup } = createController(options.signal, timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: 'q=' + encodeURIComponent(String(text || '')),
        signal: controller.signal,
        cache: 'no-store'
      });
      if (!res.ok) throw httpError(res, await readErrorResponse(res), url);
      const data = await res.json();
      return parseGooglePayload(data);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (err && err.name === 'AbortError') {
        throw new ApiError('Google 翻译请求超时或已中止', { code: 'TIMEOUT', requestUrl: url });
      }
      throw new ApiError(`Google 翻译请求失败：${err && err.message ? err.message : err}`, {
        code: 'NETWORK_ERROR', requestUrl: url
      });
    } finally {
      cleanup();
    }
  }

  async function translateGoogleBatch(settings, items, provider, options) {
    options = options || {};
    const list = Array.isArray(items) ? items : [];
    const entries = new Map();
    if (!list.length) return { entries, missing: [] };

    const toCode = langCodes ? langCodes.toGoogleCode(options.targetLanguage || settings.targetLanguage) : 'zh-CN';

    // 将不含换行符的短文本按 \n 打包以提速；含换行符或对齐数量不一致时自动回退逐条请求。
    const groups = [];
    let current = [];
    let chars = 0;
    for (const item of list) {
      const t = String(item.text || '');
      if (t.includes('\n')) {
        if (current.length) {
          groups.push(current);
          current = [];
          chars = 0;
        }
        groups.push([item]);
        continue;
      }
      if (current.length && (current.length >= 10 || chars + t.length > 1500)) {
        groups.push(current);
        current = [];
        chars = 0;
      }
      current.push(item);
      chars += t.length;
    }
    if (current.length) groups.push(current);

    const emitGroup = (itemsMap) => {
      const arr = [];
      for (const [id, text] of itemsMap) {
        entries.set(id, text);
        arr.push({ id, text });
      }
      if (arr.length && options.onEntries) {
        try { options.onEntries(arr); } catch (e) { /* ignore */ }
      }
    };

    const translateIndividually = async (group) => {
      const localMap = new Map();
      await runConcurrent(group, 4, async (item) => {
        const translated = await requestGoogleTranslate(item.text, toCode, provider, options);
        if (typeof translated === 'string' && translated.trim()) {
          localMap.set(item.id, translated);
        }
      });
      emitGroup(localMap);
    };

    await runConcurrent(groups, 4, async (group) => {
      if (options.signal && options.signal.aborted) {
        const err = new Error('任务已取消');
        err.name = 'AbortError';
        throw err;
      }
      if (group.length === 1) {
        const translated = await requestGoogleTranslate(group[0].text, toCode, provider, options);
        if (typeof translated === 'string' && translated.trim()) {
          emitGroup([[group[0].id, translated]]);
        }
        return;
      }

      const joined = group.map((it) => String(it.text || '')).join('\n');
      const translatedJoined = await requestGoogleTranslate(joined, toCode, provider, options);
      const parts = String(translatedJoined || '').split('\n');
      const aligned = parts.length === group.length
        && parts.every((p, idx) => p.trim() || !String(group[idx].text || '').trim());

      if (aligned) {
        const pairs = [];
        for (let i = 0; i < group.length; i += 1) {
          pairs.push([group[i].id, parts[i]]);
        }
        emitGroup(pairs);
      } else {
        await translateIndividually(group);
      }
    });

    const missing = list.filter((it) => !entries.has(it.id)).map((it) => it.id);
    return { entries, missing };
  }

  /* ======================================================================== */
  /* 统一调度（批量 / 单条 / 测试 / OCR）                                      */
  /* ======================================================================== */

  async function translateBatch(settings, items, options) {
    options = options || {};
    const s = settingsLib.sanitize(settings || {});
    const provider = options.provider || settingsLib.getActiveProvider(s);
    const targetLanguage = options.targetLanguage || s.targetLanguage;

    if (provider.type === settingsLib.PROVIDER_TYPES.MICROSOFT) {
      return translateMicrosoftBatch(s, items, provider, { ...options, targetLanguage });
    }
    if (provider.type === settingsLib.PROVIDER_TYPES.GOOGLE) {
      return translateGoogleBatch(s, items, provider, { ...options, targetLanguage });
    }
    if (provider.type === settingsLib.PROVIDER_TYPES.BUILTIN_AI) {
      if (!NS.builtinAI) {
        throw new ApiError('BuiltinAI 模块未加载', { code: 'BUILTIN_UNAVAILABLE' });
      }
      return NS.builtinAI.translateBatch(items, targetLanguage, {
        signal: options.signal,
        concurrency: 3,
        onEntry: (entry) => {
          if (entry && options.onEntries) options.onEntries([entry]);
        }
      });
    }

    const eff = providerToSettings(s, provider);
    const messages = [
      { role: 'system', content: NS.prompts.buildBatchSystemPrompt(eff, targetLanguage) },
      { role: 'user', content: NS.prompts.buildBatchUserPrompt(items, targetLanguage) }
    ];
    return requestChatCompletion(eff, null, {
      messages,
      onDelta: options.onDelta,
      onReasoning: options.onReasoning,
      signal: options.signal,
      timeoutMs: options.timeoutMs || eff.timeoutMs
    });
  }

  async function translateSingle(settings, text, options) {
    options = options || {};
    const s = settingsLib.sanitize(settings || {});
    const provider = options.provider || settingsLib.getActiveProvider(s);
    const targetLanguage = options.targetLanguage || s.targetLanguage;
    const raw = String(text || '').trim();
    if (!raw) throw new ApiError('缺少要翻译的文本', { code: 'EMPTY_INPUT' });

    if (provider.type === settingsLib.PROVIDER_TYPES.MICROSOFT) {
      const toCode = langCodes ? langCodes.toMicrosoftCode(targetLanguage) : 'zh-Hans';
      const list = await requestMicrosoftChunk([raw], toCode, provider, options);
      return { fullText: list[0] || '', raw: list };
    }
    if (provider.type === settingsLib.PROVIDER_TYPES.GOOGLE) {
      const toCode = langCodes ? langCodes.toGoogleCode(targetLanguage) : 'zh-CN';
      const out = await requestGoogleTranslate(raw, toCode, provider, options);
      return { fullText: out || '', raw: null };
    }
    if (provider.type === settingsLib.PROVIDER_TYPES.BUILTIN_AI) {
      if (!NS.builtinAI) throw new ApiError('BuiltinAI 模块未加载', { code: 'BUILTIN_UNAVAILABLE' });
      const out = await NS.builtinAI.translateText(raw, targetLanguage, { signal: options.signal });
      return { fullText: out || '', raw: null };
    }

    const eff = providerToSettings(s, provider);
    const messages = [
      { role: 'system', content: NS.prompts.buildSingleSystemPrompt(eff, targetLanguage) },
      { role: 'user', content: NS.prompts.buildSingleUserPrompt(raw, targetLanguage) }
    ];
    return requestChatCompletion(eff, null, {
      messages,
      stream: options.stream !== undefined ? options.stream : eff.streaming,
      maxTokens: options.maxTokens || Math.max(1024, Math.min(8000, eff.maxTokens * 2)),
      timeoutMs: options.timeoutMs || eff.timeoutMs,
      signal: options.signal,
      onDelta: options.onDelta,
      onReasoning: options.onReasoning
    });
  }

  async function testConnection(settings, options) {
    options = options || {};
    const started = Date.now();
    const s = settingsLib.sanitize(settings || {});
    const provider = options.provider
      || (options.providerId ? settingsLib.getProviderById(s, options.providerId) : settingsLib.getActiveProvider(s));
    const timeoutCap = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : null;

    if (provider.type === settingsLib.PROVIDER_TYPES.BUILTIN_AI) {
      if (!NS.builtinAI) throw new ApiError('BuiltinAI 模块未加载', { code: 'BUILTIN_UNAVAILABLE' });
      return NS.builtinAI.testConnection(s.targetLanguage);
    }

    if (provider.type === settingsLib.PROVIDER_TYPES.GOOGLE) {
      const toCode = langCodes ? langCodes.toGoogleCode(s.targetLanguage) : 'zh-CN';
      const timeoutMs = timeoutCap ? Math.min(provider.timeoutMs || 30000, timeoutCap) : Math.min(provider.timeoutMs || 30000, 15000);
      const sample = await requestGoogleTranslate('Hello world', toCode, provider, { timeoutMs });
      return { ok: true, latencyMs: Date.now() - started, sample: String(sample || '').slice(0, 200) };
    }

    if (provider.type === settingsLib.PROVIDER_TYPES.MICROSOFT) {
      const toCode = langCodes ? langCodes.toMicrosoftCode(s.targetLanguage) : 'zh-Hans';
      const timeoutMs = timeoutCap ? Math.min(provider.timeoutMs || 30000, timeoutCap) : Math.min(provider.timeoutMs || 30000, 15000);
      const list = await requestMicrosoftChunk(['Hello world'], toCode, provider, { timeoutMs });
      return { ok: true, latencyMs: Date.now() - started, sample: String(list[0] || '').slice(0, 200) };
    }

    const eff = providerToSettings(s, provider);
    const messages = [
      { role: 'system', content: 'You are a translation API connection test. Reply with exactly: OK' },
      { role: 'user', content: 'Reply with exactly: OK' }
    ];
    const timeoutMs = timeoutCap ? Math.min(eff.timeoutMs, timeoutCap) : Math.min(eff.timeoutMs, 30000);
    const result = await requestChatCompletion(eff, null, {
      messages,
      stream: false,
      maxTokens: 256,
      timeoutMs
    });
    return {
      ok: true,
      latencyMs: Date.now() - started,
      sample: (result.fullText || '').slice(0, 200)
    };
  }

  /**
   * 探测单个翻译服务的可用性，不抛出异常，返回统一状态对象。
   */
  async function probeProvider(settings, provider, options) {
    options = options || {};
    const started = Date.now();
    try {
      const res = await testConnection(settings, {
        provider,
        timeoutMs: Number(options.timeoutMs) || 8000
      });
      return {
        id: provider.id,
        name: provider.name,
        type: provider.type,
        ok: true,
        latencyMs: res && res.latencyMs !== undefined ? res.latencyMs : (Date.now() - started),
        sample: (res && res.sample) || ''
      };
    } catch (err) {
      return {
        id: provider.id,
        name: provider.name,
        type: provider.type,
        ok: false,
        latencyMs: Date.now() - started,
        error: (err && err.message) ? err.message : String(err || '探测失败'),
        code: (err && err.code) || 'PROBE_ERROR'
      };
    }
  }

  /**
   * 多模态 OCR 翻译（OpenAI image_url 格式）。自动选取多模态 OpenAI 配置。
   */
  async function ocrTranslateImage(settings, imageDataUrl, targetLanguage, options) {
    options = options || {};
    const s = settingsLib.sanitize(settings || {});
    const ocrProvider = settingsLib.getOcrProvider(s);
    if (!ocrProvider) {
      throw new ApiError('图片 OCR 翻译需要 OpenAI 兼容的多模态接口，请先在设置中添加并配置支持视觉的 OpenAI 接口。', {
        code: 'NO_OCR_PROVIDER'
      });
    }
    const eff = providerToSettings(s, ocrProvider);
    const model = eff.visionModel || eff.model;
    const system = NS.prompts.buildImageOcrSystemPrompt(eff, targetLanguage);
    const userText = NS.prompts.buildImageOcrUserPrompt(targetLanguage, options.showOriginal);
    const messages = [
      { role: 'system', content: system },
      {
        role: 'user',
        content: [
          { type: 'text', text: userText },
          { type: 'image_url', image_url: { url: imageDataUrl, detail: 'high' } }
        ]
      }
    ];
    const streaming = !!(options.stream || options.onDelta || options.onReasoning);
    const result = await requestChatCompletion(eff, null, {
      messages,
      model,
      stream: streaming,
      maxTokens: Math.max(1024, Math.min(8000, eff.maxTokens * 2)),
      timeoutMs: eff.timeoutMs,
      signal: options.signal,
      onDelta: options.onDelta,
      onReasoning: options.onReasoning
    });
    return {
      ok: true,
      model,
      result: result.fullText,
      fullText: result.fullText,
      latencyMs: 0
    };
  }

  NS.apiClient = {
    ApiError,
    requestChatCompletion,
    translateBatch,
    translateSingle,
    translateGoogleBatch,
    translateMicrosoftBatch,
    testConnection,
    probeProvider,
    ocrTranslateImage,
    buildRequestBody,
    endpointFor,
    normalizeBaseUrl
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
