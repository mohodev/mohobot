/**
 * Runtime consumption of the AstrBot commands/tools governance surface
 * persisted by the admin misc domain (`v1-misc:commands-tools-policy`):
 *
 * - tools: per-tool `enabled` / `permission` (admin|member) overrides keyed
 *   by a source-qualified tool key (`operator:<name>`, `builtin:<name>`,
 *   `mcp:<server>:<name>`). The chat-tool registry physically removes
 *   disabled tools (stashing them for re-enable); the operator plugin and
 *   the pipeline `?op` gate consult the same record.
 * - commands: per-command `enabled` / `alias` (rename) / `aliases` /
 *   `permission` overrides keyed by handler_full_name (`admin.<cmd>`,
 *   `operator.<tool>`, `<pluginId>.<command>`). The pipeline `?` dispatch
 *   resolves triggers through this record on every command message.
 *
 * Identity model: MohoBot has exactly one privileged chat identity,
 * `author.isBotManager` (gateway-verified bot manager). `admin`,
 * `group_admin` and `shared_group_admin` therefore all enforce as
 * bot-manager-only (fail-closed; there is no group-admin identity to
 * check), while `member` / `everyone` allow any author.
 *
 * Resolution is fail-open for reads: a storage error yields the empty
 * policy and dispatch behaves exactly as before this surface existed.
 * Writes go through the admin domain, which requires storage.
 */

/** Structural subset of the shared Storage KV. */
export interface ToolCommandPolicyKv {
  get<T>(key: string): Promise<T | undefined>;
  save<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
}

export type ToolPermission = 'admin' | 'member';
export type CommandPermission =
  | 'admin' | 'member' | 'everyone' | 'group_admin' | 'shared_group_admin';

export interface ToolPolicyEntry {
  enabled?: boolean;
  permission?: ToolPermission;
}

export interface CommandPolicyEntry {
  enabled?: boolean;
  /** Rename: replaces the original trigger fragment when set. */
  alias?: string;
  /** Additional trigger fragments. */
  aliases?: string[];
  permission?: CommandPermission;
}

export interface ToolCommandPolicy {
  tools: Record<string, ToolPolicyEntry>;
  commands: Record<string, CommandPolicyEntry>;
  updated_at?: string;
}

export const TOOL_COMMAND_POLICY_KEY = 'v1-misc:commands-tools-policy';

export function emptyToolCommandPolicy(): ToolCommandPolicy {
  return { tools: {}, commands: {} };
}

/** Source-qualified identity for one tool across operator/builtin/MCP. */
export function toolPolicyKey(origin: string, originName: string, name: string): string {
  return origin === 'mcp' ? `mcp:${originName}:${name}` : `${origin}:${name}`;
}

function isRec(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const COMMAND_PERMISSIONS = new Set<string>([
  'admin', 'member', 'everyone', 'group_admin', 'shared_group_admin',
]);

/** Defensive normalisation of a persisted record (never throws). */
export function normalizeToolCommandPolicy(raw: unknown): ToolCommandPolicy {
  const policy = emptyToolCommandPolicy();
  if (!isRec(raw)) return policy;
  if (typeof raw['updated_at'] === 'string') policy.updated_at = raw['updated_at'];
  if (isRec(raw['tools'])) {
    for (const [key, value] of Object.entries(raw['tools'])) {
      if (!isRec(value)) continue;
      const entry: ToolPolicyEntry = {};
      if (typeof value['enabled'] === 'boolean') entry.enabled = value['enabled'];
      if (value['permission'] === 'admin' || value['permission'] === 'member') {
        entry.permission = value['permission'];
      }
      if (Object.keys(entry).length > 0) policy.tools[key] = entry;
    }
  }
  if (isRec(raw['commands'])) {
    for (const [key, value] of Object.entries(raw['commands'])) {
      if (!isRec(value)) continue;
      const entry: CommandPolicyEntry = {};
      if (typeof value['enabled'] === 'boolean') entry.enabled = value['enabled'];
      if (typeof value['alias'] === 'string' && value['alias'].trim()) {
        entry.alias = value['alias'].trim().toLowerCase();
      }
      if (Array.isArray(value['aliases'])) {
        const aliases = [...new Set(
          value['aliases']
            .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
            .map((a) => a.trim().toLowerCase()),
        )];
        if (aliases.length > 0) entry.aliases = aliases;
      }
      if (typeof value['permission'] === 'string' && COMMAND_PERMISSIONS.has(value['permission'])) {
        entry.permission = value['permission'] as CommandPermission;
      }
      if (Object.keys(entry).length > 0) policy.commands[key] = entry;
    }
  }
  return policy;
}

/** True when the permission level requires the bot-manager identity. */
export function permissionRequiresAdmin(permission: string | undefined): boolean {
  return permission === 'admin' || permission === 'group_admin'
    || permission === 'shared_group_admin';
}

/** Caller check for one command/tool permission level. */
export function callerAllowed(permission: string | undefined, isAdmin: boolean): boolean {
  return !permissionRequiresAdmin(permission) || isAdmin;
}

/**
 * Trigger fragments for one command under its policy entry. A rename
 * (`alias`) replaces the original fragment (AstrBot semantics); `aliases`
 * are additional triggers. `extraTriggers` carries built-in aliases that
 * always work (e.g. the Chinese admin-command aliases) unless renamed.
 */
export function commandTriggers(
  original: string,
  entry: CommandPolicyEntry | undefined,
  extraTriggers: readonly string[] = [],
): string[] {
  const base = entry?.alias ? [entry.alias] : [original.toLowerCase(), ...extraTriggers];
  return [...new Set([...base, ...(entry?.aliases ?? [])].map((t) => t.toLowerCase()))];
}

/** Reads the persisted policy fresh (command messages are rare). */
export class ToolCommandPolicyResolver {
  readonly #kv: ToolCommandPolicyKv;

  constructor(kv: ToolCommandPolicyKv) {
    this.#kv = kv;
  }

  async load(): Promise<ToolCommandPolicy> {
    try {
      const policy = normalizeToolCommandPolicy(
        await this.#kv.get(TOOL_COMMAND_POLICY_KEY),
      );
      setLiveToolCommandPolicy(policy);
      return policy;
    } catch {
      return emptyToolCommandPolicy();
    }
  }
}

/**
 * In-process live snapshot for consumers that cannot read the global KV
 * (the operator plugin only holds namespaced storage). Populated by the
 * resolver, the admin write path and bot start; the pipeline refreshes it
 * from KV before every `?` dispatch, so it never lags a persisted write
 * on the chat path. A separate ACP process has an empty snapshot and is
 * not governed by this surface (documented in the admin response).
 */
let livePolicy: ToolCommandPolicy = emptyToolCommandPolicy();

export function setLiveToolCommandPolicy(policy: ToolCommandPolicy): void {
  livePolicy = policy;
}

export function liveToolCommandPolicy(): ToolCommandPolicy {
  return livePolicy;
}

/** Test-only reset of the live snapshot. */
export function resetLiveToolCommandPolicyForTests(): void {
  livePolicy = emptyToolCommandPolicy();
}
