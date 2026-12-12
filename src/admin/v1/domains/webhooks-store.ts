/**
 * Platform-webhook event log for the AstrBot `/api/v1/webhooks/*` surface.
 *
 * Persistence: a dedicated SQLite file (<dataDir>/webhooks.db), mirroring
 * apikeys-store.ts / files-store.ts. No JSON persistence is introduced.
 *
 * What is stored: event metadata only (uuid, dedupe key, type, status,
 * payload sha256 + byte size, timestamps). Raw payloads and secrets are
 * never written here — the registry itself lives in bot config YAML
 * (`webhook: { uuid, secretEnv, verifyTokenEnv }`, secrets only as env
 * placeholders), and this store is the replay/dedupe + audit trail:
 *
 * - claimEvent() atomically inserts a `processing` row keyed by
 *   (webhook_uuid, event_key). A second delivery of an event that already
 *   reached a terminal success state (`accepted` / `recorded`) is a
 *   duplicate and must not re-enter the pipeline.
 * - Events that ended `failed` (pipeline unavailable / runner error) may
 *   be re-claimed, so a platform retry after a transient 503 is not
 *   swallowed by the dedupe table. A `processing` row older than the
 *   stale window (crashed handler) may also be re-claimed.
 * - Retention is bounded: only the newest MAX_EVENTS_PER_WEBHOOK rows per
 *   uuid are kept, pruned on insert.
 */
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { resolveDataDir } from '../../../core/data-dir.js';

export const MAX_EVENTS_PER_WEBHOOK = 1000;
const STALE_PROCESSING_MS = 10 * 60_000;

export type WebhookEventStatus = 'processing' | 'accepted' | 'recorded' | 'failed' | 'rejected';

export interface WebhookEventRecord {
  id: number;
  webhookUuid: string;
  eventKey: string;
  eventType: string;
  status: WebhookEventStatus;
  detail: string | null;
  payloadSha256: string;
  payloadBytes: number;
  receivedAt: number;
  updatedAt: number;
}

export interface WebhooksStoreOptions {
  rootDir?: string;
  dataDir?: string;
  dbPath?: string;
  now?: () => number;
}

interface EventRow {
  id: number;
  webhook_uuid: string;
  event_key: string;
  event_type: string;
  status: string;
  detail: string | null;
  payload_sha256: string;
  payload_bytes: number;
  received_at: number;
  updated_at: number;
}

function toRecord(row: EventRow): WebhookEventRecord {
  return {
    id: row.id,
    webhookUuid: row.webhook_uuid,
    eventKey: row.event_key,
    eventType: row.event_type,
    status: row.status as WebhookEventStatus,
    detail: row.detail,
    payloadSha256: row.payload_sha256,
    payloadBytes: row.payload_bytes,
    receivedAt: row.received_at,
    updatedAt: row.updated_at,
  };
}

export class WebhooksStore {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly #db: Database.Database;
  readonly #now: () => number;

  constructor(opts: WebhooksStoreOptions = {}) {
    this.dataDir = resolveDataDir({ dataDir: opts.dataDir, rootDir: opts.rootDir });
    this.#now = opts.now ?? Date.now;
    this.dbPath = opts.dbPath ?? path.join(this.dataDir, 'webhooks.db');
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.#db = new Database(this.dbPath);
    this.#db.pragma('journal_mode = WAL');
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS webhook_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        webhook_uuid TEXT NOT NULL,
        event_key TEXT NOT NULL,
        event_type TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT,
        payload_sha256 TEXT NOT NULL,
        payload_bytes INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (webhook_uuid, event_key)
      );
      CREATE INDEX IF NOT EXISTS idx_webhook_events_uuid_time
        ON webhook_events (webhook_uuid, received_at DESC);
    `);
  }

  /**
   * Claim an event for processing. Returns 'claimed' when the caller owns
   * delivery, 'duplicate' when a terminal-success row already exists (or a
   * fresh `processing` row does — a concurrent delivery is in flight).
   */
  claimEvent(input: {
    webhookUuid: string;
    eventKey: string;
    eventType: string;
    payloadSha256: string;
    payloadBytes: number;
  }): 'claimed' | 'duplicate' {
    const now = this.#now();
    const insert = this.#db.prepare(`
      INSERT OR IGNORE INTO webhook_events
        (webhook_uuid, event_key, event_type, status, detail, payload_sha256, payload_bytes, received_at, updated_at)
      VALUES (?, ?, ?, 'processing', NULL, ?, ?, ?, ?)
    `).run(input.webhookUuid, input.eventKey, input.eventType, input.payloadSha256, input.payloadBytes, now, now);
    if (insert.changes === 1) {
      this.#prune(input.webhookUuid);
      return 'claimed';
    }
    const existing = this.#db.prepare(
      'SELECT status, updated_at FROM webhook_events WHERE webhook_uuid = ? AND event_key = ?',
    ).get(input.webhookUuid, input.eventKey) as { status: string; updated_at: number } | undefined;
    if (!existing) return 'duplicate';
    const reclaimable = existing.status === 'failed' || existing.status === 'rejected'
      || (existing.status === 'processing' && now - existing.updated_at > STALE_PROCESSING_MS);
    if (!reclaimable) return 'duplicate';
    const update = this.#db.prepare(`
      UPDATE webhook_events
      SET status = 'processing', detail = NULL, event_type = ?, payload_sha256 = ?,
          payload_bytes = ?, received_at = ?, updated_at = ?
      WHERE webhook_uuid = ? AND event_key = ? AND status = ?
    `).run(
      input.eventType, input.payloadSha256, input.payloadBytes, now, now,
      input.webhookUuid, input.eventKey, existing.status,
    );
    return update.changes === 1 ? 'claimed' : 'duplicate';
  }

  /** Move a claimed event to its terminal status. Detail must never carry secrets/payload. */
  finishEvent(webhookUuid: string, eventKey: string, status: Exclude<WebhookEventStatus, 'processing'>, detail?: string): void {
    this.#db.prepare(
      'UPDATE webhook_events SET status = ?, detail = ?, updated_at = ? WHERE webhook_uuid = ? AND event_key = ?',
    ).run(status, detail ?? null, this.#now(), webhookUuid, eventKey);
  }

  /** Newest events for one webhook (operator/status visibility). */
  recentEvents(webhookUuid: string, limit = 50): WebhookEventRecord[] {
    const rows = this.#db.prepare(
      'SELECT * FROM webhook_events WHERE webhook_uuid = ? ORDER BY received_at DESC, id DESC LIMIT ?',
    ).all(webhookUuid, Math.max(1, Math.min(limit, MAX_EVENTS_PER_WEBHOOK))) as EventRow[];
    return rows.map(toRecord);
  }

  close(): void {
    this.#db.close();
  }

  #prune(webhookUuid: string): void {
    this.#db.prepare(`
      DELETE FROM webhook_events
      WHERE webhook_uuid = ? AND id NOT IN (
        SELECT id FROM webhook_events WHERE webhook_uuid = ? ORDER BY received_at DESC, id DESC LIMIT ?
      )
    `).run(webhookUuid, webhookUuid, MAX_EVENTS_PER_WEBHOOK);
  }
}
