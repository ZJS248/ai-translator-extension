/**
 * Chrome 浏览器内置翻译（BuiltinAI: Translator & LanguageDetector API）。
 * 参考 fishjar/kiss-translator/src/libs/builtinAI.js 实现：
 * - 单例缓存 LanguageDetector 与按语种方向缓存 Translator
 * - "Other generic failures occurred" 异常时自动重置实例缓存实现热恢复
 * - 若 LanguageDetector 不可用或置信度不足，回退快速同步语言检测
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});
  const langCodes = NS.langCodes;

  const translatorMap = new Map();
  let detectorPromise = null;
  let lastReliableLang = '';

  function getTranslatorFactory() {
    if (typeof root.Translator !== 'undefined') return root.Translator;
    if (typeof globalThis !== 'undefined' && typeof globalThis.Translator !== 'undefined') return globalThis.Translator;
    return null;
  }

  function getDetectorFactory() {
    if (typeof root.LanguageDetector !== 'undefined') return root.LanguageDetector;
    if (typeof globalThis !== 'undefined' && typeof globalThis.LanguageDetector !== 'undefined') return globalThis.LanguageDetector;
    return null;
  }

  function isAvailable() {
    return !!getTranslatorFactory();
  }

  function hasDetector() {
    return !!getDetectorFactory();
  }

  async function getDetector() {
    const Detector = getDetectorFactory();
    if (!Detector) return null;
    if (!detectorPromise) {
      detectorPromise = (async () => {
        try {
          if (typeof Detector.availability === 'function') {
            const avail = await Detector.availability();
            if (avail === 'unavailable' || avail === 'no') {
              throw new Error('LanguageDetector unavailable');
            }
          }
          return await Detector.create();
        } catch (err) {
          detectorPromise = null;
          throw err;
        }
      })();
    }
    return detectorPromise;
  }

  async function detectLanguage(text, confidenceThreshold) {
    const threshold = Number.isFinite(Number(confidenceThreshold)) ? Number(confidenceThreshold) : 0.4;
    const sample = String(text || '').trim();
    if (!sample) return '';

    const Detector = getDetectorFactory();
    if (Detector) {
      try {
        const detector = await getDetector();
        if (detector && typeof detector.detect === 'function') {
          const results = await detector.detect(sample.slice(0, 500));
          if (Array.isArray(results) && results.length) {
            const top = results[0];
            if (top && top.detectedLanguage && (top.confidence === undefined || top.confidence >= threshold)) {
              lastReliableLang = top.detectedLanguage;
              return top.detectedLanguage;
            }
          }
        }
      } catch (err) {
        // 回退同步字符检测，不阻塞翻译流程
      }
    }

    const fast = langCodes ? langCodes.quickDetectLang(sample) : '';
    if (fast) return fast;
    if (lastReliableLang) return lastReliableLang;
    return 'en';
  }

  async function getTranslator(sourceLanguage, targetLanguage) {
    const Translator = getTranslatorFactory();
    if (!Translator) {
      throw new Error('当前环境不支持浏览器内置翻译（需 Chrome 138+ 或开启 chrome://flags/#translation-api）');
    }
    const key = `${sourceLanguage}_${targetLanguage}`;
    if (translatorMap.has(key)) return translatorMap.get(key);

    const promise = (async () => {
      try {
        if (typeof Translator.availability === 'function') {
          const avail = await Translator.availability({ sourceLanguage, targetLanguage });
          if (avail === 'unavailable' || avail === 'no') {
            throw new Error(`浏览器内置翻译不支持该语种方向：${sourceLanguage} -> ${targetLanguage}`);
          }
        }
        const instance = await Translator.create({ sourceLanguage, targetLanguage });
        translatorMap.set(key, instance);
        return instance;
      } catch (err) {
        translatorMap.delete(key);
        throw err;
      }
    })();

    translatorMap.set(key, promise);
    return promise;
  }

  function resetCache() {
    translatorMap.clear();
    detectorPromise = null;
  }

  async function translateWithInstance(translator, text) {
    const raw = String(text || '');
    if (!raw.includes('\n')) {
      return String(await translator.translate(raw) || '');
    }
    // 保留原有换行结构
    const lines = raw.split('\n');
    const out = [];
    for (const line of lines) {
      if (!line.trim()) {
        out.push(line);
      } else {
        out.push(String(await translator.translate(line) || ''));
      }
    }
    return out.join('\n');
  }

  async function translateText(text, targetLanguage, options) {
    options = options || {};
    const raw = String(text || '');
    if (!raw.trim()) return '';
    if (options.signal && options.signal.aborted) {
      const err = new Error('任务已取消');
      err.name = 'AbortError';
      throw err;
    }

    const targetCode = langCodes ? langCodes.toBuiltinAICode(targetLanguage) : 'zh-Hans';
    let sourceLang = options.sourceLanguage && options.sourceLanguage !== 'auto'
      ? options.sourceLanguage
      : await detectLanguage(raw);
    if (!sourceLang) sourceLang = 'en';

    if (langCodes && langCodes.isSameLanguage(sourceLang, targetCode)) {
      return raw;
    }

    try {
      const translator = await getTranslator(sourceLang, targetCode);
      if (options.signal && options.signal.aborted) {
        const err = new Error('任务已取消');
        err.name = 'AbortError';
        throw err;
      }
      return await translateWithInstance(translator, raw);
    } catch (err) {
      if (err && err.message && err.message.includes('Other generic failures occurred')) {
        translatorMap.clear();
      }
      throw err;
    }
  }

  /**
   * 批量并行翻译条目。每条完成立即回调 onEntry({ id, text }, true)。
   */
  async function translateBatch(items, targetLanguage, options) {
    options = options || {};
    const list = Array.isArray(items) ? items : [];
    const entries = new Map();
    const missing = [];
    const signal = options.signal;
    const concurrency = Math.max(1, Math.min(8, Number(options.concurrency) || 3));

    if (!list.length) return { entries, missing };
    if (!isAvailable()) {
      throw new Error('当前环境不支持浏览器内置翻译（需 Chrome 138+ 或开启 chrome://flags/#translation-api）');
    }

    let cursor = 0;
    let fatalError = null;

    const worker = async () => {
      while (cursor < list.length) {
        if (signal && signal.aborted) {
          const err = new Error('任务已取消');
          err.name = 'AbortError';
          throw err;
        }
        const idx = cursor++;
        const item = list[idx];
        if (!item) continue;
        try {
          const translated = await translateText(item.text, targetLanguage, {
            signal,
            sourceLanguage: options.sourceLanguage
          });
          const outText = String(translated || '').trim() ? String(translated) : String(item.text || '');
          entries.set(item.id, outText);
          if (options.onEntry) {
            try { options.onEntry({ id: item.id, text: outText }, true); } catch (e) { /* ignore */ }
          }
        } catch (err) {
          if (err && err.name === 'AbortError') throw err;
          if (!fatalError) fatalError = err;
          missing.push(item.id);
        }
      }
    };

    const workers = [];
    const count = Math.min(concurrency, list.length);
    for (let i = 0; i < count; i += 1) workers.push(worker());
    await Promise.all(workers);

    if (entries.size === 0 && fatalError) {
      throw fatalError;
    }
    return { entries, missing };
  }

  async function testConnection(targetLanguage) {
    if (!isAvailable()) {
      throw new Error('当前浏览器不支持 BuiltinAI（Translator API 不可用，需 Chrome 138+ 或开启实验标志）');
    }
    const started = Date.now();
    const sample = await translateText('Hello world', targetLanguage || '简体中文', { sourceLanguage: 'en' });
    return {
      ok: true,
      latencyMs: Date.now() - started,
      sample: String(sample || '').slice(0, 200)
    };
  }

  NS.builtinAI = {
    isAvailable,
    hasDetector,
    detectLanguage,
    translateText,
    translateBatch,
    testConnection,
    resetCache
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
