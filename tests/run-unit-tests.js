'use strict';
/* Node 单元/集成测试：不依赖浏览器 DOM，验证共享模块、解析器、队列、流式 API 客户端。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');

function loadModule(context, rel) {
  const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  vm.runInContext(code, context, { filename: rel });
}

function createContext() {
  const ctx = {
    console,
    URL,
    TextEncoder,
    TextDecoder,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: globalThis.fetch,
    btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
    atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
    Blob,
    performance,
    crypto: globalThis.crypto,
    MessageChannel
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  return ctx;
}

function loadShared(extraCtx) {
  const ctx = createContext();
  if (extraCtx) Object.assign(ctx, extraCtx);
  loadModule(ctx, 'src/utils/hash.js');
  loadModule(ctx, 'src/utils/logger.js');
  loadModule(ctx, 'src/utils/dom-utils.js');
  loadModule(ctx, 'src/storage/defaults.js');
  loadModule(ctx, 'src/translation/lang-codes.js');
  loadModule(ctx, 'src/translation/builtin-ai.js');
  loadModule(ctx, 'src/translation/prompts.js');
  loadModule(ctx, 'src/translation/output-parser.js');
  loadModule(ctx, 'src/translation/priority-queue.js');
  loadModule(ctx, 'src/translation/task-queue.js');
  loadModule(ctx, 'src/translation/api-client.js');
  loadModule(ctx, 'src/content/site-rules.js');
  loadModule(ctx, 'src/content/visibility-watcher.js');
  return ctx;
}

async function testShared() {
  const ctx = loadShared();
  const A = ctx.AITranslatorExt;

  // hash 确定性 + URL 规范化
  assert.strictEqual(A.hash.hashText('hello'), A.hash.hashText('hello'));
  assert.notStrictEqual(A.hash.hashText('hello'), A.hash.hashText('Hello'));
  const normalized = A.hash.normalizeUrl('https://example.com/path/?b=2&a=1&utm_source=x#section');
  assert.strictEqual(normalized, 'https://example.com/path/?a=1&b=2');
  assert.strictEqual(A.hash.domainOf('https://www.youtube.com/watch?v=x'), 'www.youtube.com');

  // 默认设置：内容脚本公开副本绝不能有 apiKey
  const s = A.settings.sanitize({ apiKey: 'secret', maxConcurrency: 99, maxTextLength: 10, temperature: 9 });
  assert.strictEqual(s.apiKey, 'secret');
  assert.strictEqual(s.maxConcurrency, 8);
  assert.strictEqual(s.maxTextLength, 200);
  assert.strictEqual(s.temperature, 2);
  const pub = A.settings.toPublicSettings(s);
  assert.ok(!('apiKey' in pub));
  assert.ok(!('baseUrl' in pub));

  // 目标语言过滤：目标中文时，纯中文/中文+符号节点跳过翻译，节省算力
  const nt = (text, tl) => A.dom.needsTranslation(text, tl || '简体中文');
  assert.strictEqual(nt('立即购买'), false);          // 纯中文
  assert.strictEqual(nt('价格：￥1,299（含税）'), false); // 中文+符号数字
  assert.strictEqual(nt('这是一个 API 调用'), false);   // 短缩写不算外文词
  assert.strictEqual(nt('说明：Click the button to continue'), true); // 含真实英文句子
  assert.strictEqual(nt('使用 OpenAI 接口'), true);     // 含 >=4 字母外文词
  assert.strictEqual(nt('https://example.com/page'), true); // 纯链接交给原判定
  assert.strictEqual(nt('Hello world', 'English'), true);   // 非中文目标不过滤
  // 关键回归：假名/谚文与汉字同属宽泛 CJK 区间，绝不能被当成"已是中文"过滤掉
  assert.strictEqual(nt('これはテストです', '简体中文'), true);       // 平假名
  assert.strictEqual(nt('作品の紹介ページです。', '简体中文'), true);  // 假名混汉字
  assert.strictEqual(nt('カタカナ', '简体中文'), true);                // 片假名
  assert.strictEqual(nt('안녕하세요', '简体中文'), true);              // 谚文
  // 目标不是中文时不过滤（日文目标下中文原文也照常翻译）
  assert.strictEqual(nt('立即购买', '日本語'), true);
  assert.strictEqual(nt('作品名', '简体中文'), false);   // 无假名的纯汉字串仍跳过（取舍：省算力）

  // Prompt 强制 JSONL 约束
  const sys = A.prompts.buildBatchSystemPrompt(s, '简体中文');
  assert.ok(sys.includes('JSON Lines'));
  assert.ok(sys.includes('"id"'));
  const user = A.prompts.buildBatchUserPrompt([{ id: 'n1', text: 'Hello\n"world"' }], '简体中文');
  assert.ok(user.includes('\\n'));
  assert.ok(user.includes('\\"'));

  // 输出解析：JSONL、数组、代码块、混杂对象、id 过滤
  const ids = new Set(['a', 'b', 'c']);
  let r = A.outputParser.parseFullOutput('{"id":"a","text":"你好"}\n{"id":"b","text":"世界"}', ids);
  assert.strictEqual(r.entries.get('a'), '你好');
  assert.strictEqual(r.missing.length, 1);

  r = A.outputParser.parseFullOutput('```json\n[{"id":"a","text":"x"},{"id":"b","text":"y"}]\n```', ids);
  assert.strictEqual(r.entries.size, 2);

  r = A.outputParser.parseFullOutput('前缀 {"id":"a","text":"ok"} 后缀\n{"id":"b","text":"ok2"}', ids);
  assert.strictEqual(r.entries.size, 2);

  r = A.outputParser.parseFullOutput('{"id":"evil","text":"ignored"}', ids);
  assert.strictEqual(r.entries.size, 0);

  // 流式 JSONL：UTF-8/截断行 + 不完整行的 partial 增量
  const parser = new A.outputParser.StreamingJsonlParser(['x']);
  assert.strictEqual(JSON.stringify(parser.push('{"id":"x",')), '[]'); // 还没有 text 键
  assert.strictEqual(
    JSON.stringify(parser.push('"text":"你')),
    JSON.stringify([{ id: 'x', text: '你', partial: true }])
  );
  const grown = parser.push('好');
  assert.strictEqual(grown.length, 1);
  assert.strictEqual(grown[0].partial, true);
  assert.strictEqual(grown[0].text, '你好');
  const completed = parser.push('"}\n');
  assert.strictEqual(JSON.stringify(completed), JSON.stringify([{ id: 'x', text: '你好' }]));
  assert.strictEqual(parser.finalize().length, 0); // 已完整，无需兜底
  // 不完整 JSON（无闭合引号）不能在 finalize 时乱输出
  const parserBad = new A.outputParser.StreamingJsonlParser(['z']);
  parserBad.push('{"id":"z","text":"半截');
  assert.strictEqual(parserBad.finalize().length, 0);
  // 尾逗号容错：数组元素逐行解析
  r = A.outputParser.parseFullOutput('[\n{"id":"a","text":"x",},\n{"id":"b","text":"y",}\n]', ids);
  assert.strictEqual(r.entries.size, 2);
  const parser2 = new A.outputParser.StreamingJsonlParser(['y']);
  assert.strictEqual(JSON.stringify(parser2.push('{"id":"y","text":"你好"}\n')), JSON.stringify([{ id: 'y', text: '你好' }]));

  // 优先队列
  const pq = new A.priority.PriorityQueue();
  pq.enqueue(10, 1, 'low');
  pq.enqueue(1, 2, 'high');
  pq.enqueue(1, 1, 'high-first');
  assert.strictEqual(pq.dequeue(), 'high-first');
  assert.strictEqual(pq.dequeue(), 'high');
  assert.strictEqual(pq.dequeue(), 'low');

  // 队列重试：首次失败，第二次成功；并发受限。
  let calls = 0;
  const attemptsByTask = new Map();
  let active = 0;
  let maxActive = 0;
  const queue = new A.translation.TranslationTaskQueue({
    concurrency: 2,
    maxRetries: 2,
    backoffBase: 5,
    executeTask: async (task) => {
      calls += 1;
      attemptsByTask.set(task.id, (attemptsByTask.get(task.id) || 0) + 1);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 12));
      if (task.id === 'fail-once' && attemptsByTask.get(task.id) === 1) {
        active -= 1;
        throw new Error('network');
      }
      active -= 1;
      return { missing: [] };
    }
  });
  const done = [];
  queue.onTaskDone = (task) => done.push(task.id);
  queue.start();
  queue.enqueue({ id: 'fail-once', items: [] });
  queue.enqueue({ id: 'ok1', items: [] });
  queue.enqueue({ id: 'ok2', items: [] });
  queue.enqueue({ id: 'ok3', items: [] });
  await new Promise((r) => setTimeout(r, 120));
  await queue.stop();
  assert.ok(done.includes('fail-once'));
  assert.strictEqual(calls, 5); // fail-once twice + 3
  assert.ok(maxActive <= 2);

  // API 客户端：关闭 thinking 时必须向"默认思考"的模型显式发送关闭信号
  const body1 = A.apiClient.buildRequestBody(A.settings.sanitize({ model: 'qwen3.5:9b', thinkingEnabled: false, apiKey: '' }), [], { stream: false });
  assert.strictEqual(body1.body.enable_thinking, false); // qwen 系列：显式关
  assert.ok(!('thinking' in body1.body));
  assert.ok(!('reasoning_effort' in body1.body));
  assert.strictEqual(body1.body.max_tokens, 4096);
  const bodyGlmOff = A.apiClient.buildRequestBody(A.settings.sanitize({ model: 'glm-4.6', thinkingEnabled: false }), [], {});
  assert.strictEqual(JSON.stringify(bodyGlmOff.body.thinking), '{"type":"disabled"}'); // glm 系列：显式关
  const bodyUnknown = A.apiClient.buildRequestBody(A.settings.sanitize({ model: 'some-model', thinkingEnabled: false }), [], {});
  assert.ok(!('enable_thinking' in bodyUnknown.body)); // 未知模型保持不发，避免 400
  const body2 = A.apiClient.buildRequestBody(A.settings.sanitize({ model: 'qwen3.5:9b', thinkingEnabled: true, thinkingParam: 'enable_thinking' }), [], { stream: true });
  assert.strictEqual(body2.body.enable_thinking, true);
  // chat_template_kwargs 格式（vLLM / llama.cpp server）：开/关都要显式声明
  const bodyCtkOff = A.apiClient.buildRequestBody(A.settings.sanitize({ model: 'gemma-4-12b-uncensored', thinkingEnabled: false, thinkingParam: 'chat_template_kwargs' }), [], { stream: true });
  assert.strictEqual(JSON.stringify(bodyCtkOff.body.chat_template_kwargs), '{"enable_thinking":false}');
  // Gemini OpenAI 兼容接口：自动识别 reasoning_effort，关闭思考发 none，保留 max_tokens 与 temperature
  const bodyGeminiOff = A.apiClient.buildRequestBody(A.settings.sanitize({ model: 'gemini-3.5-flash', thinkingEnabled: false }), [], { stream: false });
  assert.strictEqual(bodyGeminiOff.body.reasoning_effort, 'none');
  assert.strictEqual(bodyGeminiOff.body.max_tokens, 4096);
  assert.strictEqual(bodyGeminiOff.body.temperature, 0.3);
  const bodyGeminiOn = A.apiClient.buildRequestBody(A.settings.sanitize({ model: 'gemini-3.5-flash', thinkingEnabled: true }), [], { stream: false });
  assert.strictEqual(bodyGeminiOn.body.reasoning_effort, 'medium');
  console.log('  shared modules ok');
}

async function testApiStreaming() {
  const ctx = loadShared();
  const A = ctx.AITranslatorExt;
  let receivedBody = null;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    receivedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.strictEqual(receivedBody.stream, true);

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const line1 = Buffer.from('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n');
    const line2 = Buffer.from('data: {"choices":[{"delta":{"content":"世界"}}]}\n\ndata: [DONE]\n\n');
    // 故意把“好”的 UTF-8 字节拆到两个网络 chunk。
    res.write(line1.subarray(0, line1.length - 4));
    await new Promise((r) => setTimeout(r, 10));
    res.write(line1.subarray(line1.length - 4));
    res.write(line2);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const settings = A.settings.sanitize({
    baseUrl: `http://127.0.0.1:${port}/v1`,
    model: 'test',
    apiKey: '',
    streaming: true,
    timeoutMs: 5000
  });
  const deltas = [];
  const result = await A.apiClient.requestChatCompletion(settings, null, {
    messages: [{ role: 'user', content: 'hi' }],
    onDelta: (d) => deltas.push(d)
  });
  assert.strictEqual(result.fullText, '你好世界');
  assert.strictEqual(JSON.stringify(deltas), JSON.stringify(['你好', '世界']));
  assert.strictEqual(receivedBody.model, 'test');
  assert.ok(!('Authorization' in receivedBody));
  server.close();
  console.log('  streaming SSE + split UTF-8 ok');
}

async function testApiErrors() {
  const ctx = loadShared();
  const A = ctx.AITranslatorExt;
  const server = http.createServer((req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const settings = A.settings.sanitize({ baseUrl: `http://127.0.0.1:${port}/v1`, streaming: false, timeoutMs: 5000 });
  let threw = null;
  try {
    await A.apiClient.requestChatCompletion(settings, null, { messages: [{ role: 'user', content: 'x' }] });
  } catch (err) {
    threw = err;
  }
  assert.ok(threw);
  assert.ok(threw.message.includes('401'));
  assert.ok(threw.message.includes('Invalid API key'));
  assert.strictEqual(threw.code, 'AUTH_ERROR');
  server.close();

  const timeout = http.createServer(() => { /* never respond */ });
  await new Promise((r) => timeout.listen(0, '127.0.0.1', r));
  const tport = timeout.address().port;
  const externalAbort = new AbortController();
  setTimeout(() => externalAbort.abort(), 80);
  let timeoutErr = null;
  try {
    await A.apiClient.requestChatCompletion(
      A.settings.sanitize({ baseUrl: `http://127.0.0.1:${tport}/v1`, streaming: true, timeoutMs: 5000 }),
      null,
      { messages: [{ role: 'user', content: 'x' }], signal: externalAbort.signal }
    );
  } catch (err) {
    timeoutErr = err;
  }
  assert.ok(timeoutErr);
  assert.ok(timeoutErr.message.includes('超时') || timeoutErr.code === 'TIMEOUT');
  timeout.close();
  console.log('  API errors (auth/timeout) ok');
}

async function testContextMenus() {
  const created = [];
  const ctx = createContext();
  ctx.chrome = {
    runtime: { lastError: null },
    contextMenus: {
      removeAll: (cb) => cb(),
      create: (spec, cb) => { created.push(spec); if (cb) cb(); },
      update: (id, spec, cb) => { if (cb) cb(); }
    }
  };
  loadModule(ctx, 'src/utils/logger.js');
  loadModule(ctx, 'src/background/context-menus.js');
  await ctx.AITranslatorExt.contextMenus.createMenus(true);
  assert.ok(created.length >= 5);
  for (const item of created) {
    assert.ok(!('parentId' in item), '菜单不应再有 parentId: ' + item.id);
  }
  assert.ok(created.some((m) => m.id === 'translate-selection' && m.contexts.includes('selection')));
  assert.ok(created.some((m) => m.id === 'translate-image' && m.contexts.includes('image')));
  assert.ok(created.some((m) => m.id === 'translate-video' && m.contexts.includes('video')));
  console.log('  context menus flattened ok');
}

async function testMultiProvidersAndLangCodes() {
  const ctx = loadShared();
  const A = ctx.AITranslatorExt;

  // 多服务配置清洗、旧版迁移及 3 个内置服务自动补全
  const migrated = A.settings.sanitize({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test-123',
    model: 'deepseek-chat'
  });
  assert.ok(Array.isArray(migrated.providers));
  assert.ok(migrated.providers.some((p) => p.id === 'builtin-ai' && p.builtin));
  assert.ok(migrated.providers.some((p) => p.id === 'google' && p.builtin));
  assert.ok(migrated.providers.some((p) => p.id === 'microsoft' && p.builtin));
  assert.strictEqual(migrated.apiKey, 'sk-test-123');
  assert.strictEqual(migrated.model, 'deepseek-chat');

  // 保存多个自定义 OpenAI 配置并切换到 Microsoft
  const multi = A.settings.sanitize({
    activeProviderId: 'microsoft',
    providers: [
      { id: 'openai-1', name: 'OpenAI-1', type: 'openai', baseUrl: 'https://a.example/v1', apiKey: 'k1', model: 'm1', visionModel: 'v1' },
      { id: 'openai-2', name: 'OpenAI-2', type: 'openai', baseUrl: 'https://b.example/v1', apiKey: 'k2', model: 'm2' }
    ]
  });
  assert.strictEqual(multi.activeProviderId, 'microsoft');
  assert.strictEqual(A.settings.getActiveProvider(multi).type, 'microsoft');
  assert.strictEqual(A.settings.getOcrProvider(multi).id, 'openai-1');

  const pub = A.settings.toPublicSettings(multi);
  assert.strictEqual(pub.activeProviderId, 'microsoft');
  assert.strictEqual(pub.activeProviderType, 'microsoft');
  assert.ok(!('apiKey' in pub));
  assert.ok(!('baseUrl' in pub));
  assert.ok(Array.isArray(pub.providersSummary) && pub.providersSummary.length >= 5);
  for (const item of pub.providersSummary) {
    assert.ok(!('apiKey' in item));
    assert.ok(!('baseUrl' in item));
  }
  const pubRestored = A.settings.sanitizePublic(pub);
  assert.strictEqual(pubRestored.activeProviderId, 'microsoft');
  assert.strictEqual(pubRestored.activeProviderType, 'microsoft');

  // 语言代码映射与同步语种快判
  assert.strictEqual(A.langCodes.toGoogleCode('简体中文'), 'zh-CN');
  assert.strictEqual(A.langCodes.toMicrosoftCode('简体中文'), 'zh-Hans');
  assert.strictEqual(A.langCodes.toBuiltinAICode('繁体中文'), 'zh-Hant');
  assert.strictEqual(A.langCodes.toMicrosoftCode('English'), 'en');
  assert.strictEqual(A.langCodes.quickDetectLang('こんにちは世界'), 'ja');
  assert.strictEqual(A.langCodes.quickDetectLang('안녕하세요'), 'ko');
  assert.strictEqual(A.langCodes.quickDetectLang('This is a sample English comment'), 'en');
  assert.strictEqual(A.langCodes.isSameLanguage('zh', 'zh-Hans'), true);
  assert.strictEqual(A.langCodes.isSameLanguage('en', 'zh-Hans'), false);

  // Google & Microsoft 批量翻译 + 降级逻辑
  let googleCalls = 0;
  const gServer = http.createServer(async (req, res) => {
    googleCalls += 1;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const q = params.get('q') || '';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (q.includes('MISMATCH')) {
      // 故意少返回一行以触发逐条兜底对齐
      res.end(JSON.stringify({ sentences: [{ trans: '单行不匹配结果' }] }));
    } else {
      const translated = q.split('\n').map((line) => '译:' + line).join('\n');
      res.end(JSON.stringify({ sentences: [{ trans: translated }] }));
    }
  });
  await new Promise((r) => gServer.listen(0, '127.0.0.1', r));
  const gPort = gServer.address().port;

  const gProvider = { id: 'google', name: 'Google', type: 'google', builtin: true, baseUrl: `http://127.0.0.1:${gPort}/translate` };
  const gOk = await A.apiClient.translateBatch(multi, [{ id: '1', text: 'Hello' }, { id: '2', text: 'World' }], { provider: gProvider });
  assert.strictEqual(gOk.entries.get('1'), '译:Hello');
  assert.strictEqual(gOk.entries.get('2'), '译:World');
  assert.strictEqual(googleCalls, 1);

  const gFallback = await A.apiClient.translateBatch(multi, [{ id: 'a', text: 'MISMATCH' }, { id: 'b', text: 'Second' }], { provider: gProvider });
  assert.strictEqual(gFallback.entries.get('b'), '译:Second');
  assert.ok(googleCalls >= 3);
  gServer.close();

  // Microsoft 批量翻译 + 401 Auth 降级
  let msPrimaryCalls = 0;
  let msAuthCalls = 0;
  const mServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    if (req.url.startsWith('/auth')) {
      msAuthCalls += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('mock-jwt-token');
      return;
    }
    if (req.url.startsWith('/fallback')) {
      assert.strictEqual(req.headers.authorization, 'Bearer mock-jwt-token');
      const body = JSON.parse(raw);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body.map((x) => ({ translations: [{ text: 'MS:' + x.Text }] }))));
      return;
    }
    msPrimaryCalls += 1;
    if (msPrimaryCalls === 1) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'token required' } }));
      return;
    }
    const body = JSON.parse(raw);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body.map((x) => ({ translations: [{ text: 'MS:' + x }] }))));
  });
  await new Promise((r) => mServer.listen(0, '127.0.0.1', r));
  const mPort = mServer.address().port;
  const mProvider = { id: 'microsoft', name: 'Microsoft', type: 'microsoft', builtin: true, baseUrl: `http://127.0.0.1:${mPort}/primary` };

  const msFallbackRes = await A.apiClient.translateBatch(multi, [{ id: 'm1', text: 'Hi' }], {
    provider: mProvider,
    authUrl: `http://127.0.0.1:${mPort}/auth`,
    authFallbackUrl: `http://127.0.0.1:${mPort}/fallback`
  });
  assert.strictEqual(msFallbackRes.entries.get('m1'), 'MS:Hi');
  assert.strictEqual(msAuthCalls, 1);

  const msPrimaryRes = await A.apiClient.translateBatch(multi, [{ id: 'm2', text: 'Hey' }], { provider: mProvider });
  assert.strictEqual(msPrimaryRes.entries.get('m2'), 'MS:Hey');
  mServer.close();

  // BuiltinAI：模拟 Translator/LanguageDetector 与通用错误自愈重置
  let createCount = 0;
  let shouldFailOnce = true;
  const bCtx = loadShared({
    LanguageDetector: {
      availability: async () => 'available',
      create: async () => ({ detect: async () => [{ detectedLanguage: 'en', confidence: 0.95 }] })
    },
    Translator: {
      availability: async () => 'available',
      create: async () => {
        createCount += 1;
        return {
          translate: async (t) => {
            if (shouldFailOnce) {
              shouldFailOnce = false;
              throw new Error('Other generic failures occurred');
            }
            return '内置译:' + t;
          }
        };
      }
    }
  });
  const B = bCtx.AITranslatorExt.builtinAI;
  assert.strictEqual(B.isAvailable(), true);
  let threwGeneric = false;
  try { await B.translateText('Hello', '简体中文'); } catch (e) { threwGeneric = true; }
  assert.strictEqual(threwGeneric, true);
  const bOk = await B.translateText('Hello', '简体中文');
  assert.strictEqual(bOk, '内置译:Hello');
  assert.strictEqual(createCount, 2); // 错误后缓存已重置并重新创建实例
  console.log('  multi-providers, Google/Microsoft & BuiltinAI ok');
}

async function testSiteRulesFiltersAndWatchers() {
  const ctx = loadShared();
  const A = ctx.AITranslatorExt;

  const ytRule = A.siteRules.getRuleForUrl('https://www.youtube.com/watch?v=abc');
  assert.strictEqual(ytRule.id, 'youtube');
  assert.strictEqual(ytRule.rootsSelector, 'ytd-page-manager');
  assert.ok(ytRule.ignoreSelector.includes('#player'));
  assert.strictEqual(A.siteRules.getRuleForUrl('https://www.youtube.com/live_chat?v=abc').id, 'youtube-live-chat');
  assert.strictEqual(A.siteRules.getRuleForUrl('https://x.com/home').id, 'twitter-x');

  // 文本识别准确率过滤
  assert.strictEqual(A.dom.isLikelyNaturalLanguage('@YouTubeUser'), false);
  assert.strictEqual(A.dom.isLikelyNaturalLanguage('#trending'), false);
  assert.strictEqual(A.dom.isLikelyNaturalLanguage('12:34'), false);
  assert.strictEqual(A.dom.isLikelyNaturalLanguage('1:02:03'), false);
  assert.strictEqual(A.dom.isLikelyNaturalLanguage('1.2K'), false);
  assert.strictEqual(A.dom.isLikelyNaturalLanguage('1080p'), false);
  assert.strictEqual(A.dom.isLikelyNaturalLanguage('v2.1.0'), false);
  assert.strictEqual(A.dom.isLikelyNaturalLanguage('This video is awesome!'), true);
  assert.strictEqual(A.dom.needsTranslation('你好世界', 'zh-CN'), false);
  assert.strictEqual(A.dom.needsTranslation('你好世界', 'English'), true);

  // VisibilityWatcher.remove({ record }) 真正删除候选记录
  const vw = new A.visibility.VisibilityWatcher({ onVisible: () => {} });
  const rec1 = { id: 'r1' };
  const el1 = { isConnected: true };
  vw.add({ record: rec1, element: el1, node: {} });
  assert.strictEqual(vw.size, 1);
  vw.remove({ record: rec1 });
  assert.strictEqual(vw.size, 0);

  // ContentController：懒观察多记录/isIntersecting=false 保护 & 同批文本去重
  let observedTargets = [];
  let unobservedTargets = [];
  let ioCallback = null;
  const cCtx = loadShared({
    IntersectionObserver: function (cb) {
      ioCallback = cb;
      return {
        observe: (el) => observedTargets.push(el),
        unobserve: (el) => unobservedTargets.push(el),
        disconnect: () => {}
      };
    },
    location: { href: 'https://example.com/page' },
    document: { title: 'Test', body: {} },
    innerHeight: 800,
    scrollY: 0
  });
  loadModule(cCtx, 'src/content/page-scanner.js');
  loadModule(cCtx, 'src/content/mutation-watcher.js');
  loadModule(cCtx, 'src/content/content-controller.js');
  const ctl = new cCtx.AITranslatorExt.contentController.ContentController();
  ctl.publicSettings = cCtx.AITranslatorExt.settings.sanitizePublic({ cacheEnabled: false });
  ctl.sessionActive = true;
  ctl._createQueue();
  ctl.queue.start();

  const sharedEl = { isConnected: true, getBoundingClientRect: () => ({ top: 3000, bottom: 3020, width: 100, height: 20 }) };
  const rA = { id: 'n1', node: { isConnected: true, parentElement: sharedEl }, originalCore: 'Read more', originalFull: 'Read more', leading: '', trailing: '', originalHash: 'h1', status: 'idle', partCount: 1 };
  const rB = { id: 'n2', node: { isConnected: true, parentElement: sharedEl }, originalCore: 'Read more', originalFull: 'Read more', leading: '', trailing: '', originalHash: 'h1', status: 'idle', partCount: 1 };
  ctl.recordsById.set('n1', rA);
  ctl.recordsById.set('n2', rB);
  ctl._observeLazy(sharedEl, rA);
  ctl._observeLazy(sharedEl, rB);
  assert.strictEqual(observedTargets.length, 1);

  // 首次回调 isIntersecting=false 不得取消观察或删除记录
  ioCallback([{ target: sharedEl, isIntersecting: false }]);
  assert.strictEqual(unobservedTargets.length, 0);
  assert.strictEqual(ctl.lazyPending.has(sharedEl), true);

  // 真正进入视口后同时唤醒两个同元素记录，并在 _flushPending 中去重为 1 个请求项
  let sentBatches = [];
  ctl._runPortTranslation = async (task, signal, onEntry) => {
    sentBatches.push(task.items);
    const entries = new Map();
    for (const it of task.items) {
      entries.set(it.id, '查看更多');
      onEntry({ id: it.id, text: '查看更多' }, true);
    }
    return { entries, fullText: '', missing: [] };
  };
  ioCallback([{ target: sharedEl, isIntersecting: true }]);
  assert.strictEqual(unobservedTargets.length, 1);
  assert.strictEqual(ctl.pendingItems.length, 2);
  ctl._flushPending();
  await new Promise((r) => setTimeout(r, 40));
  assert.strictEqual(sentBatches.length, 1);
  assert.strictEqual(sentBatches[0].length, 1); // 去重后只发 1 条
  assert.strictEqual(rA.translatedCore, '查看更多');
  assert.strictEqual(rB.translatedCore, '查看更多');

  // 格式保留：多行、缩进、空行、CRLF 及流式增量拼装均应严格还原
  const { buildFormatLayout, assembleLayout } = cCtx.AITranslatorExt.contentController;
  const formattedSrc = '  Line one\n\n\tIndented line two  \r\n    Line three';
  const plan = buildFormatLayout(formattedSrc, 6000);
  assert.strictEqual(JSON.stringify(plan.parts), JSON.stringify(['Line one', 'Indented line two', 'Line three']));
  const partialRes = assembleLayout(plan.layout, (idx) => (idx === 0 ? '第一行' : undefined), { stopAtMissing: true });
  assert.strictEqual(partialRes.text, '  第一行');
  assert.strictEqual(partialRes.complete, false);
  const fullRes = assembleLayout(plan.layout, (idx) => ['  第一行  ', '第二行', '第三行'][idx], { stopAtMissing: false });
  assert.strictEqual(fullRes.text, '  第一行\n\n\t第二行  \r\n    第三行');
  assert.strictEqual(fullRes.complete, true);

  console.log('  site rules, text filters, visibility & lazy/dedup controller ok');
}

async function testPriorityFallbackRedetectAndSyncListeners() {
  // 1. 验证 background-entry.js 同步注册所有 MV3 监听器且普通唤醒不调用 removeAll()
  let removeAllCalls = 0;
  let onClickedListeners = 0;
  let onMessageListeners = 0;
  let onConnectListeners = 0;
  let onInstalledListeners = 0;
  let onStartupListeners = 0;
  const swCtx = createContext();
  swCtx.self = swCtx;
  swCtx.chrome = {
    runtime: {
      lastError: null,
      onInstalled: { addListener: () => { onInstalledListeners += 1; } },
      onStartup: { addListener: () => { onStartupListeners += 1; } },
      onMessage: { addListener: () => { onMessageListeners += 1; } },
      onConnect: { addListener: () => { onConnectListeners += 1; } }
    },
    contextMenus: {
      removeAll: (cb) => { removeAllCalls += 1; if (cb) cb(); },
      create: (spec, cb) => { if (cb) cb(); },
      update: (id, spec, cb) => { if (cb) cb(); },
      onClicked: { addListener: () => { onClickedListeners += 1; } }
    },
    storage: { local: { get: async () => ({}), set: async () => {} } },
    tabs: { query: async () => [] }
  };
  loadModule(swCtx, 'src/utils/hash.js');
  loadModule(swCtx, 'src/utils/logger.js');
  loadModule(swCtx, 'src/storage/defaults.js');
  loadModule(swCtx, 'src/translation/lang-codes.js');
  loadModule(swCtx, 'src/translation/builtin-ai.js');
  loadModule(swCtx, 'src/translation/prompts.js');
  loadModule(swCtx, 'src/translation/api-client.js');
  loadModule(swCtx, 'src/storage/idb.js');
  loadModule(swCtx, 'src/storage/cache-store.js');
  swCtx.AITranslatorExt.cacheStore.init = () => new Promise(() => {}); // 故意永远挂起，模拟慢 IndexedDB
  loadModule(swCtx, 'src/background/context-menus.js');
  swCtx.AITranslatorExt.ocrService = {};
  loadModule(swCtx, 'src/background/message-router.js');
  loadModule(swCtx, 'src/background/background-entry.js');

  assert.strictEqual(onClickedListeners, 1);
  assert.strictEqual(onMessageListeners, 1);
  assert.strictEqual(onConnectListeners, 3);
  assert.strictEqual(onInstalledListeners, 1);
  assert.strictEqual(onStartupListeners, 1);
  assert.strictEqual(removeAllCalls, 0);

  // 2. 验证 getFallbackOrder、运行时自动顺延、cancel 不顺延、以及重新检测恢复高优先级
  let p1Down = true;
  const mockSrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    if (req.url.startsWith('/p1')) {
      if (p1Down) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'P1 down' } }));
        return;
      }
      const parsed = JSON.parse(body);
      const isTest = parsed.messages && parsed.messages[0] && parsed.messages[0].content.includes('connection test');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: isTest ? 'OK' : '{"id":"1","text":"P1译文"}' } }]
      }));
      return;
    }
    if (req.url.startsWith('/p2')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ translations: [{ text: 'P2译文' }] }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
  const port = mockSrv.address().port;

  let storedSettings = null;
  const connectListeners = [];
  const rCtx = createContext();
  rCtx.chrome = {
    runtime: {
      lastError: null,
      onConnect: { addListener: (fn) => connectListeners.push(fn) }
    },
    storage: {
      local: {
        get: async () => ({ settings: storedSettings }),
        set: async (obj) => { storedSettings = obj.settings; }
      }
    },
    tabs: { query: async () => [] }
  };
  loadModule(rCtx, 'src/utils/hash.js');
  loadModule(rCtx, 'src/utils/logger.js');
  loadModule(rCtx, 'src/storage/defaults.js');
  loadModule(rCtx, 'src/translation/lang-codes.js');
  loadModule(rCtx, 'src/translation/builtin-ai.js');
  loadModule(rCtx, 'src/translation/prompts.js');
  loadModule(rCtx, 'src/translation/api-client.js');
  rCtx.AITranslatorExt.cacheStore = {};
  rCtx.AITranslatorExt.contextMenus = { sendToTab: () => {}, setTabViewMode: () => {} };
  rCtx.AITranslatorExt.ocrService = {};
  loadModule(rCtx, 'src/background/message-router.js');

  const R = rCtx.AITranslatorExt;
  storedSettings = R.settings.sanitize({
    activeProviderId: 'p1',
    autoFallback: true,
    providers: [
      { id: 'p1', name: 'High-OpenAI', type: 'openai', baseUrl: `http://127.0.0.1:${port}/p1`, model: 'm1', streaming: false },
      { id: 'microsoft', name: 'Microsoft', type: 'microsoft', builtin: true, baseUrl: `http://127.0.0.1:${port}/p2` }
    ]
  });
  assert.strictEqual(
    JSON.stringify(R.settings.getFallbackOrder(storedSettings, 'p1').map((p) => p.id)),
    JSON.stringify(['p1', 'microsoft', 'builtin-ai', 'google'])
  );

  R.messageRouter.setupStreamPorts();
  const portMsgListeners = [];
  const posted = [];
  const fakePort = {
    name: 'translation-stream',
    onMessage: { addListener: (fn) => portMsgListeners.push(fn) },
    onDisconnect: { addListener: () => {} },
    postMessage: (m) => posted.push(m)
  };
  connectListeners[0](fakePort);
  await portMsgListeners[0]({ type: 'translateBatch', batchId: 'b1', items: [{ id: '1', text: 'Hello' }] });

  assert.ok(posted.some((m) => m.type === 'providerSwitched' && m.providerId === 'microsoft'));
  assert.ok(posted.some((m) => m.type === 'entries' && m.entries[0].text === 'P2译文'));
  assert.ok(posted.some((m) => m.type === 'done' && m.structured));
  assert.strictEqual(storedSettings.activeProviderId, 'microsoft');
  assert.strictEqual(R.messageRouter.getHealthSnapshot().p1.status, 'failed');
  assert.strictEqual(R.messageRouter.getHealthSnapshot().microsoft.status, 'ok');

  // redetectProviders：p1 仍故障时选中 microsoft；p1 恢复后重新检测应切回 p1
  const redetect1 = await R.messageRouter.redetectProviders({ timeoutMs: 3000 });
  assert.strictEqual(redetect1.ok, true);
  assert.strictEqual(redetect1.activeProviderId, 'microsoft');

  p1Down = false;
  const redetect2 = await R.messageRouter.redetectProviders({ timeoutMs: 3000 });
  assert.strictEqual(redetect2.ok, true);
  assert.strictEqual(redetect2.activeProviderId, 'p1');
  assert.strictEqual(storedSettings.activeProviderId, 'p1');

  // 用户手动取消不应触发顺延
  let fallbackCalledOnCancel = false;
  const origTestFetch = rCtx.fetch;
  rCtx.fetch = (url, init) => {
    if (String(url).includes('/p2')) fallbackCalledOnCancel = true;
    return origTestFetch(url, init);
  };
  posted.length = 0;
  const pCancel = portMsgListeners[0]({ type: 'translateBatch', batchId: 'b2', items: [{ id: '2', text: 'Bye' }] });
  portMsgListeners[0]({ type: 'cancel' });
  await pCancel;
  assert.strictEqual(fallbackCalledOnCancel, false);
  assert.ok(posted.some((m) => m.type === 'error' && m.batchId === 'b2'));

  mockSrv.close();
  console.log('  sync listeners, priority fallback & redetect ok');
}

(async () => {
  await testShared();
  await testApiStreaming();
  await testApiErrors();
  await testContextMenus();
  await testMultiProvidersAndLangCodes();
  await testSiteRulesFiltersAndWatchers();
  await testPriorityFallbackRedetectAndSyncListeners();
  console.log('\nAll unit tests passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
