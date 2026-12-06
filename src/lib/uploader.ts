import { version as UPLOADTHING_CLIENT_VERSION } from 'uploadthing/client';
import type { UserFileRecord } from '../types';

export interface UploadProgressPayload {
  uploadedBytes: number;
  fileSize: number;
  progressPct: number;
  speedBytesPerSec: number;
}

interface InitResponse {
  uploadId: string;
  chunkSize: number;
  fileName: string;
  storageKey: string;
}

interface ChunkJob {
  partNumber: number;
  offset: number;
  end: number;
}

interface PresignedUploadTarget {
  url: string;
  key: string;
  name: string;
  customId: string | null;
}

interface UploadThingIngestSuccess {
  url?: string;
  appUrl?: string;
  ufsUrl: string;
  fileHash?: string;
}

export class UploadCancelledError extends Error {
  constructor() {
    super('Upload cancelled');
    this.name = 'UploadCancelledError';
  }
}

class RetryableUploadError extends Error {
  refreshPresigned: boolean;
  constructor(message: string, refreshPresigned = false) {
    super(message);
    this.name = 'RetryableUploadError';
    this.refreshPresigned = refreshPresigned;
  }
}

function generateTraceHeaders(): { b3: string; traceparent: string } {
  const randomHex = (len: number) => {
    const chars = '0123456789abcdef';
    let out = '';
    for (let i = 0; i < len; i += 1) {
      out += chars.charAt(Math.floor(Math.random() * 16));
    }
    return out;
  };
  const traceId = randomHex(32);
  const spanId = randomHex(16);
  return {
    b3: `${traceId}-${spanId}-01`,
    traceparent: `00-${traceId}-${spanId}-01`,
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UploadCancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new UploadCancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitForNetworkOnline(signal: AbortSignal, maxWaitMs = 45_000): Promise<void> {
  if (typeof navigator === 'undefined' || navigator.onLine !== false) return;
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new UploadCancelledError());
      return;
    }
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener('online', onOnline);
      signal.removeEventListener('abort', onAbort);
    };
    const onOnline = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(new UploadCancelledError());
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, maxWaitMs);

    window.addEventListener('online', onOnline, { once: true });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function extractUploadErrorMessage(err: unknown, fallback: string): string {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' && err.trim() ? err.trim() : fallback;
  }

  const record = err as {
    message?: unknown;
    error?: unknown;
    data?: { error?: unknown; message?: unknown };
    cause?: unknown;
  };

  if (typeof record.error === 'string' && record.error.trim()) {
    return record.error.trim();
  }
  if (typeof record.data?.error === 'string' && record.data.error.trim()) {
    return record.data.error.trim();
  }
  if (typeof record.data?.message === 'string' && record.data.message.trim()) {
    return record.data.message.trim();
  }
  if (typeof record.message === 'string' && record.message.trim()) {
    return record.message.trim();
  }
  if (record.cause && record.cause !== err) {
    return extractUploadErrorMessage(record.cause, fallback);
  }
  return fallback;
}

export async function streamLargeFileUpload(params: {
  file: File;
  bucketId: string;
  bucketName?: string;
  bucketSlug?: string;
  folderPath: string;
  authToken?: string;
  storageBackend?: 'disk' | 'uploadthing';
  directThresholdBytes?: number;
  sequentialChunks?: boolean;
  onProgress: (progress: UploadProgressPayload) => void;
  onPhaseChange?: (phase: 'uploading' | 'finalizing') => void;
  registerAbort: (abortFn: () => void) => void;
}): Promise<UserFileRecord> {
  const {
    file,
    bucketId,
    bucketName,
    bucketSlug,
    folderPath,
    authToken,
    storageBackend = 'disk',
    directThresholdBytes,
    sequentialChunks,
    onProgress,
    onPhaseChange,
    registerAbort,
  } = params;

  const authHeaders: Record<string, string> = {
    'X-Requested-With': 'AssetVault',
  };
  if (authToken) {
    authHeaders.Authorization = `Bearer ${authToken}`;
  }

  if (storageBackend === 'uploadthing') {
    return uploadDirectToUploadThing({
      file,
      bucketId,
      bucketName,
      bucketSlug,
      folderPath,
      authHeaders,
      onProgress,
      onPhaseChange,
      registerAbort,
    });
  }

  let cancelled = false;
  const activeXhrs = new Set<XMLHttpRequest>();
  let uploadId = '';

  const abortFn = () => {
    cancelled = true;
    for (const xhr of activeXhrs) {
      xhr.abort();
    }
    activeXhrs.clear();
    if (uploadId) {
      fetch(`/api/uploads/${encodeURIComponent(uploadId)}`, {
        method: 'DELETE',
        credentials: 'include',
        headers: authHeaders,
      }).catch(() => undefined);
    }
  };
  registerAbort(abortFn);

  // Fast single-request upload when file fits within one chunk payload
  if (file.size > 0 && directThresholdBytes && file.size <= directThresholdBytes) {
    onPhaseChange?.('uploading');
    return uploadDirectSingleRequest({
      file,
      bucketId,
      folderPath,
      authHeaders,
      onProgress,
      onPhaseChange,
      registerXhr: (xhr) => activeXhrs.add(xhr),
      unregisterXhr: (xhr) => activeXhrs.delete(xhr),
      isCancelled: () => cancelled,
    });
  }

  const initRes = await fetch('/api/uploads/init', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify({
      bucketId,
      fileName: file.name,
      fileSize: file.size,
      folderPath,
      mimeType: file.type || 'application/octet-stream',
    }),
  });

  if (!initRes.ok) {
    const errBody = await initRes.json().catch(() => ({}));
    throw new Error(errBody.error || 'Failed to initialize upload.');
  }

  const initData = (await initRes.json()) as InitResponse;
  uploadId = initData.uploadId;
  const chunkSize = initData.chunkSize || 3 * 1024 * 1024;
  const totalBytes = file.size;

  if (cancelled) {
    abortFn();
    throw new UploadCancelledError();
  }

  onPhaseChange?.('uploading');

  const jobs: ChunkJob[] = [];
  if (totalBytes === 0) {
    jobs.push({ partNumber: 1, offset: 0, end: 0 });
  } else {
    let offset = 0;
    let partNumber = 1;
    while (offset < totalBytes) {
      const end = Math.min(offset + chunkSize, totalBytes);
      jobs.push({ partNumber, offset, end });
      offset = end;
      partNumber += 1;
    }
  }

  const startTime = performance.now();
  const partLoadedMap = new Map<number, number>();
  let nextIndex = 0;

  const emitProgress = () => {
    let uploadedBytes = 0;
    for (const loaded of partLoadedMap.values()) {
      uploadedBytes += loaded;
    }
    uploadedBytes = Math.min(uploadedBytes, totalBytes);
    const elapsedSec = Math.max((performance.now() - startTime) / 1000, 0.1);
    const speedBytesPerSec = uploadedBytes / elapsedSec;
    const progressPct = totalBytes > 0 ? Math.min((uploadedBytes / totalBytes) * 100, 99.5) : 100;
    onProgress({
      uploadedBytes,
      fileSize: totalBytes,
      progressPct,
      speedBytesPerSec,
    });
  };

  const concurrency = sequentialChunks ? 1 : Math.min(4, jobs.length);
  const runWorker = async () => {
    while (true) {
      if (cancelled) throw new UploadCancelledError();
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= jobs.length) return;

      const job = jobs[idx];
      const slice = file.slice(job.offset, job.end);

      await uploadChunkWithRetry({
        uploadId,
        authHeaders,
        partNumber: job.partNumber,
        offset: job.offset,
        blob: slice,
        onChunkProgress: (loaded) => {
          partLoadedMap.set(job.partNumber, loaded);
          emitProgress();
        },
        registerXhr: (xhr) => activeXhrs.add(xhr),
        unregisterXhr: (xhr) => activeXhrs.delete(xhr),
        isCancelled: () => cancelled,
      });
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));

  if (cancelled) {
    throw new UploadCancelledError();
  }

  onPhaseChange?.('finalizing');

  const completeRes = await fetch(`/api/uploads/${encodeURIComponent(uploadId)}/complete`, {
    method: 'POST',
    credentials: 'include',
    headers: authHeaders,
  });

  if (!completeRes.ok) {
    const errBody = await completeRes.json().catch(() => ({}));
    throw new Error(errBody.error || 'Failed to finalize uploaded file.');
  }

  const completeData = (await completeRes.json()) as { file: UserFileRecord };
  const elapsedSec = Math.max((performance.now() - startTime) / 1000, 0.1);

  onProgress({
    uploadedBytes: totalBytes,
    fileSize: totalBytes,
    progressPct: 100,
    speedBytesPerSec: totalBytes / elapsedSec,
  });

  return completeData.file;
}

function uploadDirectSingleRequest(params: {
  file: File;
  bucketId: string;
  folderPath: string;
  authHeaders: Record<string, string>;
  onProgress: (progress: UploadProgressPayload) => void;
  onPhaseChange?: (phase: 'uploading' | 'finalizing') => void;
  registerXhr: (xhr: XMLHttpRequest) => void;
  unregisterXhr: (xhr: XMLHttpRequest) => void;
  isCancelled: () => boolean;
}): Promise<UserFileRecord> {
  const {
    file,
    bucketId,
    folderPath,
    authHeaders,
    onProgress,
    onPhaseChange,
    registerXhr,
    unregisterXhr,
    isCancelled,
  } = params;

  const totalBytes = file.size;
  const startTime = performance.now();
  const query = new URLSearchParams({
    bucketId,
    fileName: file.name,
    folderPath,
    mimeType: file.type || 'application/octet-stream',
  });

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    registerXhr(xhr);

    xhr.open('POST', `/api/uploads/direct?${query.toString()}`, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-Requested-With', 'AssetVault');
    if (authHeaders.Authorization) {
      xhr.setRequestHeader('Authorization', authHeaders.Authorization);
    }
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        const uploadedBytes = Math.min(event.loaded, totalBytes);
        const elapsedSec = Math.max((performance.now() - startTime) / 1000, 0.1);
        const progressPct = totalBytes > 0 ? Math.min((uploadedBytes / totalBytes) * 100, 95) : 95;
        onProgress({
          uploadedBytes,
          fileSize: totalBytes,
          progressPct,
          speedBytesPerSec: uploadedBytes / elapsedSec,
        });
      }
    };

    xhr.upload.onload = () => {
      onPhaseChange?.('finalizing');
    };

    xhr.onload = () => {
      unregisterXhr(xhr);
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const parsed = JSON.parse(xhr.responseText) as { file: UserFileRecord };
          const elapsedSec = Math.max((performance.now() - startTime) / 1000, 0.1);
          onProgress({
            uploadedBytes: totalBytes,
            fileSize: totalBytes,
            progressPct: 100,
            speedBytesPerSec: totalBytes / elapsedSec,
          });
          resolve(parsed.file);
        } catch {
          reject(new Error('Invalid server response after upload.'));
        }
      } else {
        let message = `Upload failed (HTTP ${xhr.status})`;
        try {
          const parsed = JSON.parse(xhr.responseText);
          if (parsed?.error) message = parsed.error;
        } catch {
          // Ignore non-JSON
        }
        reject(new Error(message));
      }
    };

    xhr.onerror = () => {
      unregisterXhr(xhr);
      if (isCancelled()) {
        reject(new UploadCancelledError());
      } else {
        reject(new Error('Network error during upload.'));
      }
    };

    xhr.onabort = () => {
      unregisterXhr(xhr);
      reject(new UploadCancelledError());
    };

    xhr.send(file);
  });
}

async function uploadChunkWithRetry(params: {
  uploadId: string;
  authHeaders: Record<string, string>;
  partNumber: number;
  offset: number;
  blob: Blob;
  onChunkProgress: (loaded: number) => void;
  registerXhr: (xhr: XMLHttpRequest) => void;
  unregisterXhr: (xhr: XMLHttpRequest) => void;
  isCancelled: () => boolean;
}): Promise<void> {
  const maxAttempts = 5;
  let lastError: Error = new Error('Chunk upload failed.');

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (params.isCancelled()) {
      throw new UploadCancelledError();
    }
    try {
      await uploadSingleChunk(params);
      return;
    } catch (err) {
      if (err instanceof UploadCancelledError) {
        throw err;
      }
      lastError = err instanceof Error ? err : new Error('Chunk upload failed.');
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, Math.min(600 * attempt, 3000)));
      }
    }
  }

  throw lastError;
}

function uploadSingleChunk(params: {
  uploadId: string;
  authHeaders: Record<string, string>;
  partNumber: number;
  offset: number;
  blob: Blob;
  onChunkProgress: (loaded: number) => void;
  registerXhr: (xhr: XMLHttpRequest) => void;
  unregisterXhr: (xhr: XMLHttpRequest) => void;
  isCancelled: () => boolean;
}): Promise<void> {
  const {
    uploadId,
    authHeaders,
    partNumber,
    offset,
    blob,
    onChunkProgress,
    registerXhr,
    unregisterXhr,
    isCancelled,
  } = params;

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    registerXhr(xhr);

    xhr.open('PUT', `/api/uploads/${encodeURIComponent(uploadId)}/chunk`, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-Requested-With', 'AssetVault');
    if (authHeaders.Authorization) {
      xhr.setRequestHeader('Authorization', authHeaders.Authorization);
    }
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Part-Number', String(partNumber));
    xhr.setRequestHeader('X-Chunk-Offset', String(offset));

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onChunkProgress(event.loaded);
      }
    };

    xhr.onload = () => {
      unregisterXhr(xhr);
      if (xhr.status >= 200 && xhr.status < 300) {
        onChunkProgress(blob.size);
        resolve();
      } else {
        let message = `Chunk upload failed (HTTP ${xhr.status})`;
        try {
          const parsed = JSON.parse(xhr.responseText);
          if (parsed?.error) message = parsed.error;
        } catch {
          // Ignore non-JSON
        }
        reject(new Error(message));
      }
    };

    xhr.onerror = () => {
      unregisterXhr(xhr);
      if (isCancelled()) {
        reject(new UploadCancelledError());
      } else {
        reject(new Error('Network error during chunk upload.'));
      }
    };

    xhr.onabort = () => {
      unregisterXhr(xhr);
      reject(new UploadCancelledError());
    };

    xhr.send(blob);
  });
}

async function requestPresignedUploadTarget(params: {
  file: File;
  extraHeaders: Record<string, string>;
  traceHeaders: { b3: string; traceparent: string };
  signal: AbortSignal;
}): Promise<PresignedUploadTarget> {
  const { file, extraHeaders, traceHeaders, signal } = params;
  let lastError: Error = new Error('Unable to initialize cloud upload.');

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (signal.aborted) throw new UploadCancelledError();
    try {
      const res = await fetch('/api/uploadthing?actionType=upload&slug=assetUploader', {
        method: 'POST',
        credentials: 'include',
        signal,
        headers: {
          ...extraHeaders,
          'Content-Type': 'application/json',
          'x-uploadthing-package': 'uploadthing/client',
          'x-uploadthing-version': UPLOADTHING_CLIENT_VERSION,
          b3: traceHeaders.b3,
          traceparent: traceHeaders.traceparent,
        },
        body: JSON.stringify({
          input: null,
          files: [
            {
              name: file.name,
              size: file.size,
              type: file.type || 'application/octet-stream',
              lastModified: file.lastModified,
            },
          ],
        }),
      });

      const body = await res.json().catch(() => null);
      if (!res.ok) {
        const msg = extractUploadErrorMessage(body, `Upload initialization failed (HTTP ${res.status}).`);
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          throw new Error(msg);
        }
        throw new RetryableUploadError(msg);
      }

      if (!Array.isArray(body) || !body[0]?.url || !body[0]?.key) {
        throw new RetryableUploadError('UploadThing did not return a valid presigned URL.');
      }

      return body[0] as PresignedUploadTarget;
    } catch (err) {
      if (signal.aborted || (err as { name?: string })?.name === 'AbortError') {
        throw new UploadCancelledError();
      }
      if (!(err instanceof RetryableUploadError)) {
        // Native fetch network TypeError is retryable
        const isFetchError = err instanceof TypeError;
        if (!isFetchError) {
          throw err;
        }
      }
      lastError = err instanceof Error ? err : new Error('Unable to initialize cloud upload.');
      if (attempt < 3) {
        await waitForNetworkOnline(signal, 20_000);
        await sleep(500 * attempt, signal);
      }
    }
  }

  throw lastError;
}

async function queryRemoteRangeStart(params: {
  presignedUrl: string;
  traceHeaders: { b3: string; traceparent: string };
  signal: AbortSignal;
}): Promise<{ rangeStart: number; refreshPresigned: boolean }> {
  const { presignedUrl, traceHeaders, signal } = params;
  const timeoutAc = new AbortController();
  const timeoutId = setTimeout(() => timeoutAc.abort(), 10_000);
  const onParentAbort = () => timeoutAc.abort();
  signal.addEventListener('abort', onParentAbort, { once: true });

  try {
    const headRes = await fetch(presignedUrl, {
      method: 'HEAD',
      headers: traceHeaders,
      signal: timeoutAc.signal,
    });
    if (headRes.status === 401 || headRes.status === 403 || headRes.status === 410) {
      return { rangeStart: 0, refreshPresigned: true };
    }
    const parsed = parseInt(headRes.headers.get('x-ut-range-start') ?? '0', 10);
    return {
      rangeStart: Number.isFinite(parsed) && parsed > 0 ? parsed : 0,
      refreshPresigned: false,
    };
  } catch {
    if (signal.aborted) throw new UploadCancelledError();
    return { rangeStart: 0, refreshPresigned: false };
  } finally {
    clearTimeout(timeoutId);
    signal.removeEventListener('abort', onParentAbort);
  }
}

function sendResumablePutAttempt(params: {
  file: File;
  rangeStart: number;
  presignedUrl: string;
  traceHeaders: { b3: string; traceparent: string };
  signal: AbortSignal;
  onProgress: (loadedFromStartOfFile: number) => void;
  onUploadedAllBytes: () => void;
}): Promise<UploadThingIngestSuccess> {
  const {
    file,
    rangeStart,
    presignedUrl,
    traceHeaders,
    signal,
    onProgress,
    onUploadedAllBytes,
  } = params;

  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new UploadCancelledError());
      return;
    }

    const xhr = new XMLHttpRequest();
    let settled = false;
    let uploadFinishedSending = false;
    let lastProgressAt = Date.now();

    const cleanup = () => {
      clearInterval(stallCheckTimer);
      signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      xhr.abort();
      reject(new UploadCancelledError());
    };

    signal.addEventListener('abort', onAbort, { once: true });

    // Detect silent TCP stalls on slow/flaky mobile connections and auto-resume cleanly
    const stallCheckTimer = setInterval(() => {
      if (settled) return;
      const idleMs = Date.now() - lastProgressAt;
      const maxIdle = uploadFinishedSending ? 90_000 : 35_000;
      if (idleMs > maxIdle) {
        settled = true;
        cleanup();
        xhr.abort();
        reject(new RetryableUploadError('Upload stalled on slow connection; resuming...'));
      }
    }, 5_000);

    xhr.open('PUT', presignedUrl, true);
    xhr.setRequestHeader('Range', `bytes=${rangeStart}-`);
    xhr.setRequestHeader('x-uploadthing-version', UPLOADTHING_CLIENT_VERSION);
    xhr.setRequestHeader('b3', traceHeaders.b3);
    xhr.setRequestHeader('traceparent', traceHeaders.traceparent);
    xhr.responseType = 'json';

    if (rangeStart > 0) {
      onProgress(rangeStart);
    }

    xhr.upload.addEventListener('progress', (event) => {
      lastProgressAt = Date.now();
      const totalLoaded = Math.min(rangeStart + event.loaded, file.size);
      onProgress(totalLoaded);
    });

    xhr.upload.addEventListener('load', () => {
      uploadFinishedSending = true;
      lastProgressAt = Date.now();
      onUploadedAllBytes();
    });

    xhr.addEventListener('load', () => {
      if (settled) return;
      settled = true;
      cleanup();

      const resp = xhr.response as Record<string, unknown> | null;
      if (xhr.status >= 200 && xhr.status < 300 && resp && typeof resp === 'object') {
        if ('error' in resp && resp.error) {
          const errStr = String(resp.error);
          reject(new RetryableUploadError(errStr));
          return;
        }
        if (typeof resp.ufsUrl === 'string' && resp.ufsUrl) {
          resolve(resp as unknown as UploadThingIngestSuccess);
          return;
        }
      }

      const msg = extractUploadErrorMessage(resp, `Upload failed (HTTP ${xhr.status})`);
      if (xhr.status === 401 || xhr.status === 403 || xhr.status === 410) {
        reject(new RetryableUploadError(msg, true));
      } else if (xhr.status === 408 || xhr.status === 429 || xhr.status === 0 || xhr.status >= 500) {
        reject(new RetryableUploadError(msg));
      } else {
        reject(new Error(msg));
      }
    });

    xhr.addEventListener('error', () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal.aborted) {
        reject(new UploadCancelledError());
      } else {
        reject(new RetryableUploadError('Network connection dropped during upload; resuming...'));
      }
    });

    xhr.addEventListener('abort', () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new UploadCancelledError());
    });

    const formData = new FormData();
    formData.append('file', rangeStart > 0 ? file.slice(rangeStart) : file);
    xhr.send(formData);
  });
}

async function uploadDirectToUploadThing(params: {
  file: File;
  bucketId: string;
  bucketName?: string;
  bucketSlug?: string;
  folderPath: string;
  authHeaders: Record<string, string>;
  onProgress: (progress: UploadProgressPayload) => void;
  onPhaseChange?: (phase: 'uploading' | 'finalizing') => void;
  registerAbort: (abortFn: () => void) => void;
}): Promise<UserFileRecord> {
  const {
    file,
    bucketId,
    bucketName,
    bucketSlug,
    folderPath,
    authHeaders,
    onProgress,
    onPhaseChange,
    registerAbort,
  } = params;

  const controller = new AbortController();
  let cancelled = false;

  registerAbort(() => {
    cancelled = true;
    controller.abort();
  });

  if (cancelled) {
    throw new UploadCancelledError();
  }

  onPhaseChange?.('uploading');
  const startTime = performance.now();
  const totalBytes = file.size;

  const extraHeaders: Record<string, string> = {
    ...authHeaders,
    'x-bucket-id': bucketId,
    'x-folder-path': folderPath,
  };
  if (bucketName) extraHeaders['x-bucket-name'] = bucketName;
  if (bucketSlug) extraHeaders['x-bucket-slug'] = bucketSlug;

  let traceHeaders = generateTraceHeaders();
  let presigned = await requestPresignedUploadTarget({
    file,
    extraHeaders,
    traceHeaders,
    signal: controller.signal,
  });

  // Track monotonic byte progress and instantaneous windowed speed so resumes stay smooth
  let maxUploadedBytes = 0;
  let speedSampleTime = performance.now();
  let speedSampleBytes = 0;
  let smoothedSpeed = 0;

  const emitMonotonicProgress = (candidateBytes: number) => {
    const safeBytes = Math.min(Math.max(candidateBytes, maxUploadedBytes), totalBytes);
    maxUploadedBytes = safeBytes;

    const now = performance.now();
    const dtSec = (now - speedSampleTime) / 1000;
    if (dtSec >= 0.25) {
      const deltaBytes = Math.max(0, safeBytes - speedSampleBytes);
      const instantSpeed = deltaBytes / dtSec;
      smoothedSpeed =
        smoothedSpeed > 0 ? smoothedSpeed * 0.65 + instantSpeed * 0.35 : instantSpeed;
      speedSampleTime = now;
      speedSampleBytes = safeBytes;
    }

    const elapsedSec = Math.max((now - startTime) / 1000, 0.1);
    const displaySpeed = smoothedSpeed > 0 ? smoothedSpeed : safeBytes / elapsedSec;
    const progressPct =
      totalBytes > 0 ? Math.min((safeBytes / totalBytes) * 100, 99.5) : 95;

    onProgress({
      uploadedBytes: safeBytes,
      fileSize: totalBytes,
      progressPct,
      speedBytesPerSec: displaySpeed,
    });
  };

  const MAX_RESUME_ATTEMPTS = 8;
  let presignRefreshCount = 0;
  let ingestResponse: UploadThingIngestSuccess | null = null;
  let lastError: Error = new Error('Direct upload to UploadThing failed.');

  for (let attempt = 1; attempt <= MAX_RESUME_ATTEMPTS; attempt += 1) {
    if (cancelled || controller.signal.aborted) {
      throw new UploadCancelledError();
    }

    if (attempt > 1) {
      await waitForNetworkOnline(controller.signal, 45_000);
      const backoffMs = Math.min(800 * Math.pow(1.6, attempt - 2), 8000);
      await sleep(backoffMs, controller.signal);
    }

    let rangeStart = 0;
    if (attempt > 1 && totalBytes > 0) {
      const headInfo = await queryRemoteRangeStart({
        presignedUrl: presigned.url,
        traceHeaders,
        signal: controller.signal,
      });

      if (headInfo.refreshPresigned && presignRefreshCount < 2) {
        presignRefreshCount += 1;
        traceHeaders = generateTraceHeaders();
        presigned = await requestPresignedUploadTarget({
          file,
          extraHeaders,
          traceHeaders,
          signal: controller.signal,
        });
        rangeStart = 0;
      } else {
        rangeStart = Math.min(headInfo.rangeStart, totalBytes);
      }
      speedSampleTime = performance.now();
      speedSampleBytes = Math.max(rangeStart, maxUploadedBytes);
    }

    onPhaseChange?.('uploading');

    try {
      ingestResponse = await sendResumablePutAttempt({
        file,
        rangeStart,
        presignedUrl: presigned.url,
        traceHeaders,
        signal: controller.signal,
        onProgress: emitMonotonicProgress,
        onUploadedAllBytes: () => onPhaseChange?.('finalizing'),
      });
      break;
    } catch (err) {
      if (err instanceof UploadCancelledError || cancelled || controller.signal.aborted) {
        throw new UploadCancelledError();
      }
      if (!(err instanceof RetryableUploadError)) {
        throw err instanceof Error ? err : new Error(extractUploadErrorMessage(err, 'Upload failed.'));
      }

      lastError = err;
      if (err.refreshPresigned && presignRefreshCount < 2) {
        presignRefreshCount += 1;
        traceHeaders = generateTraceHeaders();
        presigned = await requestPresignedUploadTarget({
          file,
          extraHeaders,
          traceHeaders,
          signal: controller.signal,
        });
      }
    }
  }

  if (!ingestResponse || !ingestResponse.ufsUrl) {
    throw lastError;
  }

  if (cancelled || controller.signal.aborted) {
    throw new UploadCancelledError();
  }

  onPhaseChange?.('finalizing');

  // Persist file record + remote manifest with automatic retry on transient network drops
  let completeData: { file: UserFileRecord } | null = null;
  let lastCompleteError: Error = new Error('Failed to save uploaded file metadata.');

  for (let saveAttempt = 1; saveAttempt <= 4; saveAttempt += 1) {
    if (cancelled || controller.signal.aborted) {
      throw new UploadCancelledError();
    }
    try {
      const completeRes = await fetch('/api/uploads/uploadthing/complete', {
        method: 'POST',
        credentials: 'include',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify({
          bucketId,
          bucketName,
          bucketSlug,
          folderPath,
          fileName: file.name,
          fileSize: totalBytes,
          mimeType: file.type || 'application/octet-stream',
          fileKey: presigned.key,
          ufsUrl: ingestResponse.ufsUrl,
        }),
      });

      const body = await completeRes.json().catch(() => ({}));
      if (!completeRes.ok) {
        const msg = body?.error || `Failed to save uploaded file metadata (HTTP ${completeRes.status}).`;
        if (completeRes.status >= 400 && completeRes.status < 500 && completeRes.status !== 408 && completeRes.status !== 429) {
          throw new Error(msg);
        }
        throw new RetryableUploadError(msg);
      }

      completeData = body as { file: UserFileRecord };
      break;
    } catch (err) {
      if (cancelled || controller.signal.aborted || (err as { name?: string })?.name === 'AbortError') {
        throw new UploadCancelledError();
      }
      if (!(err instanceof RetryableUploadError) && !(err instanceof TypeError)) {
        throw err instanceof Error ? err : new Error('Failed to save uploaded file metadata.');
      }
      lastCompleteError = err instanceof Error ? err : new Error('Failed to save uploaded file metadata.');
      if (saveAttempt < 4) {
        await waitForNetworkOnline(controller.signal, 20_000);
        await sleep(600 * saveAttempt, controller.signal);
      }
    }
  }

  if (!completeData?.file) {
    throw lastCompleteError;
  }

  const elapsedSec = Math.max((performance.now() - startTime) / 1000, 0.1);
  onProgress({
    uploadedBytes: totalBytes,
    fileSize: totalBytes,
    progressPct: 100,
    speedBytesPerSec: totalBytes / elapsedSec,
  });

  return completeData.file;
}
