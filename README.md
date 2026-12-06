# 网页 AI 翻译助手（Chrome / Edge Manifest V3）

一个支持多翻译引擎的网页 AI 翻译扩展。支持自定义多个 **OpenAI-compatible**（含 Ollama / llama.cpp / vLLM / DeepSeek / OpenAI / Gemini OpenAI 兼容接口）配置，并内置 **BuiltinAI（浏览器端侧） / Google / Microsoft** 3 个开箱即用服务。支持优先级拖拽排序与失败自动顺延、DOM 文本节点级翻译、原文换行与缩进还原、SSE 流式输出、动态 DOM（YouTube / Reddit / X / GitHub / SPA / 无限滚动）、IndexedDB 翻译缓存、原文/译文切换与图片 OCR 翻译。

---

## 1. 功能一览

- **多翻译服务与优先级顺延**：支持添加/复制多个 OpenAI-compatible 接口，内置 **BuiltinAI / Google / Microsoft** 3 个服务；左侧卡片上下拖拽调整优先级（`#1` 最高），高优先级不可用时自动顺延，并支持一键「重新检测」恢复高优先级服务
- 右键菜单：翻译当前网页 / 翻译选中文本 / 查看原文·恢复译文 / 翻译图片文字 / 翻译视频画面文字
- 文本节点级翻译：不读取 `innerText` 后整体重写，不执行 `innerHTML` 全量替换，只修改 `Text.nodeValue`
- **原文格式还原**：整页翻译与选区翻译均按原始换行符（`\n` / `\r\n`）、空行及每行首尾缩进拆段翻译并由扩展拼回；选区右键优先读取页面实时 `window.getSelection()`，避免 Chrome/Edge 右键菜单压缩换行
- 站点内置规则（`site-rules.js`）：针对 YouTube / YouTube Live Chat / X / GitHub / Wikipedia 限定扫描根并排除播放器、导航栏、操作按钮、用户名、时间戳等非正文区域
- 保护 `script/style/noscript/textarea/input/code/pre/SVG/隐藏元素/URL/邮箱/纯数字/版本号/纯目标语` 等（纯文本文档 `<pre>` 自动参与翻译）
- 保护链接、按钮、图片、视频、React/Vue 事件与站点自身动态更新机制
- 10,000+ 文本节点分片扫描（`TreeWalker` 子树剪枝 + `requestIdleCallback`）+ 视口外懒翻译（`IntersectionObserver`）+ SPA 路由跳转自动重置
- 相邻文本合并批处理 + 同批原文去重：`batch size + 字符上限 + 并发 Worker Pool + 指数退避重试`
- SSE 流式翻译：UTF-8 跨 chunk、半行缓存、`[DONE]`、逐节点实时更新与思维链（`reasoning_content`）预览
- JSON Lines 稳定映射：每个批次 `{"id":"节点ID","text":"原文"}` -> `{"id":"节点ID","text":"译文"}`
- `原文 -> 译文` 缓存：IndexedDB，保存 page URL / domain / language / model / hash / node fingerprint / timestamp；支持单页「清缓存重译」
- 同页重开直接恢复缓存；页面部分变化只翻译新增/变化节点
- `MutationObserver`（debounce + maxWait + 去重 + 自身修改防循环）
- 隐藏内容（`display:none` / 折叠评论 / 未打开 modal）默认不翻译，显示后自动进入队列
- 图片右键 OCR 翻译：background 优先直接 fetch，失败回退到内容脚本 canvas；结果在独立 OCR 窗口显示，**流式实时预览模型输出（正文 + 思维链）**，支持「显示原文」开关（可关闭原文对照以缩短等待时间）
- **自由翻译面板（Popup）**：粘贴任意文本或剪贴板图片即可流式翻译，无需进入网页；图片走多模态 OCR，一样支持实时预览与「显示原文」开关（记忆联动）
- API Key 只存在 background Service Worker，内容脚本和网页永远拿不到

---

## 2. 项目结构

```text
manifest.json                 MV3 清单（直接加载项目根目录即可）
dist/background.js            预打包 Service Worker（由 tools/build.js 生成，勿手改）
src/
  background/                 background 模块
    background-entry.js       SW 启动逻辑
    context-menus.js          右键菜单
    message-router.js         消息路由 + 流式 Port + settings 内存兜底
    ocr-service.js            图片 fetch / capture / OCR 任务窗口
  content/                    内容脚本
    content-script.js         消息入口
    content-controller.js     扫描/队列/缓存/格式还原/DOM 渲染/选区浮层总控
    site-rules.js             站点内置规则（YouTube / X / GitHub / Wikipedia）
    page-scanner.js           分片 TreeWalker（元素级子树剪枝）
    mutation-watcher.js       MutationObserver debounce/去重
    visibility-watcher.js     隐藏节点轮询
    image-capture.js          img/video canvas 捕获
  popup/                      Popup UI（服务切换/重新检测/队列明细/自由翻译面板）
  options/                    设置页（多服务拖拽排序/优先级/Thinking 预览）
  ocr/                        图片 OCR 结果窗口（流式预览 / 原文开关）
  storage/
    defaults.js               多服务默认设置与清洗
    idb.js                    IndexedDB Promise 封装 + 迁移
    cache-store.js            页面缓存读写/清除
  translation/
    lang-codes.js             多引擎语种代码映射与快速语种检测
    builtin-ai.js             浏览器内置 Translator / LanguageDetector 封装
    prompts.js                JSONL 翻译 Prompt
    output-parser.js          JSONL/JSON 流式解析
    priority-queue.js         小顶堆
    task-queue.js             并发队列 + 指数退避
    api-client.js             统一翻译客户端（OpenAI / Google / Microsoft / BuiltinAI）
  utils/                      hash / logger / DOM 过滤与指纹
tools/
  build.js                    生成 dist/background.js
  validate-extension.js       加载前静态校验
tests/                        单元/集成/大页面/真实站点冒烟测试
```

### 为什么有 `dist/background.js`

MV3 经典 Service Worker 使用 `importScripts` 时，不同 Chromium/测试环境存在差异。为保证“下载即可加载”，`tools/build.js` 将 background 各模块按依赖顺序拼接成单文件。**源码仍然模块化**；修改 `src/background/*` 或共享模块后执行：

```bash
node tools/build.js
node tools/validate-extension.js
```

---

## 3. 安装（Chrome / Edge / Chromium）

1. 打开 `chrome://extensions/`
2. 右上角开启「开发者模式」
3. 点击「加载已解压的扩展程序」
4. 选择本项目的 **根目录**（包含 `manifest.json` 的目录）
5. 固定扩展图标，打开任意网页，右键即可看到「AI 网页翻译」

Edge 使用 `edge://extensions/`，步骤相同。

> 如果修改了 background 模块，请先运行 `node tools/build.js`，再到扩展页点击刷新按钮。

---

## 4. 设置页

点 Popup 右上角 ⚙，或 `chrome://extensions` -> 扩展详情 -> 扩展选项。

### 4.1 API 配置示例

#### Ollama（本地）

| 字段 | 值 |
|---|---|
| Base URL | `http://127.0.0.1:11434/v1` |
| API Key | 留空 |
| Model | `qwen3.5:9b`（或 `llama3.1:8b`、`qwen2.5:14b`） |
| Streaming | 开启 |
| Thinking 参数格式 | Qwen 开启 thinking 时选 `enable_thinking` |

Ollama 启动示例：

```bash
ollama pull qwen3.5:9b
OLLAMA_HOST=127.0.0.1:11434 ollama serve
```

#### LM Studio

- Base URL：`http://127.0.0.1:1234/v1`
- API Key：可留空
- Model：按 LM Studio 已加载模型填写，例如 `qwen2.5-7b-instruct`

#### vLLM / llama.cpp / One API / DeepSeek / OpenAI / Gemini

- 只需要服务端提供 `/v1/chat/completions`（或以 `/chat/completions` 结尾的完整路径）。
- 远程服务示例：
  - OpenAI：`https://api.openai.com/v1`
  - Gemini OpenAI 兼容端点：`https://generativelanguage.googleapis.com/v1beta/openai`（模型名如 `gemini-2.5-flash` / `gemini-3.5-flash`，自动识别并发送 `reasoning_effort`）
- 内置 **BuiltinAI / Google / Microsoft** 服务无需配置 API Key，可在左侧卡片列表拖拽调整与自定义 OpenAI 接口的相对优先级。

### 4.2 关键设置

| 设置 | 默认值 | 说明 |
|---|---|---|
| Temperature | 0.3 | 翻译建议低温 |
| Max Tokens | 4096 | 单响应 token 上限 |
| Thinking / Reasoning | 关 | 开启后按“参数格式”动态生成参数 |
| Thinking 参数格式 | auto | 见下方说明 |
| Streaming | 开 | SSE 流式，逐条替换 |
| 目标语言 | 简体中文 | 任意自然语言描述 |
| Batch Size | 40 | 一个请求最多包含的片段数 |
| 最大并发数 | 2 | 2~4 推荐，避免打爆本地模型 |
| 单次请求最大文本长度 | 6000 | 按字符计，批次总字符不得超过 |
| 请求超时 | 120s | 本地大模型可调大 |
| 高优先级不可用时自动顺延 | 开 | 当前接口失败时按 `#1 -> #N` 自动切换至下一可用服务 |
| 自动翻译新增内容 | 关 | 开启后页面加载即自动翻译可见新内容 |
| 自动翻译动态 DOM | 开 | 用户开始翻译后，新插入/展开的节点自动进队列 |
| 默认显示 | 译文 | 有缓存时打开页面直接显示译文 |
| 代码块 / pre | 不翻译 | 可开启 |
| 缓存 | 开 | IndexedDB |

### 4.3 Thinking / Reasoning 规则

设置页提供「关闭思考」与「允许思考」两大类选项，并实时预览实际发送的请求体参数：

- **选择 `none`（不发任何参数）**：交给服务端默认行为。
- **`auto`（自动识别厂商，推荐）**：
  - `o1 / o3 / o4 / gpt-5 / gemini` -> `reasoning_effort`（Gemini 关闭时发 `"none"`，GPT-5 关闭时发 `"minimal"`，o 系关闭时发 `"low"`；开启时发 `"medium"`）
  - `qwen / qwq` -> `enable_thinking`（关闭显式发 `false`，开启发 `true`）
  - `glm / kimi / thinking / reasoner / deepseek-r1` -> `thinking`（`{"type":"disabled"|"enabled"}`）
  - 未知模型 -> **不发送任何参数**（稳定性优先）
- **显式选择**：`enable_thinking`（Qwen / vLLM / SGLang）、`thinking`（GLM / Kimi）、`chat_template_kwargs`（llama.cpp server）、`reasoning_effort`（OpenAI o 系 / GPT-5 / Gemini）。
- 仅对 OpenAI o 系 / GPT-5 推理模型自动使用 `max_completion_tokens` 并省略 `temperature`；Gemini 等兼容端点保留 `max_tokens` 与 `temperature`。
- 连通性测试（`testConnection`）预留 `256` tokens，避免默认思考的模型耗尽测试预算导致空响应。
- 模型如果仍不支持所选参数，API 错误会原样显示在 Popup / 设置页 / 选区浮层，不会静默失败。

### 4.4 System Prompt

留空使用内置严格翻译 Prompt：只翻译、不解释、保持段落/语气、保留专有名词、不翻译 URL/代码/标签、中文自然表达。

自定义 Prompt 会保留你的内容，并强制追加 JSONL 输出格式约束，因此节点 ID -> 译文映射不会失效。

---

## 5. 使用方法

### 5.1 右键菜单

- 页面空白处右键 -> **AI 网页翻译 -> 翻译当前网页**
- 选中文字右键 -> **AI 网页翻译 -> 翻译选中文本**（浮层显示流式译文）
- 页面右键 -> **AI 网页翻译 -> 查看原文 / 恢复译文**
- 图片右键 -> **AI 网页翻译 -> 翻译图片中的文字**
- 视频右键 -> **AI 网页翻译 -> 翻译视频画面文字**

### 5.2 Popup

- **服务切换与重新检测**：顶部下拉框直接切换当前翻译服务，点击「重新检测」按 `#1 -> #N` 优先级探测并切回最高可用服务
- 显示：已检测 / 已翻译 / 待翻译 / 失败 / 隐藏、状态（Idle/Scanning/Translating/Completed/Error）、缓存命中
- **队列明细**：点击队列状态行可展开查看进行中 / 等待中批次的条数、字符数与原文预览
- 按钮：翻译当前网页、显示原文、显示译文、停止翻译、清缓存重译、设置
- **「✍️ 自由翻译」面板**（页面操作区下方）：

  - 在输入框粘贴/输入任意文本，点「翻译」——流式输出译文；
  - 直接 `Ctrl+V` 粘贴剪贴板里的图片（PNG/JPG），显示缩略图后可点 ✕ 移除——走多模态 OCR 流式翻译；
  - 输出过程实时显示「🧠 思考中」（思维链）与「⏳ 输出中…」（正文增量），模型是否在工作一眼可见；
  - 「显示原文」开关：关闭后只输出译文，等待时间更短；该选择与 OCR 窗口共用同一记忆（`chrome.storage.local` 键 `ocrShowOriginal`），一处设置两处生效；
  - Popup 关闭自动中断后台翻译请求，不留僵尸任务。

### 5.3 图片 OCR

1. 右键图片（`img`），选择「翻译图片中的文字」
2. 扩展 background 先尝试直接 `fetch` 图片；若跨域/CORS 失败，会请内容脚本用 canvas 捕获（仍有防盗链兜底：整页截图 + 区域裁剪）
3. OCR 窗口显示图片，**自动开始识别翻译**（无需手动点击；按钮保留用于手动重试）
4. 图片翻译使用 `visionModel`（留空则用 `Model`）走 OpenAI `image_url` 多模态格式
5. **流式实时预览**：模型输出的正文增量逐字滚动显示，思维链（`reasoning_content`）也实时贴出——模型是否在工作、是否陷入异常循环，一眼可见，不再是"无响应的干等"
6. 完成后显示识别原文和译文，可复制

**「显示原文」开关**（OCR 窗口操作区右侧）：

- 关闭后**模型只输出译文**（prompt 不再要求输出【原文】段落），生成 token 约少一半，**等待时间显著缩短**；
- 结果区只显示译文，隐藏原文区与「复制原文」按钮；
- 选择会记忆在 `chrome.storage.local`（键 `ocrShowOriginal`），下次打开 OCR 窗口自动沿用；
- 重新打开开关并已有结果时，原文区会恢复显示。

第一版不把译文回绘到图片。跨域且 canvas 被污染（CORS taint）的图片无法读取时，会显示明确原因，不会导致页面崩溃。

---

## 6. 缓存与原文/译文切换

- 每个翻译记录保存：`original`、`translated`、`originalHash`、`nodeFingerprint`、`pageKey`、`pageUrl`、`domain`、`lang`、`model`、时间戳。
- `pageKey` 是规范化 URL：去 hash、去 `utm_*` 跟踪参数、query 排序。
- 恢复时先精确 hash 匹配，再 fingerprint 辅助匹配；**两种命中后都校验 original 完全一致**，页面内容变化不会错套旧译文。
- 「查看原文」只切换 `currentState`，不删缓存；「恢复译文」直接从内存/缓存渲染，**不调用 API**。
- 设置页可清除「当前网站缓存」或「全部缓存」。

---

## 7. 开发与测试

### 7.1 静态校验

```bash
node tools/build.js
node tools/validate-extension.js
node --check dist/background.js
find src tests tools -name '*.js' -print0 | xargs -0 -n1 node --check
```

### 7.2 单元测试（API Client / SSE / 解析器 / 队列 / 设置）

```bash
node tests/run-unit-tests.js
```

覆盖：SSE 跨 TCP chunk 的 UTF-8 中文、`data:` 行解析、`[DONE]`、401/超时错误、JSONL/数组/代码块/混杂对象输出、`id` 过滤、队列重试与并发上限、thinking 参数动态生成、公开设置不泄露 apiKey。

### 7.3 浏览器集成测试

先启动本地 OpenAI mock 与测试页：

```bash
node tests/mock-openai-server.js 11434 &
node tests/serve-fixtures.js 7777 &
```

用 Chrome/Chromium 以 `--load-extension=$PWD` 启动并开启 `--remote-debugging-port=9222`，然后：

```bash
node tests/run-integration-test.js
node tests/run-large-page-test.js
node tests/run-live-sites-test.js youtube 20
node tests/run-live-sites-test.js asmr 24
```

集成测试覆盖：节点级翻译、流式替换、动态评论、隐藏节点显示后翻译、原文/译文切换零 API 请求、选区浮层、图片捕获、OCR 请求、重载缓存恢复、内容变化只翻译变化节点、停止翻译、10,000 节点扫描与 DOM 结构保护、真实 YouTube 页面扫描/翻译/MutationObserver。

### 7.4 本次实际测试结果（详见 `docs/TEST_REPORT.md`）

| 项目 | 结果 |
|---|---|
| 单元测试 | 全部通过 |
| 本地测试页集成 | 全部通过（含流式、缓存重载、动态 DOM、OCR） |
| 10,000 文本节点页面 | 扫描约 3.3s（分片 idle，不阻塞单次宏任务），DOM 数量不变 |
| YouTube `lMzixMzPqgI` | 通过：检测 300+ 节点（约 240 个隐藏）、可见子集翻译、原文/译文切换、DOM 结构保护、MutationObserver 动态节点 |
| ASMR `RJ01649774` | 测试环境访问到的是站点反爬提示页（仅 1 个文本节点）；扩展在该页扫描/翻译/动态节点测试正常，未破坏 DOM。真实商品内容需在普通登录浏览器中进一步人工验证 |

---

## 8. 常见错误处理

| 现象 | 原因 / 解决 |
|---|---|
| `无法连接到 API：http://...` | 服务未启动、端口错、证书/防火墙。先用 curl 验证 `/v1/chat/completions` |
| `API 请求失败（HTTP 401/403）` | API Key 错误或未填。本地服务可留空 |
| `HTTP 404` | Base URL 多写或漏写 `/v1`；确认服务端实际路径 |
| `HTTP 400` 且日志含 `thinking`/`enable_thinking` | 模型不支持 thinking 参数，设置中选择 `none` 或换格式 |
| `请求超时或已中止` | 本地大模型生成慢，调大「请求超时」；流式中断后节点会恢复原文并重试 |
| `模型输出缺少对应节点 ID` | 模型没有遵守 JSONL 输出。换用指令遵循更好的模型，或调低 Temperature、减小 Batch Size |
| `后台连接已断开` | MV3 Service Worker 重启；队列会自动重试该批次 |
| `跨域图片画布被浏览器保护` | 站点不允许 CORS 读取。用带 vision 的 API 或截图后使用 OCR 窗口 |
| OCR 弹窗有图但一直转圈/请求无返回 | 流式预览会实时显示模型输出；若看到模型**重复输出同一字符（如「っっっ…」）**，是采样参数缺 `repeat_penalty` 导致的循环——在本地模型启动参数中加 `--repeat-penalty 1.4 --min-p 0.05 --top-p 0.95`（LLM Framework 类管理页可调整），或调高 Temperature |
| OCR/页面翻译返回 `401 Invalid API Key` | 服务端开了 `--api-key` 校验而扩展设置里 API Key 为空/错误。在设置页填入正确的 Key（本地 llama.cpp 容器如 `{容器启动参数 --api-key 对应的值}`） |
| 动态新内容不自动翻译 | 确认「自动翻译动态 DOM」开启，且已先点过「翻译当前网页」进入翻译会话 |

---

## 9. 权限说明

- `storage`：保存设置与 OCR 临时任务
- `contextMenus`：右键菜单
- `scripting`：扩展安装后，对已打开的旧标签页补注入内容脚本
- `tabs`：Popup/右键定位当前标签页
- `host_permissions: http/https`：background 才能向用户自定义的任意 OpenAI-compatible 地址发起请求，以及读取右键图片。API Key 不会进入网页环境。

---

## 10. 稳定性设计摘要

- DOM 写入只有一个入口：`Text.nodeValue = leading + 译文 + trailing`
- 批次请求含多个节点时使用 JSON Lines 和节点 ID，绝不猜测自然语言分片
- 任务队列：优先队列 + 最大并发 + `AbortController` + 指数退避 + 单批失败隔离
- 自身修改 DOM 通过 `record.expectedText` 识别，MutationObserver 不会无限循环
- 所有异步异常都会转成可读错误，在 Popup / 浮层 / 设置页展示
