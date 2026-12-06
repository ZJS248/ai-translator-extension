/**
 * 设置默认值与清洗逻辑（支持多翻译服务配置 + 3 个内置服务：BuiltinAI / Google / Microsoft）。
 * 该文件被内容脚本、Service Worker、选项页、弹窗共享。
 * 注意：apiKey / baseUrl 只在 background 与选项页使用，内容脚本通过 toPublicSettings 拿到的副本绝不含 apiKey 与 baseUrl。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});

  const PROVIDER_TYPES = Object.freeze({
    OPENAI: 'openai',
    BUILTIN_AI: 'builtin-ai',
    GOOGLE: 'google',
    MICROSOFT: 'microsoft'
  });

  const VALID_PROVIDER_TYPES = new Set([
    PROVIDER_TYPES.OPENAI,
    PROVIDER_TYPES.BUILTIN_AI,
    PROVIDER_TYPES.GOOGLE,
    PROVIDER_TYPES.MICROSOFT
  ]);

  const VALID_THINKING_PARAMS = new Set([
    'auto', 'reasoning_effort', 'enable_thinking', 'thinking', 'chat_template_kwargs', 'none'
  ]);

  const BUILTIN_PROVIDERS = Object.freeze([
    Object.freeze({
      id: 'builtin-ai',
      name: 'BuiltinAI',
      type: PROVIDER_TYPES.BUILTIN_AI,
      builtin: true,
      badge: '内置 · BuiltinAI',
      timeoutMs: 30000
    }),
    Object.freeze({
      id: 'google',
      name: 'Google',
      type: PROVIDER_TYPES.GOOGLE,
      builtin: true,
      badge: '网络 · Google',
      baseUrl: 'https://translate.googleapis.com/translate_a/single',
      timeoutMs: 30000
    }),
    Object.freeze({
      id: 'microsoft',
      name: 'Microsoft',
      type: PROVIDER_TYPES.MICROSOFT,
      builtin: true,
      badge: '网络 · Microsoft',
      baseUrl: 'https://edge.microsoft.com/translate/translatetext',
      timeoutMs: 30000
    })
  ]);

  const DEFAULT_BASE_URL = 'http://127.0.0.1:11434/v1';
  const DEFAULT_MODEL = 'qwen3.5:9b';

  const LIMITS = {
    temperature: { min: 0, max: 2 },
    maxTokens: { min: 1, max: 1000000 },
    timeoutMs: { min: 5000, max: 900000 },
    maxConcurrency: { min: 1, max: 8 },
    maxTextLength: { min: 200, max: 100000 },
    batchSize: { min: 1, max: 200 }
  };

  function clamp(value, min, max, fallback) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, value));
  }

  function str(value, fallback) {
    return typeof value === 'string' ? value : fallback;
  }

  function bool(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
  }

  function normalizeBaseUrl(url, fallback) {
    let v = String(url || '').trim();
    if (!v) return fallback !== undefined ? fallback : DEFAULT_BASE_URL;
    if (!/^https?:\/\//i.test(v)) {
      if (v.startsWith('localhost') || /^\d{1,3}(\.\d{1,3}){3}/.test(v)) v = 'http://' + v;
      else v = 'https://' + v;
    }
    v = v.replace(/\/+$/, '');
    return v;
  }

  function createDefaultOpenAIProvider(overrides) {
    overrides = overrides || {};
    const id = str(overrides.id, 'openai-default').trim() || 'openai-default';
    return {
      id,
      name: str(overrides.name, '默认 OpenAI 接口').trim() || '默认 OpenAI 接口',
      type: PROVIDER_TYPES.OPENAI,
      builtin: false,
      badge: '网络 · OpenAI',
      baseUrl: normalizeBaseUrl(overrides.baseUrl, DEFAULT_BASE_URL),
      apiKey: str(overrides.apiKey, '').trim(),
      model: str(overrides.model, DEFAULT_MODEL).trim() || DEFAULT_MODEL,
      visionModel: str(overrides.visionModel, '').trim(),
      temperature: clamp(Number(overrides.temperature), LIMITS.temperature.min, LIMITS.temperature.max, 0.3),
      maxTokens: Math.round(clamp(Number(overrides.maxTokens), LIMITS.maxTokens.min, LIMITS.maxTokens.max, 4096)),
      thinkingEnabled: bool(overrides.thinkingEnabled, false),
      thinkingParam: VALID_THINKING_PARAMS.has(overrides.thinkingParam) ? overrides.thinkingParam : 'auto',
      streaming: bool(overrides.streaming, true),
      systemPrompt: str(overrides.systemPrompt, ''),
      timeoutMs: Math.round(clamp(Number(overrides.timeoutMs), LIMITS.timeoutMs.min, LIMITS.timeoutMs.max, 120000))
    };
  }

  function sanitizeProvider(raw, index) {
    raw = raw || {};
    const builtinDef = BUILTIN_PROVIDERS.find((b) => b.id === raw.id);
    const type = builtinDef
      ? builtinDef.type
      : (VALID_PROVIDER_TYPES.has(raw.type) ? raw.type : PROVIDER_TYPES.OPENAI);

    if (type === PROVIDER_TYPES.BUILTIN_AI) {
      return {
        id: 'builtin-ai',
        name: 'BuiltinAI',
        type: PROVIDER_TYPES.BUILTIN_AI,
        builtin: true,
        badge: '内置 · BuiltinAI',
        timeoutMs: Math.round(clamp(Number(raw.timeoutMs), LIMITS.timeoutMs.min, LIMITS.timeoutMs.max, 30000))
      };
    }

    if (type === PROVIDER_TYPES.GOOGLE) {
      return {
        id: 'google',
        name: 'Google',
        type: PROVIDER_TYPES.GOOGLE,
        builtin: true,
        badge: '网络 · Google',
        baseUrl: normalizeBaseUrl(raw.baseUrl, 'https://translate.googleapis.com/translate_a/single'),
        apiKey: str(raw.apiKey, '').trim(),
        timeoutMs: Math.round(clamp(Number(raw.timeoutMs), LIMITS.timeoutMs.min, LIMITS.timeoutMs.max, 30000))
      };
    }

    if (type === PROVIDER_TYPES.MICROSOFT) {
      return {
        id: 'microsoft',
        name: 'Microsoft',
        type: PROVIDER_TYPES.MICROSOFT,
        builtin: true,
        badge: '网络 · Microsoft',
        baseUrl: normalizeBaseUrl(raw.baseUrl, 'https://edge.microsoft.com/translate/translatetext'),
        timeoutMs: Math.round(clamp(Number(raw.timeoutMs), LIMITS.timeoutMs.min, LIMITS.timeoutMs.max, 30000))
      };
    }

    const fallbackId = index === 0 ? 'openai-default' : `openai-${index || 1}`;
    const id = str(raw.id, fallbackId).trim() || fallbackId;
    return createDefaultOpenAIProvider({
      ...raw,
      id,
      name: str(raw.name, id === 'openai-default' ? '默认 OpenAI 接口' : (raw.model || 'OpenAI 接口')).trim() || 'OpenAI 接口'
    });
  }

  function sanitizeProvidersList(raw) {
    const out = [];
    const seen = new Set();

    if (Array.isArray(raw.providers) && raw.providers.length) {
      for (let i = 0; i < raw.providers.length; i += 1) {
        const clean = sanitizeProvider(raw.providers[i], i);
        if (seen.has(clean.id)) continue;
        seen.add(clean.id);
        out.push(clean);
      }
    } else {
      // 旧版单接口配置自动迁移为默认 OpenAI 接口 + 3 个内置服务
      const migrated = createDefaultOpenAIProvider({
        id: 'openai-default',
        name: '默认 OpenAI 接口',
        baseUrl: raw.baseUrl,
        apiKey: raw.apiKey,
        model: raw.model,
        visionModel: raw.visionModel,
        temperature: raw.temperature,
        maxTokens: raw.maxTokens,
        thinkingEnabled: raw.thinkingEnabled,
        thinkingParam: raw.thinkingParam,
        streaming: raw.streaming,
        systemPrompt: raw.systemPrompt,
        timeoutMs: raw.timeoutMs
      });
      seen.add(migrated.id);
      out.push(migrated);
    }

    // 确保 3 个内置服务始终存在
    for (const b of BUILTIN_PROVIDERS) {
      if (!seen.has(b.id)) {
        seen.add(b.id);
        out.push(sanitizeProvider(b, out.length));
      }
    }
    return out;
  }

  function providerLabel(provider) {
    if (!provider) return '';
    if (provider.type === PROVIDER_TYPES.BUILTIN_AI) return '内置 · BuiltinAI';
    if (provider.type === PROVIDER_TYPES.GOOGLE) return '网络 · Google';
    if (provider.type === PROVIDER_TYPES.MICROSOFT) return '网络 · Microsoft';
    return '网络 · OpenAI';
  }

  const DEFAULT_PROVIDERS = Object.freeze([
    createDefaultOpenAIProvider(),
    ...BUILTIN_PROVIDERS.map((b) => sanitizeProvider(b, 0))
  ]);

  const DEFAULT_SETTINGS = Object.freeze({
    activeProviderId: 'openai-default',
    providers: DEFAULT_PROVIDERS,
    baseUrl: DEFAULT_BASE_URL,
    apiKey: '',
    model: DEFAULT_MODEL,
    visionModel: '',
    temperature: 0.3,
    maxTokens: 4096,
    thinkingEnabled: false,
    // auto | reasoning_effort | enable_thinking | thinking | chat_template_kwargs | none
    thinkingParam: 'auto',
    systemPrompt: '',
    targetLanguage: '简体中文',
    timeoutMs: 120000,
    maxConcurrency: 2,
    maxTextLength: 6000,
    batchSize: 40,
    streaming: true,
    autoFallback: true,
    autoTranslateNew: false,
    autoTranslateDynamic: true,
    defaultView: 'translated',
    translateCode: false,
    translatePre: false,
    cacheEnabled: true,
    debug: false
  });

  function getProviderById(settings, id) {
    const list = (settings && Array.isArray(settings.providers)) ? settings.providers : DEFAULT_PROVIDERS;
    if (id) {
      const hit = list.find((p) => p && p.id === id);
      if (hit) return hit;
    }
    return list[0] || DEFAULT_PROVIDERS[0];
  }

  function getActiveProvider(settings) {
    return getProviderById(settings, settings && settings.activeProviderId);
  }

  /**
   * 按优先级顺序返回从 startProviderId（默认为当前 activeProviderId）开始向下顺延的候选列表。
   */
  function getFallbackOrder(settings, startProviderId) {
    const list = (settings && Array.isArray(settings.providers)) ? settings.providers : DEFAULT_PROVIDERS;
    if (!list.length) return [];
    const targetId = startProviderId || (settings && settings.activeProviderId);
    const idx = targetId ? list.findIndex((p) => p && p.id === targetId) : 0;
    return idx >= 0 ? list.slice(idx) : list.slice();
  }

  /**
   * 图片 OCR 需要多模态 OpenAI 接口：按优先级返回可用 OpenAI 接口列表。
   */
  function getOcrProviders(settings) {
    const list = (settings && Array.isArray(settings.providers)) ? settings.providers : DEFAULT_PROVIDERS;
    const active = getActiveProvider(settings);
    const openaiList = list.filter((p) => p && p.type === PROVIDER_TYPES.OPENAI);
    if (!openaiList.length) return [];
    if (active && active.type === PROVIDER_TYPES.OPENAI) {
      return [active, ...openaiList.filter((p) => p.id !== active.id)];
    }
    const withVision = openaiList.filter((p) => p.visionModel);
    const withoutVision = openaiList.filter((p) => !p.visionModel);
    return [...withVision, ...withoutVision];
  }

  function getOcrProvider(settings) {
    return getOcrProviders(settings)[0] || null;
  }

  function sanitizeSettings(raw) {
    const d = DEFAULT_SETTINGS;
    raw = raw || {};
    const providers = sanitizeProvidersList(raw);
    const activeId = str(raw.activeProviderId, '').trim();
    const active = providers.find((p) => p.id === activeId) || providers[0];
    const firstOpenAI = providers.find((p) => p.type === PROVIDER_TYPES.OPENAI) || null;
    const maxTextLength = clamp(Number(raw.maxTextLength), LIMITS.maxTextLength.min, LIMITS.maxTextLength.max, d.maxTextLength);

    const isOpenAI = active.type === PROVIDER_TYPES.OPENAI;
    const refOpenAI = isOpenAI ? active : (firstOpenAI || createDefaultOpenAIProvider());

    return {
      activeProviderId: active.id,
      providers,
      baseUrl: isOpenAI ? active.baseUrl : (active.baseUrl || refOpenAI.baseUrl),
      apiKey: isOpenAI ? active.apiKey : '',
      model: isOpenAI ? active.model : active.name,
      visionModel: refOpenAI.visionModel || '',
      temperature: refOpenAI.temperature,
      maxTokens: refOpenAI.maxTokens,
      thinkingEnabled: refOpenAI.thinkingEnabled,
      thinkingParam: refOpenAI.thinkingParam,
      systemPrompt: refOpenAI.systemPrompt,
      targetLanguage: str(raw.targetLanguage, d.targetLanguage).trim() || d.targetLanguage,
      timeoutMs: Math.round(clamp(Number(active.timeoutMs || raw.timeoutMs), LIMITS.timeoutMs.min, LIMITS.timeoutMs.max, d.timeoutMs)),
      maxConcurrency: Math.round(clamp(Number(raw.maxConcurrency), LIMITS.maxConcurrency.min, LIMITS.maxConcurrency.max, d.maxConcurrency)),
      maxTextLength: Math.round(maxTextLength),
      batchSize: Math.round(clamp(Number(raw.batchSize), LIMITS.batchSize.min, LIMITS.batchSize.max, d.batchSize)),
      streaming: isOpenAI ? bool(active.streaming, d.streaming) : false,
      autoFallback: bool(raw.autoFallback, d.autoFallback),
      autoTranslateNew: bool(raw.autoTranslateNew, d.autoTranslateNew),
      autoTranslateDynamic: bool(raw.autoTranslateDynamic, d.autoTranslateDynamic),
      defaultView: raw.defaultView === 'original' ? 'original' : 'translated',
      translateCode: bool(raw.translateCode, d.translateCode),
      translatePre: bool(raw.translatePre, d.translatePre),
      cacheEnabled: bool(raw.cacheEnabled, d.cacheEnabled),
      debug: bool(raw.debug, d.debug)
    };
  }

  /**
   * 返回给内容脚本与弹窗的公开配置。绝不包含 apiKey 与 baseUrl。
   */
  function toPublicSettings(settings) {
    const s = sanitizeSettings(settings);
    const active = getActiveProvider(s);
    const providersSummary = s.providers.map((p, idx) => ({
      id: p.id,
      name: p.name,
      type: p.type,
      builtin: !!p.builtin,
      priority: idx + 1,
      model: p.type === PROVIDER_TYPES.OPENAI ? p.model : '',
      badge: providerLabel(p)
    }));
    return {
      activeProviderId: active.id,
      activeProviderType: active.type,
      activeProviderName: active.name,
      activeProviderBadge: providerLabel(active),
      autoFallback: s.autoFallback,
      providersSummary,
      targetLanguage: s.targetLanguage,
      maxConcurrency: s.maxConcurrency,
      maxTextLength: s.maxTextLength,
      batchSize: s.batchSize,
      streaming: s.streaming,
      autoTranslateNew: s.autoTranslateNew,
      autoTranslateDynamic: s.autoTranslateDynamic,
      defaultView: s.defaultView,
      translateCode: s.translateCode,
      translatePre: s.translatePre,
      cacheEnabled: s.cacheEnabled,
      debug: s.debug,
      model: s.model,
      timeoutMs: s.timeoutMs
    };
  }

  /**
   * 清洗公开设置（供内容脚本/弹窗使用，不触发全量 providers 校验）。
   */
  function sanitizePublicSettings(raw) {
    raw = raw || {};
    const base = toPublicSettings(raw);
    if (raw.activeProviderId) base.activeProviderId = String(raw.activeProviderId);
    if (raw.activeProviderType && VALID_PROVIDER_TYPES.has(raw.activeProviderType)) {
      base.activeProviderType = raw.activeProviderType;
    }
    if (raw.activeProviderName) base.activeProviderName = String(raw.activeProviderName);
    if (raw.activeProviderBadge) base.activeProviderBadge = String(raw.activeProviderBadge);
    if (typeof raw.autoFallback === 'boolean') base.autoFallback = raw.autoFallback;
    if (raw.model) base.model = String(raw.model);
    if (Array.isArray(raw.providersSummary)) {
      base.providersSummary = raw.providersSummary.map((p, idx) => ({
        id: String((p && p.id) || ''),
        name: String((p && p.name) || ''),
        type: String((p && p.type) || 'openai'),
        builtin: !!(p && p.builtin),
        priority: (p && Number(p.priority)) || (idx + 1),
        model: p && p.type === PROVIDER_TYPES.OPENAI ? String(p.model || '') : '',
        badge: String((p && p.badge) || '')
      }));
    }
    return base;
  }

  NS.settings = {
    DEFAULT_SETTINGS,
    BUILTIN_PROVIDERS,
    PROVIDER_TYPES,
    LIMITS,
    sanitize: sanitizeSettings,
    sanitizePublic: sanitizePublicSettings,
    sanitizeProvider,
    createDefaultOpenAIProvider,
    getActiveProvider,
    getProviderById,
    getFallbackOrder,
    getOcrProvider,
    getOcrProviders,
    providerLabel,
    normalizeBaseUrl,
    toPublicSettings,
    clamp,
    str,
    bool
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
