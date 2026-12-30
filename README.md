# chatgpt2api-cf

<p align="center">
  <b>Serverless OpenAI-compatible Chat Completions Gateway on Cloudflare Workers</b><br>
  Powered by <a href="https://hono.dev">Hono</a> & Cloudflare KV, reverse engineered from the anonymous ChatGPT Android API.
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

`chatgpt2api-cf` is a Cloudflare Workers port of [chatgpt2api](https://github.com/6Kmfi6HP/chatgpt2api). It transforms the reverse-engineered **anonymous** ChatGPT Android API into an OpenAI-compatible `/v1/chat/completions` gateway that runs entirely on Cloudflare's global edge network.

**No account, no login, and no OpenAI API key required.** Identity is maintained as a pool of anonymous device UUIDs in Cloudflare KV. When upstream rate-limits an identity (HTTP 429), the gateway cools it down, auto-provisions a fresh replacement, and retries seamlessly in the same request.

---

## 🌟 Key Highlights

- **⚡️ 100% Serverless & Ultra-Fast**: Runs on Cloudflare Workers with ~5-10ms cold boot and zero server maintenance. Bundles to about 99 KiB (~34 KiB gzip), under the 120 KiB CI budget.
- **🔄 Cloudflare KV Device Pool & Round-Robin**: Manages a bounded pool of device identities in KV with L1 memory caching and round-robin load distribution.
- **🛡 Automated 429 Cooldown & In-Flight Retry**: Catches 429/403/401 errors, evicts burned credentials, provisions fresh UUIDs, and retries up to 3 times before returning to the client.
- **✂️ Snapshot Diffing & PUA Citation Cleaning**:
  - Translates cumulative upstream snapshots into true incremental OpenAI SSE deltas.
  - Cleans PUA Unicode markers (`\ue200` ~ `\ue201`) and ASCII citation tags (`turn0news...`).
  - Converts search citations into inline Markdown links (`[Attribution](URL)`).
  - Withholds partial citation markers split across SSE frame boundaries.
  - Keeps the display name inside an `entity` annotation (`entity["type","Name",…]`) instead of deleting that word.
- **🛑 Client Abort & Stream Cancellation**: Full `AbortSignal` propagation. If a client disconnects or clicks "Stop Generating", upstream fetching and reading are canceled immediately, saving CPU and quota.
- **🌏 Accurate Token Estimation**: CJK-aware token estimator (~1.5 tokens/char for Chinese/Japanese/Korean) and chars/4 for ASCII.
- **🔑 Dual Authentication Support**: Compatible with standard `Authorization: Bearer <key>` and `x-api-key: <key>`.
- **💬 True Multi-Turn Continuity**: every OpenAI message maps to a native upstream frame. Follow-up turns replay the full history as real conversation turns, so the anonymous model treats prior context as its own memory (labeled-transcript prompts get disowned as untrusted content on longer histories).
- **📋 Live Model Catalog**: `GET /v1/models` proxies the real anonymous catalog from upstream (`GET backend-anon/models`): `gpt-5-5`, `gpt-5-6`, `gpt-5-3-mini`, `gpt-5-5-mini`, `gpt-5-6-mini`, `auto`. Cached 1h in KV; falls back to `["auto"]` if upstream is unreachable. **No name mapping** — the slug you request is passed through verbatim, so you can select `gpt-5-6` or a cheaper mini yourself.
- **🔎 Web Search ON by Default**: Requests are sent with `forceUseSearch: true`; citations auto-format as Markdown links. Per-request opt-out: `"search": false`.
- **🖼 Anonymous Image Understanding**: OpenAI `image_url` / `input_image` parts (data URLs or http(s) URLs) are transparently re-uploaded to the upstream anonymous file pipeline and attached as `image_asset_pointer` parts — no login required. Multi-image and streaming supported.
- **🛠 OpenAI Tool Calling (function calling)**: pass standard `tools` definitions; the gateway compiles them into the upstream protocol, parses model tool-call replies, and returns assistant `tool_calls` with `finish_reason: "tool_calls"` (streaming deltas included). Feed results back as `role: "tool"` messages for the next turn. A tool result is authoritative: web search is disabled for a turn whose last message is a `role: "tool"` result (even when that final synthesis turn omits `tools`), and if the model runs its own search anyway the turn is retried — unless the request set `"search": true`.
- **📍 Configurable Placement / Egress Region**: `wrangler.jsonc` ships with `"placement": { "region": "aws:us-west-2" }` so the Worker executes in the US regardless of where the client connects from (fixes regional 403 blocks, e.g. requests received at HK edge).

---

## 🏗 Architecture

```text
Client (OpenAI SDK / NextChat / Cursor / curl)
        │
        ▼ POST /v1/chat/completions
Hono Router (src/index.ts)
        │
        ├─ 1. Device Manager & KV Store (src/device.ts)
        │     • Selects least-recently-used healthy device from Cloudflare KV
        │     • Verifies sentinel token (~9 min TTL) & auto-refreshes before expiry
        │
        ├─ 2. Request Translation (src/translate.ts)
        │     • Maps each OpenAI message to a native upstream frame (multi-turn
        │       history is replayed as real conversation turns the model treats
        │       as its own memory; labeled-transcript prompts get disowned)
        │     • Builds anonymous conversation DTO (model: "auto")
        │
        ├─ 3. Upstream 3-Stage Client (src/client.ts)
        │     • Stage 1: POST /backend-anon/sentinel/chat-requirements
        │     • Stage 2: POST /backend-anon/f/conversation/prepare  (conduit token)
        │     • Stage 3: POST /backend-anon/f/conversation          (SSE stream)
        │     • Carries genuine Android client headers (OAI-Device-Id, User-Agent, etc.)
        │
        └─ 4. Streaming Processor & Citation Formatter (src/stream.ts & src/citations.ts)
              • Snapshot diffing (cumulative snapshots → incremental chunks)
              • Strips / converts PUA & ASCII citations into Markdown links
              • Listens for client AbortSignal to cancel upstream streaming
              • Emits OpenAI chat.completion.chunk stream or JSON completion
```

---

## 🚀 Quick Start

### 1. Prerequisites

- [Node.js](https://nodejs.org/) v18+ & [pnpm](https://pnpm.io/) (or npm / bun)
- Cloudflare account with [Wrangler](https://developers.cloudflare.com/workers/wrangler/) authenticated (`pnpm exec wrangler login`)

### 2. Clone & Install

```bash
git clone https://github.com/6Kmfi6HP/chatgpt2api-cf.git
cd chatgpt2api-cf
pnpm install
```

### 3. Create Cloudflare KV Namespace

Create the remote KV namespace:

```bash
pnpm exec wrangler kv namespace create CHATGPT_KV
```

Copy the generated `id` into `wrangler.jsonc`:

```jsonc
{
  "kv_namespaces": [
    {
      "binding": "CHATGPT_KV",
      "id": "<YOUR_KV_NAMESPACE_ID>"
    }
  ]
}
```

### 4. Local Development

Run the local development server:

```bash
pnpm dev
```

Your service is now running at `http://localhost:8787`.

### 5. Deploy to Cloudflare Workers

Deploy globally with one command:

```bash
pnpm run deploy
```

#### Configuring Placement (outbound region)

The worker's *egress* location (the IP region OpenAI sees) is controlled by the
[`placement` block](https://developers.cloudflare.com/workers/configuration/smart-placement/) in `wrangler.jsonc`:

```jsonc
"placement": {
  // "mode": "smart"                    // Cloudflare auto-learns (needs multi-region traffic)
  "region": "aws:us-west-2"             // run in/near a US region (aws:/gcp:/azure: regions)
  // "host": "db.example.com:5432"      // TCP probe hint
  // "hostname": "api.example.com"      // HTTP HEAD probe hint (ineffective for anycast hosts)
}
```

`android.chat.openai.com` is Cloudflare-anycast, so `hostname` hints do NOT work (documented upstream). Use a fixed `region` to pin egress (e.g. `aws:us-west-2` → Seattle). Verify with the `cf-placement` response header (`remote-SEA` = executed in Seattle).

After changing it: `pnpm run deploy`. Effect is immediate; `cf-placement` tells you per-request where the Worker actually ran.

---

## ⚙️ Configuration

Environment variables can be set in `wrangler.jsonc` or as Cloudflare Worker Secrets:

| Variable | Default | Description |
|---|---|---|
| `API_KEYS` | `""` | Comma-separated list of allowed API keys. If empty, the proxy is public. |
| ~~`MODELS`~~ | — | **Removed.** Models are no longer configurable or mappable: `GET /v1/models` fetches the live anonymous catalog (KV-cached 1h, fallback `auto`) and every requested slug is passed through verbatim. |
| `DEVICE_POOL_SIZE` | `"3"` | Bounded pool capacity of device identities maintained in KV. |
| `DEVICE_MAX_USES` | `"10"` | Per-device request limit. A device that has served this many turns is evicted and replaced with a fresh UUID before the next selection (`GET /health` reports the effective value). |

---

## 📖 API Usage Examples

The gateway exposes standard OpenAI endpoints:

- `GET /`: Gateway status, models, and service info.
- `GET /health` or `GET /healthz`: Health check endpoint.
- `GET /v1/models`: OpenAI-compatible models catalog.
- `POST /v1/chat/completions`: Chat completions endpoint (supports both streaming and non-streaming).

### 1. Curl

#### Streaming (`stream: true`):

```bash
curl -X POST https://<your-worker>.workers.dev/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-5-6",
    "messages": [
      {"role": "user", "content": "Explain quantum computing in 3 sentences."}
    ],
    "stream": true,
    "stream_options": {"include_usage": true}
  }'
```

Notes on the SSE stream (usage is delivered exactly as the OpenAI spec prescribes):

- With `stream_options.include_usage: true`, token usage is delivered exactly **once**, in the
  final chunk whose `choices` is `[]`, immediately before `data: [DONE]`. Every other chunk —
  including the `finish_reason: "stop"` chunk — carries **no** `usage` field.
- Without `stream_options.include_usage`, no chunk carries `usage` at all.
- Token counts are approximate (CJK-aware chars/4 heuristic), floored at 1 for any non-empty text.
- During long upstream waits the gateway emits SSE `: ping` comment lines to keep the connection alive.
- Immediately before `data: [DONE]` the stream emits one `: meta` SSE comment carrying turn
  observability metadata, e.g. `: meta {"upstream_model":"gpt-6","used_web_search":false,"search_sources":0,"model_degraded":false}`.
  Comments are ignored by SSE parsers, so standard clients see no change.
- `stream`, `stream_options.include_usage` and `search` must be **real booleans**. A non-boolean value
  (`"false"`, `0`, `{}`, …) returns `400 invalid_request_error` naming the field, instead of being read
  as truthiness — which used to answer `"stream": "false"` with an SSE stream and emit usage for
  `include_usage: "false"`. `null` counts as absent and keeps the default.

#### Non-Streaming (`stream: false`):

```bash
curl -X POST https://<your-worker>.workers.dev/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-5-6",
    "messages": [
      {"role": "system", "content": "You are a concise assistant."},
      {"role": "user", "content": "Hello!"}
    ]
  }'
```

Notes on latency: a non-streaming response body is only produced once the upstream generation
finishes, so a slow generation can take 20s+ before the first byte arrives. Requests that exceed
~8s switch to a chunked whitespace-heartbeat body so client read-idle timers do not fire — leading
whitespace is legal before a JSON value, and the body is still `JSON.parse`-able. Recommendation:
use `stream: true` for interactive clients, or set a read timeout of at least 120s.

Trade-off of the early commit: once the 200 is sent the status can no longer change, so an upstream
failure that surfaces **after** the ~8s deadline is delivered as HTTP 200 carrying the
OpenAI-shaped `{"error": {...}}` body (errors before the deadline keep their real status, e.g.
429/401). Clients that branch on status codes should therefore also inspect the body for `error`.

Notes on stream completion: once the upstream reports the turn has ended, the gateway waits at most
250ms of upstream silence for any final trailing frames and then closes the stream instead of
waiting 1–3s for the upstream socket to close. Clients see `finish_reason` and `[DONE]` immediately.

### 2. Python (`openai` SDK)

```python
from openai import OpenAI

client = OpenAI(
    base_url="https://<your-worker>.workers.dev/v1",
    api_key="none"  # Or your configured API_KEYS
)

response = client.chat.completions.create(
    model="gpt-5-6",
    messages=[{"role": "user", "content": "Write a haiku about Cloudflare."}],
    stream=True
)

for chunk in response:
    if chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="", flush=True)
```

### 3. Image Understanding (Vision)

Send standard OpenAI `image_url` content parts (data URL or public http(s) URL). The gateway
re-uploads the image to the upstream anonymous file pipeline and attaches it to the message —
no login, no API key on the upstream side:

```bash
curl -X POST https://<your-worker>.workers.dev/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto",
    "messages": [{
      "role": "user",
      "content": [
        {"type": "text", "text": "How many white squares are in the image?"},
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
            {"type": "text", "text": "Describe this image."},
            {"type": "image_url", "image_url": {"url": "https://example.com/photo.jpg"}},
        ],
    }],
)
```

Notes:
- `input_image` (Responses-style string field) parts are also recognized; `input_text` counts as text.
- Multiple images per request are supported (attached in order).
- Uploads use the per-device anonymous quota (~10/day per pooled device); the device pool rotates automatically on 429.
- Image URLs are fetched by the Worker — private/intranet URLs are not reachable.
- An image URL the Worker cannot retrieve is the caller's fault, so the whole request returns
  HTTP 400 `invalid_request_error` with a message naming the URL and the reason
  (`Failed to fetch image <url>: HTTP 404`, `... : Network connection lost.`, `... did not return an image`).
  This is never a 500: DNS failures and refused connections used to surface as `api_error`, which clients
  retry as a gateway fault. The request is rejected before the image upload and the upstream conversation,
  so a malformed or unreachable image is never forwarded.

### 4. Tool Calling (Function Calling)

Standard OpenAI `tools` + `tool_calls` flow works through the gateway:

```python
tools = [{
    "type": "function",
    "function": {
        "name": "lookup_employee_floor",
        "description": "Look up which floor an employee works on, by full name",
        "parameters": {
            "type": "object",
            "properties": {"employee_name": {"type": "string"}},
            "required": ["employee_name"],
        },
    },
}]

# Turn 1: model requests a tool call
response = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Which floor does John Hartman work on?"}],
    tools=tools,
)
tc = response.choices[0].message.tool_calls[0]
# response.choices[0].finish_reason == "tool_calls"

# Turn 2: execute the tool, feed the result back (one request)
response = client.chat.completions.create(
    model="auto",
    messages=[
        {"role": "user", "content": "Which floor does John Hartman work on?"},
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": tc.id, "type": "function",
             "function": {"name": "lookup_employee_floor", "arguments": tc.function.arguments}},
        ]},
        {"role": "tool", "tool_call_id": tc.id, "name": "lookup_employee_floor",
         "content": '{"floor": 7, "building": "HQ-North"}'},
    ],
    tools=tools,
)
print(response.choices[0].message.content)  # "John Hartman works on the 7th floor of HQ-North."
```

Streaming emits `delta.tool_calls` frames and `finish_reason: "tool_calls"`.

An assistant turn may carry text and `tool_calls` at once ("Handing this to the tool. …" plus the
call), as OpenAI allows. That text is replayed to the upstream verbatim alongside the call, because
it is history the model must still see: sending only the call payload made the model deny its own
prior words on later turns (it answered "NONE" to "which codeword did you give me?" for a codeword
it had just written), with HTTP 200 hiding the loss.

The deprecated `functions` / `function_call` pair is **not** supported: the gateway compiles only
`tools` into the upstream protocol, so a request carrying a non-empty `functions` list (with
`function_call` absent, `"auto"`, or naming a function) is rejected with
`400 invalid_request_error` (`param: "functions"`, `code: "unsupported_parameter"`) instead of being
answered as plain prose with `finish_reason: "stop"`. Use `tools` / `tool_choice`. Two shapes stay
accepted because neither asks for a call: an absent/empty `functions` list, and
`function_call: "none"` (which already means "answer as a plain chat"). A `function_call` sent
without any `functions` is a payload error (`param: "function_call"`).

A plain JSON answer is content, not a tool call: when a request carries `tools` but the model
replies with an ordinary JSON document (leading `{`, no `tool_calls`), the stream ends by
flushing that held text as a `delta.content` frame. Tool-call detection withholds text only
while it could still resolve into the tool-call convention; the turn-end drain guarantees a
reply is never swallowed by that buffer.

A tool call wrapped in a code fence is recognized in both modes, whether the fence is ` ```json `
or a bare ` ``` ` (no language tag). A fence with any other tag (` ```python `, ` ```js `, …) is
ordinary content and streams without being held. This keeps the streaming detector in lockstep
with the non-stream parser, which has always accepted both fence forms.

`tool_choice` handling:

- `"none"` disables tool-calling entirely (no tool protocol is compiled into the request).
- `"auto"` (the default) lets the model decide; a plain-text answer is returned as-is. A reply with
  neither text nor a tool call is a violation and is retried on fresh devices like the mandatory
  cases below — upstream closes the turn empty when its own web search comes back with no results.
- `"required"` demands a tool call. The anonymous upstream has no native tool-choice knob, so the
  gateway compiles stronger mandatory protocol wording **and enforces it**: a tool-less reply is
  retried on fresh devices (bounded) and the first compliant result wins. If every attempt still
  violates it, the last reply is returned rather than an error.
- `{"type": "function", "function": {"name": "X"}}` is the same, plus the reply must call **that**
  tool — calling a different tool counts as a violation and is retried.
- `tool_choice` is validated against `tools` **before** any upstream call. A name that is not
  declared, `"required"` with no tools, or a malformed value is rejected with
  `400 invalid_request_error` (`param: "tool_choice"`). An unsatisfiable mandate would otherwise be
  compiled into an impossible instruction, judged a violation on every reply, and burn four
  upstream retries before degrading to a plain-text `200`.

`parallel_tool_calls` handling (default `true`):

- `true` or absent: every parsed call is returned, as before.
- `false`: the caller can execute exactly one call per turn, so the protocol asks the model for a
  single call and the gateway keeps only one from whatever comes back — the call named by a named
  `tool_choice` when there is one, otherwise the first. Streaming emits one `delta.tool_calls` frame
  with `index: 0`; non-streaming returns a one-entry `tool_calls` array. Both keep
  `finish_reason: "tool_calls"`.
- Non-boolean values are rejected with HTTP 400 `invalid_request_error` (`param: "parallel_tool_calls"`).

### 5. Third-Party Clients (NextChat, Chatbox, Cursor, etc.)

- **Base URL / Endpoint**: `https://<your-worker>.workers.dev/v1`
- **API Key**: Any dummy string (e.g. `sk-test`) if `API_KEYS` is empty, or your secret key.
- **Model**: `auto`, `gpt-5-5`, `gpt-5-6`, `gpt-5-3-mini`, `gpt-5-5-mini`, `gpt-5-6-mini` (see `GET /v1/models` for the live catalog).

### 6. Error Handling

An orphan `role: "tool"` message whose `tool_call_id` does not match any preceding assistant
`tool_calls[].id` is rejected with HTTP 400 `invalid_request_error` (matching OpenAI), instead of
being answered with a 200 chat reply — a silently accepted orphan would feed the tool payload to
the model as user intent and hide the client bug.

The mirror case is rejected too: an assistant `tool_calls[].id` that no `role: "tool"` message
answers before the history continues (another assistant/user frame, or the end of `messages`)
returns HTTP 400 `invalid_request_error` with `param: "messages"`. The message names the frame and
the id, e.g.
`Invalid parameter: messages[1].tool_calls contains id "call_t1", which has no matching role "tool" message; ...`
Every call of a batch must be answered, but the results may arrive in any order. Before this rule
the unanswered call was replayed as an ordinary transcript line and the model invented progress it
could not have made ("I'm checking ticket TCK-77 for its latest status.") with `finish_reason:
"stop"` — or `content: null` when the call was the last message. An agent loop reads that 200 as a
finished turn: it records a false answer and never runs the tool. Calls without an `id` (the
tolerated shorthand form) are not tracked, because nothing could answer them.

`tool_calls` is only valid on an `assistant` message. A non-empty `tool_calls` array on any
other role returns HTTP 400 `invalid_request_error` (`param: "messages"`) instead of being
silently dropped while the request answers 200; an empty `tool_calls: []` stays accepted.
Malformed `tool_calls` entries are rejected too (non-array value, non-object entry, `type`
other than `"function"`, empty `id`, missing function name, or non-string `arguments`), because
the upstream wire layer would otherwise drop or anonymise a call the client believed it sent.

A `role: "tool"` message must carry `content`. Missing or `null` content is rejected with 400
`invalid_request_error` (`param: "messages"`); an explicit empty string or content-parts array
is still accepted as an empty tool result.

A request must contain at least one real payload: user text, an image attachment, a tool result,
or a `system`/`developer` frame with non-empty text. An empty or absent system/developer frame no
longer counts, and an assistant-only history is rejected with 400 `invalid_request_error`
instead of being answered with an empty-prompt greeting.

Sampling and control parameters are validated before any upstream call on both paths:
`max_tokens` / `max_completion_tokens` must be positive integers, `stop` must be a string or
an array of at most 4 strings, `stream` / `search` / `stream_options.include_usage` must be real
booleans (or `null`/absent), and `stream_options` must be an object. A malformed value returns
400 `invalid_request_error` naming the field instead of being silently ignored or coerced.

Malformed entries are validated before any upstream work, so a bad request body never reaches the
DTO builders (which read `message.role` and iterate `content`). A non-object message, a non-string
`role`, or a `content` that is neither a string, an array of content parts, nor `null` returns
HTTP 400 `invalid_request_error` with `param: "messages"` and the offending path, e.g.
`Invalid parameter: messages[0].content must be a string, an array of content parts, or null.`
The same applies to a body that is JSON `null` or a non-object value.

The `role` value itself is checked, case-sensitively: only `system`, `developer`, `user`,
`assistant` and `tool` are accepted. Any other value (`Tool`, `Assistant`, `asistant`, `function`,
`AI`, or a trailing space) returns HTTP 400 `invalid_request_error` naming the role and its index.
Unrecognised roles used to be coerced to `user`, which meant a one-letter case change bypassed the
orphan-`tool` guard and replayed a tool payload to the model as a user instruction. `developer` is
compiled to a system frame on both the plain and the tool path, matching OpenAI's replacement of
`system`.

Input content parts the gateway cannot forward are rejected, never dropped. Only `text`/`input_text`
(becoming prompt text) and `image_url`/`input_image` (becoming uploaded attachments) have an upstream
representation; an `input_audio`, `file`, `video_url` or unknown part type returns HTTP 400
`invalid_request_error` with `param: "messages"` and `code: "unsupported_parameter"`, naming the type.
Before this rule the part was discarded while the request continued, so the upstream answered an empty
prompt and the caller got a 200 greeting with `usage.prompt_tokens: 0`. A supported part that carries
nothing usable — an `image_url` without a `data:`/`http(s)` URL, a `text` part without a string `text` —
returns 400 with `code: "invalid_request_error"`. A request whose assembled prompt is empty (`content: ""`,
`content: []`, or a history with no user text) returns 400 `invalid_request_error` instead of an answer
to nothing. Streaming requests are rejected as JSON before any SSE frame is opened.

A trailing colon is part of the reply text, not markup. Only a colon run at the START of a line can
grow into a bare genui fence (`^:::`), so `Key details:` ends with its colon in both stream and
non-stream responses; a line-initial `::` is still withheld until it either completes a fence or is
dropped at flush.

### 7. Observability Headers & SSE Metadata

Responses from `POST /v1/chat/completions` carry diagnostic headers (also exposed to browser
clients through CORS `Access-Control-Expose-Headers`):

| Header | Meaning |
|---|---|
| `x-device-id` | Device identity used for the turn, or `rotated` after a non-stream tool retry moved to a fresh device. |
| `x-device-use-count` | The selected device's use count, including this request. |
| `x-device-max-uses` | Effective per-device limit resolved from `DEVICE_MAX_USES`. |
| `x-search-enabled` | Whether upstream web search was enabled for the turn. |
| `x-search-prompt-injected` | Whether the search-prompt instruction was injected. |
| `x-upstream-model` | Model slug reported by upstream (non-stream; `unknown` if not reported). |
| `x-used-web-search` | Whether the model actually ran upstream web search (non-stream). |
| `x-search-sources-count` | Number of web search sources used (non-stream). |
| `x-model-degraded` | Whether upstream fell back to a degraded/mini model (non-stream). |

Streaming responses send the device and search headers on the HTTP response and report the
turn-level signals in the `: meta` SSE comment right before `data: [DONE]`:

```text
: meta {"upstream_model":"gpt-6","used_web_search":false,"search_sources":0,"model_degraded":false}
```

SSE comments are ignored by spec-compliant parsers, so existing clients are unaffected.

---

## 🧪 Testing

The test suite contains **668 tests** covering citations, translations, client protocol, device pooling, SSE streaming, and Hono routing. CI runs the same suite, `tsc --noEmit`, and a `wrangler deploy --minify --dry-run` bundle-budget check (120 KiB) on every PR and on `main`:

```bash
# Run Vitest test suite
pnpm test

# Run TypeScript type check
pnpm exec tsc --noEmit
```

---

## 📋 Honest Limitations

- **Model Pass-through**: No name mapping. `model` is required: a missing, blank or non-string value is rejected with `400 invalid_request_error` (`param: "model"`) before any upstream call. Any supplied slug — including slugs the anonymous catalog does not contain, e.g. `gpt-4o` — is forwarded upstream verbatim and echoed back verbatim in the response `model` field. Read `GET /v1/models` for the real catalog.
- **Web Search ON by default**: requests send `forceUseSearch: true`; reply citations are auto-formatted as Markdown links. Per-request opt-out: `"search": false`.
- **Sampling Knobs**: Knobs like `temperature`, `top_p`, `seed` are accepted for client compatibility, but ignored by upstream.
- **Response-shape parameters are rejected, not ignored**: `n` and `logprobs` change the *structure* of the reply, so the single-session anonymous upstream cannot fake them. `n: 1` (or omission) is accepted; `n > 1` returns `400` with `param: "n"`, `code: "unsupported_parameter"`, and an illegal `n` (`0`, negative, fractional, non-number) returns `400` with `param: "n"`, `code: "invalid_request_error"`. `logprobs: true` returns `400` with `param: "logprobs"`, `code: "unsupported_parameter"`; a non-boolean `logprobs` is `400 invalid_request_error`; `top_logprobs` without `logprobs: false` is `400`. The same rule covers reply payload type: `response_format: {"type":"json_object"}` and `{"type":"json_schema",…}` return `400` with `param: "response_format"`, `code: "unsupported_parameter"` (the upstream has no JSON mode, so prose would fail the caller's own `JSON.parse`), while `{"type":"text"}` and omission are accepted; `modalities` naming `"audio"` is `400` with `param: "modalities"`, and any `audio` section is `400` with `param: "audio"` (no audio output), while `modalities: ["text"]` is accepted. All rejections happen before any upstream call, on both the streaming and non-streaming paths.
- **Multimodal**: Image parts are supported (re-uploaded to the anonymous file pipeline, ~10 uploads/day per pooled device, pooled automatically). Audio and other attachment types are stripped. Image upload throttling upstream is per-device; the device pool rotates on 429 automatically.
- **Tool calling**: implemented via a compiled system protocol (the anonymous upstream has no native tools API). On refusal-text replies the gateway transparently retries the turn on fresh devices (up to 3 attempts) for BOTH non-stream and stream requests — behavior is identical, and streaming clients no longer see degraded adherence. A reply that carries neither text nor a tool call is retried the same way: upstream ends the turn empty when its own web search returns nothing, and an empty 200 would end an agent loop with no output and no error. Requests with tools default `search` off (the upstream web tool can hijack tool-call turns); set `"search": true` to override. `tool_choice: "none"` disables tool-calling. A `tools` payload the gateway cannot compile is rejected with `400 invalid_request_error` (`param: "tools"`) before any upstream call, on both the streaming and non-streaming paths: `tools` must be an array, every entry must be an object whose `type` is `"function"` and that carries a non-empty name in `function.name` (or the shorthand top-level `name`), and `function.parameters` must be a JSON Schema object when present. Entries without a usable name used to be skipped silently, which switched the whole tool path off and answered a tool request with plain prose and no `tool_calls`. A well-formed list — including `parameters: null` for a tool with no arguments — is accepted unchanged. When the last message is a `role: "tool"` result and `search` is not `true`, a reply that ran `web.run` is a contract violation and is retried the same way. On every other turn `"search": false` is still only advisory: upstream may search on its own.
- **Regional Restrictions**: Requests originating from Cloudflare edge locations in unsupported countries (e.g. Hong Kong, China) may trigger OpenAI's regional 403 blocks. Deploying with location hints or Smart Placement resolves this.

---

## 📄 License & Disclaimer

MIT License.

This project is created for interoperability research and personal experimentation. It is not affiliated with or endorsed by OpenAI. Please use responsibly and do not abuse the service.
