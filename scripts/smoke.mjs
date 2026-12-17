#!/usr/bin/env node
/**
 * Deterministic live-upstream smoke & contract regression suite for chatgpt2api-cf.
 * Zero external dependencies (Node 18+ built-in fetch & zlib).
 *
 * Exit codes:
 *   0 - all checks passed
 *   1 - contract/behavior check failed
 *   2 - upstream unavailable (429/403/5xx/timeout on core chat)
 *
 * Usage:
 *   node scripts/smoke.mjs --base http://127.0.0.1:8790 [--quick] [--model auto] [--json]
 */

import zlib from 'node:zlib';

function parseArgs(argv) {
  const opts = {
    base: 'http://127.0.0.1:8790',
    apiKey: process.env.API_KEY || 'smoke-test',
    model: 'auto',
    quick: false,
    timeoutMs: 60_000,
    retries: 2,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base' && argv[i + 1]) opts.base = argv[++i].replace(/\/+$/, '');
    else if (a === '--api-key' && argv[i + 1]) opts.apiKey = argv[++i];
    else if (a === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (a === '--quick') opts.quick = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = Number(argv[++i]);
    else if (a === '--retries' && argv[i + 1]) opts.retries = Math.max(1, Number(argv[++i]));
  }
  return opts;
}

// --- CRC32-valid solid-color PNG generator (prevents upstream image_parse_error) ---
const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function makeSolidPngDataUrl(width, height, r, g, b) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    const off = y * rowSize;
    raw[off] = 0; // filter None
    for (let x = 0; x < width; x++) {
      raw[off + 1 + x * 3] = r;
      raw[off + 2 + x * 3] = g;
      raw[off + 3 + x * 3] = b;
    }
  }
  const idat = zlib.deflateSync(raw);
  const png = Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

function hasArtifactLeak(text) {
  if (!text) return null;
  if (/[\ue200-\ue202]/.test(text)) return 'PUA character leak';
  if (/^:::/m.test(text)) return 'bare ::: fence leak';
  if (/\]\(\s*\[/.test(text)) return 'nested citation link ]( [ leak';
  return null;
}

class UpstreamUnavailableError extends Error {
  constructor(msg) {
    super(msg);
    this.name = 'UpstreamUnavailableError';
  }
}

async function httpReq(opts, method, reqPath, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    const headers = { Authorization: `Bearer ${opts.apiKey}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const resp = await fetch(`${opts.base}${reqPath}`, {
      method,
      headers,
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
      signal: controller.signal,
    });
    const text = await resp.text();
    return { status: resp.status, headers: resp.headers, text };
  } catch (err) {
    throw new UpstreamUnavailableError(`network/timeout on ${reqPath}: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

function checkUpstreamFailure(res, label) {
  if (res.status === 429 || res.status === 403 || res.status >= 500) {
    throw new UpstreamUnavailableError(`${label}: HTTP ${res.status}: ${res.text.slice(0, 180)}`);
  }
}

async function checkHealth(opts) {
  const res = await httpReq(opts, 'GET', '/health');
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const j = JSON.parse(res.text);
  if (j.status !== 'ok') throw new Error(`status=${j.status}`);
  return `pool=${j.poolDevicesCount ?? 'hidden'}`;
}

async function checkModels(opts) {
  const res = await httpReq(opts, 'GET', '/v1/models');
  checkUpstreamFailure(res, 'models');
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const j = JSON.parse(res.text);
  if (j.object !== 'list' || !Array.isArray(j.data) || j.data.length === 0) {
    throw new Error(`invalid model list: ${res.text.slice(0, 120)}`);
  }
  return `count=${j.data.length}`;
}

async function checkNonStreamBasic(opts) {
  const res = await httpReq(opts, 'POST', '/v1/chat/completions', {
    model: opts.model,
    search: false,
    messages: [{ role: 'user', content: 'Reply with exactly: SMOKE-OK' }],
  });
  checkUpstreamFailure(res, 'nonstream_basic');
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${res.text.slice(0, 160)}`);
  const j = JSON.parse(res.text);
  const content = j?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('empty content');
  const leak = hasArtifactLeak(content);
  if (leak) throw new Error(leak);
  if (!j.usage || typeof j.usage.total_tokens !== 'number') throw new Error('missing usage');
  return `model=${res.headers.get('x-upstream-model') || '?'} len=${content.length}`;
}

async function checkStreamShape(opts) {
  const res = await httpReq(opts, 'POST', '/v1/chat/completions', {
    model: opts.model,
    search: false,
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: 'user', content: 'Reply with exactly: STREAM-OK' }],
  });
  checkUpstreamFailure(res, 'stream_shape');
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${res.text.slice(0, 160)}`);
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('text/event-stream')) throw new Error(`unexpected content-type: ${ct}`);

  let doneCount = 0;
  let finishFrames = 0;
  let usageFrames = 0;
  let content = '';
  const dataPayloads = [];

  for (const rawLine of res.text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') {
      doneCount++;
      continue;
    }
    const chunk = JSON.parse(payload);
    dataPayloads.push(chunk);
    if (Array.isArray(chunk.choices) && chunk.choices.length > 0) {
      const ch = chunk.choices[0];
      if (typeof ch.delta?.content === 'string') content += ch.delta.content;
      if (ch.finish_reason !== null && ch.finish_reason !== undefined) finishFrames++;
      if (chunk.usage) throw new Error('usage attached to non-empty choices chunk');
    } else if (Array.isArray(chunk.choices) && chunk.choices.length === 0 && chunk.usage) {
      usageFrames++;
    }
  }

  if (doneCount !== 1) throw new Error(`expected 1 [DONE], got ${doneCount}`);
  if (finishFrames !== 1) throw new Error(`expected 1 finish_reason frame, got ${finishFrames}`);
  if (usageFrames !== 1) throw new Error(`expected 1 choices:[] usage frame, got ${usageFrames}`);
  if (!content.trim()) throw new Error('empty streamed content');
  const leak = hasArtifactLeak(content);
  if (leak) throw new Error(leak);
  return `chunks=${dataPayloads.length} done=1 finish=1 usage=1`;
}

async function checkErrorContract(opts) {
  const cases = [
    { name: 'empty_messages', body: { model: opts.model, messages: [] } },
    { name: 'missing_model', body: { messages: [{ role: 'user', content: 'hi' }] } },
    {
      name: 'orphan_tool',
      body: {
        model: opts.model,
        messages: [{ role: 'tool', tool_call_id: 'call_missing', content: '{"ok":true}' }],
      },
    },
    {
      name: 'non_bool_stream',
      body: { model: opts.model, stream: 'false', messages: [{ role: 'user', content: 'hi' }] },
    },
    {
      name: 'stream_invalid_returns_json_400',
      body: {
        model: opts.model,
        stream: true,
        messages: [{ role: 'tool', tool_call_id: 'call_missing', content: 'x' }],
      },
      expectJson: true,
    },
  ];

  for (const tc of cases) {
    const res = await httpReq(opts, 'POST', '/v1/chat/completions', tc.body);
    if (res.status !== 400) {
      throw new Error(`${tc.name}: expected 400, got ${res.status} (${res.text.slice(0, 120)})`);
    }
    const ct = res.headers.get('content-type') || '';
    if (tc.expectJson && !ct.includes('application/json')) {
      throw new Error(`${tc.name}: expected JSON error, got content-type=${ct}`);
    }
    const parsed = JSON.parse(res.text);
    if (!parsed?.error?.type) throw new Error(`${tc.name}: missing OpenAI error shape`);
  }
  return `${cases.length}/${cases.length} returned 400`;
}

async function checkMultiTurn(opts) {
  const code = 'ORBIT-4729';
  const res = await httpReq(opts, 'POST', '/v1/chat/completions', {
    model: opts.model,
    search: false,
    messages: [
      { role: 'user', content: `Remember this exact codeword: ${code}. Just acknowledge.` },
      { role: 'assistant', content: `Got it, I will remember ${code}.` },
      { role: 'user', content: 'What is 2 + 2?' },
      { role: 'assistant', content: '4' },
      { role: 'user', content: 'Repeat the exact codeword from my first message.' },
    ],
  });
  checkUpstreamFailure(res, 'multi_turn');
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const text = JSON.parse(res.text)?.choices?.[0]?.message?.content || '';
  if (!text.includes(code)) throw new Error(`codeword ${code} missing in reply: ${text.slice(0, 140)}`);
  return `recalled ${code}`;
}

async function checkToolCallRequired(opts) {
  const tools = [
    {
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Get current weather for a city',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
    },
  ];
  let lastErr = '';
  for (let i = 0; i < opts.retries; i++) {
    const res = await httpReq(opts, 'POST', '/v1/chat/completions', {
      model: opts.model,
      tools,
      tool_choice: 'required',
      messages: [{ role: 'user', content: 'Check the weather in Paris.' }],
    });
    checkUpstreamFailure(res, 'tool_call_required');
    if (res.status !== 200) {
      lastErr = `HTTP ${res.status}`;
      continue;
    }
    const j = JSON.parse(res.text);
    const ch = j?.choices?.[0];
    const tc = ch?.message?.tool_calls?.[0];
    if (ch?.finish_reason === 'tool_calls' && tc?.function?.name === 'get_weather') {
      JSON.parse(tc.function.arguments);
      return `attempt=${i + 1} fn=${tc.function.name}`;
    }
    lastErr = `finish=${ch?.finish_reason} content=${String(ch?.message?.content || '').slice(0, 80)}`;
  }
  throw new Error(`failed after ${opts.retries} tries (${lastErr})`);
}

async function checkToolResultAuthoritative(opts) {
  const res = await httpReq(opts, 'POST', '/v1/chat/completions', {
    model: opts.model,
    messages: [
      { role: 'user', content: 'What is the weather in Tokyo right now?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_smoke_1',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"Tokyo"}' },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_smoke_1',
        name: 'get_weather',
        content: '{"city":"Tokyo","temp_c":-17,"condition":"heavy_snow_smoke_test"}',
      },
    ],
  });
  checkUpstreamFailure(res, 'tool_result_authoritative');
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const usedWeb = res.headers.get('x-used-web-search');
  if (usedWeb === 'true') throw new Error('upstream ran web search on authoritative tool-result turn');
  const text = JSON.parse(res.text)?.choices?.[0]?.message?.content || '';
  if (!text.includes('-17')) throw new Error(`tool result -17 not used: ${text.slice(0, 140)}`);
  return `used_web=${usedWeb}`;
}

async function checkVisionDataUrl(opts) {
  const redPng = makeSolidPngDataUrl(8, 8, 220, 20, 20);
  const res = await httpReq(opts, 'POST', '/v1/chat/completions', {
    model: opts.model,
    search: false,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What single color is this solid image? Reply with one word.' },
          { type: 'image_url', image_url: { url: redPng } },
        ],
      },
    ],
  });
  checkUpstreamFailure(res, 'vision_data_url');
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${res.text.slice(0, 160)}`);
  const text = JSON.parse(res.text)?.choices?.[0]?.message?.content || '';
  if (!/(red|红|crimson)/i.test(text)) {
    throw new Error(`expected red recognition, got: ${text.slice(0, 120)}`);
  }
  return `reply=${text.trim().slice(0, 30)}`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const suite = [
    ['health', checkHealth],
    ['models', checkModels],
    ['error_contract', checkErrorContract],
    ['nonstream_basic', checkNonStreamBasic],
    ['stream_shape', checkStreamShape],
    ...(opts.quick
      ? []
      : [
          ['multi_turn', checkMultiTurn],
          ['tool_call_required', checkToolCallRequired],
          ['tool_result_authoritative', checkToolResultAuthoritative],
          ['vision_data_url', checkVisionDataUrl],
        ]),
  ];

  const results = [];
  let upstreamUnavailable = false;
  let failed = 0;

  for (const [name, fn] of suite) {
    const t0 = Date.now();
    try {
      const detail = await fn(opts);
      results.push({ name, ok: true, ms: Date.now() - t0, detail });
    } catch (err) {
      const isUpstream = err instanceof UpstreamUnavailableError;
      if (isUpstream) upstreamUnavailable = true;
      failed++;
      results.push({ name, ok: false, ms: Date.now() - t0, upstreamUnavailable: isUpstream, error: err.message });
      if (isUpstream && name === 'nonstream_basic') break;
    }
  }

  const passed = results.filter((r) => r.ok).length;
  const summary = {
    base: opts.base,
    mode: opts.quick ? 'quick' : 'full',
    passed,
    failed,
    total: results.length,
    upstreamUnavailable,
    results,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    for (const r of results) {
      console.log(
        `${r.ok ? 'PASS' : 'FAIL'} [${r.name}] (${r.ms}ms) ${r.ok ? r.detail : r.error}`
      );
    }
    console.log(
      `SMOKE_${failed === 0 ? 'OK' : upstreamUnavailable ? 'UPSTREAM_UNAVAILABLE' : 'FAIL'}: ${passed}/${results.length} passed (${summary.mode})`
    );
  }

  if (failed === 0) process.exit(0);
  if (upstreamUnavailable) process.exit(2);
  process.exit(1);
}

main();
