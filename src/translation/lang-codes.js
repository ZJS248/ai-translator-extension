/**
 * 目标语言规范化、各翻译服务的语种代码映射、轻量同步语种检测。
 * 参考 kiss-translator 的 languageMappings.js 与 detectFast.js。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});

  const TARGET_ALIASES = new Map([
    ['zh', 'zh-CN'],
    ['zh-cn', 'zh-CN'],
    ['zh_cn', 'zh-CN'],
    ['zh-hans', 'zh-CN'],
    ['zh_hans', 'zh-CN'],
    ['zh-sg', 'zh-CN'],
    ['中文', 'zh-CN'],
    ['简体中文', 'zh-CN'],
    ['简中', 'zh-CN'],
    ['汉语', 'zh-CN'],
    ['华语', 'zh-CN'],
    ['simplified chinese', 'zh-CN'],
    ['chinese (simplified)', 'zh-CN'],
    ['chinese', 'zh-CN'],

    ['zh-tw', 'zh-TW'],
    ['zh_tw', 'zh-TW'],
    ['zh-hk', 'zh-TW'],
    ['zh_hk', 'zh-TW'],
    ['zh-mo', 'zh-TW'],
    ['zh-hant', 'zh-TW'],
    ['zh_hant', 'zh-TW'],
    ['繁体中文', 'zh-TW'],
    ['繁體中文', 'zh-TW'],
    ['繁中', 'zh-TW'],
    ['traditional chinese', 'zh-TW'],
    ['chinese (traditional)', 'zh-TW'],

    ['en', 'en'],
    ['en-us', 'en'],
    ['en-gb', 'en'],
    ['english', 'en'],
    ['英语', 'en'],
    ['英文', 'en'],

    ['ja', 'ja'],
    ['jp', 'ja'],
    ['ja-jp', 'ja'],
    ['japanese', 'ja'],
    ['日本語', 'ja'],
    ['日语', 'ja'],
    ['日文', 'ja'],

    ['ko', 'ko'],
    ['kr', 'ko'],
    ['ko-kr', 'ko'],
    ['korean', 'ko'],
    ['한국어', 'ko'],
    ['韩语', 'ko'],
    ['韩文', 'ko'],

    ['fr', 'fr'],
    ['fr-fr', 'fr'],
    ['french', 'fr'],
    ['français', 'fr'],
    ['法语', 'fr'],

    ['de', 'de'],
    ['de-de', 'de'],
    ['german', 'de'],
    ['deutsch', 'de'],
    ['德语', 'de'],

    ['es', 'es'],
    ['es-es', 'es'],
    ['spanish', 'es'],
    ['español', 'es'],
    ['西班牙语', 'es'],

    ['ru', 'ru'],
    ['ru-ru', 'ru'],
    ['russian', 'ru'],
    ['русский', 'ru'],
    ['俄语', 'ru'],

    ['pt', 'pt'],
    ['pt-pt', 'pt'],
    ['pt-br', 'pt'],
    ['portuguese', 'pt'],
    ['português', 'pt'],
    ['葡萄牙语', 'pt'],

    ['it', 'it'],
    ['it-it', 'it'],
    ['italian', 'it'],
    ['italiano', 'it'],
    ['意大利语', 'it'],

    ['ar', 'ar'],
    ['arabic', 'ar'],
    ['العربية', 'ar'],
    ['阿拉伯语', 'ar'],

    ['th', 'th'],
    ['thai', 'th'],
    ['ไทย', 'th'],
    ['泰语', 'th'],

    ['vi', 'vi'],
    ['vietnamese', 'vi'],
    ['tiếng việt', 'vi'],
    ['越南语', 'vi'],

    ['id', 'id'],
    ['indonesian', 'id'],
    ['bahasa indonesia', 'id'],
    ['印尼语', 'id'],

    ['nl', 'nl'],
    ['dutch', 'nl'],
    ['nederlands', 'nl'],
    ['荷兰语', 'nl'],

    ['pl', 'pl'],
    ['polish', 'pl'],
    ['polski', 'pl'],
    ['波兰语', 'pl'],

    ['tr', 'tr'],
    ['turkish', 'tr'],
    ['türkçe', 'tr'],
    ['土耳其语', 'tr'],

    ['uk', 'uk'],
    ['ukrainian', 'uk'],
    ['українська', 'uk'],
    ['乌克兰语', 'uk']
  ]);

  function normalizeTargetLang(targetLanguage) {
    const raw = String(targetLanguage || '').trim();
    if (!raw) return 'zh-CN';
    const key = raw.toLowerCase().replace(/\s+/g, ' ');
    if (TARGET_ALIASES.has(key)) return TARGET_ALIASES.get(key);
    // 含简繁关键词的自由描述
    if (/繁體|繁体|traditional/i.test(raw)) return 'zh-TW';
    if (/简体|中文|汉语|华语|chinese/i.test(raw)) return 'zh-CN';
    if (/english|英语|英文/i.test(raw)) return 'en';
    if (/日本語|日语|日文|japanese/i.test(raw)) return 'ja';
    if (/한국어|韩语|韩文|korean/i.test(raw)) return 'ko';
    if (/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i.test(raw)) return raw;
    return raw;
  }

  function toGoogleCode(targetLanguage) {
    const norm = normalizeTargetLang(targetLanguage);
    if (norm === 'zh-Hans') return 'zh-CN';
    if (norm === 'zh-Hant') return 'zh-TW';
    return norm;
  }

  function toMicrosoftCode(targetLanguage) {
    const norm = normalizeTargetLang(targetLanguage);
    if (norm === 'zh-CN' || norm === 'zh') return 'zh-Hans';
    if (norm === 'zh-TW') return 'zh-Hant';
    return norm;
  }

  function toBuiltinAICode(targetLanguage) {
    const norm = normalizeTargetLang(targetLanguage);
    if (norm === 'zh-CN' || norm === 'zh') return 'zh-Hans';
    if (norm === 'zh-TW') return 'zh-Hant';
    return norm;
  }

  // 简繁独有常见字符集，用于同步快判中文变体
  const SIMP_CHARS = new Set('国华门车东发风见机体为还这各个样时经长运边开来后别问应当设过对给现进们动两从远义学话谁网达问题单数业农产说认'.split(''));
  const TRAD_CHARS = new Set('國華門車東發風見機體為還這各個樣時經長運邊開來後別問應當設過對給現進們動兩從遠義學話誰網達問題單數業農產說認'.split(''));

  function detectZhVariant(text) {
    let trad = 0;
    let simp = 0;
    for (const ch of text) {
      if (TRAD_CHARS.has(ch)) trad += 1;
      else if (SIMP_CHARS.has(ch)) simp += 1;
    }
    return trad > simp ? 'zh-Hant' : 'zh-Hans';
  }

  function detectLatinVariant(text) {
    const lower = text.toLowerCase();
    const countWord = (re) => (lower.match(re) || []).length;
    const score = { en: 0, de: 0, fr: 0, es: 0 };
    score.en += countWord(/\b(the|and|is|of|to|in|that|it|you|for|with|on|this|are|not)\b/g);
    score.de += countWord(/\b(der|die|das|und|ist|nicht|ein|eine|mit|auf|ich)\b/g) + countWord(/[äöüß]/g);
    score.fr += countWord(/\b(le|la|les|de|des|et|un|une|est|que|pour)\b/g) + countWord(/[çœàâêîôûëïü]/g);
    score.es += countWord(/\b(el|la|los|las|de|que|y|no|en|un|por|es)\b/g) + countWord(/[ñ¿¡]/g);

    let best = '';
    let bestScore = 0;
    for (const [lang, s] of Object.entries(score)) {
      if (s > bestScore) {
        best = lang;
        bestScore = s;
      }
    }
    return bestScore >= 2 ? best : 'en';
  }

  /**
   * 同步语种快判（参考 kiss-translator detectFast.js）。
   * 无法确定但包含拉丁字母时回退 'en'，保证 Translator API 可正常建管线。
   */
  function quickDetectLang(text) {
    const s = String(text || '');
    if (!s.trim()) return '';
    if (/[\u3040-\u309f\u30a0-\u30ff]/.test(s)) return 'ja';
    if (/[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/.test(s)) return 'ko';
    if (/[\u0400-\u04ff]/.test(s)) return 'ru';
    if (/[\u0370-\u03ff]/.test(s)) return 'el';
    if (/[\u0600-\u06ff]/.test(s)) return 'ar';
    if (/[\u0e00-\u0e7f]/.test(s)) return 'th';
    if (/[\u0900-\u097f]/.test(s)) return 'hi';
    if (/[\u3400-\u9fff\uf900-\ufaff]/.test(s)) return detectZhVariant(s);
    if (/[a-zA-ZÀ-ÿ]/.test(s)) return detectLatinVariant(s);
    return '';
  }

  function canonicalBase(code) {
    const c = String(code || '').trim().toLowerCase();
    if (!c) return '';
    if (c === 'zh' || c === 'zh-cn' || c === 'zh-hans' || c === 'zh-sg') return 'zh-hans';
    if (c === 'zh-tw' || c === 'zh-hant' || c === 'zh-hk' || c === 'zh-mo') return 'zh-hant';
    return c.split(/[-_]/)[0];
  }

  function isSameLanguage(sourceCode, targetCode) {
    const a = canonicalBase(sourceCode);
    const b = canonicalBase(targetCode);
    if (!a || !b) return false;
    return a === b;
  }

  NS.langCodes = {
    normalizeTargetLang,
    toGoogleCode,
    toMicrosoftCode,
    toBuiltinAICode,
    quickDetectLang,
    isSameLanguage
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
