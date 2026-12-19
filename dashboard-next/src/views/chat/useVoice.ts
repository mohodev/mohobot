// Voice input: record with MediaRecorder (+ live level meter), then
// either transcribe into the draft (POST /chat/transcriptions with the
// selected speech-to-text provider) or upload as an audio attachment and
// send immediately. Epoch guards make cancel/context-switch safe.
import { computed, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';
import { chatApi, fileApi, providerApi } from '@/api/v1';
import { chatPreferences } from './preferences';
import type { StagedFile } from './useUploads';

export type VoiceMode = 'transcribe' | 'audio';

export function useVoice(options: {
  draft: Ref<string>;
  stagedFiles: Ref<StagedFile[]>;
  contextKey: () => string;
  send: () => Promise<void>;
  onError: (kind: 'noProvider' | 'failed' | 'transcribeFailed') => void;
}) {
  const mode = ref<VoiceMode | null>(null);
  const processing = ref(false);
  const isRecording = ref(false);
  const isStarting = ref(false);
  const levels = ref<number[]>(Array(64).fill(0));
  const sttProviders = ref<{ title: string; value: string }[]>([]);
  const selectedSttProvider = ref(chatPreferences().global.sttProvider || '');
  const busy = computed(() => processing.value || isStarting.value);

  let epoch = 0;
  let request: AbortController | null = null;
  let recorder: MediaRecorder | null = null;
  let stream: MediaStream | null = null;
  let audioContext: AudioContext | null = null;
  let chunks: Blob[] = [];
  let frame: number | null = null;
  let rejectStop: ((reason: Error) => void) | null = null;

  async function loadProviders(): Promise<void> {
    try {
      const response = await providerApi.listByProviderType('speech_to_text');
      if (response.data.status !== 'ok') return;
      sttProviders.value = (response.data.data || [])
        .filter((provider) => provider.enable !== false)
        .map((provider) => ({
          title: String(provider.id),
          value: String(provider.id),
        }));
      if (
        !sttProviders.value.some(
          (provider) => provider.value === selectedSttProvider.value,
        )
      ) {
        selectedSttProvider.value = sttProviders.value[0]?.value || '';
      }
    } catch (error) {
      console.error('Failed to load transcription providers:', error);
    }
  }

  function releaseMicrophone(): void {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
    if (audioContext) void audioContext.close().catch(() => {});
    audioContext = null;
    recorder = null;
    isRecording.value = false;
  }

  function cancel(): void {
    epoch++;
    request?.abort();
    request = null;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      if (recorder.state !== 'inactive') recorder.stop();
    }
    rejectStop?.(new DOMException('Recording cancelled', 'AbortError'));
    rejectStop = null;
    chunks = [];
    isStarting.value = false;
    releaseMicrophone();
    levels.value = Array(64).fill(0);
    mode.value = null;
    processing.value = false;
  }

  async function startRecording(current: number): Promise<void> {
    isStarting.value = true;
    chunks = [];
    levels.value = Array(64).fill(0);
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        throw new Error('Audio recording is not supported in this browser');
      }
      const acquired = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (current !== epoch) {
        acquired.getTracks().forEach((track) => track.stop());
        return;
      }
      stream = acquired;
      const mimeType = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/ogg;codecs=opus',
        'audio/ogg',
        'audio/mp4',
        'audio/wav',
      ].find((type) => MediaRecorder.isTypeSupported(type));
      recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      recorder.onerror = () => {
        options.onError('failed');
        cancel();
      };
      audioContext = new AudioContext();
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 256;
      audioContext.createMediaStreamSource(stream).connect(analyser);
      await audioContext.resume();
      if (current !== epoch) return;
      const samples = new Uint8Array(analyser.fftSize);
      let lastSample = 0;
      const sample = (time: number) => {
        if (current !== epoch) return;
        if (time - lastSample >= 150) {
          analyser.getByteTimeDomainData(samples);
          let power = 0;
          for (const value of samples) power += ((value - 128) / 128) ** 2;
          const amplitude = Math.min(1, Math.sqrt(power / samples.length) * 4);
          levels.value = [...levels.value.slice(1), amplitude];
          lastSample = time;
        }
        frame = requestAnimationFrame(sample);
      };
      recorder.start();
      isRecording.value = true;
      frame = requestAnimationFrame(sample);
    } finally {
      if (current === epoch) isStarting.value = false;
    }
  }

  function stopRecording(): Promise<File> {
    const active = recorder;
    if (!active || active.state === 'inactive') {
      return Promise.reject(new Error('No active recording'));
    }
    isRecording.value = false;
    return new Promise((resolve, reject) => {
      rejectStop = reject;
      active.onstop = () => {
        const type =
          chunks.find((chunk) => chunk.type)?.type ||
          active.mimeType ||
          'audio/webm';
        const blob = new Blob(chunks, { type });
        chunks = [];
        rejectStop = null;
        releaseMicrophone();
        if (!blob.size) {
          reject(new Error('Recording is empty'));
          return;
        }
        const subtype = type.split('/')[1]?.split(';')[0];
        const extension = subtype === 'mp4' ? 'm4a' : subtype || 'webm';
        resolve(new File([blob], `${crypto.randomUUID()}.${extension}`, { type }));
      };
      active.onerror = () => {
        rejectStop = null;
        releaseMicrophone();
        reject(new Error('Audio recording failed'));
      };
      try {
        active.stop();
      } catch (error) {
        rejectStop = null;
        releaseMicrophone();
        reject(error as Error);
      }
    });
  }

  async function start(nextMode: VoiceMode): Promise<void> {
    if (mode.value || busy.value) return;
    const current = ++epoch;
    mode.value = nextMode;
    try {
      if (nextMode === 'transcribe') {
        processing.value = true;
        await loadProviders();
        if (current !== epoch) return;
        processing.value = false;
        if (!selectedSttProvider.value) {
          options.onError('noProvider');
          cancel();
          return;
        }
      }
      await startRecording(current);
    } catch (error) {
      if (current !== epoch) return;
      console.error('Failed to start recording:', error);
      options.onError('failed');
      cancel();
    }
  }

  async function finish(): Promise<void> {
    if (!mode.value || busy.value || !isRecording.value) return;
    const current = epoch;
    const currentMode = mode.value;
    processing.value = true;
    request = new AbortController();
    const signal = request.signal;
    try {
      const file = await stopRecording();
      if (current !== epoch) return;
      if (currentMode === 'transcribe') {
        const response = await chatApi.transcribeAudio(
          file,
          selectedSttProvider.value,
          signal,
        );
        if (current !== epoch) return;
        if (response.data.status !== 'ok' || !response.data.data?.text) {
          throw new Error(response.data.message || 'Transcription failed');
        }
        const draft = options.draft.value;
        options.draft.value =
          draft +
          (draft && !/\s$/.test(draft) ? ' ' : '') +
          response.data.data.text;
      } else {
        const form = new FormData();
        form.append('file', file);
        const response = await fileApi.upload(form, signal);
        if (current !== epoch) return;
        const data = response.data.data;
        if (response.data.status !== 'ok' || !data?.attachment_id) {
          throw new Error(response.data.message || 'Audio upload failed');
        }
        options.stagedFiles.value.push({
          attachment_id: data.attachment_id,
          filename: data.filename,
          original_name: file.name,
          url: URL.createObjectURL(file),
          type: 'record',
        });
        mode.value = null;
        processing.value = false;
        await options.send();
      }
    } catch (error) {
      if (current !== epoch || signal.aborted) return;
      console.error('Failed to finish voice input:', error);
      options.onError(currentMode === 'transcribe' ? 'transcribeFailed' : 'failed');
    } finally {
      if (current === epoch) {
        mode.value = null;
        processing.value = false;
        request = null;
      }
    }
  }

  watch(selectedSttProvider, (value) =>
    chatPreferences((preferences) => {
      preferences.global.sttProvider = value;
    }),
  );
  watch(options.contextKey, cancel, { flush: 'sync' });
  onMounted(loadProviders);
  onBeforeUnmount(cancel);

  return {
    mode,
    busy,
    isRecording,
    levels,
    sttProviders,
    selectedSttProvider,
    loadProviders,
    start,
    finish,
    cancel,
  };
}
