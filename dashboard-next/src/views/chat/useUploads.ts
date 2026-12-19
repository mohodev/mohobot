// Attachment uploads: single multipart POST for small files, resumable
// chunked upload (init/chunk/complete/abort/status) at >= 32MB — same
// threshold and endpoint contract as the old dashboard.
import { computed, ref, shallowRef } from 'vue';
import { fileApi } from '@/api/v1';

const CHUNKED_THRESHOLD = 32 * 1024 * 1024;
const CONCURRENT_CHUNKS = 5;
const CHUNK_ATTEMPTS = 3;

export interface StagedFile {
  attachment_id: string;
  filename: string;
  original_name: string;
  url: string;
  type: string; // image | record | file | video
}

export interface UploadView {
  name: string;
  size: number;
  percent: number;
  error?: string;
}

interface UploadEntry {
  file: File;
  signature: string;
  percent: { value: number };
  error: { value: string };
  uploadId: string;
  chunkSize: number;
  totalChunks: number;
  cancelled: boolean;
  generation: number;
}

export function filePartType(file: File): string {
  if (file.type.startsWith('image/')) return 'image';
  if (file.type.startsWith('audio/')) return 'record';
  if (file.type.startsWith('video/')) return 'video';
  return 'file';
}

function envelopeData(response: {
  data?: { status?: string; message?: string | null; data?: unknown };
}): Record<string, unknown> {
  if (response.data?.status !== 'ok') {
    throw new Error(response.data?.message || 'Upload failed');
  }
  return (response.data.data || {}) as Record<string, unknown>;
}

async function fileSignature(file: File): Promise<string> {
  // In-session dedup only; block digests keep memory bounded.
  if (!globalThis.crypto?.subtle) {
    return `${file.name}:${file.size}:${file.lastModified}`;
  }
  const BLOCK = 8 * 1024 * 1024;
  const hashes: Uint8Array[] = [];
  for (let offset = 0; offset < file.size; offset += BLOCK) {
    const buffer = await file.slice(offset, offset + BLOCK).arrayBuffer();
    hashes.push(
      new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)),
    );
  }
  const combined = new Uint8Array(hashes.length * 32);
  hashes.forEach((hash, index) => combined.set(hash, index * 32));
  const digest = await crypto.subtle.digest('SHA-256', combined);
  return `sha256m:${Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')}`;
}

export function useUploads() {
  const stagedFiles = ref<StagedFile[]>([]);
  const activeUploads = shallowRef<UploadEntry[]>([]);
  const failedUploads = shallowRef<UploadEntry[]>([]);
  const pendingSignatures = new Set<string>();
  const stagedSignatures = new Set<string>();

  const activeViews = computed<UploadView[]>(() =>
    activeUploads.value.map((entry) => ({
      name: entry.file.name,
      size: entry.file.size,
      percent: entry.percent.value,
    })),
  );
  const failedViews = computed<UploadView[]>(() =>
    failedUploads.value.map((entry) => ({
      name: entry.file.name,
      size: entry.file.size,
      percent: entry.percent.value,
      error: entry.error.value,
    })),
  );

  function stage(file: File, data: Record<string, unknown>, signature = ''): void {
    if (signature) stagedSignatures.add(signature);
    stagedFiles.value.push({
      attachment_id: String(data.attachment_id),
      filename: String(data.filename || file.name),
      original_name: file.name,
      url: URL.createObjectURL(file),
      type: filePartType(file),
    });
  }

  async function uploadSmall(file: File, signature = ''): Promise<void> {
    const form = new FormData();
    form.append('file', file);
    const data = envelopeData(await fileApi.upload(form));
    if (!data.attachment_id) throw new Error('Upload failed');
    stage(file, data, signature);
  }

  async function uploadChunk(
    entry: UploadEntry,
    index: number,
    generation: number,
  ): Promise<void> {
    const start = index * entry.chunkSize;
    const chunk = entry.file.slice(start, start + entry.chunkSize);
    let lastError: unknown = null;
    for (let attempt = 0; attempt < CHUNK_ATTEMPTS; attempt++) {
      if (entry.cancelled) throw new Error('cancelled');
      try {
        const form = new FormData();
        form.append('upload_id', entry.uploadId);
        form.append('chunk_index', String(index));
        form.append('chunk', chunk);
        envelopeData(await fileApi.uploadChunk(form));
        if (generation === entry.generation) {
          entry.percent.value = Math.min(
            100,
            entry.percent.value +
              Math.round((chunk.size / entry.file.size) * 100),
          );
          activeUploads.value = [...activeUploads.value];
        }
        return;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  async function runChunks(
    entry: UploadEntry,
    indexes: number[],
    generation: number,
  ): Promise<void> {
    const pending = [...indexes];
    const running: Promise<void>[] = [];
    let failure: unknown = null;
    while (!failure && !entry.cancelled && (pending.length || running.length)) {
      while (pending.length && running.length < CONCURRENT_CHUNKS) {
        const index = pending.shift() as number;
        const promise = uploadChunk(entry, index, generation).finally(() => {
          const at = running.indexOf(promise);
          if (at >= 0) running.splice(at, 1);
        });
        running.push(promise);
      }
      if (running.length) {
        try {
          await Promise.race(running);
        } catch (error) {
          failure = error;
        }
      }
    }
    if (running.length) await Promise.allSettled(running);
    if (entry.cancelled) throw new Error('cancelled');
    if (failure) throw failure;
  }

  async function initSession(entry: UploadEntry): Promise<void> {
    const data = envelopeData(
      await fileApi.initUpload({
        filename: entry.file.name,
        total_size: entry.file.size,
      }),
    );
    entry.uploadId = String(data.upload_id);
    entry.chunkSize = Number(data.chunk_size);
    entry.totalChunks = Number(data.total_chunks);
    entry.percent.value = 0;
  }

  async function runChunked(entry: UploadEntry, resume: boolean): Promise<void> {
    entry.cancelled = false;
    entry.error.value = '';
    const generation = ++entry.generation;
    let received: number[] = [];
    if (resume && entry.uploadId) {
      try {
        const data = envelopeData(
          await fileApi.statusUpload({ upload_id: entry.uploadId }),
        );
        received = Array.isArray(data.received_chunks)
          ? (data.received_chunks as number[])
          : [];
        entry.percent.value = Math.round(
          (received.length / Math.max(1, entry.totalChunks)) * 100,
        );
      } catch {
        entry.uploadId = ''; // session expired: start fresh
      }
    }
    if (!entry.uploadId) await initSession(entry);
    const missing = Array.from({ length: entry.totalChunks }, (_, i) => i).filter(
      (index) => !received.includes(index),
    );
    await runChunks(entry, missing, generation);
    const data = envelopeData(
      await fileApi.completeUpload({ upload_id: entry.uploadId }),
    );
    if (entry.cancelled) throw new Error('cancelled');
    if (!data.attachment_id) throw new Error('Upload failed');
    stage(entry.file, data, entry.signature);
  }

  async function startEntry(entry: UploadEntry, resume: boolean): Promise<void> {
    activeUploads.value = [...activeUploads.value, entry];
    try {
      if (entry.file.size >= CHUNKED_THRESHOLD) {
        await runChunked(entry, resume);
      } else {
        entry.percent.value = 50;
        await uploadSmall(entry.file, entry.signature);
        entry.percent.value = 100;
      }
      failedUploads.value = failedUploads.value.filter((item) => item !== entry);
    } catch (error) {
      if (entry.cancelled || (error as Error)?.message === 'cancelled') {
        const uploadId = entry.uploadId;
        entry.uploadId = '';
        if (uploadId) {
          void fileApi.abortUpload({ upload_id: uploadId }).catch(() => {});
        }
      } else {
        entry.error.value =
          (error as { response?: { data?: { message?: string } } })?.response
            ?.data?.message ||
          (error as Error)?.message ||
          'Upload failed';
        if (!failedUploads.value.includes(entry)) {
          failedUploads.value = [...failedUploads.value, entry];
        }
      }
    } finally {
      activeUploads.value = activeUploads.value.filter((item) => item !== entry);
      pendingSignatures.delete(entry.signature);
    }
  }

  async function addFiles(files: FileList | File[]): Promise<void> {
    for (const file of Array.from(files)) {
      const signature = await fileSignature(file);
      if (pendingSignatures.has(signature) || stagedSignatures.has(signature)) {
        continue;
      }
      pendingSignatures.add(signature);
      const entry: UploadEntry = {
        file,
        signature,
        percent: ref(0),
        error: ref(''),
        uploadId: '',
        chunkSize: 0,
        totalChunks: 0,
        cancelled: false,
        generation: 0,
      };
      void startEntry(entry, false);
    }
  }

  function cancelActive(index: number): void {
    const entry = activeUploads.value[index];
    if (!entry) return;
    entry.cancelled = true;
    entry.generation++;
    activeUploads.value = activeUploads.value.filter((item) => item !== entry);
    pendingSignatures.delete(entry.signature);
    if (entry.uploadId) {
      void fileApi.abortUpload({ upload_id: entry.uploadId }).catch(() => {});
      entry.uploadId = '';
    }
  }

  function retryFailed(index: number): void {
    const entry = failedUploads.value[index];
    if (!entry) return;
    failedUploads.value = failedUploads.value.filter((item) => item !== entry);
    pendingSignatures.add(entry.signature);
    void startEntry(entry, true);
  }

  function discardFailed(index: number): void {
    const entry = failedUploads.value[index];
    if (!entry) return;
    failedUploads.value = failedUploads.value.filter((item) => item !== entry);
    if (entry.uploadId) {
      void fileApi.abortUpload({ upload_id: entry.uploadId }).catch(() => {});
    }
  }

  function removeStaged(index: number): void {
    const [removed] = stagedFiles.value.splice(index, 1);
    if (removed?.url.startsWith('blob:')) URL.revokeObjectURL(removed.url);
  }

  function clearStaged(revokeUrls = true): void {
    if (revokeUrls) {
      for (const staged of stagedFiles.value) {
        if (staged.url.startsWith('blob:')) URL.revokeObjectURL(staged.url);
      }
    }
    stagedFiles.value = [];
  }

  return {
    stagedFiles,
    activeViews,
    failedViews,
    addFiles,
    cancelActive,
    retryFailed,
    discardFailed,
    removeStaged,
    clearStaged,
  };
}
