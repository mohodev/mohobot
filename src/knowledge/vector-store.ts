/**
 * Persisted chunk embeddings for knowledge-base hybrid retrieval.
 *
 * Layout mirrors the files/chat/trace domains: a dedicated SQLite file
 * `<dataDir>/knowledge/vectors.db` (the main mohobot.db schema is guarded
 * by storage/migrations.ts and rejects unexpected tables; no JSON file
 * persistence either). One row per chunk, keyed by (base_id, chunk_id).
 *
 * Every row carries the fingerprint it was produced under — provider id,
 * model, and dimension — plus the chunk text hash. Readers only ever
 * compare vectors whose fingerprint matches the currently resolved
 * embedding provider and whose text hash still matches the live chunk;
 * anything else is stale and is rebuilt by the indexer, never mixed into
 * a similarity computation. Vectors are stored as Float32 BLOBs.
 */
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { resolveDataDir } from '../core/data-dir.js';

export interface ChunkVector {
  baseId: string;
  documentId: string;
  chunkId: string;
  chunkIndex: number;
  textHash: string;
  providerId: string;
  model: string;
  dimension: number;
  vector: number[];
  updatedAt: number;
}

export interface VectorFingerprint {
  providerId: string;
  model: string;
}

/** Hard cap on rows read for one similarity scan (pure-JS cosine). */
export const MAX_VECTOR_SCAN = 5_000;

interface VectorRow {
  base_id: string;
  document_id: string;
  chunk_id: string;
  chunk_index: number;
  text_hash: string;
  provider_id: string;
  model: string;
  dimension: number;
  vector: Buffer;
  updated_at: number;
}

function encodeVector(vector: number[]): Buffer {
  const floats = new Float32Array(vector);
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
}

function decodeVector(blob: Buffer, dimension: number): number[] | undefined {
  if (blob.byteLength !== dimension * 4) return undefined;
  const copy = new Float32Array(dimension);
  new Uint8Array(copy.buffer).set(blob.subarray(0, dimension * 4));
  return [...copy];
}

export class KnowledgeVectorStore {
  readonly #db: Database.Database;

  /** `dbPath` may be `:memory:` in tests. */
  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.#db = new Database(dbPath);
    this.#db.pragma('journal_mode = WAL');
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_chunk_vectors (
        base_id TEXT NOT NULL,
        chunk_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        text_hash TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model TEXT NOT NULL,
        dimension INTEGER NOT NULL,
        vector BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (base_id, chunk_id)
      );
      CREATE INDEX IF NOT EXISTS knowledge_chunk_vectors_base
        ON knowledge_chunk_vectors (base_id, provider_id, model);
    `);
  }

  static forDataDir(options: { rootDir?: string; dataDir?: string }): KnowledgeVectorStore {
    const dataDir = resolveDataDir({ rootDir: options.rootDir, dataDir: options.dataDir });
    return new KnowledgeVectorStore(path.join(dataDir, 'knowledge', 'vectors.db'));
  }

  upsert(rows: ChunkVector[]): void {
    if (rows.length === 0) return;
    const stmt = this.#db.prepare(`
      INSERT INTO knowledge_chunk_vectors
        (base_id, chunk_id, document_id, chunk_index, text_hash, provider_id, model, dimension, vector, updated_at)
      VALUES (@baseId, @chunkId, @documentId, @chunkIndex, @textHash, @providerId, @model, @dimension, @vector, @updatedAt)
      ON CONFLICT(base_id, chunk_id) DO UPDATE SET
        document_id = excluded.document_id,
        chunk_index = excluded.chunk_index,
        text_hash = excluded.text_hash,
        provider_id = excluded.provider_id,
        model = excluded.model,
        dimension = excluded.dimension,
        vector = excluded.vector,
        updated_at = excluded.updated_at
    `);
    const writeAll = this.#db.transaction((batch: ChunkVector[]) => {
      for (const row of batch) {
        if (row.vector.length !== row.dimension || row.dimension === 0) {
          throw new Error(
            `chunk vector dimension mismatch for ${row.chunkId}: declared ${row.dimension}, got ${row.vector.length}`,
          );
        }
        stmt.run({ ...row, vector: encodeVector(row.vector) });
      }
    });
    writeAll(rows);
  }

  /**
   * Vectors for one base under exactly this fingerprint. Rows from another
   * provider/model are invisible here (stale until re-indexed). Capped at
   * {@link MAX_VECTOR_SCAN}; `truncated` reports when the cap bit.
   */
  listForBase(
    baseId: string,
    fingerprint: VectorFingerprint,
    limit: number = MAX_VECTOR_SCAN,
  ): { rows: ChunkVector[]; truncated: boolean } {
    const capped = Math.max(1, Math.min(MAX_VECTOR_SCAN, Math.floor(limit)));
    const raw = this.#db
      .prepare(
        `SELECT * FROM knowledge_chunk_vectors
         WHERE base_id = ? AND provider_id = ? AND model = ?
         ORDER BY document_id, chunk_index
         LIMIT ?`,
      )
      .all(baseId, fingerprint.providerId, fingerprint.model, capped + 1) as VectorRow[];
    const truncated = raw.length > capped;
    const rows: ChunkVector[] = [];
    for (const row of raw.slice(0, capped)) {
      const vector = decodeVector(row.vector, row.dimension);
      if (!vector) continue; // corrupt blob: skip, indexer rebuilds it
      rows.push({
        baseId: row.base_id,
        documentId: row.document_id,
        chunkId: row.chunk_id,
        chunkIndex: row.chunk_index,
        textHash: row.text_hash,
        providerId: row.provider_id,
        model: row.model,
        dimension: row.dimension,
        vector,
        updatedAt: row.updated_at,
      });
    }
    return { rows, truncated };
  }

  /** All rows for a base regardless of fingerprint (indexer staleness check). */
  listAllForBase(baseId: string, limit: number = MAX_VECTOR_SCAN): ChunkVector[] {
    const capped = Math.max(1, Math.min(MAX_VECTOR_SCAN, Math.floor(limit)));
    const raw = this.#db
      .prepare(
        `SELECT * FROM knowledge_chunk_vectors WHERE base_id = ?
         ORDER BY document_id, chunk_index LIMIT ?`,
      )
      .all(baseId, capped) as VectorRow[];
    const rows: ChunkVector[] = [];
    for (const row of raw) {
      const vector = decodeVector(row.vector, row.dimension);
      rows.push({
        baseId: row.base_id,
        documentId: row.document_id,
        chunkId: row.chunk_id,
        chunkIndex: row.chunk_index,
        textHash: row.text_hash,
        providerId: row.provider_id,
        model: row.model,
        dimension: row.dimension,
        // Corrupt blobs surface as empty vectors so the indexer rebuilds.
        vector: vector ?? [],
        updatedAt: row.updated_at,
      });
    }
    return rows;
  }

  countForBase(baseId: string, fingerprint?: VectorFingerprint): number {
    const row = fingerprint
      ? (this.#db
          .prepare(
            'SELECT COUNT(*) AS n FROM knowledge_chunk_vectors WHERE base_id = ? AND provider_id = ? AND model = ?',
          )
          .get(baseId, fingerprint.providerId, fingerprint.model) as { n: number })
      : (this.#db
          .prepare('SELECT COUNT(*) AS n FROM knowledge_chunk_vectors WHERE base_id = ?')
          .get(baseId) as { n: number });
    return row.n;
  }

  /** Drop rows whose chunk no longer exists (after a full base listing). */
  pruneMissing(baseId: string, liveChunkIds: ReadonlySet<string>): number {
    const existing = this.#db
      .prepare('SELECT chunk_id FROM knowledge_chunk_vectors WHERE base_id = ?')
      .all(baseId) as Array<{ chunk_id: string }>;
    const stale = existing.filter((row) => !liveChunkIds.has(row.chunk_id));
    if (stale.length === 0) return 0;
    const del = this.#db.prepare(
      'DELETE FROM knowledge_chunk_vectors WHERE base_id = ? AND chunk_id = ?',
    );
    const run = this.#db.transaction(() => {
      for (const row of stale) del.run(baseId, row.chunk_id);
    });
    run();
    return stale.length;
  }

  deleteBase(baseId: string): number {
    return this.#db
      .prepare('DELETE FROM knowledge_chunk_vectors WHERE base_id = ?')
      .run(baseId).changes;
  }

  deleteDocument(baseId: string, documentId: string): number {
    return this.#db
      .prepare('DELETE FROM knowledge_chunk_vectors WHERE base_id = ? AND document_id = ?')
      .run(baseId, documentId).changes;
  }

  deleteChunk(baseId: string, chunkId: string): number {
    return this.#db
      .prepare('DELETE FROM knowledge_chunk_vectors WHERE base_id = ? AND chunk_id = ?')
      .run(baseId, chunkId).changes;
  }

  close(): void {
    this.#db.close();
  }
}
