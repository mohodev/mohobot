/**
 * Dashboard-entered secrets (Discord token / provider API key) storage.
 *
 * Design choice (vs an encrypted-at-rest store): write the plaintext into
 * `<DATA_DIR>/.env.local`, mode 0600, and keep only the `${ENV_NAME}`
 * placeholder in config.json / bot YAML.
 *
 * Why this over a new encrypted store:
 * - AGENTS.md already fixes the secret home: "Secrets come only from
 *   environment (data/.env, data/.env.local, or process env)". The setup
 *   flow already persists the deployment master token in this exact file
 *   with mode 0600, and ConfigLoader / loadProviderEnv already re-read it
 *   on every reload, so a dashboard save hot-applies through the existing
 *   config-reload path with no loader changes and no second secret format.
 * - An encrypted store would need a wrapping key; without an external KMS
 *   that key would sit next to the ciphertext (the TOTP store's file-key
 *   compromise), so it mostly protects against a lone database/config
 *   leak, at the cost of new key management and loader surgery. Operators
 *   who need that property can still inject secrets via process env,
 *   which always wins over this file (and is reported as overriding).
 *
 * Rules enforced here:
 * - The API never returns plaintext: only `masked` (last 4 chars for
 *   values >= 8 chars, fully masked below that) plus env name / source.
 * - Values with whitespace/control characters are refused (they cannot
 *   round-trip through the .env parser and are always a paste error).
 * - Writes are atomic (tmp file mode 0600 + rename), preserve unrelated
 *   lines/comments, are serialized per file, and support rollback to the
 *   previous value when the companion config write fails.
 * - Every written value is registered with the logger redactor.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { parseEnvFile } from '../../../config/loader.js';
import { registerSecret } from '../../../core/logger.js';

export class SecretEnvError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'SecretEnvError';
  }
}

const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
const PLACEHOLDER_RE = /^\$\{[A-Z_][A-Z0-9_]*\}$|^env:[A-Z_][A-Z0-9_]*$/;

/** Mask for API responses: never enough to reconstruct the secret. */
export function maskSecret(value: string | undefined | null): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) return null;
  if (trimmed.length < 8) return '••••••••';
  return `••••••••${trimmed.slice(-4)}`;
}

export function isEnvPlaceholder(value: unknown): boolean {
  return typeof value === 'string' && PLACEHOLDER_RE.test(value.trim());
}

/**
 * Validate a dashboard-entered plaintext secret. Returns the trimmed
 * value; throws SecretEnvError (400) with a paste-error hint otherwise.
 * The value itself is never included in the message.
 */
export function validateSecretValue(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SecretEnvError(`${field} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (isEnvPlaceholder(trimmed)) {
    throw new SecretEnvError(
      `${field} looks like an env placeholder (${trimmed}); send it in the key field as a placeholder, or paste the actual secret value here`,
    );
  }
  if (trimmed.length > 4096) throw new SecretEnvError(`${field} is too long (max 4096 characters)`);
  if (
    /\s/.test(trimmed) ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    trimmed.startsWith('"') || trimmed.endsWith('"') ||
    trimmed.startsWith("'") || trimmed.endsWith("'")
  ) {
    throw new SecretEnvError(
      `${field} must not contain whitespace or control characters; paste only the token/key itself, without quotes or surrounding text`,
    );
  }
  return trimmed;
}

function sanitizeEnvSegment(id: string): string {
  const segment = id.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return segment || 'X';
}

/** Existing loader convention: per-bot token env name. */
export function discordTokenEnvName(botId: string): string {
  return `MOHO_BOT_${sanitizeEnvSegment(botId)}_DISCORD_TOKEN`;
}

/**
 * Per-provider-source key env name. The short hash suffix keeps ids that
 * fold to the same segment (`a-b` vs `a_b`) from sharing one env var.
 */
export function providerKeyEnvName(sourceId: string): string {
  const suffix = createHash('sha256').update(sourceId).digest('hex').slice(0, 6).toUpperCase();
  return `MOHO_PROVIDER_${sanitizeEnvSegment(sourceId)}_${suffix}_API_KEY`;
}

export function envLocalFile(dataDir: string): string {
  return path.join(dataDir, '.env.local');
}

export interface SecretWriteResult {
  env_name: string;
  masked: string | null;
  /** Where the value was persisted. */
  stored_in: '<DATA_DIR>/.env.local';
  /**
   * True when a non-empty process-env value of the same name shadows the
   * file: the saved value will NOT take effect until the process env is
   * changed/removed and the process restarted.
   */
  overridden_by_process_env: boolean;
  /** Previous file value, for rollback only. Never serialize this. */
  previous: string | undefined;
}

export interface SecretStatus {
  configured: boolean;
  masked: string | null;
  env_name: string;
  /** Effective source after loader precedence (process env wins). */
  source: 'process-env' | 'env-file' | 'unset';
}

/** In-process write serialization, keyed by env file path. */
const writeChains = new Map<string, Promise<unknown>>();
function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = writeChains.get(key) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  writeChains.set(key, next.catch(() => undefined));
  return next;
}

async function readEnvLocal(dataDir: string): Promise<string> {
  try {
    return await fs.readFile(envLocalFile(dataDir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

/**
 * Upsert `name=value` in .env.local, preserving every other line.
 * `value === undefined` removes the entry (clear). Atomic + mode 0600.
 */
async function upsertEnvLocal(
  dataDir: string,
  name: string,
  value: string | undefined,
): Promise<string | undefined> {
  if (!ENV_NAME_RE.test(name)) throw new SecretEnvError(`invalid environment variable name: ${name}`);
  const file = envLocalFile(dataDir);
  return serialize(file, async () => {
    const text = await readEnvLocal(dataDir);
    const previous = parseEnvFile(text)[name];
    const lines = text === '' ? [] : text.split(/\r?\n/);
    // Drop the trailing empty line produced by a final newline; re-added below.
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const assignmentRe = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
    let replaced = false;
    const out: string[] = [];
    for (const line of lines) {
      if (assignmentRe.test(line)) {
        if (!replaced && value !== undefined) out.push(`${name}=${value}`);
        replaced = true;
        continue; // later duplicates are dropped: last-wins ambiguity ends here
      }
      out.push(line);
    }
    if (!replaced && value !== undefined) {
      if (out.length === 0) {
        out.push('# MohoBot local secrets. Never commit this file.');
      }
      out.push(`${name}=${value}`);
    }
    await fs.mkdir(dataDir, { recursive: true });
    const tmp = path.join(dataDir, `.env.local.tmp-${process.pid}-${randomUUID()}`);
    try {
      const handle = await fs.open(tmp, 'wx', 0o600);
      try {
        await handle.writeFile(out.length > 0 ? `${out.join('\n')}\n` : '', 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tmp, file);
      // Rename keeps the tmp file's 0600; chmod anyway in case the tmp
      // was created under an exotic umask/FS that ignored the mode.
      await fs.chmod(file, 0o600).catch(() => { /* best effort */ });
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
    return previous;
  });
}

/**
 * Persist a dashboard-entered secret and report its masked status.
 * `processEnv` is the overlay that wins over the file (loader parity);
 * pass the domain's injected env in tests.
 */
export async function writeEnvSecret(
  dataDir: string,
  name: string,
  value: string,
  processEnv: Record<string, string | undefined> = process.env,
): Promise<SecretWriteResult> {
  registerSecret(value);
  const previous = await upsertEnvLocal(dataDir, name, value);
  const overlay = processEnv[name];
  return {
    env_name: name,
    masked: maskSecret(value),
    stored_in: '<DATA_DIR>/.env.local',
    overridden_by_process_env: typeof overlay === 'string' && overlay.trim() !== '',
    previous,
  };
}

/** Remove a secret from .env.local (clear). Returns rollback info. */
export async function clearEnvSecret(
  dataDir: string,
  name: string,
  processEnv: Record<string, string | undefined> = process.env,
): Promise<SecretWriteResult> {
  const previous = await upsertEnvLocal(dataDir, name, undefined);
  const overlay = processEnv[name];
  return {
    env_name: name,
    masked: null,
    stored_in: '<DATA_DIR>/.env.local',
    overridden_by_process_env: typeof overlay === 'string' && overlay.trim() !== '',
    previous,
  };
}

/** Undo a writeEnvSecret/clearEnvSecret after a failed companion write. */
export async function rollbackEnvSecret(
  dataDir: string,
  result: SecretWriteResult,
): Promise<void> {
  await upsertEnvLocal(dataDir, result.env_name, result.previous);
}

/**
 * Effective status of one env name under loader precedence:
 * process env > <DATA_DIR>/.env.local > <DATA_DIR>/.env > root copies.
 * Only the mask leaves this function.
 */
export async function secretStatus(
  opts: { rootDir: string; dataDir: string; env?: Record<string, string | undefined> },
  name: string,
): Promise<SecretStatus> {
  const overlay = (opts.env ?? process.env)[name];
  if (typeof overlay === 'string' && overlay.trim() !== '') {
    return { configured: true, masked: maskSecret(overlay), env_name: name, source: 'process-env' };
  }
  // Same layering as ConfigLoader#loadEnvSnapshot / loadProviderEnv:
  // for each filename the root copy is the base, DATA_DIR wins.
  let fileValue: string | undefined;
  for (const filename of ['.env', '.env.local']) {
    for (const dir of [opts.rootDir, opts.dataDir]) {
      try {
        const parsed = parseEnvFile(await fs.readFile(path.join(dir, filename), 'utf8'));
        if (parsed[name] !== undefined && parsed[name].trim() !== '') fileValue = parsed[name];
      } catch {
        /* missing/unreadable layer: loader parity, ignore */
      }
    }
  }
  if (fileValue !== undefined) {
    return { configured: true, masked: maskSecret(fileValue), env_name: name, source: 'env-file' };
  }
  return { configured: false, masked: null, env_name: name, source: 'unset' };
}

/** Public (serializable) view of a write result: no previous value. */
export function publicSecretWrite(result: SecretWriteResult): Record<string, unknown> {
  return {
    env_name: result.env_name,
    masked: result.masked,
    stored_in: result.stored_in,
    overridden_by_process_env: result.overridden_by_process_env,
    ...(result.overridden_by_process_env
      ? {
          warning:
            `process environment already sets ${result.env_name} and wins over <DATA_DIR>/.env.local; ` +
            'the saved value takes effect only after that variable is removed/changed and the process restarted',
        }
      : {}),
  };
}
