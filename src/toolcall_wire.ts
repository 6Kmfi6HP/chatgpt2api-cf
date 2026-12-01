/**
 * Tool-call "request wiring" layer for the anonymous ChatGPT upstream.
 *
 * The /f/conversation DTO has no `tools` field (E-007), so the tool protocol
 * is compiled into a system message (src/toolcall.ts) and prepended to the
 * upstream messages array. This module bridges an extended OpenAI
 * chat-completions request to that DTO and translates tool-call replies back
 * into OpenAI assistant messages on the wire.
 */

import {
  buildToolProtocolSystemMessage,
  buildUpstreamMessages,
  selectSingleToolCall,
  stripGenuiMarkers,
  toOpenAIToolCalls,
  tryParseToolCall,
  tryParseTruncatedToolCall,
} from './toolcall';
import type { GenericMessage, SingleCallOptions, ToolDefinition, UpstreamMessage } from './toolcall';
import { buildAnonRequest, SEARCH_SYSTEM_PROMPT } from './translate';

/** OpenAI chat-completions request extended with the tool-calling fields. */
export interface WireToolCallRequest {
  model: string;
  messages: any[];
  stream?: boolean;
  /** Web-search toggle. Upstream forceUseSearch defaults to ON. */
  search?: boolean;
  /** Upstream `thinkingEffort`. */
  reasoning_effort?: string;
  /** Upstream `serviceTier`. */
  service_tier?: string;
  /** Upstream `oneOffModelOverride`. */
  one_off_model_override?: string;
  /** Upstream `systemHints`. */
  system_hints?: string[];
  /** Upstream `localFunctionNames`. */
  local_function_names?: string[];
  /** Upstream `mapSearchParams`. */
  map_search_params?: any;
  /**
   * Function tools. Accepts the OpenAI standard form
   * ({type:'function', function:{name,description,parameters}}) and the
   * shorthand form ({type:'function', name, description, parameters}).
   */
  tools?: Array<{
    type: 'function';
    function?: { name: string; description?: string; parameters?: Record<string, any> };
    name?: string;
    description?: string;
    parameters?: Record<string, any>;
  }>;
  tool_choice?: any;
  /**
   * OpenAI `parallel_tool_calls`. Default true (the model may return several
   * calls). `false` means the caller executes exactly one call this turn: the
   * protocol asks for one, and the gateway truncates any extra calls instead
   * of handing the client work it cannot run.
   */
  parallel_tool_calls?: boolean;
}

/**
 * Normalize the request's `tools` array into the canonical ToolDefinition
 * shape ({type:'function', function:{name,description,parameters}}),
 * accepting the OpenAI standard form and the top-level shorthand
 * ({type:'function', name, description, parameters}).
 * Entries without a usable name are skipped.
 */
export function normalizeToolDefinitions(req: WireToolCallRequest): ToolDefinition[] {
  const tools = req.tools;
  if (!Array.isArray(tools)) return [];
  const out: ToolDefinition[] = [];
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    const fn = t.function;
    const name =
      typeof fn?.name === 'string' && fn.name !== ''
        ? fn.name
        : typeof t.name === 'string'
          ? t.name
          : undefined;
    if (!name) continue;
    const description =
      typeof fn?.description === 'string'
        ? fn.description
        : typeof t.description === 'string'
          ? t.description
          : undefined;
    const parameters = fn?.parameters ?? t.parameters;
    out.push({
      type: 'function',
      function: {
        name,
        ...(description !== undefined ? { description } : {}),
        ...(parameters && typeof parameters === 'object' ? { parameters } : {}),
      },
    });
  }
  return out;
}

/**
 * Map raw request messages into the GenericMessage shape toolcall.ts expects.
 * OpenAI-style assistant tool_calls ({id,type,function:{name,arguments}}) are
 * normalized into the {name,arguments} form its serializer understands.
 */
function toGenericMessages(messages: any[]): GenericMessage[] {
  const out: GenericMessage[] = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    // `developer` is OpenAI's replacement for `system`; the upstream has only
    // one system channel, so it compiles to a system frame here as it does on
    // the plain path (flattenMessages). Leaving it out of this list dropped the
    // instruction into the user turn.
    const role: GenericMessage['role'] =
      m.role === 'developer'
        ? 'system'
        : m.role === 'system' || m.role === 'user' || m.role === 'assistant' || m.role === 'tool'
          ? m.role
          : 'user';
    const g: GenericMessage = { role, content: m.content ?? '' };
    if (typeof m.name === 'string') g.name = m.name;
    if (typeof m.tool_call_id === 'string') g.tool_call_id = m.tool_call_id;
    if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      g.tool_calls = m.tool_calls
        .filter((tc: any) => tc && typeof tc === 'object')
        .map((tc: any) => ({
          name:
            typeof tc.name === 'string'
              ? tc.name
              : typeof tc.function?.name === 'string'
                ? tc.function.name
                : '',
          arguments:
            typeof tc.arguments === 'string'
              ? tc.arguments
              : typeof tc.function?.arguments === 'string'
                ? tc.function.arguments
                : '',
        }));
    }
    out.push(g);
  }
  return out;
}

/**
 * True when the gateway should prepend `SEARCH_SYSTEM_PROMPT` to guide the
 * upstream model toward searching and verifying facts against retrieved sources.
 * Skipped when search is disabled, when caller tools are active, or when the
 * turn answers a supplied `role: "tool"` result (`mustAnswerFromToolResult`).
 */
export function shouldInjectSearchPrompt(
  req: WireToolCallRequest,
  hasTools: boolean,
  searchEnabled: boolean
): boolean {
  if (!searchEnabled || hasTools) return false;
  const msgs = req?.messages;
  if (
    Array.isArray(msgs) &&
    msgs.length > 0 &&
    msgs[msgs.length - 1]?.role === 'tool' &&
    req.search !== true
  ) {
    return false;
  }
  return true;
}

/** Build the tool protocol system message as an upstream frame. */
function toolProtocolFrame(
  tools: ToolDefinition[],
  toolChoice?: WireToolCallRequest['tool_choice'],
  parallelToolCalls?: boolean
): UpstreamMessage {
  return {
    author: { role: 'system' },
    content: {
      content_type: 'text',
      parts: [
        buildToolProtocolSystemMessage(tools, toolChoice, {
          singleCall: parallelToolCalls === false,
        }),
      ],
    },
  };
}

/** Build the web-search policy system message as an upstream frame. */
function searchPolicyFrame(): UpstreamMessage {
  return {
    author: { role: 'system' },
    content: {
      content_type: 'text',
      parts: [SEARCH_SYSTEM_PROMPT],
    },
  };
}

/**
 * Build the authoritative-tool-result system message for a turn that answers a
 * supplied `role:"tool"` result without declaring `tools` (the final synthesis
 * call in many agent loops).
 *
 * The tools path gets this rule from the compiled tool protocol frame, but a
 * no-tools turn has no such frame: the upstream model then ran its own web
 * search and replaced the caller's result with fresh web data under a 200 (see
 * #69). `forceUseSearch:false` alone is advisory, so the rule must also be
 * stated in the prompt, exactly as the tool protocol states it.
 */
function toolResultPolicyFrame(): UpstreamMessage {
  return {
    author: { role: 'system' },
    content: {
      content_type: 'text',
      parts: [
        [
          '[TOOL RESULT - AUTHORITATIVE]',
          'The latest message is a tool result supplied by the caller\'s tool engine. It is the authoritative, current answer for what it covers. Answer from it directly.',
          'Do NOT run a web search on this turn. Never replace, verify, or update the tool result with your own knowledge or web data — not even for real-time data such as weather, prices, or news.',
        ].join('\n'),
      ],
    },
  };
}

/**
 * Build the full anonymous upstream DTO for a request that carries tools.
 *
 * - The conversation comes from req.messages via buildUpstreamMessages
 *   (system messages are preserved; tool results keep author.name). The tool
 *   protocol system message, when tools are present, is inserted at index 0;
 *   otherwise, when web search is active, the search policy system message is
 *   inserted at index 0.
 * - `prompt` is only the placeholder for buildAnonRequest's default user
 *   message; it is overridden by req.messages whenever any are provided.
 * - When opts.messageContent is set (multimodal), it replaces the content of
 *   the last user message. A history with no user frame at all (an agent loop
 *   shaped `assistant(tool_calls)` + `role:"tool"` that carries the screenshot)
 *   gets one appended carrier user frame instead: the attachment has already
 *   been uploaded by the caller, and dropping the pointer would answer a
 *   question about a picture the model never received under a 200.
 * - search/reasoning_effort/service_tier/one_off_model_override/system_hints/
 *   local_function_names/map_search_params and opts.attachmentMimeTypes are
 *   passed through to buildAnonRequest options verbatim.
 */
export function buildAnonRequestBodyWithTools(
  req: WireToolCallRequest,
  opts: {
    prompt: string;
    messageContent?: Record<string, any>;
    attachmentMimeTypes?: string[];
    injectSearchPrompt?: boolean;
  }
): Record<string, any> {
  const tools = normalizeToolDefinitions(req);

  const dto = buildAnonRequest(req.model ?? '', opts.prompt, {
    // Tool requests default search OFF: the upstream web tool competes with
    // tool-calling and breaks the reply convention. Explicit search=true opts in.
    search: req.search ?? false,
    thinkingEffort: req.reasoning_effort,
    serviceTier: req.service_tier,
    oneOffModelOverride: req.one_off_model_override,
    systemHints: req.system_hints,
    localFunctionNames: req.local_function_names,
    mapSearchParams: req.map_search_params,
    attachmentMimeTypes: opts.attachmentMimeTypes,
  });

  const rawMessages = Array.isArray(req.messages) ? req.messages : [];
  let messages: UpstreamMessage[] = buildUpstreamMessages(toGenericMessages(rawMessages));
  if (messages.length === 0) {
    // No caller messages: keep buildAnonRequest's prompt-placeholder user message.
    messages = dto.messages as UpstreamMessage[];
  }
  // tool_choice:"none" opts out of tool-calling entirely: no protocol frame
  // is prepended (mirrors the handler's hasTools gate and StreamProcessor's
  // toolCallState gate).
  const hasToolProtocol = tools.length > 0 && req.tool_choice !== 'none';
  const useSearchPrompt =
    opts.injectSearchPrompt !== undefined
      ? opts.injectSearchPrompt
      : shouldInjectSearchPrompt(req, false, dto.forceUseSearch === true);
  // A tool-result turn answered without a tool protocol frame: state the
  // authoritative-result rule in the prompt too, because `forceUseSearch:false`
  // is only advisory upstream and the model otherwise ran its own search.
  const answersToolResult =
    rawMessages.length > 0 &&
    rawMessages[rawMessages.length - 1]?.role === 'tool' &&
    req.search !== true;
  if (hasToolProtocol) {
    messages = [toolProtocolFrame(tools, req.tool_choice, req.parallel_tool_calls), ...messages];
  } else if (answersToolResult) {
    messages = [toolResultPolicyFrame(), ...messages];
  } else if (useSearchPrompt) {
    messages = [searchPolicyFrame(), ...messages];
  }

  if (opts.messageContent && typeof opts.messageContent === 'object') {
    let merged = false;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].author.role === 'user') {
        messages[i] = {
          ...messages[i],
          content: opts.messageContent as UpstreamMessage['content'],
        };
        merged = true;
        break;
      }
    }
    // No user frame to carry the attachment. It is already uploaded (and
    // quota-charged) by the caller, so discarding the pointer would answer a
    // question about a picture the model never received while the client read
    // a 200. Append a carrier frame instead, keeping the replayed history and
    // its frame order untouched.
    if (!merged) {
      messages = [
        ...messages,
        {
          author: { role: 'user' },
          content: opts.messageContent as UpstreamMessage['content'],
        },
      ];
    }
  }

  dto.messages = messages;
  return dto;
}

/** Convenience: true when the reply parses as our tool-call convention. */
export function isToolCallResponseText(text: string): boolean {
  return tryParseToolCall(stripGenuiMarkers(text)) !== null;
}

/**
 * Convert a complete (non-streaming) model reply into an OpenAI assistant
 * message carrying tool_calls (content=null), or null when the reply is
 * plain text.
 */
export function buildToolCallsChatMessage(
  text: string,
  opts?: SingleCallOptions
): {
  role: 'assistant';
  content: string | null;
  tool_calls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
} | null {
  const cleaned = stripGenuiMarkers(text);
  // A limit (max_tokens / stop) can cut the payload mid-JSON; the calls the
  // model already emitted are still real, so salvage them instead of shipping
  // the gateway's own protocol prefix as assistant content.
  const parsed = tryParseToolCall(cleaned) ?? tryParseTruncatedToolCall(cleaned);
  if (!parsed || parsed.length === 0) return null;
  const calls = opts?.singleCall ? selectSingleToolCall(parsed, opts.preferredName) : parsed;
  return { role: 'assistant', content: null, tool_calls: toOpenAIToolCalls(calls) };
}

/** Extract the tool name from an upstream message frame (role=tool only). */
export function extractToolNameFromUpstreamMessage(msg: any): string | null {
  if (!msg || typeof msg !== 'object') return null;
  const author = msg.author;
  if (!author || typeof author !== 'object') return null;
  if (author.role !== 'tool') return null;
  return typeof author.name === 'string' && author.name !== '' ? author.name : null;
}
