/**
 * DOM 工具：节点过滤、可见性判断、文本抽取、节点指纹。
 * 所有判断尽量使用低成本接口，避免在超大页面扫描时阻塞主线程。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});
  const hash = NS.hash;

  const EXCLUDED_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
    'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'MATH', 'HEAD', 'TITLE', 'META',
    'LINK', 'TEMPLATE', 'CANVAS', 'VIDEO', 'AUDIO', 'KBD', 'SAMP', 'VAR'
  ]);

  const URL_RE = /^(https?:\/\/|www\.|ftp:\/\/|data:image\/|mailto:|tel:)/i;
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const NUMBER_RE = /^[-+.,\s\d%$€£¥₩₽₺₴₦₫฿]*\d[-+.,\s\d%$€£¥₩₽₺₴₦₫฿]*$/;
  const HANDLE_OR_TAG_RE = /^(?:@[\w.-]{1,64}|#[\w-]{1,32})$/;
  const DURATION_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
  const COMPACT_METRIC_RE = /^[+-]?[\d,.]+\s*(?:[KMBTkmbt]|万|亿)?\+?$/;
  const UNIT_VALUE_RE = /^\d+(?:\.\d+)?\s*(?:px|em|rem|ms|fps|Hz|kHz|KB|MB|GB|TB|p\d*)$/i;
  const VERSION_RE = /^v?\d+(?:\.\d+){1,3}(?:-[\w.]+)?$/i;
  const TECHNICAL_RE = /^(?:[a-zA-Z][\w-]*[-_][\w-]{3,}|[#.][\w-]+|(?:class|id|css|var|const|let|function|href|src|alt|aria|data)[\w-]*\s*[:=]\s*[\w.()-]+)$/i;
  const HASH_RE = /^[a-fA-F0-9]{12,}$/;

  function isElement(node) {
    return node && node.nodeType === 1;
  }

  function isTextNode(node) {
    return node && node.nodeType === 3;
  }

  function isEditableElement(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName;
    return tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT';
  }

  function hasEditableAncestor(node) {
    let el = node.parentElement;
    while (el) {
      if (isEditableElement(el)) return true;
      el = el.parentElement;
    }
    return false;
  }

  /**
   * 当前文档是否是浏览器直接渲染的纯文本文档（text/plain）。
   * 这类页面整篇正文都被 Chrome 包在一个 <pre> 里，
   * 此时应把 <pre> 当作正文而不是代码块。
   */
  function isPlainTextDocument() {
    try {
      return document.contentType === 'text/plain';
    } catch (e) {
      return false;
    }
  }

  function shouldExcludeElement(el, settings, siteRule) {
    if (!el) return true;
    const tag = el.tagName;
    if (!tag) return false;
    if (EXCLUDED_TAGS.has(tag)) return true;
    if (tag === 'CODE' && !(settings && settings.translateCode)) return true;
    // 纯文本文档中的 <pre> 是整页正文，始终参与翻译；
    // 普通 HTML 页面里仍按设置决定是否跳过（避免误翻代码块）。
    if (tag === 'PRE' && !(settings && settings.translatePre) && !isPlainTextDocument()) return true;
    if (el.hasAttribute) {
      if (el.hasAttribute('data-ai-translator-overlay')) return true;
      if (el.getAttribute('translate') === 'no') return true;
      if (el.getAttribute('aria-hidden') === 'true') return true;
    }
    if (el.className && typeof el.className === 'string') {
      const cls = el.className;
      if (/(^|\s)(notranslate|no-translate|is-punctuation|MathJax|MathJax_Display|katex)(\s|$)/i.test(cls)) return true;
    }
    if (siteRule && siteRule.ignoreSelector && typeof el.matches === 'function') {
      try {
        if (el.matches(siteRule.ignoreSelector)) return true;
      } catch (e) { /* ignore invalid selector */ }
    }
    return false;
  }

  function findExcludedAncestor(node, settings, siteRule) {
    let el = node && node.nodeType === 1 ? node : (node ? node.parentElement : null);
    if (!el) return null;
    if (siteRule && siteRule.ignoreSelector && typeof el.closest === 'function') {
      try {
        const hit = el.closest(siteRule.ignoreSelector);
        if (hit) return hit;
      } catch (e) { /* ignore */ }
    }
    while (el) {
      if (shouldExcludeElement(el, settings, null) || isEditableElement(el)) return el;
      el = el.parentElement;
    }
    return null;
  }

  function computedVisibility(el) {
    if (!el || !el.getClientRects) return false;
    try {
      if (typeof el.checkVisibility === 'function') {
        // opacity 不影响"隐藏文字"语义，避免误杀透明动画。
        return el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true });
      }
      const style = window.getComputedStyle(el);
      if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
      if (parseFloat(style.width) <= 0 && parseFloat(style.height) <= 0) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch (e) {
      return false;
    }
  }

  function isNodeVisible(node) {
    if (!node || !node.isConnected) return false;
    const el = isElement(node) ? node : node.parentElement;
    if (!el) return false;
    return computedVisibility(el);
  }

  /**
   * 抽出核心文本与前后空白。替换 nodeValue 时用前后空白包回译文，
   * 不改变缩进/空格结构。
   */
  function splitTextWithWhitespace(raw) {
    const text = String(raw || '');
    const m = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
    if (!m) return { leading: '', core: '', trailing: '', full: text };
    return { leading: m[1], core: m[2], trailing: m[3], full: text };
  }

  function hasCjk(text) {
    return /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/.test(text);
  }

  function hasNaturalLetter(text) {
    return /[A-Za-zÀ-ÿ\u0370-\u03ff\u0400-\u04ff\u0590-\u05ff\u0600-\u06ff\u0900-\u097f\u0e00-\u0e7f]/.test(text);
  }

  /**
   * 极短且明显不是自然语言的字符串过滤。
   */
  function isLikelyNaturalLanguage(text, targetLanguage) {
    const t = String(text || '').trim();
    if (!t) return false;
    if (t.length <= 1) return hasCjk(t); // 单个汉字有意义；单字母/符号跳过
    if (URL_RE.test(t) || EMAIL_RE.test(t)) return false;
    if (NUMBER_RE.test(t) || DURATION_RE.test(t) || COMPACT_METRIC_RE.test(t) || UNIT_VALUE_RE.test(t) || VERSION_RE.test(t)) return false;
    if (HANDLE_OR_TAG_RE.test(t)) return false;
    if (HASH_RE.test(t) && !/[^\x00-\x7f]/.test(t)) return false;
    if (TECHNICAL_RE.test(t) && !hasCjk(t) && t.length <= 24) return false;
    if (t.length <= 3 && !hasCjk(t) && !hasNaturalLetter(t)) return false;
    if (!/[A-Za-z\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0370-\u03ff\u0600-\u06ff\u0900-\u097f\u0e00-\u0e7f]/.test(t)) return false;
    return true;
  }

  /**
   * 判断节点文本是否已经就是目标语言（如目标为中文时，纯中文/中文+符号的节点）。
   * 这类节点送去翻译纯属浪费算力，直接跳过。
   *
   * 注意：日文假名（あいう…）、谚文（한글）与汉字同属宽泛 CJK 区间，
   * 但它们绝不是中文——必须先显式排除，否则会把整个日文页面全部过滤掉。
   */
  function needsTranslation(text, targetLanguage) {
    const t = String(text || '');
    if (!t.trim()) return false;
    // 只对"目标是简繁中文"启用该过滤；其它目标语言一律照常翻译。
    const tl = String(targetLanguage || '').trim();
    if (!/chinese|中文|汉语|华语|简体|繁體|繁体|^zh(?:-|$)/i.test(tl)) return true;
    // 去掉 URL / 邮箱后再找连续外文单词，避免链接干扰判断。
    const cleaned = t.replace(/https?:\/\/\S+/g, ' ').replace(/\b[\w.+-]+@[\w.-]+\b/g, ' ');
    if (/[A-Za-z\u00c0-\u024f]{4,}/.test(cleaned)) return true; // 含像样的外文词，仍值得翻译
    // 含假名（日文）或谚文（韩文）：一定是外文，必须翻译。
    if (/[\u3040-\u30ff\u31f0-\u31ff\uac00-\ud7af]/.test(t)) return true;
    // 剩下的 CJK 文本只含汉字：视为已是目标语言，跳过以省算力。
    if (hasCjk(t)) return false;
    return true;
  }

  function stableClassList(el, maxClasses) {
    if (!el || !el.classList || !el.classList.length) return '';
    const classes = [];
    for (let i = 0; i < Math.min(el.classList.length, maxClasses || 3); i += 1) {
      const c = el.classList[i];
      // 跳过明显的运行时哈希类名（Vue scoped / css-in-js）
      if (c.length > 4 && /^(css|sc|jss|emotion|styled|makeStyles|data-v)-/i.test(c)) continue;
      if (c.length > 24) continue;
      classes.push(c);
    }
    return classes.slice(0, maxClasses || 3).join('.');
  }

  function childStructuralIndex(el) {
    if (!el || !el.parentElement) return '';
    const tag = el.tagName;
    let same = 0;
    for (let i = 0; i < el.parentElement.children.length; i += 1) {
      if (el.parentElement.children[i] === el) return `${same + 1}`;
      if (el.parentElement.children[i].tagName === tag) same += 1;
    }
    return '';
  }

  /**
   * 节点指纹：结构化定位信息，不含会被翻译改变的文本内容。
   * 只用于缓存查找的辅助索引；命中后仍必须校验 original 完全一致。
   */
  function computeFingerprint(node) {
    const parts = [];
    let el = node.parentElement;
    let depth = 0;
    while (el && depth < 5) {
      let seg = el.tagName.toLowerCase();
      if (el.id) seg += '#' + el.id;
      const cls = stableClassList(el, 2);
      if (cls) seg += '.' + cls;
      // 不再使用“父节点第 N 个子元素”索引：在数千兄弟节点页面中计算它会退化为 O(N^2)。
      // 指纹只是辅助索引，真正命中仍会校验 original hash 完全一致。
      parts.unshift(seg);
      el = el.parentElement;
      depth += 1;
    }
    // 兄弟上下文只使用短 hash，进一步减少结构变化导致的指纹漂移。
    if (node.previousSibling && node.previousSibling.nodeType === 3) {
      const t = node.previousSibling.nodeValue.trim();
      if (t) parts.push('prev:' + hash.shortHash(t, 6));
    }
    if (node.nextSibling && node.nextSibling.nodeType === 3) {
      const t = node.nextSibling.nodeValue.trim();
      if (t) parts.push('next:' + hash.shortHash(t, 6));
    }
    return parts.join('>');
  }

  function elementPathForError(el) {
    const parts = [];
    while (el && parts.length < 4) {
      let s = el.tagName ? el.tagName.toLowerCase() : '';
      if (el.id) s += '#' + el.id;
      parts.unshift(s);
      el = el.parentElement;
    }
    return parts.join(' > ');
  }

  NS.dom = {
    EXCLUDED_TAGS,
    isElement,
    isTextNode,
    isEditableElement,
    hasEditableAncestor,
    shouldExcludeElement,
    findExcludedAncestor,
    isPlainTextDocument,
    isNodeVisible,
    splitTextWithWhitespace,
    isLikelyNaturalLanguage,
    needsTranslation,
    computeFingerprint,
    elementPathForError,
    hasCjk
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
