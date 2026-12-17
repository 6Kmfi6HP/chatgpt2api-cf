# chatgpt2api-cf Roadmap

> 本文档结合项目自 2026-09 至今的开发演进（PR #1 ~ #82，12 个测试套件 / 668 项测试通过）与当前架构瓶颈，规划下一阶段的演进路线。

## 当前基线与演进回顾

- **阶段 1 · MVP 移植（2026-09-03 ~ 09-10）**：完成 Cloudflare Workers + Hono + KV 原生移植，上线实时匿名模型目录（`GET /v1/models`）、默认联网搜索、固定美国 Placement 与上游参数透传。
- **阶段 2 · 核心能力扩展（2026-09-15 ~ 09-26）**：实现免登录图片上传理解（Vision）、编译协议式 Function Calling、原生多轮消息帧重放、增量流式工具调用与 250ms 尾帧截断。
- **阶段 3 · 契约硬化审计（2026-10-07 ~ 12-10）**：密集修复采样截断（`max_tokens` / `stop`）、引用与围栏清洗、工具调用边界及全量 Fail-Fast 400 入参校验，确立**“不静默丢弃、不静默降级”**的接口契约。
- **阶段 4 · 运维治理起步（2026-11-24 起）**：引入 10 次上限主动设备轮换、`-mini` 静默降级/`model_limits` 淘汰、搜索提示词注入、`x-*` 可观测性响应头与 SSE `: meta` 尾帧。

### 当前主要瓶颈

1. **入口耦合**：`src/index.ts` 已达 2,129 行（`src/index.test.ts` 4,678 行），校验、重试编排、SSE 传输与路由混杂，增加新协议入口成本高。
2. **KV 并发写上限**：`src/device.ts` 每次请求 `useCount++` 都会覆写单个 KV Key，受限于 Cloudflare KV 的 1 write/s 上限与最终一致性，且单 Isolate 内存锁无法跨实例互斥。
3. **生态与体验缺口**：已透传 `reasoning_effort` 但尚未向客户端暴露思考流；多轮图片仍统一合并在最后一条 user 帧；仅提供 `/v1/chat/completions`；缺少定时实网探活与限流防护。

---

## 里程碑规划

### M0 · 仓库收口与工程护栏

**目标**：建立自动化质量门禁，消除文档与仓库漂移。

- [ ] **GitHub Actions CI**：PR 与主干自动执行 `pnpm test`、`tsc --noEmit` 与 `wrangler deploy --dry-run`（监控打包体积）。
- [ ] **文档对齐**：同步 `README.md` 与 `README_zh.md`（更新至 668 项测试，补全 `DEVICE_MAX_USES`、`x-*` 响应头、SSE `: meta` 及最新 400 校验契约）。
- [ ] **配置与分支卫生**：将部署用 `wrangler.jsonc` 中的个人 KV ID 模板化（避免误提交），清理已合入的历史 `fix/audit-*` 分支。

**验收**：CI 全绿带体积报告；双语文档与代码行为一致。

---

### M1 · 入口解耦与公网安全加固

**目标**：拆分 `src/index.ts`，为后续多协议扩展奠定结构基础，同时补齐公网部署安全边界。

- [ ] **模块化拆分**（保持现有行为与测试 100% 兼容）：
  - `src/validate.ts`：集中承载 OpenAI 入参、消息结构、`tools` / `tool_calls` 契约校验。
  - `src/orchestrator.ts`：抽离上游三阶段调用、图片上传、设备轮换与工具违约重试编排。
  - `src/sse.ts`：抽离流式 SSE 输出、`: ping` 保活与非流式 8s 心跳提交逻辑。
  - `src/index.ts` 收敛至 < 350 行，仅保留 Hono 路由、鉴权中间件与装配。
- [ ] **图片抓取防护**（`src/image_parts.ts`）：限制单图体积、单请求图片数与抓取超时，拒绝私有/保留 IP 与非 http(s) 协议，防止 SSRF 与 Worker OOM。
- [ ] **指纹与上游配置化**（`src/client.ts`）：支持通过环境变量覆盖 `USER_AGENT` 与 `BASE_URL`，便于上游版本变更时免改代码热切。
- [ ] **`/health` 分级与基础限流**：配置 `API_KEYS` 时，未鉴权 `/health` 仅返回 `{ status: "ok" }`；提供可选的基于 Key / IP 限流支持。

**验收**：`src/index.ts` < 350 行；全套测试零回归；图片 SSRF / 超时 / 体积限制具备单测覆盖。

---

### M2 · 高并发设备池与上游弹性

**目标**：突破 KV 写瓶颈，降低高并发 429 与首字延迟（TTFT）。

- [ ] **KV 写节流（免费版零成本优化）**：在 Isolate L1 内存累积 `useCount` / `lastUsedAt`，仅在设备增删、Sentinel 刷新或达到步长阈值时写回 KV，降低 60%~80% 写入频次。
- [ ] **多图有界并发上传**：将单请求多图串行上传改为有界并发（如并发度 3），缩短看图请求 TTFT。
- [ ] **可选 Durable Object 调度器（`DevicePoolDO`）**：
  - 保留 KV 作为默认零门槛方案，提供可选 DO 后端实现强一致计数与全局互斥。
  - 支持 Sentinel Token 后台预热，热请求省去一次 `sentinel/chat-requirements` 往返。
  - 区分对话配额与每日图片上传配额，为带图请求优先分配上传余量充足的设备。
- [ ] **上游阶段超时控制**：为 `sentinel` / `prepare` / `conversation` 增加可配置首包与连接超时。

**验收**：高并发压测下零 KV 写入失败；热路径省去 Sentinel RTT；免费版 KV 模式保持开箱即用。

---

### M3 · 模型能力释放与多协议适配

**目标**：在不违背“诚实契约”的前提下，补齐现代 AI 客户端高频能力。

- [ ] **推理过程流式输出（Reasoning）**：解析上游思考 channel，支持按需输出 `reasoning_content`（流式 delta 与非流式 message 一致），适配主流推理前端。
- [ ] **多轮图片帧位置保真**：将历史中的 `image_asset_pointer` 挂回各自所属的消息帧，而非统一合并至末尾 user 帧，提升多轮看图与 Agent 截图循环准确度。
- [ ] **Structured Outputs 软实现（`response_format`）**：复用 `toolcall` 的“编译协议 + 解析校验 + 有界重试”机制，支持 `json_object` 与基础 `json_schema`；校验不通过不返回脏文本。
- [ ] **新协议适配层**（复用 M1 抽离的核心编排器）：
  - `POST /v1/responses`：适配 OpenAI Responses API 与新一代 SDK。
  - `POST /v1/messages`（可选）：适配 Anthropic Messages 协议，支持 Claude Code 等客户端直连。

**验收**：每项能力流式与非流式语义一致，具备完整的边界、截断与 400 校验测试覆盖。

---

### M4 · 自动化探活与可观测运维

**目标**：主动应对逆向协议上游静默变更，形成发布—监控—告警闭环。

- [ ] **Cron Trigger 定时冒烟探针**：低频探测 `/v1/models`、普通对话、联网引用、Tool Calling、看图 5 条黄金链路，异常时推送 Webhook 告警。
- [ ] **结构化指标**：接入 Workers Logs / Analytics Engine，追踪 TTFT、模型分布、设备轮换率、`-mini` 降级率与工具违约重试率。
- [x] **发布后实网回归脚本**：提供 `pnpm run smoke -- --base <worker-url>`（`scripts/smoke.mjs`）一键校验线上/本地部署健康度，并配套 `pnpm run loop:gc`（`scripts/loop-gc.mjs`）自动回收超期自动化 worktree 与残留进程。

---

## 非目标（Non-Goals）

为保持项目定位清晰，以下方向明确**不做**：

- **不做账号池 / Cookie 登录托管**：坚持零注册、零账号、免维护的匿名网关定位。
- **不做模型别名模糊映射**：坚持实时上游目录与模型 slug 原样透传。
- **不做不可兑现参数的假兼容**：`n > 1`、`logprobs`、音频输出、遗留 `functions` 继续明确返回 400。
- **不引入重型外部数据库或重量级依赖**：保持轻量 Serverless 打包体积（目标 < 80 KiB）。

---

## 执行顺序

```text
M0 收口与 CI ──► M1 拆解 index.ts + 安全边界 ──► M2 设备池与高可用 ──► M3 推理/多图/多协议 ──► M4 探活与指标
```
