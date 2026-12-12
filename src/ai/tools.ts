/**
 * LLM function/tool-calling registry (port of upstream
 * `mohobot/services/llm_tools.py`).
 *
 * Hard rules honoured here:
 *  - `executeToolCall` NEVER throws: every failure becomes a JSON
 *    `{"error": ...}` string the model can read;
 *  - duplicate or malformed tool names are rejected at registration time.
 */

import type { ChatToolCall } from '../core/types.js';
import type { ResolvedChatWorkspace } from '../core/chat-workspace.js';
import type { ChatToolDefinition } from './types.js';
import { markUntrusted, formatUntrustedData } from '../security/untrusted-data.js';

export interface ChatToolContext {
  botId: string;
  channelId: string;
  userId: string;
  /** Gateway-verified bot-manager identity of the message author. */
  isAdmin?: boolean;
  /**
   * Managed chat workspace for this run (webchat session attached to
   * a project the author owns), resolved by the chat-runs domain.
   * Absent for gateway/Discord runs and project-less webchat runs:
   * workspace file tools are then neither offered nor callable.
   * `root` is internal only and must never reach the model.
   */
  workspace?: ResolvedChatWorkspace;
}

export interface ChatTool {
  definition: ChatToolDefinition;
  /** Return any JSON-serialisable value or a string; thrown errors become an error result, never escape. */
  handler: (args: Record<string, unknown>, context: ChatToolContext) => unknown | Promise<unknown>;
  /** When false, handler receives no context (pure/read-only tools). */
  contextAware?: boolean;
  /**
   * Source-qualified governance key (`builtin:<name>`, `mcp:<server>:<name>`)
   * matched against the persisted commands/tools policy. Defaults to the
   * tool name when unset.
   */
  policyKey?: string;
  /** Caller level required to see/call this tool; default `member`. */
  permission?: 'admin' | 'member';
  /**
   * Only offered (and only callable) when the run carries a managed
   * workspace in its context; see ChatToolContext.workspace.
   */
  requiresWorkspace?: boolean;
}

const TOOL_NAME = /^[a-zA-Z0-9_]+$/;

export class ChatToolRegistry {
  readonly #tools = new Map<string, ChatTool>();
  /** Disabled-by-policy tools, physically removed but restorable. */
  readonly #stashed = new Map<string, ChatTool>();
  /** Last applied governance policy (tools section), for late registrations. */
  #policy: Record<string, { enabled?: boolean; permission?: 'admin' | 'member' }> = {};

  register(tool: ChatTool): void {
    const name = tool.definition.function.name;
    if (!TOOL_NAME.test(name)) throw new Error(`invalid tool name: ${name}`);
    if (this.#tools.has(name)) throw new Error(`tool already registered: ${name}`);
    const entry = this.#policy[tool.policyKey ?? name];
    tool.permission = entry?.permission;
    if (entry?.enabled === false) {
      // Disabled by policy: stash (replacing any stale stash on refresh)
      // instead of entering the callable registry.
      this.#stashed.set(name, tool);
      return;
    }
    this.#stashed.delete(name);
    this.#tools.set(name, tool);
  }

  /** Remove a tool (live MCP refresh); returns whether it was present. */
  unregister(name: string): boolean {
    const active = this.#tools.delete(name);
    const stashed = this.#stashed.delete(name);
    return active || stashed;
  }

  /** True only when the tool is currently callable (not policy-disabled). */
  has(name: string): boolean {
    return this.#tools.has(name);
  }

  /** True when registered at all, including policy-disabled stash. */
  known(name: string): boolean {
    return this.#tools.has(name) || this.#stashed.has(name);
  }

  get(name: string): ChatTool | undefined {
    return this.#tools.get(name);
  }

  /**
   * Apply the persisted tools policy: disabled tools are physically
   * removed from the callable registry (stashed for re-enable), enabled
   * tools are restored, permission levels are stamped onto each tool.
   * Returns counts for the admin saved/applied report.
   */
  applyPolicy(
    tools: Record<string, { enabled?: boolean; permission?: 'admin' | 'member' }>,
  ): { disabled: string[]; restored: string[] } {
    this.#policy = tools;
    const disabled: string[] = [];
    const restored: string[] = [];
    for (const [name, tool] of [...this.#tools]) {
      const entry = tools[tool.policyKey ?? name];
      tool.permission = entry?.permission;
      if (entry?.enabled === false) {
        this.#tools.delete(name);
        this.#stashed.set(name, tool);
        disabled.push(name);
      }
    }
    for (const [name, tool] of [...this.#stashed]) {
      const entry = tools[tool.policyKey ?? name];
      tool.permission = entry?.permission;
      if (entry?.enabled !== false) {
        this.#stashed.delete(name);
        if (!this.#tools.has(name)) {
          this.#tools.set(name, tool);
          restored.push(name);
        }
      }
    }
    return { disabled, restored };
  }

  /**
   * Definitions offered to the model. Admin-permission tools are only
   * offered to bot-manager authors; disabled tools are absent entirely.
   */
  definitions(isAdmin = false, options: { workspace?: boolean } = {}): ChatToolDefinition[] {
    return [...this.#tools.values()]
      .filter((tool) => tool.permission !== 'admin' || isAdmin)
      .filter((tool) => tool.requiresWorkspace !== true || options.workspace === true)
      .map((tool) => tool.definition);
  }

  get size(): number {
    return this.#tools.size;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Execute one tool call; ALWAYS returns a string result (JSON), never throws. */
export async function executeToolCall(
  registry: ChatToolRegistry,
  call: ChatToolCall,
  context: ChatToolContext,
): Promise<string> {
  const tool = registry.get(call.name);
  if (!tool) return JSON.stringify({ error: `未知工具: ${call.name}` });
  if (tool.permission === 'admin' && context.isAdmin !== true) {
    return JSON.stringify({ error: `工具 ${call.name} 需要管理员权限` });
  }
  if (tool.requiresWorkspace === true && !context.workspace) {
    return JSON.stringify({ error: `工具 ${call.name} 需要项目工作区（当前会话未关联项目）` });
  }

  let args: unknown;
  try {
    args = JSON.parse(call.arguments);
  } catch {
    return JSON.stringify({ error: '工具参数必须是有效的 JSON' });
  }
  if (!isPlainObject(args)) return JSON.stringify({ error: '工具参数必须是 JSON 对象' });

  try {
    const result = tool.contextAware === false
      ? await tool.handler(args, undefined as unknown as ChatToolContext)
      : await tool.handler(args, context);
    const raw = typeof result === 'string' ? result : (JSON.stringify(result) ?? 'null');
    return formatUntrustedData(markUntrusted('tool', raw));
  } catch (error) {
    return JSON.stringify({ error: `工具执行失败: ${errorMessage(error)}` });
  }
}
