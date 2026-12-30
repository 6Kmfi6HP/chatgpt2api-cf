# chatgpt2api-cf

<p align="center">
  <b>基于 Cloudflare Workers 的 Serverless OpenAI 兼容聊天接口网关</b><br>
  使用 <a href="https://hono.dev">Hono</a> 框架与 Cloudflare KV 构建，深度逆向自 ChatGPT 官方 Android 匿名免登录协议。
</p>

<p align="center">
  <a href="./README.md">English</a> | <a href="./README_zh.md">简体中文</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Runtime-Cloudflare%20Workers-orange?logo=cloudflare" alt="Cloudflare Workers" />
  <img src="https://img.shields.io/badge/Framework-Hono-E36002?logo=hono" alt="Hono" />
  <img src="https://img.shields.io/badge/TypeScript-Strict-blue?logo=typescript" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Tests-668%20Passing-brightgreen" alt="Tests" />
  <img src="https://img.shields.io/badge/Bundle%20Size-~99%20KiB-success" alt="Bundle Size" />
  <img src="https://img.shields.io/badge/License-MIT-lightgrey" alt="License" />
</p>

---

`chatgpt2api-cf` 是 [chatgpt2api](https://github.com/6Kmfi6HP/chatgpt2api) 的 Cloudflare Workers 原生移植版本。它将逆向获得的 **ChatGPT 官方 Android 匿名对话协议**转换为标准的 OpenAI `/v1/chat/completions` API，完全运行在 Cloudflare 全球边缘网络上。

**无需注册账号、无需登录，不需要提供 OpenAI API Key。** 身份凭据以随机生成的 Android 设备 UUID 形式维护在 Cloudflare KV 中。当某个设备被上游限流（HTTP 429）时，网关会自动让其冷却，淘汰旧凭据并自动补足全新设备，在同一次请求中就地平滑重试。

---

## 🌟 核心特性

- **⚡️ 纯粹的 Serverless 边缘运行**：完全跑在 Cloudflare Workers 上，冷启动仅约 5~10ms，打包体积约 99 KiB（gzip 约 34 KiB），低于 120 KiB 的 CI 预算，免去一切常驻服务器/VPS 维护成本。
- **🔄 Cloudflare KV 设备池与平滑轮换**：在 KV 中维护受控容量的设备身份池，辅以 Worker 内存 L1 高速缓存；日常请求在健康设备间按 LRU / Round-Robin 均摊流量。
- **🛡 429 限流自动冷却与就地重试**：精准捕获 429 / 403 / 401 状态，自动遵循 `Retry-After` 退避；淘汰被限流的凭据，自动生成新 UUID 补齐，单次请求内最多自动重试 3 次，客户端完全无感知。
- **✂️ 快照差分与 PUA 引用清洗**：
  - 差分上游给出的累积快照（Cumulative Snapshot），转换为标准 OpenAI 增量流式 Delta。
  - 清洗 PUA 私有字符（`\ue200` ~ `\ue201`）以及未包含标记的 ASCII 引用（如 `turn0news...`）。
  - 解析搜索结果元数据，将引用标记自动替换为 Markdown 链接（`[来源标题](URL)`）。
  - 自动暂留并处理跨 SSE 帧边界的未闭合引用碎片，避免漏字或泄漏未完成标签。
  - 保留 `entity` 标注里的显示名（`entity["type","Name",…]`），不再把这个词从句子里删掉。
- **🛑 客户端流式中断响应（AbortSignal）**：全链路监听客户端断开连接。当用户在前端点击“停止生成”或关闭网页时，立即中止与 OpenAI 的上游请求，彻底杜绝 Worker CPU 与上游额度浪费。
- **🌏 精确的中日韩（CJK）Token 统计**：针对汉字/假名/谚文字符进行加权统计（中文约 1.5 token/字），与官方 `tiktoken` 表现高度贴近。
- **🔑 双鉴权请求头支持**：同时支持标准的 `Authorization: Bearer <key>` 与 `x-api-key: <key>`，方便与各类客户端集成。
- **💬 真实的多轮连续对话**：每条 OpenAI 消息映射为一个上游原生消息帧。后续轮次将完整历史作为真实对话轮次重放，匿名模型会把先前上下文视作自身记忆（带角色标记的拼接文本在历史变长后会被模型当作不可信内容而"失忆"）。
- **📋 动态真实模型目录**：`GET /v1/models` 不再读静态配置，改为实时代理上游匿名目录（`GET backend-anon/models`）：`gpt-5-5`、`gpt-5-6`、`gpt-5-3-mini`、`gpt-5-5-mini`、`gpt-5-6-mini`、`auto`。KV 缓存 1 小时，上游不可达时回退 `["auto"]`。**无名称映射**：客户端传入的 slug 原样透传，可自选 gpt-5-6 或更省配额的 mini。
- **🔎 联网搜索默认开启**：所有请求自动携带 `forceUseSearch: true`，引用自动渲染为 Markdown 链接。单次关闭：`"search": false`。
- **🖼 匿名图片理解（看图）**：OpenAI `image_url` / `input_image` 内容部分（data URL 或 http(s) URL）会被透明地重新上传到上游匿名文件管线，并以 `image_asset_pointer` 形式随消息发送 —— 无需登录。支持单条消息多图与流式输出。
- **🛠 OpenAI 工具调用（Function Calling）**：传入标准 `tools` 定义即可；网关把工具协议编译进上游 system 消息，解析模型工具调用回复，返回 assistant `tool_calls` 与 `finish_reason: "tool_calls"`（含流式 delta）。执行后以 `role: "tool"` 消息回灌即可进入下一轮。工具结果是权威答案：若模型改去自行联网搜索，且请求没有 `"search": true`，这一轮会重试。
- **📍 可配置 Placement / 出站区域**：`wrangler.jsonc` 内置 `"placement": { "region": "aws:us-west-2" }`，使 Worker 无论客户端从哪里接入均在美国机房执行（修复香港等地边缘出站被区域封锁的问题）。

---

## 🏗 系统架构与数据流

```text
客户端 (OpenAI SDK / NextChat / Cursor / curl)
        │
        ▼ POST /v1/chat/completions
Hono 路由中心 (src/index.ts)
        │
        ├─ 1. 设备池与凭据管理 (src/device.ts)
        │     • 从 Cloudflare KV 选取最久未调用的未冷却设备 (Round-Robin)
        │     • 检查 Sentinel Token (~9分钟有效)，临期自动刷新
        │
        ├─ 2. 请求消息扁平化转换 (src/translate.ts)
        │     • 将 OpenAI 多轮会话逐条映射为上游原生消息帧 (多轮历史作为真实对话轮次重放, 模型视其为自身记忆)
        │     • 构造上游 Android 匿名协议 DTO (model: "auto")
        │
        ├─ 3. 上游三阶段认证客户端 (src/client.ts)
        │     • 阶段 1: POST /backend-anon/sentinel/chat-requirements
        │     • 阶段 2: POST /backend-anon/f/conversation/prepare  (获取 conduit token)
        │     • 阶段 3: POST /backend-anon/f/conversation          (建立 SSE 连接)
        │     • 伪装官方 Android 客户端指纹标头 (OAI-Device-Id, User-Agent 等)
        │
        └─ 4. 流式差分与引用处理器 (src/stream.ts & src/citations.ts)
              • 快照差分 (累积快照 → 增量 OpenAI chunk)
              • 清洗 / 转换 PUA 字符与网络搜索引用为 Markdown 链接
              • 响应客户端 AbortSignal 中断信号
              • 输出 OpenAI chat.completion.chunk 流或完整 JSON 响应
```

---

## 🚀 快速上手

### 1. 环境准备

- [Node.js](https://nodejs.org/) v18+ 与 [pnpm](https://pnpm.io/)（或 npm / bun）
- 已登录 Cloudflare 账号的 [Wrangler](https://developers.cloudflare.com/workers/wrangler/) CLI（执行 `pnpm exec wrangler login`）

### 2. 克隆与安装

```bash
git clone https://github.com/6Kmfi6HP/chatgpt2api-cf.git
cd chatgpt2api-cf
pnpm install
```

### 3. 创建 Cloudflare KV 命名空间

执行以下命令创建远程 KV 命名空间：

```bash
pnpm exec wrangler kv namespace create CHATGPT_KV
```

控制台会返回类似如下的信息，将其中的 `id` 填入 `wrangler.jsonc` 中：

```jsonc
{
  "kv_namespaces": [
    {
      "binding": "CHATGPT_KV",
      "id": "<你的_KV_NAMESPACE_ID>"
    }
  ]
}
```

### 4. 本地开发调试

启动本地模拟开发服务器：

```bash
pnpm dev
```

本地服务默认运行在 `http://localhost:8787`。

### 5. 一键部署上线

部署至 Cloudflare Workers 全球边缘：

```bash
pnpm run deploy
```

#### 配置 Placement（出站区域）

Worker 的**出口位置**（OpenAI 看到的 IP 地区）由 `wrangler.jsonc` 中的
[`placement`](https://developers.cloudflare.com/workers/configuration/smart-placement/) 段控制：

```jsonc
"placement": {
  // "mode": "smart"                    // Cloudflare 自动学习（需要多地流量，约 15 分钟）
  "region": "aws:us-west-2"             // 固定到某个云区域（aws:/gcp:/azure: 前缀）← 本项目默认
  // "host": "db.example.com:5432"      // TCP 探测提示
  // "hostname": "api.example.com"      // HTTP HEAD 探测（对 anycast 域名无效）
}
```

上游 `android.chat.openai.com` 是 Cloudflare anycast 域名，因此 `hostname` 提示**无效**（官方文档明示 anycast/多播资源不适用）。固定美国出口请使用 `region`（如 `aws:us-west-2` → 西雅图）。验证：查看响应头 `cf-placement`（`remote-SEA` 即已在西雅图执行）。

**改动后重新 deploy 即生效**；复查 `cf-placement` 头即可确认路由结果。

部署完成后会输出你的公网 Worker 访问地址（例如 `https://chatgpt2api-cf.<your-subdomain>.workers.dev`）。

---

## ⚙️ 环境变量与配置说明

可在 `wrangler.jsonc` 的 `vars` 中或在 Cloudflare 控制台的 Worker Secrets 中配置：

| 变量名 | 默认值 | 作用说明 |
|---|---|---|
| `API_KEYS` | `""` | 允许访问的 API Key 列表（逗号分隔）。留空则为**公开模式**，无需鉴权。 |
| ~~`MODELS`~~ | — | **已移除。** 模型列表不再可手工配置，也无映射逻辑：`GET /v1/models` 实时拉取匿名上游目录（KV 缓存 1 小时，失败回退 `auto`），请求模型 slug 原样透传。 |
| `DEVICE_POOL_SIZE` | `"3"` | 维护在 Cloudflare KV 内部的设备身份池严格容量上限。 |
| `DEVICE_MAX_USES` | `"10"` | 单设备请求上限。设备完成该次数的请求后，会在下次选取前被淘汰并替换为新的 UUID（`GET /health` 返回当前生效值）。 |

---

## 📖 接口调用示例

本项目支持标准 OpenAI 格式接口：

- `GET /`：网关状态与发布模型概览。
- `GET /health` 或 `GET /healthz`：健康检查接口。
- `GET /v1/models`：OpenAI 规范的模型列表。
- `POST /v1/chat/completions`：聊天补全核心接口（支持 `stream: true` 与 `stream: false`）。

### 1. cURL 命令行调用

#### 流式对话 (`stream: true`):

```bash
curl -X POST https://<your-worker>.workers.dev/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-5-6",
    "messages": [
      {"role": "user", "content": "请用简练的三句话解释量子计算。"}
    ],
    "stream": true,
    "stream_options": {"include_usage": true}
  }'
```

关于 SSE 流的说明（用量统计严格遵循 OpenAI 规范交付）：

- 带上 `stream_options.include_usage: true` 时，token 用量**只交付一次**，位于 `choices` 为 `[]` 的
  最后一个分片，紧接 `data: [DONE]` 之前；其余所有分片（包括 `finish_reason: "stop"` 那一片）
  **都不带** `usage` 字段。
- 不带 `stream_options.include_usage` 时，任何分片都不会携带 `usage`。
- token 数为近似值（启发式估算：中日韩文字按每字约 1.5 计，其余字符按每 4 字符约 1 计），任何非空文本至少记 1。
- 等待上游较久时，网关会发送 SSE `: ping` 注释行以保活连接。
- 在 `data: [DONE]` 之前会额外发送一条 `: meta` SSE 注释帧，携带本轮可观测元数据，例如
  `: meta {"upstream_model":"gpt-6","used_web_search":false,"search_sources":0,"model_degraded":false}`。
  SSE 解析器会忽略注释帧，标准客户端不受影响。
- `stream`、`stream_options.include_usage`、`search` 必须是**真正的布尔值**。非布尔取值
  （`"false"`、`0`、`{}` 等）会返回 `400 invalid_request_error` 并指明字段名，不再按真值语义
  静默转换 —— 旧行为会让 `"stream": "false"` 返回 SSE 流、让 `include_usage: "false"` 仍然发用量帧。
  传 `null` 视为未提供，保持默认行为。

#### 非流式对话 (`stream: false`):

```bash
curl -X POST https://<your-worker>.workers.dev/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-5-6",
    "messages": [
      {"role": "system", "content": "你是一个严谨的助手。"},
      {"role": "user", "content": "你好！"}
    ]
  }'
```

关于延迟：非流式响应体必须等上游生成结束才会产出，因此生成较慢时首个字节可能要 20 秒以上才到达。
超过约 8 秒的请求会转为分块（chunked）空白心跳响应体，避免客户端读空闲超时误触发 —— JSON 值之前
允许出现前导空白，响应体仍可被 `JSON.parse` 解析。建议：交互式客户端优先用 `stream: true`，或将
读取超时设置为至少 120 秒。

提前提交的代价：一旦 200 已发出，状态码就无法再更改，因此在约 8 秒截止之后才暴露的上游故障会以
HTTP 200 + OpenAI 风格的 `{"error": {...}}` 响应体返回（截止之前发生的错误仍保留真实状态码，如
429/401）。因此，依赖状态码分支的客户端也应检查响应体中是否含有 `error`。

关于流结束：一旦上游报告本轮已结束，网关最多再等 250 毫秒的上游静默以接收末尾帧，随后立即关闭流，
而不再等待上游 socket 关闭所需的 1–3 秒。客户端可以立刻拿到 `finish_reason` 与 `[DONE]`。

### 2. Python (官方 `openai` SDK)

```python
from openai import OpenAI

client = OpenAI(
    base_url="https://<your-worker>.workers.dev/v1",
    api_key="none"  # 若配置了 API_KEYS 则填入你的 key，未配置可填任意值
)

response = client.chat.completions.create(
    model="gpt-5-6",
    messages=[{"role": "user", "content": "写一首关于边缘计算的五言绝句。"}],
    stream=True
)

for chunk in response:
    if chunk.choices and chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="", flush=True)
print()
```

### 3. 图片理解（看图）

使用标准 OpenAI `image_url` 内容部分（data URL 或公网 http(s) URL）即可。网关会把图片
重新上传到上游匿名文件管线并随消息附带 —— 上游侧无需登录、无需 API Key：

```bash
curl -X POST https://<your-worker>.workers.dev/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto",
    "messages": [{
      "role": "user",
      "content": [
        {"type": "text", "text": "图里有几个白色方块？"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0KGgo..."}}
      ]
    }]
  }'
```

```python
response = client.chat.completions.create(
    model="auto",
    messages=[{
        "role": "user",
        "content": [
            {"type": "text", "text": "描述这张图片。"},
            {"type": "image_url", "image_url": {"url": "https://example.com/photo.jpg"}},
        ],
    }],
)
```

说明：
- 同时识别 `input_image`（Responses 风格字符串字段）；`input_text` 按文本处理。
- 支持单条消息多图（按顺序附带）。
- 上传使用每设备匿名配额（每池化设备每日约 10 次）；触发 429 时设备池自动轮换。
- 图片 URL 由 Worker 抓取 —— 内网/私有地址不可达。
- Worker 取不到的图片 URL 属于调用方的错误：整个请求返回 HTTP 400 `invalid_request_error`，消息里给出
  该 URL 与原因（`Failed to fetch image <url>: HTTP 404`、`... : Network connection lost.`、
  `... did not return an image`）。这类失败不再是 500：DNS 解析失败与连接被拒曾以 `api_error` 出现，
  客户端会把它当作网关故障重试。请求会在图片上传与上游对话之前被拒绝，畸形或不可达的图片不会被转发。

### 4. 工具调用（Function Calling）

标准 OpenAI `tools` + `tool_calls` 流程即可使用：

```python
tools = [{
    "type": "function",
    "function": {
        "name": "lookup_employee_floor",
        "description": "按全名查询员工所在楼层",
        "parameters": {
            "type": "object",
            "properties": {"employee_name": {"type": "string"}},
            "required": ["employee_name"],
        },
    },
}]

# 第一轮: 模型发起工具调用
response = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "John Hartman 在几楼办公？"}],
    tools=tools,
)
tc = response.choices[0].message.tool_calls[0]
# response.choices[0].finish_reason == "tool_calls"

# 第二轮: 执行工具后回灌结果（一次请求完成）
response = client.chat.completions.create(
    model="auto",
    messages=[
        {"role": "user", "content": "John Hartman 在几楼办公？"},
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": tc.id, "type": "function",
             "function": {"name": "lookup_employee_floor", "arguments": tc.function.arguments}},
        ]},
        {"role": "tool", "tool_call_id": tc.id, "name": "lookup_employee_floor",
         "content": '{"floor": 7, "building": "HQ-North"}'},
    ],
    tools=tools,
)
print(response.choices[0].message.content)  # "John Hartman 在 HQ-North 的 7 楼办公。"
```

流式模式会输出 `delta.tool_calls` 帧与 `finish_reason: "tool_calls"`。

assistant 消息可以同时携带文本与 `tool_calls`（“Handing this to the tool. …”加调用），符合
OpenAI 规范。这段文本会原样随调用一起重放给上游，因为它是模型必须看到的历史：此前只发送调用
载荷会让模型在后续轮次否认自己说过的话（对刚写出的暗号回答 "NONE"），且 200 响应掩盖了丢失。

包裹在代码围栏中的工具调用在流式与非流式下都会被识别，无论围栏是 ` ```json ` 还是裸
` ``` `（无语言标签）。带其它标签的围栏（` ```python `、` ```js ` 等）按普通内容处理并直接流式
输出、不扣留。这保证流式检测器与非流式解析器保持一致（后者一直接受这两种围栏）。

旧版的 `functions` / `function_call` 字段**不受支持**：网关只把 `tools` 编译进上游协议，
因此携带非空 `functions` 的请求（无论 `function_call` 缺省、为 `"auto"`，还是点名某个函数）
一律返回 `400 invalid_request_error`（`param: "functions"`、`code: "unsupported_parameter"`），
而不是当成普通对话回一段散文并给出 `finish_reason: "stop"`。请改用 `tools` / `tool_choice`。
有两种形状仍然放行，因为它们本就不要求调用：`functions` 缺省/为空，以及
`function_call: "none"`（语义即"按普通对话回答"）。未声明任何 `functions` 却发了
`function_call`，属于请求体错误（`param: "function_call"`）。

普通 JSON 回答属于正文、不是工具调用：请求带了 `tools` 但模型回复的是一份普通 JSON 文档
（以 `{` 开头、没有 `tool_calls`）时，流式结束会把缓冲的这段文本作为 `delta.content` 帧下发。
工具调用检测只在"仍可能解析成工具调用约定"期间扣留文本，turn 结束时的兜底 drain 保证回复
不会因为这个缓冲而丢失。

`tool_choice` 的处理规则：

- `"none"`：完全禁用工具调用（请求中不会编译任何工具协议文案）。
- `"auto"`（默认值）：由模型自行决定是否调用工具；直接给出文本回答时按原样返回。若回复既无文本
  也无工具调用，则视为违约并按下方同样方式换新设备有界重试 —— 上游在自身联网搜索零结果时会直接
  以空文本结束该轮。
- `"required"`：要求必须调用工具。由于匿名上游没有原生 tool-choice 开关，网关不仅会编译语气更
  强制的协议文案，**还会强制校验**：未产生工具调用的回复会在新设备上有界重试，第一个符合约定的
  结果胜出；若所有尝试都违约，则返回最后一次的回复而不是报错。
- `{"type": "function", "function": {"name": "X"}}`：同上，并且要求回复必须调用**该**工具 ——
  调用其它工具同样视为违约并触发重试。
- `tool_choice` 会在**发起任何上游请求之前**与 `tools` 交叉校验：点名未声明的函数、`"required"`
  却没有 `tools`、或取值非法，一律返回 `400 invalid_request_error`（`param: "tool_choice"`）。
  否则一个无法满足的强制条款会被编译成不可能完成的指令，每次回复都被判为违约，白跑 4 轮上游重试
  后才退化成纯文本 `200`。

`parallel_tool_calls` 的处理规则（默认 `true`）：

- `true` 或不传：返回解析出的全部工具调用（行为不变）。
- `false`：调用方每轮只能执行一个调用，因此协议会要求模型只给一个调用，网关也只会保留一个 ——
  命名 `tool_choice` 点名的那个优先，否则取第一个。流式只发一帧 `delta.tool_calls`（`index: 0`）；
  非流式返回只含一个元素的 `tool_calls` 数组。两者都保持 `finish_reason: "tool_calls"`。
- 非布尔值会返回 HTTP 400 `invalid_request_error`（`param: "parallel_tool_calls"`）。

### 5. 常见客户端配置（NextChat、Chatbox、Cursor、Cline 等）

- **接口地址 (Base URL / API Host)**: `https://<your-worker>.workers.dev/v1`
- **API Key**: 若环境变量 `API_KEYS` 留空，可填任意占位符（如 `sk-test`）；若设置了密钥则填入对应值。
- **模型名称 (Model)**: `auto`、`gpt-5-5`、`gpt-5-6`、`gpt-5-3-mini`、`gpt-5-5-mini`、`gpt-5-6-mini`（实时目录见 `GET /v1/models`）。

### 6. 错误处理

若 `role: "tool"` 消息的 `tool_call_id` 匹配不到任何前置 assistant 消息的 `tool_calls[].id`，
网关会直接返回 HTTP 400 `invalid_request_error`（与 OpenAI 行为一致），而不是给它一个 200 的
普通聊天回复 —— 静默接受这种孤立消息会把工具结果当作用户意图喂给模型，从而掩盖客户端的 bug。

反向的同一问题同样拒绝：某个 assistant `tool_calls[].id` 在历史继续之前（下一条 assistant/user
消息，或 `messages` 结尾）始终没有对应的 `role: "tool"` 消息作答时，返回 HTTP 400
`invalid_request_error`（`param: "messages"`），报文指出帧位置与 id，例如
`Invalid parameter: messages[1].tool_calls contains id "call_t1", which has no matching role "tool" message; ...`
同一批次的每个调用都必须作答，但结果可以乱序到达。此前这种未作答的调用会被当成普通历史文本回放，
模型于是编造自己根本没执行过的进度（"I'm checking ticket TCK-77 for its latest status."），且
`finish_reason` 为 `"stop"`；若该调用就是最后一条消息，`content` 甚至是 `null`。agent 循环会把这个
200 当成已完成的轮次，记录一个假答案并永远不再执行该工具。没有 `id` 的简写形式不在追踪范围内，
因为它的结果本来就无法匹配。

`tool_calls` 只能出现在 `assistant` 消息上：其它 role 携带非空 `tool_calls` 数组会返回
HTTP 400 `invalid_request_error`（`param: "messages"`），不再被静默丢弃后照常回 200；空的
`tool_calls: []` 仍然放行。畸形的 `tool_calls` 条目同样拒绝（非数组、条目非对象、`type` 不是
`"function"`、`id` 为空字符串、缺少函数名、`arguments` 不是字符串），否则上游 wire 层会丢弃
或匿名化客户端以为已经发出的调用。

`role: "tool"` 消息必须携带 `content`。缺失或为 `null` 时返回 400 `invalid_request_error`
（`param: "messages"`）；显式空字符串或内容片段数组仍视为合法的空工具结果。

请求必须包含至少一项真实负载：用户文本、图片附件、工具结果，或文本非空的 `system`/`developer`
帧。空或缺失的 system/developer 帧不再计入，只有 assistant 历史的消息会返回 400
`invalid_request_error`，而不是被当成空问题回一句寒暄。

采样与控制参数在两条路径上都会在上游调用前校验：`max_tokens` / `max_completion_tokens` 必须是
正整数，`stop` 必须是字符串或最多 4 个字符串的数组，`stream` / `search` /
`stream_options.include_usage` 必须是真正的布尔值（或 `null`/缺省），`stream_options` 必须是对象。
非法取值返回点名该字段的 400 `invalid_request_error`，不再静默忽略或强制转换。

每条消息的形态都会在发起任何上游请求之前校验，畸形请求体不会再流到 DTO 构造层（那里会读取
`message.role` 并遍历 `content`）。消息不是对象、`role` 不是字符串、或 `content` 既不是字符串、
也不是内容片段数组、也不是 `null`，一律返回 HTTP 400 `invalid_request_error`（`param: "messages"`）
并指出出错路径，例如
`Invalid parameter: messages[0].content must be a string, an array of content parts, or null.`
请求体本身是 JSON `null` 或非对象值时同样返回 400。

`role` 的取值本身会被校验，且大小写敏感：只接受 `system`、`developer`、`user`、`assistant`、
`tool`。其余取值（`Tool`、`Assistant`、`asistant`、`function`、`AI`、带尾随空格等）一律返回
HTTP 400 `invalid_request_error`，并指出非法 role 与其下标。过去未知 role 会被降级成 `user`，
于是只改一个字母的大小写就能绕过孤立 `tool` 护栏，把工具载荷当成用户指令回灌给模型。
`developer` 在普通路径与工具路径上都编译成 system 帧，与 OpenAI 用 `developer` 取代 `system`
的约定一致。

网关无法转发的输入内容片段一律拒绝，绝不静默丢弃。只有 `text`/`input_text`（转成 prompt 文本）与
`image_url`/`input_image`（转成上传附件）有对应的上游表示；`input_audio`、`file`、`video_url` 或未知
类型会返回 HTTP 400 `invalid_request_error`（`param: "messages"`、`code: "unsupported_parameter"`）并
点名该类型。在此之前这类片段会被丢掉而请求继续执行，上游收到空 prompt，客户端拿到 200 的一句寒暄
和 `usage.prompt_tokens: 0`。声称支持但实际不可用的情况——`image_url` 没有 `data:`/`http(s)` URL、
`text` 片段没有字符串 `text`——返回 400（`code: "invalid_request_error"`）。组装后的 prompt 为空
（`content: ""`、`content: []`，或整段历史没有用户文本）时返回 400 `invalid_request_error`，而不是
回答一个空问题。流式请求在任何 SSE 帧打开之前就以 JSON 形式返回 400。

回复末尾的冒号属于正文，不属于标记。只有**行首**的冒号串才可能长成裸 genui 围栏（`^:::`），
因此 `Key details:` 在流式与非流式中都会保留末尾冒号；行首的 `::` 仍会被暂扣，直到它补全成
围栏或在 flush 时被丢弃。

### 7. 可观测响应头与 SSE 元数据

`POST /v1/chat/completions` 的响应会附带诊断响应头（同时通过 CORS `Access-Control-Expose-Headers`
暴露给浏览器客户端）：

| 响应头 | 含义 |
|---|---|
| `x-device-id` | 本轮使用的设备标识；非流式工具重试切换了新设备时为 `rotated`。 |
| `x-device-use-count` | 所选设备包含本轮在内的使用计数。 |
| `x-device-max-uses` | 由 `DEVICE_MAX_USES` 解析出的当前单设备上限。 |
| `x-search-enabled` | 本轮是否启用上游联网搜索。 |
| `x-search-prompt-injected` | 是否注入了搜索提示词。 |
| `x-upstream-model` | 上游回报的实际模型 slug（非流式；未回报时为 `unknown`）。 |
| `x-used-web-search` | 模型本轮是否实际执行了上游联网搜索（非流式）。 |
| `x-search-sources-count` | 本轮使用的联网搜索来源数量（非流式）。 |
| `x-model-degraded` | 上游是否回退到了降级/mini 模型（非流式）。 |

流式响应在 HTTP 响应头中携带设备与搜索相关字段，并在 `data: [DONE]` 之前以 `: meta` SSE 注释帧
报告本轮信号：

```text
: meta {"upstream_model":"gpt-6","used_web_search":false,"search_sources":0,"model_degraded":false}
```

SSE 解析器会忽略注释帧，因此现有客户端不受影响。

---

## 🧪 自动化测试与质量检验

本项目包含完整的单元测试与端到端测试套件（共 **668 项**），涵盖协议转换、引用清洗、三阶段状态机、KV 轮换淘汰与流式差分。CI 会在每个 PR 与 `main` 上执行同一套测试、`tsc --noEmit` 以及 `wrangler deploy --minify --dry-run` 的打包体积预算检查（120 KiB）：

```bash
# 运行全部 668 项测试用例 (基于 Vitest)
pnpm test

# 严格 TypeScript 类型检查
pnpm exec tsc --noEmit
```

---

## 📋 客观局限性说明

- **模型透传**：不做名称映射。`model` 为必填；缺失、空白或非字符串时，在发起任何上游请求之前直接返回 `400 invalid_request_error`（`param: "model"`）。其余任何 slug —— 包括匿名目录里并不存在的（如 `gpt-4o`）—— 都会原样转发给上游，并在响应 `model` 字段中原样回显。请通过 `GET /v1/models` 获取真实目录。
- **联网搜索默认开启**：请求携带 `forceUseSearch: true`，引用自动整理为 Markdown 链接。单次请求关闭：`"search": false`。
- **采样参数**：上游匿名层不支持 `temperature`、`top_p`、`seed`；网关会正常吸收这些参数以兼容客户端，但不会影响上游输出。函数调用与工具调用本身不受此限制。
- **多模态**：支持图片部分（自动重上传至匿名文件管线，每设备每日约 10 次上传配额，由设备池自动轮换）；音频及其他附件类型仍会被剔除。
- **工具调用**：通过编译的 system 协议实现（匿名上游无原生 tools API）。模型服从度因匿名副本而异；网关检测到“拒绝文案”时会自动换新设备重试（最多 3 次），**流式与非流式行为一致** —— 流式客户端不再显著劣于非流式。既无文本也无工具调用的回复同样会重试：上游在自身联网搜索零结果时会直接以空文本结束该轮，一条空的 200 响应会让 agent 循环无输出、无报错地结束。带 tools 的请求默认关闭联网搜索（上游 web 工具可能劫持工具调用轮次）；用 `"search": true` 可显式开启。`tool_choice: "none"` 完全禁用工具调用。当最后一条消息是 `role: "tool"` 结果、且请求没有 `"search": true` 时，模型若跑了 `web.run`，该回复视为违约并按同样方式重试。其余轮次里 `"search": false` 仍只是建议：上游模型仍可能自行搜索。
- **边缘地区限制**：OpenAI 对部分国家/地区（如中国香港节点）有 IP 封锁。若你的 Worker 请求正好经由受限地区节点出站，可能会遇到 OpenAI 的地区性 403。可配置 Cloudflare Smart Placement 或 Location Hint 优化出站。

---

## 📄 开源许可与免责声明

本项目采用 [MIT 许可证](./LICENSE)。

本项目仅用于协议互操作性研究、个人技术实验及学习用途，与 OpenAI 官方无任何关联或背书。请在遵循服务条款的前提下合理、合规使用。
