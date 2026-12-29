/**
 * Provider-neutral types for the "Ask" assistant. Nothing here knows about a
 * specific vendor; adapters in ./providers translate to and from these.
 */

export type ProviderId = 'anthropic' | 'openai-compatible';

/** How much effort an answer gets: more lookups, longer answers, and deeper reasoning where the model supports it. */
export type AskEffort = 'low' | 'medium' | 'high';
export const ASK_EFFORTS: readonly AskEffort[] = ['low', 'medium', 'high'];

export interface AskSettings {
  /**
   * Whether the assistant is shown. On by default in the local app; it only answers once
   * a provider is connected. Turning it off hides it and stops all requests.
   */
  enabled: boolean;
  /**
   * True once the user connected a provider after being told what is sent. A model on
   * this computer needs no consent because nothing leaves it.
   */
  consented: boolean;
  provider: ProviderId;
  /** Required for `openai-compatible`; optional gateway override for Anthropic. */
  baseUrl: string;
  model: string;
  /** Models used before with a provider that has no fixed list, newest first. */
  recentModels: string[];
  /** Answer depth chosen in the composer. The budgets below are ceilings it cannot exceed. */
  effort: AskEffort;
  /** Hard ceiling on estimated input tokens for one request. */
  maxInputTokens: number;
  maxOutputTokens: number;
  /** Tool-use rounds per question before the model must answer. */
  maxToolRounds: number;
  /** Estimated + reported tokens allowed per browser session; 0 means no limit. */
  sessionTokenBudget: number;
  rememberKey: boolean;
  /** Which provider and address the saved key belongs to, so it is never sent elsewhere. */
  keyScope: string;
}

export const DEFAULT_ASK_SETTINGS: AskSettings = {
  enabled: true,
  consented: false,
  provider: 'anthropic',
  baseUrl: '',
  model: 'claude-haiku-5-5',
  recentModels: [],
  effort: 'medium',
  maxInputTokens: 24_000,
  maxOutputTokens: 4_000,
  maxToolRounds: 8,
  sessionTokenBudget: 200_000,
  rememberKey: false,
  keyScope: '',
};

export interface JsonSchemaObject {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchemaObject;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** Set when the provider returned arguments that were not valid JSON. */
  malformed?: boolean;
}

export interface ToolResult {
  callId: string;
  name: string;
  content: string;
  isError: boolean;
}

export type ChatMessage =
  | { role: 'user'; content: string }
  | {
    role: 'assistant';
    content: string;
    toolCalls: ToolCall[];
    /** Provider-native blocks, replayed verbatim (some models require it). */
    raw?: unknown;
  }
  | { role: 'tool'; results: ToolResult[] };

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  /** Input tokens served from the provider's prompt cache. */
  cachedInputTokens: number;
  /** Input tokens written to the cache on this call. */
  cacheWriteTokens: number;
}

export const EMPTY_USAGE: LlmUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 };

export function addUsage(left: LlmUsage, right: LlmUsage): LlmUsage {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
  };
}

export interface LlmRequest {
  system: string;
  tools: ToolSpec[];
  /**
   * 'none' keeps the tool definitions in the request but forbids calling them.
   * The final "answer now" round needs this: the history still contains tool
   * calls and results, and providers reject those without tool definitions.
   */
  toolChoice?: 'auto' | 'none';
  messages: ChatMessage[];
  maxOutputTokens: number;
  /** Answer depth; each provider maps it to what its models accept, or ignores it. */
  effort?: AskEffort;
  signal?: AbortSignal;
}

export type LlmStopReason = 'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';

export interface LlmTurn {
  text: string;
  toolCalls: ToolCall[];
  usage: LlmUsage;
  stopReason: LlmStopReason;
  raw?: unknown;
}

export interface LlmProvider {
  readonly id: ProviderId;
  complete(request: LlmRequest): Promise<LlmTurn>;
}

export type AskErrorCode =
  | 'not-enabled'
  | 'hosted'
  | 'no-key'
  | 'auth'
  | 'model'
  | 'rate-limit'
  | 'context'
  | 'network'
  | 'aborted'
  | 'budget'
  | 'refused'
  | 'provider';

/** A failure with wording a business user can act on. Never carries a key. */
export class AskError extends Error {
  readonly code: AskErrorCode;
  readonly hint: string | null;

  constructor(code: AskErrorCode, message: string, hint: string | null = null) {
    super(message);
    this.name = 'AskError';
    this.code = code;
    this.hint = hint;
  }
}
