(function () {
  'use strict';
  const NS = window.AITranslatorExt;
  const settingsLib = NS.settings;
  const defaults = settingsLib.DEFAULT_SETTINGS;
  const TYPES = settingsLib.PROVIDER_TYPES;
  const $ = (id) => document.getElementById(id);
  const statusBox = $('status');

  let draft = settingsLib.sanitize(defaults);
  let selectedId = draft.activeProviderId;
  let healthMap = {};
  let draggingId = null;
  let redetectBusy = false;

  function send(message) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(message, (resp) => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message));
          else if (resp && resp.__error) reject(new Error(resp.__error));
          else resolve(resp || {});
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  function setStatus(text, cls) {
    statusBox.textContent = text;
    statusBox.className = 'status ' + cls;
    statusBox.classList.remove('hidden');
  }

  const THINKING_MODE_MAP = {
    off_auto: [false, 'auto'],
    off_enable_thinking: [false, 'enable_thinking'],
    off_thinking: [false, 'thinking'],
    off_chat_template_kwargs: [false, 'chat_template_kwargs'],
    off_reasoning_effort: [false, 'reasoning_effort'],
    off_none: [false, 'none'],
    on_auto: [true, 'auto'],
    on_enable_thinking: [true, 'enable_thinking'],
    on_thinking: [true, 'thinking'],
    on_chat_template_kwargs: [true, 'chat_template_kwargs'],
    on_reasoning_effort: [true, 'reasoning_effort']
  };

  function readThinkingMode() {
    const mode = $('thinkingMode').value;
    const pair = THINKING_MODE_MAP[mode] || [false, 'auto'];
    return { thinkingEnabled: pair[0], thinkingParam: pair[1] };
  }

  function fillThinkingMode(thinkingEnabled, thinkingParam) {
    for (const [mode, [en, param]] of Object.entries(THINKING_MODE_MAP)) {
      if (en === thinkingEnabled && param === thinkingParam) {
        $('thinkingMode').value = mode;
        return;
      }
    }
    $('thinkingMode').value = thinkingEnabled ? 'on_auto' : 'off_auto';
  }

  function currentProvider() {
    return draft.providers.find((p) => p.id === selectedId) || draft.providers[0];
  }

  function updateThinkingPreview() {
    const preview = $('thinkingPreview');
    const p = currentProvider();
    if (!preview || !p || p.type !== TYPES.OPENAI) return;
    const raw = Object.assign({ model: $('model').value }, readThinkingMode());
    const s = settingsLib.sanitize(raw);
    let body;
    try {
      body = NS.apiClient.buildRequestBody(s, [], {}).body;
    } catch (e) {
      preview.textContent = '';
      return;
    }
    const parts = [];
    if ('enable_thinking' in body) parts.push(`enable_thinking=${body.enable_thinking}`);
    if ('thinking' in body) parts.push(`thinking=${JSON.stringify(body.thinking)}`);
    if ('reasoning_effort' in body) parts.push(`reasoning_effort="${body.reasoning_effort}"`);
    if ('chat_template_kwargs' in body) parts.push(`chat_template_kwargs=${JSON.stringify(body.chat_template_kwargs)}`);

    if (parts.length && !s.thinkingEnabled) {
      preview.textContent = `✅ 将向 API 显式要求关闭思考（发送 ${parts.join('、')}）。`
        + '如果你的服务端不支持该字段并报错，请换一个厂商适配项。';
    } else if (parts.length && s.thinkingEnabled) {
      preview.textContent = `ℹ️ 将允许模型思考（发送 ${parts.join('、')}），翻译前会先等待模型输出思维链。`;
    } else if (!parts.length && !s.thinkingEnabled) {
      const reason = s.thinkingParam !== 'auto'
        ? '你选择了"不发任何参数"'
        : `扩展无法从模型名「${s.model}」识别厂商`;
      preview.textContent = `⚠️ 不会发送任何 thinking 参数（${reason}），`
        + '服务端默认开启思考的模型仍会思考。建议改选具体厂商适配项。';
    } else {
      preview.textContent = '⚠️ 未发送任何 thinking 参数，模型将按服务端默认行为决定是否思考。';
    }
  }

  function commitCurrentProviderEdits() {
    const p = currentProvider();
    if (!p) return;
    if (p.type === TYPES.OPENAI) {
      const tm = readThinkingMode();
      p.name = $('pName').value.trim() || p.name || 'OpenAI 接口';
      p.baseUrl = $('baseUrl').value;
      p.apiKey = $('apiKey').value;
      p.model = $('model').value;
      p.visionModel = $('visionModel').value;
      p.timeoutMs = parseInt($('pTimeoutMs').value, 10) || p.timeoutMs;
      p.temperature = parseFloat($('temperature').value);
      p.maxTokens = parseInt($('maxTokens').value, 10);
      p.thinkingEnabled = tm.thinkingEnabled;
      p.thinkingParam = tm.thinkingParam;
      p.streaming = $('streaming').value === 'true';
      p.systemPrompt = $('systemPrompt').value;
    } else if (p.type === TYPES.GOOGLE) {
      p.baseUrl = $('gBaseUrl').value;
      p.timeoutMs = parseInt($('gTimeoutMs').value, 10) || p.timeoutMs;
    } else if (p.type === TYPES.MICROSOFT) {
      p.baseUrl = $('mBaseUrl').value;
      p.timeoutMs = parseInt($('mTimeoutMs').value, 10) || p.timeoutMs;
    }
  }

  function readGlobalForm() {
    commitCurrentProviderEdits();
    return {
      ...draft,
      targetLanguage: $('targetLanguage').value,
      batchSize: parseInt($('batchSize').value, 10),
      maxConcurrency: parseInt($('maxConcurrency').value, 10),
      maxTextLength: parseInt($('maxTextLength').value, 10),
      autoFallback: $('autoFallback').value === 'true',
      autoTranslateNew: $('autoTranslateNew').value === 'true',
      autoTranslateDynamic: $('autoTranslateDynamic').value === 'true',
      defaultView: $('defaultView').value,
      translateCode: $('translateCode').value === 'true',
      translatePre: $('translatePre').value === 'true',
      cacheEnabled: $('cacheEnabled').value === 'true',
      debug: $('debug').value === 'true'
    };
  }

  function iconText(type) {
    if (type === TYPES.BUILTIN_AI) return '内';
    if (type === TYPES.GOOGLE) return 'G';
    if (type === TYPES.MICROSOFT) return 'M';
    return 'AI';
  }

  function clearDropIndicators(listEl) {
    for (const el of listEl.querySelectorAll('.provider-item')) {
      el.classList.remove('drag-over-top', 'drag-over-bottom', 'dragging');
    }
  }

  async function reorderProviders(sourceId, targetId, insertBefore) {
    if (!sourceId || !targetId || sourceId === targetId) return;
    commitCurrentProviderEdits();
    const list = draft.providers.slice();
    const fromIdx = list.findIndex((p) => p.id === sourceId);
    if (fromIdx < 0) return;
    const [moved] = list.splice(fromIdx, 1);
    let toIdx = list.findIndex((p) => p.id === targetId);
    if (toIdx < 0) return;
    if (!insertBefore) toIdx += 1;
    list.splice(toIdx, 0, moved);
    draft.providers = list;
    renderProviderList();
    await save(`已调整优先级：${list.map((p, idx) => `#${idx + 1} ${p.name}`).join(' → ')}`);
  }

  function renderProviderList() {
    const listEl = $('providerList');
    listEl.replaceChildren();
    draft.providers.forEach((p, idx) => {
      const card = document.createElement('div');
      card.className = 'provider-item' + (p.id === selectedId ? ' selected' : '');
      card.setAttribute('draggable', 'true');
      card.setAttribute('role', 'button');
      card.setAttribute('tabindex', '0');
      card.dataset.id = p.id;

      const handle = document.createElement('span');
      handle.className = 'drag-handle';
      handle.textContent = '⋮⋮';
      handle.title = '上下拖动调整优先级';

      const rank = document.createElement('span');
      rank.className = 'priority-rank';
      rank.textContent = `#${idx + 1}`;
      rank.title = `优先级 #${idx + 1}（数字越小优先级越高）`;

      const icon = document.createElement('div');
      icon.className = 'provider-icon ' + p.type;
      icon.textContent = iconText(p.type);

      const meta = document.createElement('div');
      meta.className = 'provider-meta';
      const name = document.createElement('div');
      name.className = 'provider-name';
      name.textContent = p.name;
      const sub = document.createElement('div');
      sub.className = 'provider-sub';
      sub.textContent = p.type === TYPES.OPENAI ? (p.model || 'OpenAI') : settingsLib.providerLabel(p);
      meta.append(name, sub);

      card.append(handle, rank, icon, meta);

      const health = healthMap && healthMap[p.id];
      if (p.id === draft.activeProviderId) {
        const pill = document.createElement('span');
        pill.className = 'active-pill';
        pill.textContent = '当前使用';
        card.appendChild(pill);
      } else if (health && health.status === 'failed') {
        const pill = document.createElement('span');
        pill.className = 'fail-pill';
        pill.textContent = '不可用';
        if (health.error) pill.title = health.error;
        card.appendChild(pill);
      } else if (health && health.status === 'ok') {
        const pill = document.createElement('span');
        pill.className = 'ok-pill';
        pill.textContent = '可用';
        card.appendChild(pill);
      }

      const selectCard = () => {
        commitCurrentProviderEdits();
        selectedId = p.id;
        renderProviderList();
        renderProviderEditor();
      };
      card.addEventListener('click', selectCard);
      card.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          selectCard();
        }
      });

      card.addEventListener('dragstart', (ev) => {
        draggingId = p.id;
        card.classList.add('dragging');
        if (ev.dataTransfer) {
          ev.dataTransfer.effectAllowed = 'move';
          ev.dataTransfer.setData('text/plain', p.id);
        }
      });
      card.addEventListener('dragover', (ev) => {
        if (!draggingId || draggingId === p.id) return;
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
        const rect = card.getBoundingClientRect();
        const before = ev.clientY < rect.top + rect.height / 2;
        card.classList.toggle('drag-over-top', before);
        card.classList.toggle('drag-over-bottom', !before);
      });
      card.addEventListener('dragleave', () => {
        card.classList.remove('drag-over-top', 'drag-over-bottom');
      });
      card.addEventListener('drop', (ev) => {
        ev.preventDefault();
        const sourceId = draggingId || (ev.dataTransfer && ev.dataTransfer.getData('text/plain'));
        const rect = card.getBoundingClientRect();
        const before = ev.clientY < rect.top + rect.height / 2;
        draggingId = null;
        clearDropIndicators(listEl);
        if (sourceId && sourceId !== p.id) {
          void reorderProviders(sourceId, p.id, before);
        }
      });
      card.addEventListener('dragend', () => {
        draggingId = null;
        clearDropIndicators(listEl);
      });

      listEl.appendChild(card);
    });
  }

  async function refreshBuiltinAvailability() {
    const el = $('builtinStatus');
    if (!el) return;
    const avail = NS.builtinAI && NS.builtinAI.isAvailable();
    if (!avail) {
      el.className = 'builtin-status warn';
      el.textContent = '⚠️ 当前浏览器暂不支持 BuiltinAI（Translator API 不可用，需 Chrome 138+ 或开启 chrome://flags/#translation-api）。';
      return;
    }
    try {
      const targetCode = NS.langCodes ? NS.langCodes.toBuiltinAICode(draft.targetLanguage) : 'zh-Hans';
      let stateText = 'available';
      if (typeof Translator !== 'undefined' && typeof Translator.availability === 'function') {
        stateText = await Translator.availability({ sourceLanguage: 'en', targetLanguage: targetCode });
      }
      if (stateText === 'unavailable' || stateText === 'no') {
        el.className = 'builtin-status warn';
        el.textContent = `⚠️ 浏览器支持 BuiltinAI，但暂不支持 en → ${targetCode} 语种方向。`;
      } else {
        el.className = 'builtin-status ok';
        el.textContent = `✅ 当前浏览器已支持 BuiltinAI（en → ${targetCode} 状态：${stateText}）。`;
      }
    } catch (e) {
      el.className = 'builtin-status ok';
      el.textContent = '✅ 当前浏览器支持 BuiltinAI（点击“测试连接”可验证模型就绪状态）。';
    }
  }

  function renderProviderEditor() {
    const p = currentProvider();
    if (!p) return;
    const isActive = p.id === draft.activeProviderId;
    const isOpenAI = p.type === TYPES.OPENAI;

    $('editorTitle').textContent = isOpenAI ? p.name : settingsLib.providerLabel(p);
    $('editorBadge').textContent = settingsLib.providerLabel(p);

    const setActiveBtn = $('setActiveProvider');
    setActiveBtn.disabled = isActive;
    setActiveBtn.textContent = isActive ? '✓ 当前使用中' : '设为当前服务';

    $('duplicateProvider').classList.toggle('hidden', !isOpenAI);
    $('deleteProvider').classList.toggle('hidden', !!p.builtin);

    $('panelOpenAI').classList.toggle('hidden', p.type !== TYPES.OPENAI);
    $('panelBuiltinAI').classList.toggle('hidden', p.type !== TYPES.BUILTIN_AI);
    $('panelGoogle').classList.toggle('hidden', p.type !== TYPES.GOOGLE);
    $('panelMicrosoft').classList.toggle('hidden', p.type !== TYPES.MICROSOFT);

    if (p.type === TYPES.OPENAI) {
      $('pName').value = p.name || '';
      $('baseUrl').value = p.baseUrl || '';
      $('apiKey').value = p.apiKey || '';
      $('model').value = p.model || '';
      $('visionModel').value = p.visionModel || '';
      $('pTimeoutMs').value = p.timeoutMs || 120000;
      $('temperature').value = p.temperature;
      $('maxTokens').value = p.maxTokens;
      fillThinkingMode(p.thinkingEnabled, p.thinkingParam);
      $('streaming').value = p.streaming ? 'true' : 'false';
      $('systemPrompt').value = p.systemPrompt || '';
      updateThinkingPreview();
    } else if (p.type === TYPES.BUILTIN_AI) {
      refreshBuiltinAvailability();
    } else if (p.type === TYPES.GOOGLE) {
      $('gBaseUrl').value = p.baseUrl || 'https://translate.googleapis.com/translate_a/single';
      $('gTimeoutMs').value = p.timeoutMs || 30000;
    } else if (p.type === TYPES.MICROSOFT) {
      $('mBaseUrl').value = p.baseUrl || 'https://edge.microsoft.com/translate/translatetext';
      $('mTimeoutMs').value = p.timeoutMs || 30000;
    }
  }

  function fillForm(settings, providerHealth) {
    draft = settingsLib.sanitize(settings);
    if (providerHealth) healthMap = providerHealth;
    if (!draft.providers.some((p) => p.id === selectedId)) {
      selectedId = draft.activeProviderId;
    }

    $('targetLanguage').value = draft.targetLanguage;
    $('batchSize').value = draft.batchSize;
    $('maxConcurrency').value = draft.maxConcurrency;
    $('maxTextLength').value = draft.maxTextLength;

    $('autoFallback').value = draft.autoFallback ? 'true' : 'false';
    $('autoTranslateNew').value = draft.autoTranslateNew ? 'true' : 'false';
    $('autoTranslateDynamic').value = draft.autoTranslateDynamic ? 'true' : 'false';
    $('defaultView').value = draft.defaultView;
    $('translateCode').value = draft.translateCode ? 'true' : 'false';
    $('translatePre').value = draft.translatePre ? 'true' : 'false';
    $('cacheEnabled').value = draft.cacheEnabled ? 'true' : 'false';
    $('debug').value = draft.debug ? 'true' : 'false';

    renderProviderList();
    renderProviderEditor();
  }

  async function load() {
    try {
      const resp = await send({ type: 'settings.get' });
      fillForm(resp.settings, resp.providerHealth);
    } catch (err) {
      setStatus('读取设置失败：' + err.message, 'err');
    }
    refreshCacheStats();
  }

  async function save(msg) {
    try {
      setStatus('正在保存…', 'busy');
      const resp = await send({ type: 'settings.save', settings: readGlobalForm() });
      fillForm(resp.settings, resp.providerHealth);
      setStatus(msg || '设置已保存。已打开的网页会自动应用切换的服务与行为设置。', 'ok');
    } catch (err) {
      setStatus('保存失败：' + err.message, 'err');
    }
  }

  async function testProviderConnection(provider) {
    const target = provider || currentProvider();
    try {
      setStatus(`正在保存并测试「${target.name}」…`, 'busy');
      const next = readGlobalForm();
      const resp = await send({ type: 'settings.save', settings: next });
      fillForm(resp.settings, resp.providerHealth);

      const savedTarget = draft.providers.find((p) => p.id === target.id) || target;
      let result;
      if (savedTarget.type === TYPES.BUILTIN_AI && NS.builtinAI && NS.builtinAI.isAvailable()) {
        // 在设置页窗口内直接测试 BuiltinAI，可充分利用用户点击手势触发模型下载。
        result = await NS.builtinAI.testConnection(draft.targetLanguage);
        const applied = await send({
          type: 'provider.applyProbeResults',
          replace: false,
          results: [{ id: savedTarget.id, name: savedTarget.name, ok: true, latencyMs: result.latencyMs || 0 }]
        });
        if (applied.providerHealth) healthMap = applied.providerHealth;
        renderProviderList();
        refreshBuiltinAvailability();
      } else {
        result = await send({ type: 'translation.test', providerId: savedTarget.id });
        if (result.providerHealth) healthMap = result.providerHealth;
        renderProviderList();
      }
      setStatus(`「${savedTarget.name}」连接成功（${result.latencyMs}ms）\n返回示例：${result.sample}`, 'ok');
    } catch (err) {
      healthMap = { ...healthMap, [target.id]: { status: 'failed', error: err.message } };
      renderProviderList();
      setStatus(`「${target.name}」连接失败：\n` + err.message, 'err');
    }
  }

  /**
   * 按优先级顺序（#1 -> #N）依次重新检测服务可用性，直到找到第一个可用服务并激活。
   */
  async function redetectAllByPriority() {
    if (redetectBusy) return;
    redetectBusy = true;
    const btn = $('redetectProviders');
    if (btn) btn.disabled = true;
    try {
      setStatus('正在保存配置并从最高优先级（#1）依次重新检测…', 'busy');
      const saved = await send({ type: 'settings.save', settings: readGlobalForm() });
      fillForm(saved.settings, saved.providerHealth);

      const results = [];
      let winner = null;
      for (let i = 0; i < draft.providers.length; i += 1) {
        const p = draft.providers[i];
        setStatus(`正在按优先级检测 #${i + 1}「${p.name}」…`, 'busy');
        if (p.type === TYPES.BUILTIN_AI && NS.builtinAI && NS.builtinAI.isAvailable()) {
          try {
            const r = await NS.builtinAI.testConnection(draft.targetLanguage);
            results.push({ id: p.id, name: p.name, ok: true, latencyMs: r.latencyMs || 0 });
            winner = { ...p, latencyMs: r.latencyMs || 0, sample: r.sample };
            break;
          } catch (err) {
            results.push({ id: p.id, name: p.name, ok: false, error: err.message });
          }
        } else {
          try {
            const r = await send({ type: 'translation.test', providerId: p.id, timeoutMs: 8000 });
            results.push({ id: p.id, name: p.name, ok: true, latencyMs: r.latencyMs || 0 });
            winner = { ...p, latencyMs: r.latencyMs || 0, sample: r.sample };
            break;
          } catch (err) {
            results.push({ id: p.id, name: p.name, ok: false, error: err.message });
          }
        }
      }

      const applied = await send({
        type: 'provider.applyProbeResults',
        replace: true,
        results,
        activeProviderId: winner ? winner.id : draft.activeProviderId
      });
      fillForm(applied.settings, applied.providerHealth);

      const failedLines = results.filter((r) => !r.ok).map((r) => `• ${r.name}: ${r.error}`);
      if (winner) {
        const rank = draft.providers.findIndex((p) => p.id === winner.id) + 1;
        const prefix = failedLines.length ? `已跳过不可用接口：\n${failedLines.join('\n')}\n\n` : '';
        setStatus(`${prefix}✅ 已切换到最高可用服务：#${rank}「${winner.name}」（${winner.latencyMs}ms）`, 'ok');
      } else {
        setStatus(`❌ 所有翻译服务均不可用：\n${failedLines.join('\n')}`, 'err');
      }
    } catch (err) {
      setStatus('重新检测失败：' + err.message, 'err');
    } finally {
      redetectBusy = false;
      if (btn) btn.disabled = false;
    }
  }

  function addOpenAIProvider() {
    commitCurrentProviderEdits();
    const num = draft.providers.filter((p) => p.type === TYPES.OPENAI).length + 1;
    const id = `openai-${Date.now().toString(36)}`;
    const newProfile = settingsLib.createDefaultOpenAIProvider({
      id,
      name: `OpenAI 接口 ${num}`
    });
    draft.providers.push(newProfile);
    selectedId = id;
    renderProviderList();
    renderProviderEditor();
  }

  function duplicateCurrentProvider() {
    commitCurrentProviderEdits();
    const p = currentProvider();
    if (!p || p.type !== TYPES.OPENAI) return;
    const id = `openai-${Date.now().toString(36)}`;
    const copy = settingsLib.createDefaultOpenAIProvider({
      ...p,
      id,
      name: `${p.name} (副本)`
    });
    draft.providers.push(copy);
    selectedId = id;
    renderProviderList();
    renderProviderEditor();
  }

  function deleteCurrentProvider() {
    const p = currentProvider();
    if (!p || p.builtin) return;
    if (!confirm(`确定删除接口配置「${p.name}」吗？`)) return;
    draft.providers = draft.providers.filter((item) => item.id !== p.id);
    if (draft.activeProviderId === p.id) {
      draft.activeProviderId = draft.providers[0].id;
    }
    selectedId = draft.activeProviderId;
    renderProviderList();
    renderProviderEditor();
  }

  async function setCurrentAsActive() {
    const p = currentProvider();
    if (!p) return;
    draft.activeProviderId = p.id;
    await save(`已切换当前翻译服务为「${settingsLib.providerLabel(p)} · ${p.name}」。`);
  }

  async function refreshCacheStats() {
    try {
      const stats = await send({ type: 'cache.getStats' });
      $('cacheStats').textContent = `${stats.records} 条翻译记录 / ${stats.pages} 个页面`;
    } catch (err) {
      $('cacheStats').textContent = '读取失败：' + err.message;
    }
  }

  async function currentDomain() {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const url = tabs && tabs[0] ? tabs[0].url : '';
      return NS.hash.domainOf(url || '');
    } catch (e) {
      return '';
    }
  }

  async function clearDomain() {
    const domain = await currentDomain();
    if (!domain || domain.startsWith('chrome')) {
      setStatus('当前标签页不是普通网页，无法清除网站缓存。', 'err');
      return;
    }
    if (!confirm(`确定清除 ${domain} 的全部翻译缓存吗？`)) return;
    try {
      const result = await send({ type: 'cache.clearDomain', domain });
      setStatus(`已清除 ${domain} 的 ${result.deleted} 条缓存。`, 'ok');
      refreshCacheStats();
    } catch (err) {
      setStatus('清除失败：' + err.message, 'err');
    }
  }

  async function clearAll() {
    if (!confirm('确定清除全部网站的全部翻译缓存吗？此操作不可恢复。')) return;
    try {
      await send({ type: 'cache.clearAll' });
      setStatus('已清除全部缓存。', 'ok');
      refreshCacheStats();
    } catch (err) {
      setStatus('清除失败：' + err.message, 'err');
    }
  }

  async function resetDefaults() {
    if (!confirm('恢复默认设置？')) return;
    fillForm(defaults);
    await save('已恢复默认设置。');
  }

  $('save').addEventListener('click', () => save());
  $('test').addEventListener('click', () => testProviderConnection(currentProvider()));
  $('testProvider').addEventListener('click', () => testProviderConnection(currentProvider()));
  $('redetectProviders').addEventListener('click', redetectAllByPriority);
  $('addProvider').addEventListener('click', addOpenAIProvider);
  $('duplicateProvider').addEventListener('click', duplicateCurrentProvider);
  $('deleteProvider').addEventListener('click', deleteCurrentProvider);
  $('setActiveProvider').addEventListener('click', setCurrentAsActive);
  $('clearDomain').addEventListener('click', clearDomain);
  $('clearAll').addEventListener('click', clearAll);
  $('reset').addEventListener('click', resetDefaults);

  for (const id of ['thinkingMode', 'model']) {
    const el = $(id);
    if (el) {
      el.addEventListener('change', updateThinkingPreview);
      el.addEventListener('input', updateThinkingPreview);
    }
  }
  $('pName').addEventListener('input', () => {
    const p = currentProvider();
    if (p && p.type === TYPES.OPENAI) {
      p.name = $('pName').value.trim() || 'OpenAI 接口';
      $('editorTitle').textContent = p.name;
      renderProviderList();
    }
  });
  $('model').addEventListener('input', () => {
    const p = currentProvider();
    if (p && p.type === TYPES.OPENAI) {
      p.model = $('model').value;
      renderProviderList();
    }
  });

  load();
})();
