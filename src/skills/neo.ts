/**
 * Shipyard Neo skill pipeline — minimal real local implementation.
 *
 * AstrBot's Neo surface is a candidate -> evaluate -> promote/release ->
 * rollback/sync pipeline for self-evolving skills. MohoBot has no agent
 * that auto-generates candidates and no remote Neo source, so this
 * implementation is explicit about provenance instead of pretending:
 *
 * - Candidates enter only by manual submission (inline payload on
 *   `evaluate`) or by import (packs dropped into `<skills>/.neo/inbox/`,
 *   registered by a `sync` rescan). `source` records which; nothing is
 *   labelled auto-generated.
 * - `evaluate` really validates: SKILL.md structure/frontmatter, name
 *   rules (reused from the skills store), file-path/size caps, a static
 *   safety scan, and a diff summary against the currently installed skill.
 *   Candidate content is data only — scripts are never executed during
 *   evaluation, and promotion installs with scripts_enabled reset to off
 *   (same rule as the skills store).
 * - `promote` re-evaluates, snapshots the currently installed pack as a
 *   baseline release when it is not already the active release, then
 *   atomically installs the candidate via the skills store (enabled flag
 *   and display overrides preserved) and records a new active release.
 * - `rollback` on the active release restores its previous release (or
 *   uninstalls when the promote created the skill); on a non-active
 *   release it re-activates that release. `sync` with a release_id makes
 *   the installed pack match that release (repairing drift); without one
 *   it rescans the local inbox. There is no remote source to sync from.
 *
 * Storage: `<DATA_DIR>/skills/.neo/{candidates,releases,inbox}/` — the
 * dot-directory keeps records out of the installed-skill listing. Each
 * candidate/release is a directory with `meta.json` + `payload/` files.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  parseSkillMd,
  SkillError,
  SKILL_LIMITS,
  validateSkillFilePath,
  validateSkillName,
  type SkillsStore,
  type SkillView,
} from './store.js';

const SIDECAR_NAME = '.mohobot-skill.json';
const SKILL_MD = 'SKILL.md';
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

function reject(status: number, message: string): never {
  throw new SkillError(status, message);
}

export type NeoCandidateStatus = 'pending' | 'evaluated' | 'rejected' | 'promoted';
export type NeoReleaseStage = 'active' | 'superseded' | 'rolled_back';
export type NeoCandidateSource = 'manual' | 'import';

export interface NeoDiffSummary {
  installed: boolean;
  added: string[];
  removed: string[];
  changed: string[];
  unchanged_count: number;
  skill_md_lines: { before: number; after: number };
  description_changed: boolean;
}

export interface NeoEvaluation {
  valid: boolean;
  errors: string[];
  warnings: string[];
  evaluated_at: string;
  diff: NeoDiffSummary;
}

export interface NeoFileManifestEntry {
  path: string;
  size: number;
  sha256: string;
}

interface CandidateMeta {
  candidate_id: string;
  skill_key: string | null;
  status: NeoCandidateStatus;
  source: NeoCandidateSource;
  note: string | null;
  content_hash: string;
  created_at: string;
  updated_at: string;
  evaluation: NeoEvaluation | null;
  promoted_release_id: string | null;
}

interface ReleaseMeta {
  release_id: string;
  skill_key: string;
  version: number;
  stage: NeoReleaseStage;
  candidate_id: string | null;
  source: 'promote' | 'baseline';
  previous_release_id: string | null;
  content_hash: string;
  created_at: string;
  updated_at: string;
}

export interface NeoCandidateView extends CandidateMeta {
  payload_ref: string;
  files: NeoFileManifestEntry[];
  scripts_executed: false;
}

export interface NeoReleaseView extends ReleaseMeta {
  payload_ref: string;
  files: NeoFileManifestEntry[];
}

export interface NeoSubmitInput {
  candidate_id?: string;
  skill_key?: string;
  skill_md?: string;
  /** path -> utf8 content, or list of {path, content|content_base64}. */
  files?: Record<string, string> | Array<{ path: string; content?: string; content_base64?: string }>;
  source?: NeoCandidateSource;
  note?: string;
}

function sha256(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function contentHash(files: Map<string, Buffer>): string {
  const hash = crypto.createHash('sha256');
  for (const rel of [...files.keys()].sort()) {
    hash.update(rel);
    hash.update('\0');
    hash.update(files.get(rel)!);
    hash.update('\0');
  }
  return hash.digest('hex');
}

function manifest(files: Map<string, Buffer>): NeoFileManifestEntry[] {
  return [...files.keys()].sort().map((rel) => ({
    path: rel,
    size: files.get(rel)!.length,
    sha256: sha256(files.get(rel)!),
  }));
}

function validateId(raw: string, kind: string): string {
  const id = raw.trim();
  if (!ID_RE.test(id) || id.includes('..')) reject(400, `invalid ${kind} id: ${JSON.stringify(id.slice(0, 80))}`);
  return id;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

/** Hard-fail patterns: destructive shell instructions in pack text. */
const DANGEROUS_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\b(curl|wget)\b[^\n]*\|\s*(sudo\s+)?(sh|bash|zsh)\b/i, label: 'pipe-to-shell download' },
  { re: /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\s+(\/|~|\$HOME)(\s|$)/i, label: 'recursive delete of root/home' },
  { re: /\bmkfs(\.[a-z0-9]+)?\b/i, label: 'filesystem format command' },
  { re: /\bdd\b[^\n]*\bof=\/dev\//i, label: 'raw device write' },
  { re: />\s*\/dev\/(sd|nvme|hd)[a-z0-9]*/i, label: 'raw device overwrite' },
  { re: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, label: 'fork bomb' },
];

const WARNING_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\b(curl|wget)\b/i, label: 'mentions network download commands' },
  { re: /\b(api[_-]?key|password|passwd|secret|access[_-]?token)\b/i, label: 'mentions credentials/secrets' },
  { re: /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i, label: 'prompt-injection phrasing (ignore previous instructions)' },
  { re: /\b(system\s+prompt|developer\s+message)\b/i, label: 'references system/developer prompt' },
  { re: /\bsudo\b/i, label: 'mentions sudo' },
];

export class NeoSkillsStore {
  readonly #skills: SkillsStore;
  readonly #root: string;
  #chain: Promise<unknown> = Promise.resolve();

  constructor(skills: SkillsStore) {
    this.#skills = skills;
    this.#root = path.join(skills.root, '.neo');
  }

  get root(): string {
    return this.#root;
  }

  #locked<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(work, work);
    this.#chain = run.then(() => undefined, () => undefined);
    return run;
  }

  #candidatesDir(): string { return path.join(this.#root, 'candidates'); }
  #releasesDir(): string { return path.join(this.#root, 'releases'); }
  #inboxDir(): string { return path.join(this.#root, 'inbox'); }

  async #ensureDirs(): Promise<void> {
    for (const dir of [this.#candidatesDir(), this.#releasesDir(), this.#inboxDir()]) {
      await fs.mkdir(dir, { recursive: true, mode: 0o755 });
      const stat = await fs.lstat(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) reject(500, 'neo storage is not a real directory');
    }
  }

  /* ------------------------------------------------------------ payload io */

  async #writeRecord(dir: string, meta: unknown, files: Map<string, Buffer>): Promise<void> {
    const staging = `${dir}.tmp-${crypto.randomBytes(6).toString('hex')}`;
    try {
      await fs.mkdir(path.join(staging, 'payload'), { recursive: true, mode: 0o755 });
      for (const rel of [...files.keys()].sort()) {
        validateSkillFilePath(rel); // hard-reject traversal/absolute paths pre-storage
        if (rel === SIDECAR_NAME) reject(400, `payload must not contain reserved file ${SIDECAR_NAME}`);
        const destination = path.join(staging, 'payload', ...rel.split('/'));
        if (!destination.startsWith(`${path.join(staging, 'payload')}${path.sep}`)) {
          reject(400, `payload path escapes record: ${rel}`);
        }
        await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o755 });
        await fs.writeFile(destination, files.get(rel)!, { flag: 'wx', mode: 0o644 });
      }
      await fs.writeFile(path.join(staging, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o644 });
      if (await pathExists(dir)) {
        const backup = `${dir}.bak-${crypto.randomBytes(6).toString('hex')}`;
        await fs.rename(dir, backup);
        try {
          await fs.rename(staging, dir);
        } catch (error) {
          await fs.rename(backup, dir).catch(() => undefined);
          throw error;
        }
        await fs.rm(backup, { recursive: true, force: true });
      } else {
        await fs.rename(staging, dir);
      }
    } catch (error) {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  async #writeMeta(dir: string, meta: unknown): Promise<void> {
    const tmp = path.join(dir, `meta.json.tmp-${crypto.randomBytes(4).toString('hex')}`);
    await fs.writeFile(tmp, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o644 });
    await fs.rename(tmp, path.join(dir, 'meta.json'));
  }

  async #readPayload(dir: string): Promise<Map<string, Buffer>> {
    const payloadDir = path.join(dir, 'payload');
    const out = new Map<string, Buffer>();
    const walk = async (current: string, prefix: string): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const abs = path.join(current, entry.name);
        const stat = await fs.lstat(abs).catch(() => undefined);
        if (!stat || stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) await walk(abs, rel);
        else if (stat.isFile()) out.set(rel, await fs.readFile(abs));
      }
    };
    await walk(payloadDir, '');
    return out;
  }

  async #readMeta<T>(dir: string): Promise<T | null> {
    try {
      const raw = await fs.readFile(path.join(dir, 'meta.json'), 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : null;
    } catch {
      return null;
    }
  }

  async #listMetas<T extends { created_at: string }>(base: string): Promise<Array<{ dir: string; meta: T }>> {
    let entries;
    try {
      entries = await fs.readdir(base, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: Array<{ dir: string; meta: T }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.includes('.tmp-') || entry.name.includes('.bak-')) continue;
      const dir = path.join(base, entry.name);
      const meta = await this.#readMeta<T>(dir);
      if (meta) out.push({ dir, meta });
    }
    out.sort((a, b) => (a.meta.created_at < b.meta.created_at ? -1 : a.meta.created_at > b.meta.created_at ? 1 : 0));
    return out;
  }

  async #candidateRecord(id: string): Promise<{ dir: string; meta: CandidateMeta; files: Map<string, Buffer> }> {
    const valid = validateId(id, 'candidate');
    const dir = path.join(this.#candidatesDir(), valid);
    const meta = await this.#readMeta<CandidateMeta>(dir);
    if (!meta || meta.candidate_id !== valid) reject(404, `neo candidate not found: ${valid}`);
    return { dir, meta: meta!, files: await this.#readPayload(dir) };
  }

  async #releaseRecord(id: string): Promise<{ dir: string; meta: ReleaseMeta; files: Map<string, Buffer> }> {
    const valid = validateId(id, 'release');
    const dir = path.join(this.#releasesDir(), valid);
    const meta = await this.#readMeta<ReleaseMeta>(dir);
    if (!meta || meta.release_id !== valid) reject(404, `neo release not found: ${valid}`);
    return { dir, meta: meta!, files: await this.#readPayload(dir) };
  }

  #candidateView(meta: CandidateMeta, files: Map<string, Buffer>): NeoCandidateView {
    return { ...meta, payload_ref: `candidate:${meta.candidate_id}`, files: manifest(files), scripts_executed: false };
  }

  #releaseView(meta: ReleaseMeta, files: Map<string, Buffer>): NeoReleaseView {
    return { ...meta, payload_ref: `release:${meta.release_id}`, files: manifest(files) };
  }

  /* ------------------------------------------------------------- evaluate */

  async #evaluateFiles(
    skillKey: string | null,
    files: Map<string, Buffer>,
  ): Promise<{ evaluation: NeoEvaluation; skillKey: string | null }> {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (files.size === 0) errors.push('candidate payload is empty');
    if (files.size > SKILL_LIMITS.maxEntries) {
      errors.push(`too many files (${files.size} > ${SKILL_LIMITS.maxEntries})`);
    }
    let total = 0;
    for (const [rel, data] of files) {
      total += data.length;
      if (rel === SIDECAR_NAME) errors.push(`payload must not contain reserved file ${SIDECAR_NAME}`);
      try {
        validateSkillFilePath(rel);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : `invalid file path: ${rel}`);
      }
      if (data.length > SKILL_LIMITS.maxFileBytes) {
        errors.push(`file too large: ${rel} (${data.length} > ${SKILL_LIMITS.maxFileBytes} bytes)`);
      }
    }
    if (total > SKILL_LIMITS.maxTotalBytes) {
      errors.push(`payload too large (${total} > ${SKILL_LIMITS.maxTotalBytes} bytes)`);
    }

    let resolvedKey = skillKey;
    let description = '';
    let skillMdText = '';
    const skillMd = files.get(SKILL_MD);
    if (!skillMd) {
      errors.push('SKILL.md is missing at the payload root');
    } else {
      if (skillMd.length > SKILL_LIMITS.maxManifestBytes) {
        errors.push(`SKILL.md is too large (${skillMd.length} > ${SKILL_LIMITS.maxManifestBytes} bytes)`);
      }
      skillMdText = skillMd.toString('utf8');
      if (skillMdText.includes('\0') || Buffer.from(skillMdText, 'utf8').length !== skillMd.length) {
        errors.push('SKILL.md is not valid UTF-8 text');
        skillMdText = '';
      }
    }
    if (skillMdText) {
      const front = parseSkillMd(skillMdText);
      description = front.description ?? '';
      if (!front.name) {
        errors.push('SKILL.md frontmatter must set `name:`');
      } else {
        try {
          const valid = validateSkillName(front.name);
          if (resolvedKey && resolvedKey !== valid) {
            errors.push(`skill_key ${resolvedKey} does not match SKILL.md name ${valid}`);
          }
          resolvedKey = valid;
        } catch (error) {
          errors.push(error instanceof Error ? error.message : `invalid skill name: ${front.name}`);
        }
      }
      if (!/^---\r?\n[\s\S]*?^description\s*:/m.test(skillMdText)) {
        if (description) warnings.push('no frontmatter `description:`; falling back to first body line');
        else errors.push('SKILL.md must describe the skill (frontmatter `description:`)');
      }
      if (!front.body.trim()) errors.push('SKILL.md body is empty');
      else if (front.body.trim().length < 20) warnings.push('SKILL.md body is very short (<20 chars)');
    }
    if (resolvedKey) {
      try {
        resolvedKey = validateSkillName(resolvedKey);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : `invalid skill_key: ${resolvedKey}`);
        resolvedKey = null;
      }
    } else if (!errors.some((e) => e.includes('name'))) {
      errors.push('cannot determine skill_key (set skill_key or SKILL.md frontmatter name)');
    }

    // Static safety scan over text-decodable files. Nothing is executed.
    const scriptFiles = [...files.keys()].filter((f) => /\.(py|sh|bash|zsh|js|mjs|cjs|ts|rb|pl)$/i.test(f));
    if (scriptFiles.length > 0) {
      warnings.push(
        `pack contains ${scriptFiles.length} script file(s) (${scriptFiles.slice(0, 5).join(', ')}); `
        + 'scripts are not executed during evaluation/install and stay disabled until an admin '
        + 'enables scripts_enabled for the skill and the bot config skills.scripts.enabled is on',
      );
    }
    for (const [rel, data] of files) {
      if (data.length > SKILL_LIMITS.maxManifestBytes) continue;
      const text = data.toString('utf8');
      if (text.includes('\0') || Buffer.from(text, 'utf8').length !== data.length) continue;
      for (const { re, label } of DANGEROUS_PATTERNS) {
        if (re.test(text)) errors.push(`dangerous instruction in ${rel}: ${label}`);
      }
      for (const { re, label } of WARNING_PATTERNS) {
        if (re.test(text)) warnings.push(`${rel}: ${label}`);
      }
    }

    // Diff against the currently installed skill (if any).
    const diff: NeoDiffSummary = {
      installed: false,
      added: [...files.keys()].sort(),
      removed: [],
      changed: [],
      unchanged_count: 0,
      skill_md_lines: { before: 0, after: skillMdText ? skillMdText.split(/\r?\n/).length : 0 },
      description_changed: false,
    };
    if (resolvedKey) {
      const current = await this.#skills.snapshotFiles(resolvedKey).catch(() => null);
      if (current) {
        diff.installed = true;
        diff.added = [];
        for (const rel of [...files.keys()].sort()) {
          const before = current.get(rel);
          if (!before) diff.added.push(rel);
          else if (!before.equals(files.get(rel)!)) diff.changed.push(rel);
          else diff.unchanged_count += 1;
        }
        diff.removed = [...current.keys()].filter((rel) => !files.has(rel)).sort();
        const beforeMd = current.get(SKILL_MD)?.toString('utf8') ?? '';
        diff.skill_md_lines.before = beforeMd ? beforeMd.split(/\r?\n/).length : 0;
        diff.description_changed = (parseSkillMd(beforeMd).description ?? '') !== description;
      }
    }

    return {
      skillKey: resolvedKey,
      evaluation: {
        valid: errors.length === 0,
        errors,
        warnings: [...new Set(warnings)],
        evaluated_at: new Date().toISOString(),
        diff,
      },
    };
  }

  #filesFromInput(input: NeoSubmitInput): Map<string, Buffer> {
    const files = new Map<string, Buffer>();
    if (Array.isArray(input.files)) {
      for (const entry of input.files) {
        const rel = typeof entry?.path === 'string' ? entry.path.trim() : '';
        if (!rel) reject(400, 'candidate file entry requires a path');
        if (typeof entry.content_base64 === 'string') {
          files.set(rel, Buffer.from(entry.content_base64, 'base64'));
        } else if (typeof entry.content === 'string') {
          files.set(rel, Buffer.from(entry.content, 'utf8'));
        } else {
          reject(400, `candidate file ${rel} requires content or content_base64`);
        }
      }
    } else if (input.files && typeof input.files === 'object') {
      for (const [rel, content] of Object.entries(input.files)) {
        if (typeof content !== 'string') reject(400, `candidate file ${rel} content must be a string`);
        files.set(rel.trim(), Buffer.from(content, 'utf8'));
      }
    }
    const skillMd = input.skill_md;
    if (typeof skillMd === 'string' && skillMd.length > 0) {
      files.set(SKILL_MD, Buffer.from(skillMd, 'utf8'));
    }
    return files;
  }

  /**
   * Register (or re-use) a candidate from a manual/import submission and
   * evaluate it. With no payload and an existing candidate_id, re-evaluates
   * the stored candidate.
   */
  async submitAndEvaluate(input: NeoSubmitInput): Promise<{ candidate: NeoCandidateView; evaluation: NeoEvaluation; created: boolean }> {
    return this.#locked(async () => {
      await this.#ensureDirs();
      const files = this.#filesFromInput(input);
      const hasPayload = files.size > 0;
      let meta: CandidateMeta;
      let created = false;

      if (!hasPayload) {
        if (!input.candidate_id) {
          reject(400, 'evaluate requires candidate_id of a stored candidate or an inline payload (skill_md/files)');
        }
        const record = await this.#candidateRecord(input.candidate_id!);
        meta = record.meta;
        for (const [rel, data] of record.files) files.set(rel, data);
      } else {
        const hash = contentHash(files);
        const frontName = files.has(SKILL_MD)
          ? parseSkillMd(files.get(SKILL_MD)!.toString('utf8')).name
          : undefined;
        const skillKey = (input.skill_key?.trim() || frontName || '').trim() || null;
        const candidateId = input.candidate_id
          ? validateId(input.candidate_id, 'candidate')
          : `cand_${hash.slice(0, 16)}`;
        const dir = path.join(this.#candidatesDir(), candidateId);
        const existing = await this.#readMeta<CandidateMeta>(dir);
        if (existing) {
          if (existing.content_hash !== hash) {
            reject(409, `candidate_id ${candidateId} already exists with different content; choose a new candidate_id`);
          }
          meta = existing;
        } else {
          const now = new Date().toISOString();
          meta = {
            candidate_id: candidateId,
            skill_key: skillKey,
            status: 'pending',
            source: input.source === 'import' ? 'import' : 'manual',
            note: input.note?.trim().slice(0, 500) || null,
            content_hash: hash,
            created_at: now,
            updated_at: now,
            evaluation: null,
            promoted_release_id: null,
          };
          await this.#writeRecord(dir, meta, files);
          created = true;
        }
        if (input.skill_key?.trim()) meta.skill_key = input.skill_key.trim();
      }

      const { evaluation, skillKey } = await this.#evaluateFiles(meta.skill_key, files);
      meta.skill_key = skillKey ?? meta.skill_key;
      meta.evaluation = evaluation;
      meta.status = !evaluation.valid
        ? 'rejected'
        : meta.status === 'promoted' ? 'promoted' : 'evaluated';
      meta.updated_at = new Date().toISOString();
      await this.#writeMeta(path.join(this.#candidatesDir(), meta.candidate_id), meta);
      return { candidate: this.#candidateView(meta, files), evaluation, created };
    });
  }

  async listCandidates(filter: { skill_key?: string; status?: string } = {}): Promise<NeoCandidateView[]> {
    const records = await this.#listMetas<CandidateMeta>(this.#candidatesDir());
    const views: NeoCandidateView[] = [];
    for (const { dir, meta } of records) {
      if (filter.skill_key && meta.skill_key !== filter.skill_key) continue;
      if (filter.status && meta.status !== filter.status) continue;
      views.push(this.#candidateView(meta, await this.#readPayload(dir)));
    }
    return views;
  }

  async listReleases(filter: { skill_key?: string; stage?: string } = {}): Promise<NeoReleaseView[]> {
    const records = await this.#listMetas<ReleaseMeta>(this.#releasesDir());
    const views: NeoReleaseView[] = [];
    for (const { dir, meta } of records) {
      if (filter.skill_key && meta.skill_key !== filter.skill_key) continue;
      if (filter.stage && meta.stage !== filter.stage) continue;
      views.push(this.#releaseView(meta, await this.#readPayload(dir)));
    }
    return views;
  }

  async payload(payloadRef: string): Promise<Record<string, unknown>> {
    const ref = payloadRef.trim();
    if (!ref) reject(400, 'payload_ref is required');
    const match = ref.match(/^(candidate|release):(.+)$/);
    const kind = match?.[1];
    const id = match?.[2] ?? ref;
    let meta: CandidateMeta | ReleaseMeta;
    let files: Map<string, Buffer>;
    let resolvedKind: string;
    if (kind === 'release') {
      const record = await this.#releaseRecord(id);
      meta = record.meta; files = record.files; resolvedKind = 'release';
    } else if (kind === 'candidate') {
      const record = await this.#candidateRecord(id);
      meta = record.meta; files = record.files; resolvedKind = 'candidate';
    } else {
      // Bare id: try candidate, then release.
      try {
        const record = await this.#candidateRecord(id);
        meta = record.meta; files = record.files; resolvedKind = 'candidate';
      } catch {
        const record = await this.#releaseRecord(id);
        meta = record.meta; files = record.files; resolvedKind = 'release';
      }
    }
    const fileViews = [...files.keys()].sort().map((rel) => {
      const data = files.get(rel)!;
      const text = data.length <= 512 * 1024 ? data.toString('utf8') : null;
      const isText = text !== null && !text.includes('\0')
        && Buffer.from(text, 'utf8').length === data.length;
      return {
        path: rel,
        size: data.length,
        sha256: sha256(data),
        content: isText ? text : null,
        encoding: isText ? 'utf8' : 'binary-omitted',
      };
    });
    return {
      payload_ref: `${resolvedKind}:${id}`,
      kind: resolvedKind,
      id,
      skill_key: meta!.skill_key,
      meta,
      skill_md: fileViews.find((f) => f.path === SKILL_MD)?.content ?? null,
      files: fileViews,
      scripts_executed: false,
    };
  }

  /* ------------------------------------------------------- promote/rollback */

  async #nextVersion(skillKey: string): Promise<number> {
    const records = await this.#listMetas<ReleaseMeta>(this.#releasesDir());
    const versions = records.filter((r) => r.meta.skill_key === skillKey).map((r) => r.meta.version);
    return (versions.length ? Math.max(...versions) : 0) + 1;
  }

  async #createRelease(
    skillKey: string,
    files: Map<string, Buffer>,
    opts: { candidate_id: string | null; source: 'promote' | 'baseline'; previous_release_id: string | null; stage: NeoReleaseStage },
  ): Promise<ReleaseMeta> {
    const version = await this.#nextVersion(skillKey);
    const now = new Date().toISOString();
    const meta: ReleaseMeta = {
      release_id: `rel_${skillKey}_v${version}_${contentHash(files).slice(0, 8)}`,
      skill_key: skillKey,
      version,
      stage: opts.stage,
      candidate_id: opts.candidate_id,
      source: opts.source,
      previous_release_id: opts.previous_release_id,
      content_hash: contentHash(files),
      created_at: now,
      updated_at: now,
    };
    await this.#writeRecord(path.join(this.#releasesDir(), meta.release_id), meta, files);
    return meta;
  }

  async #setStage(releaseId: string, stage: NeoReleaseStage): Promise<ReleaseMeta> {
    const { dir, meta } = await this.#releaseRecord(releaseId);
    meta.stage = stage;
    meta.updated_at = new Date().toISOString();
    await this.#writeMeta(dir, meta);
    return meta;
  }

  /** Mark every other active release of the skill superseded. */
  async #supersedeOthers(skillKey: string, keepReleaseId: string): Promise<void> {
    const records = await this.#listMetas<ReleaseMeta>(this.#releasesDir());
    for (const { dir, meta } of records) {
      if (meta.skill_key === skillKey && meta.stage === 'active' && meta.release_id !== keepReleaseId) {
        meta.stage = 'superseded';
        meta.updated_at = new Date().toISOString();
        await this.#writeMeta(dir, meta);
      }
    }
  }

  async promote(candidateId: string): Promise<{
    candidate: NeoCandidateView;
    release: NeoReleaseView;
    skill: SkillView;
    previous_release_id: string | null;
    warnings: string[];
  }> {
    return this.#locked(async () => {
      await this.#ensureDirs();
      const record = await this.#candidateRecord(candidateId);
      const { evaluation, skillKey } = await this.#evaluateFiles(record.meta.skill_key, record.files);
      record.meta.evaluation = evaluation;
      record.meta.updated_at = new Date().toISOString();
      if (!evaluation.valid || !skillKey) {
        record.meta.status = 'rejected';
        await this.#writeMeta(record.dir, record.meta);
        reject(409, `candidate ${record.meta.candidate_id} failed evaluation: ${evaluation.errors.join('; ')}`);
      }
      const key = skillKey!;

      // Snapshot the installed pack as the rollback target when it is not
      // already represented by the active release.
      const current = await this.#skills.snapshotFiles(key).catch(() => null);
      let previousReleaseId: string | null = null;
      if (current) {
        const currentHash = contentHash(current);
        const records = await this.#listMetas<ReleaseMeta>(this.#releasesDir());
        const active = records.find((r) => r.meta.skill_key === key && r.meta.stage === 'active');
        if (active && active.meta.content_hash === currentHash) {
          previousReleaseId = active.meta.release_id;
        } else {
          const baseline = await this.#createRelease(key, current, {
            candidate_id: null,
            source: 'baseline',
            previous_release_id: active?.meta.release_id ?? null,
            stage: 'superseded',
          });
          previousReleaseId = baseline.release_id;
        }
      }

      // Atomic install (staging + rename inside the skills store); the
      // enabled flag and display overrides of an existing skill survive.
      const { skill, warnings } = await this.#skills.installFiles(record.files, {
        filename: `${record.meta.candidate_id}.zip`,
        overwrite: true,
      });

      const release = await this.#createRelease(key, record.files, {
        candidate_id: record.meta.candidate_id,
        source: 'promote',
        previous_release_id: previousReleaseId,
        stage: 'active',
      });
      await this.#supersedeOthers(key, release.release_id);

      record.meta.status = 'promoted';
      record.meta.skill_key = key;
      record.meta.promoted_release_id = release.release_id;
      record.meta.updated_at = new Date().toISOString();
      await this.#writeMeta(record.dir, record.meta);

      return {
        candidate: this.#candidateView(record.meta, record.files),
        release: this.#releaseView(release, record.files),
        skill,
        previous_release_id: previousReleaseId,
        warnings: [...evaluation.warnings, ...warnings],
      };
    });
  }

  async rollback(releaseId: string): Promise<{
    rolled_back_from: string;
    release: NeoReleaseView | null;
    skill: SkillView | null;
    removed: boolean;
    note: string;
  }> {
    return this.#locked(async () => {
      await this.#ensureDirs();
      const record = await this.#releaseRecord(releaseId);
      const key = record.meta.skill_key;
      let target: { meta: ReleaseMeta; files: Map<string, Buffer> } | null;
      let note: string;
      if (record.meta.stage === 'active') {
        if (record.meta.previous_release_id) {
          const prev = await this.#releaseRecord(record.meta.previous_release_id);
          target = { meta: prev.meta, files: prev.files };
          note = `rolled back active release ${record.meta.release_id} to previous release ${prev.meta.release_id}`;
        } else {
          target = null;
          note = `release ${record.meta.release_id} created skill ${key} with no previous version; uninstalling it`;
        }
      } else {
        target = { meta: record.meta, files: record.files };
        note = `re-activated release ${record.meta.release_id} (rollback to this version)`;
      }

      if (!target) {
        let removed = false;
        try {
          await this.#skills.remove(key);
          removed = true;
        } catch (error) {
          if (!(error instanceof SkillError && error.status === 404)) throw error;
        }
        await this.#setStage(record.meta.release_id, 'rolled_back');
        return { rolled_back_from: record.meta.release_id, release: null, skill: null, removed, note };
      }

      const { skill } = await this.#skills.installFiles(target.files, {
        filename: `${target.meta.release_id}.zip`,
        overwrite: true,
      });
      const activated = await this.#setStage(target.meta.release_id, 'active');
      if (record.meta.stage === 'active' && record.meta.release_id !== target.meta.release_id) {
        await this.#setStage(record.meta.release_id, 'rolled_back');
      }
      await this.#supersedeOthers(key, target.meta.release_id);
      return {
        rolled_back_from: record.meta.release_id,
        release: this.#releaseView(activated, target.files),
        skill,
        removed: false,
        note,
      };
    });
  }

  /* ------------------------------------------------------------------ sync */

  /**
   * With a release_id: make the installed pack match that release payload
   * (repairing drift / reinstalling), marking it active. Without one:
   * rescan the local inbox and register new import candidates. There is
   * no remote Neo source; the result says so explicitly.
   */
  async sync(releaseId?: string): Promise<Record<string, unknown>> {
    return this.#locked(async () => {
      await this.#ensureDirs();
      if (releaseId?.trim()) {
        const record = await this.#releaseRecord(releaseId);
        const key = record.meta.skill_key;
        const current = await this.#skills.snapshotFiles(key).catch(() => null);
        const drifted = !current || contentHash(current) !== record.meta.content_hash;
        let skill: SkillView;
        if (drifted) {
          skill = (await this.#skills.installFiles(record.files, {
            filename: `${record.meta.release_id}.zip`,
            overwrite: true,
          })).skill;
        } else {
          skill = await this.#skills.get(key);
        }
        const activated = record.meta.stage === 'active'
          ? record.meta
          : await this.#setStage(record.meta.release_id, 'active');
        await this.#supersedeOthers(key, record.meta.release_id);
        return {
          mode: 'release',
          synced: true,
          drifted,
          repaired: drifted,
          release: this.#releaseView(activated, record.files),
          skill,
          note: drifted
            ? 'installed pack differed from the release payload and was reinstalled from it'
            : 'installed pack already matches the release payload',
        };
      }

      // Local inbox rescan (import path). Packs: `<name>.md` files or
      // directories containing SKILL.md. Dedupe by content hash.
      const inbox = this.#inboxDir();
      const existing = await this.#listMetas<CandidateMeta>(this.#candidatesDir());
      const knownHashes = new Set(existing.map((r) => r.meta.content_hash));
      const imported: string[] = [];
      let scanned = 0;
      let skipped = 0;
      const entries = await fs.readdir(inbox, { withFileTypes: true }).catch(() => []);
      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (entry.name.startsWith('.')) continue;
        const files = new Map<string, Buffer>();
        if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) {
          files.set(SKILL_MD, await fs.readFile(path.join(inbox, entry.name)));
        } else if (entry.isDirectory()) {
          const dir = path.join(inbox, entry.name);
          const walk = async (current: string, prefix: string): Promise<void> => {
            for (const child of await fs.readdir(current, { withFileTypes: true }).catch(() => [])) {
              const rel = prefix ? `${prefix}/${child.name}` : child.name;
              const abs = path.join(current, child.name);
              const stat = await fs.lstat(abs).catch(() => undefined);
              if (!stat || stat.isSymbolicLink()) continue;
              if (stat.isDirectory()) await walk(abs, rel);
              else if (stat.isFile() && files.size <= SKILL_LIMITS.maxEntries) {
                files.set(rel, await fs.readFile(abs));
              }
            }
          };
          await walk(dir, '');
          if (!files.has(SKILL_MD)) { skipped += 1; continue; }
        } else {
          skipped += 1;
          continue;
        }
        scanned += 1;
        const hash = contentHash(files);
        if (knownHashes.has(hash)) { skipped += 1; continue; }
        knownHashes.add(hash);
        const candidateId = `cand_${hash.slice(0, 16)}`;
        const frontName = parseSkillMd(files.get(SKILL_MD)!.toString('utf8')).name;
        const now = new Date().toISOString();
        const meta: CandidateMeta = {
          candidate_id: candidateId,
          skill_key: frontName?.trim() || null,
          status: 'pending',
          source: 'import',
          note: `imported from local inbox entry ${entry.name}`,
          content_hash: hash,
          created_at: now,
          updated_at: now,
          evaluation: null,
          promoted_release_id: null,
        };
        await this.#writeRecord(path.join(this.#candidatesDir(), candidateId), meta, files);
        const { evaluation, skillKey } = await this.#evaluateFiles(meta.skill_key, files);
        meta.skill_key = skillKey ?? meta.skill_key;
        meta.evaluation = evaluation;
        meta.status = evaluation.valid ? 'evaluated' : 'rejected';
        meta.updated_at = new Date().toISOString();
        await this.#writeMeta(path.join(this.#candidatesDir(), candidateId), meta);
        imported.push(candidateId);
      }
      return {
        mode: 'rescan',
        synced: true,
        remote_source: null,
        inbox,
        scanned,
        imported,
        skipped,
        note: 'no remote Neo source is configured; sync rescanned the local inbox '
          + '(.neo/inbox) for manually imported candidate packs',
      };
    });
  }

  /* ---------------------------------------------------------------- delete */

  async deleteCandidate(candidateId: string): Promise<{ candidate_id: string; deleted: true }> {
    return this.#locked(async () => {
      const record = await this.#candidateRecord(candidateId);
      await fs.rm(record.dir, { recursive: true, force: false });
      return { candidate_id: record.meta.candidate_id, deleted: true as const };
    });
  }

  async deleteRelease(releaseId: string): Promise<{ release_id: string; deleted: true }> {
    return this.#locked(async () => {
      const record = await this.#releaseRecord(releaseId);
      if (record.meta.stage === 'active') {
        reject(409, `release ${record.meta.release_id} is active; roll back or promote another version before deleting it`);
      }
      await fs.rm(record.dir, { recursive: true, force: false });
      return { release_id: record.meta.release_id, deleted: true as const };
    });
  }
}

const neoCache = new Map<string, NeoSkillsStore>();
export function neoStoreFor(skills: SkillsStore): NeoSkillsStore {
  let store = neoCache.get(skills.root);
  if (!store) {
    store = new NeoSkillsStore(skills);
    neoCache.set(skills.root, store);
  }
  return store;
}
