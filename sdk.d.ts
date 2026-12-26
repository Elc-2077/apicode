// apicode 可编程 SDK 类型声明：import { createClient } from 'api-code-cli/sdk'
export type ConfirmResult = boolean | 'allow_always' | 'remember' | { approved: boolean; remember?: boolean };
export interface ConfirmRequest { name: string; args: Record<string, unknown>; preview: string; dangerous: boolean; rule?: unknown }
export interface Usage { inputTokens: number; outputTokens: number; totalTokens: number; [key: string]: unknown }
export interface HookOptions {
  signal?: AbortSignal;
  askUser?: (req: { question: string; options: string[] }) => string | null | Promise<string | null>;
  confirm?: (req: ConfirmRequest) => ConfirmResult | Promise<ConfirmResult>;
  onText?: (text: string) => void;
  onReasoning?: (text: string) => void;
  onNotice?: (text: string) => void;
  onToolStart?: (e: { id?: string; name: string; args: Record<string, unknown> }) => void;
  onToolResult?: (e: { id?: string; name: string; result: unknown }) => void;
  onComplete?: (content: string, usage: Usage, sessionStats: unknown) => void;
}
export interface RequirementEvidence {
  requirement: string;
  kind: 'edit' | 'test' | 'build';
  ok: boolean;
  evidence: string[];
  missing: string[];
}
export interface Verification { ok: boolean; status?: 'pending' | 'unverified' | 'failed' | 'stopped'; reasons: string[]; requirements?: RequirementEvidence[]; unsupported?: boolean }
export interface RunResult { verification?: Verification; content: string; usage: Usage; sessionStats?: unknown; budgetExceeded?: boolean; [key: string]: unknown }
export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'notice'; text: string }
  | { type: 'tool_start'; id?: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; id?: string; name: string; result: string }
  | { type: 'result'; verification?: Verification; content: string; usage: Usage | null; sessionStats?: unknown }
  | { type: 'error'; error: string };
export interface ClientOptions {
  model?: string;
  api?: string;
  cwd?: string;
  auto?: boolean;
  mode?: string;
  style?: string;
  think?: string;
  maxSteps?: number;
  maxTokens?: number;
  allowOutside?: boolean;
  noHooks?: boolean;
  noMemory?: boolean;
  noMcp?: boolean;
  mcp?: boolean;
  timeout?: number;
  permissionMode?: 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions';
  sandbox?: 'auto' | 'on' | 'off' | 'soft';
  protocol?: 'chat' | 'responses';
  maxCost?: number;
  jsonSchema?: string;
  resume?: string;
  continue?: boolean;
  saveSession?: boolean;
  sessionId?: string;
  askUser?: HookOptions['askUser'];
  toolTimeoutMs?: number;
  browserFlowStepMs?: number;
  autoPlan?: boolean;
  frontendCheck?: boolean;
  responsiveCheck?: boolean;
  frontendUrl?: string;
  confirm?: HookOptions['confirm'];
  savedConfig?: unknown;
  apis?: unknown[];
  [key: string]: unknown;
}
export interface Client {
  engine: unknown;
  config: Record<string, unknown>;
  api: unknown;
  model: string;
  run(prompt: string, hooks?: HookOptions): Promise<RunResult>;
  stream(prompt: string, hooks?: HookOptions): AsyncGenerator<StreamEvent, void, unknown>;
  query(prompt: string, hooks?: HookOptions): AsyncGenerator<StreamEvent, void, unknown>;
  fork(): Promise<Client>;
  getMessages(): unknown[];
  close(): void;
}
export function createClient(options?: ClientOptions): Promise<Client>;
export function query(prompt: string, options?: ClientOptions & HookOptions): AsyncGenerator<StreamEvent, void, unknown>;
export function run(prompt: string, options?: ClientOptions & HookOptions): Promise<RunResult>;
