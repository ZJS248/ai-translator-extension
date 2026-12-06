/**
 * 站点内置规则（参考 fishjar/kiss-translator/src/config/rules.js）。
 * 限定扫描根节点并排除播放器、导航栏、点赞/回复按钮、用户名、时间戳等非正文元素，
 * 显著降低 YouTube 等复杂 SPA 的扫描量并提升翻译准确度。
 */
(function (root) {
  'use strict';
  const NS = (root.AITranslatorExt = root.AITranslatorExt || {});

  const SITE_RULES = [
    {
      id: 'youtube-live-chat',
      match: (u) => /(?:^|\.)youtube\.com$/i.test(u.hostname) && /^\/live_chat/i.test(u.pathname || ''),
      rootsSelector: 'div#items',
      ignoreSelector: '#author-name, #timestamp, yt-live-chat-author-chip, button, yt-icon'
    },
    {
      id: 'youtube',
      match: (u) => /(?:^|\.)youtube\.com$/i.test(u.hostname),
      rootsSelector: 'ytd-page-manager',
      ignoreSelector: [
        '#player',
        '#movie_player',
        '.html5-video-player',
        '.caption-window',
        '.ytp-settings-menu',
        'ytd-masthead',
        '#guide',
        'ytd-mini-guide-renderer',
        'tp-yt-app-drawer',
        'ytd-channel-name',
        '#author-text',
        '#channel-name',
        'ytd-thumbnail-overlay-time-status-renderer',
        'ytd-thumbnail-overlay-resume-playback-renderer',
        '#chips',
        'ytd-feed-filter-chip-bar-renderer',
        '#subscribe-button',
        '#sponsor-button',
        '#actions',
        '#action-buttons',
        '#toolbar',
        'ytd-comment-action-buttons-renderer',
        'tp-yt-paper-tooltip',
        'yt-icon',
        '.yt-spec-button-shape-next',
        '#vote-count-middle',
        '#vote-count-left',
        '#like-button',
        '#dislike-button',
        '#reply-button-end',
        'button',
        'nav',
        'footer',
        'form'
      ].join(', ')
    },
    {
      id: 'twitter-x',
      match: (u) => /(?:^|\.)(twitter\.com|x\.com)$/i.test(u.hostname),
      rootsSelector: '',
      ignoreSelector: "[data-testid='videoPlayer'], [data-testid^='tweetTextarea'], [data-testid='User-Name'], nav, button"
    },
    {
      id: 'github',
      match: (u) => /(?:^|\.)github\.com$/i.test(u.hostname),
      rootsSelector: '',
      ignoreSelector: ".blob-code, .react-code-lines, .highlight, pre, code, nav, footer, button, [id^='DndDescribedBy-'], [id^='DndLiveRegion-']"
    },
    {
      id: 'wikipedia',
      match: (u) => /(?:^|\.)wikipedia\.org$/i.test(u.hostname),
      rootsSelector: '',
      ignoreSelector: '.mwe-math-element, .mw-editsection, code, pre, nav, footer'
    }
  ];

  const DEFAULT_RULE = Object.freeze({
    id: 'global',
    rootsSelector: '',
    ignoreSelector: ''
  });

  function getRuleForUrl(url) {
    if (!url) return DEFAULT_RULE;
    let parsed;
    try {
      parsed = new URL(url);
    } catch (e) {
      return DEFAULT_RULE;
    }
    for (const rule of SITE_RULES) {
      try {
        if (rule.match(parsed)) {
          return {
            id: rule.id,
            rootsSelector: rule.rootsSelector || '',
            ignoreSelector: rule.ignoreSelector || ''
          };
        }
      } catch (e) { /* ignore */ }
    }
    return DEFAULT_RULE;
  }

  function resolveScanRoots(doc, rule) {
    if (!doc) return [];
    const fallback = doc.body ? [doc.body] : [];
    if (!rule || !rule.rootsSelector || typeof doc.querySelectorAll !== 'function') {
      return fallback;
    }
    try {
      const nodes = Array.from(doc.querySelectorAll(rule.rootsSelector)).filter((el) => el && el.isConnected);
      return nodes.length ? nodes : fallback;
    } catch (e) {
      return fallback;
    }
  }

  NS.siteRules = {
    SITE_RULES,
    DEFAULT_RULE,
    getRuleForUrl,
    resolveScanRoots
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
