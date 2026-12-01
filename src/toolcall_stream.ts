import {
  isTruncatedToolCallPrefix,
  MAX_PARSE_LENGTH,
  tryParseToolCall,
  tryParseTruncatedToolCall,
  stripGenuiMarkers,
  selectSingleToolCall,
  type ParsedToolCall,
} from './toolcall';

/**
 * Streaming tool-call detection for the OpenAI-compatible gateway.
 *
 * Strategy = bounded-delay判定. The gateway feeds every cumulative upstream
 * snapshot (full text so far, not increments). The detector buffers while the
 * text could still resolve into the single-line tool-call JSON convention and
 * flushes as soon as it is provably a plain reply.
 */

// Must match the non-stream parser's own limit: a reply the parser accepts as a
// tool call (up to MAX_PARSE_LENGTH) must be held here until it resolves too.
// A smaller window flushed large calls as plain content (see
// [audit:stream-large-toolcall-flushed]).
export const DEFAULT_MAX_TOOLCALL_BUFFER = MAX_PARSE_LENGTH;

export interface DetectorDecision {
  decision: 'buffer' | 'flush' | 'emit_tool_calls';
  toolCalls?: ParsedToolCall[];
  text?: string;
}

/**
 * Classify an accumulated reply that opens with a backtick run.
 *
 * `tryParseToolCall` accepts a tool call wrapped in either a ```json fence or
 * a bare ``` fence (the language tag is optional in its `extractJsonCandidate`
 * regex), so the detector must hold both forms. Anything else that opens with
 * a backtick — inline code, a ```` ```python ```` block, a ```` ```js ````
 * block — is ordinary content and is flushed immediately.
 *
 * Returns:
 *  - `candidate` — a fenced tool call in progress (or a bare fence whose first
 *    content line starts with `{`); keep buffering until it resolves.
 *  - `pending` — too little text to decide yet (a partial opener such as `` ` ``,
 *    ```` ``` ````, ```` ```j ````); keep buffering.
 *  - `reject` — provably not a tool-call fence; flush as content.
 */
function classifyBacktickOpener(trimmed: string): 'candidate' | 'pending' | 'reject' {
  let i = 0;
  while (i < trimmed.length && trimmed[i] === '`') i++;
  if (i === 0) return 'reject';
  // A run shorter than three backticks is a fence opener only while nothing
  // else has terminated the run; otherwise it is inline code.
  if (i < 3) return i === trimmed.length ? 'pending' : 'reject';
  // Four or more backticks is not a form extractJsonCandidate recognises.
  if (i > 3) return 'reject';

  const rest = trimmed.slice(3);
  if (rest === '') return 'pending';
  // ```json ...```: a prefix of "json" is pending so a snapshot that splits
  // the tag never flushes prematurely; the tag must end at whitespace.
  if (rest.startsWith('json')) {
    const after = rest.slice(4);
    if (after === '') return 'pending';
    return /^[ \t\r\n]/.test(after) ? 'candidate' : 'reject';
  }
  if ('json'.startsWith(rest)) return 'pending';

  // Bare fence: everything between the backticks and the first newline must be
  // horizontal whitespace. A non-whitespace opener line (```python, ```js, …)
  // can never be a tool-call fence.
  const nl = rest.indexOf('\n');
  if (nl < 0) return /^[ \t\r]*$/.test(rest) ? 'pending' : 'reject';
  if (!/^[ \t\r]*$/.test(rest.slice(0, nl))) return 'reject';
  const body = rest.slice(nl + 1);
  const firstLine = body
    .split('\n')
    .map((line) => line.trimStart())
    .find((line) => line.trim() !== '');
  if (firstLine === undefined) return 'pending';
  return firstLine.startsWith('{') ? 'candidate' : 'reject';
}

export class ToolCallStreamDetector {
  private readonly maxBuffer: number;
  private flushed = false;
  private emitted = false;
  /** Latest accumulated text, kept so finalize() can release a stuck buffer. */
  private lastText = '';

  constructor(options?: { maxBuffer?: number }) {
    const mb = options?.maxBuffer;
    this.maxBuffer =
      typeof mb === 'number' && Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_MAX_TOOLCALL_BUFFER;
  }

  feed(accumulatedText: string): DetectorDecision {
    this.lastText = accumulatedText;

    if (this.flushed || this.emitted) {
      return { decision: 'flush', text: '' };
    }

    const raw = accumulatedText;
    const trimmed = raw.trim();

    // Empty / whitespace-only: keep buffering (nothing decidable yet).
    if (trimmed.length === 0) {
      return { decision: 'buffer' };
    }

    // Fast rejection: a plain reply never opens with { or a fenced tool call.
    // The fence may be ```json (the documented form) or a bare ``` (which
    // tryParseToolCall also accepts); a partial opener is held until it can be
    // classified. Everything else is ordinary content.
    const firstChar = trimmed[0];
    if (firstChar === '`') {
      if (classifyBacktickOpener(trimmed) === 'reject') {
        this.flushed = true;
        return { decision: 'flush', text: raw };
      }
    } else if (firstChar !== '{') {
      this.flushed = true;
      return { decision: 'flush', text: raw };
    }

    // Oversize: beyond what tryParseToolCall would ever accept, so it cannot
    // resolve into a tool call — flush as plain text.
    if (raw.length > this.maxBuffer) {
      this.flushed = true;
      return { decision: 'flush', text: raw };
    }

    // Try a complete parse. tryParseToolCall only succeeds on full JSON.
    const cleaned = stripGenuiMarkers(raw);
    const parsed = tryParseToolCall(cleaned);
    if (parsed) {
      this.emitted = true;
      return { decision: 'emit_tool_calls', toolCalls: parsed };
    }

    // Incomplete JSON: keep buffering while small enough.
    return { decision: 'buffer' };
  }

  /**
   * Terminal decision once no more snapshots can arrive.
   *
   * `feed` may only ever answer "buffer" for text it cannot resolve: a plain
   * JSON reply that is not the tool-call convention ("{"answer": 42}") parses
   * to null forever, and nothing else triggers a decision before the turn
   * ends. Buffering is a withholding optimization for content that MIGHT turn
   * into a tool call — it must never outlive the turn, or the whole reply is
   * dropped from a 200 response. So the held text is released as content.
   */
  finalize(): DetectorDecision {
    if (this.flushed || this.emitted) {
      return { decision: 'flush', text: '' };
    }
    this.flushed = true;
    return { decision: 'flush', text: this.lastText };
  }
}


export interface StreamEmit {
  delta?: Record<string, any>;
  finish_reason?: 'stop' | 'length' | 'tool_calls' | null;
}

/** Random [a-zA-Z0-9] string of length n via crypto (Workers-safe). */
function randToken(n: number): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(n);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < n; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < n; i++) out += chars[bytes[i] % chars.length];
  return out;
}

function newCallId(): string {
  return 'call_' + randToken(22);
}

/**
 * Full integration state machine for the gateway StreamProcessor. Feed each
 * cumulative upstream snapshot; receive ready-to-send OpenAI chunks.
 */
export class ToolCallStreamState {
  public emittedToolCalls = false;
  public flushing = false;
  public lastEmittedLen = 0;
  /** True once held protocol bytes were dropped instead of shipped as content. */
  public suppressedProtocol = false;
  /** True once calls were salvaged from a payload a cut left unfinished. */
  public truncatedSalvage = false;
  private detector: ToolCallStreamDetector;
  /** Latest cumulative snapshot, so finalize() can release what feed() held. */
  private lastAccumulated = '';
  private readonly singleCall: boolean;
  private readonly preferredName: string | null;

  constructor(options?: { maxBuffer?: number; singleCall?: boolean; preferredName?: string | null }) {
    this.detector = new ToolCallStreamDetector(options);
    this.singleCall = options?.singleCall === true;
    this.preferredName = options?.preferredName ?? null;
  }

  feed(accumulated: string): StreamEmit[] {
    this.lastAccumulated = accumulated;
    const decision = this.detector.feed(accumulated);

    if (decision.decision === 'buffer') {
      return [];
    }

    if (decision.decision === 'flush') {
      return this.emitContent(accumulated);
    }

    // emit_tool_calls
    return this.toolCallEmits(decision.toolCalls ?? []);
  }

  /** Turn parsed calls into indexed tool_calls deltas (single-call aware). */
  private toolCallEmits(parsed: ParsedToolCall[]): StreamEmit[] {
    this.emittedToolCalls = parsed.length > 0;
    this.flushing = true;
    const out: StreamEmit[] = [];
    // The accumulated text IS the tool-call JSON — never leak it as content.
    // (Any stray leading prose would have triggered 'flush' earlier.)
    // parallel_tool_calls:false keeps one call; indexes restart at 0 so the
    // client sees a single, contiguous call rather than a gap.
    const calls = this.singleCall ? selectSingleToolCall(parsed, this.preferredName) : parsed;
    calls.forEach((c, i) => {
      out.push({
        delta: {
          tool_calls: [
            {
              index: i,
              id: newCallId(),
              type: 'function',
              function: { name: c.name, arguments: c.arguments },
            },
          ],
        },
      });
    });
    return out;
  }

  /**
   * Decide what `feed` still holds once no later snapshot can resolve it: the
   * turn ended (a limit fired, or upstream closed the stream) while the text
   * could still have become a tool call. Recoverable calls become tool_calls
   * deltas, an unrecoverable protocol prefix is dropped (it is the gateway's
   * own carrier, not an answer — see [audit:truncated-tool-json-leak]), and a
   * held plain JSON answer is content the turn merely cut short.
   */
  releaseHeld(accumulated: string): StreamEmit[] {
    if (this.emittedToolCalls || this.flushing) return [];
    this.flushing = true;
    const held = accumulated.slice(this.lastEmittedLen);
    this.lastEmittedLen = accumulated.length;
    if (isTruncatedToolCallPrefix(held)) {
      const calls = tryParseTruncatedToolCall(held) ?? [];
      if (calls.length > 0) {
        this.truncatedSalvage = true;
        return this.toolCallEmits(calls);
      }
      this.suppressedProtocol = true;
      return [];
    }
    return held ? [{ delta: { content: held } }] : [];
  }

  /**
   * Terminal drain for the turn. `feed` withholds text that might still resolve
   * into the tool-call convention; when the turn ends unresolved (a plain JSON
   * reply such as `{"answer": 42}`) that withheld text is real assistant
   * content and must be emitted, not discarded.
   */
  finalize(): StreamEmit[] {
    return this.releaseHeld(this.lastAccumulated);
  }

  /** Emit the not-yet-sent suffix of `accumulated` as one content delta. */
  private emitContent(accumulated: string): StreamEmit[] {
    this.flushing = true;
    // After tool calls were emitted the accumulated text is the tool-call
    // JSON itself — never leak it as content.
    if (this.emittedToolCalls) {
      this.lastEmittedLen = accumulated.length;
      return [];
    }
    if (accumulated.length > this.lastEmittedLen) {
      const delta = accumulated.slice(this.lastEmittedLen);
      this.lastEmittedLen = accumulated.length;
      return [{ delta: { content: delta } }];
    }
    return [];
  }

  /** Finish reason for the gateway flush stage. */
  finishReason(): 'tool_calls' | 'stop' {
    return this.emittedToolCalls ? 'tool_calls' : 'stop';
  }
}
