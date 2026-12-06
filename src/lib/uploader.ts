import { genUploader, UploadAbortedError } from 'uploadthing/client';
import type { AssetUploadRouter } from '../../server';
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

export class UploadCancelledError extends Error {
  constructor() {
    super('Upload cancelled');
    this.name = 'UploadCancelledError';
  }
}

const { uploadFiles } = genUploader<AssetUploadRouter>({
  url: '/api/uploadthing',
  fetch: (input, init) => {
    const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const isSameOriginApi =
      targetUrl.startsWith('/api/') ||
      (typeof window !== 'undefined' && targetUrl.startsWith(`${window.location.origin}/api/`));

    if (isSameOriginApi) {
      return fetch(input, {
        ...init,
        credentials: 'include',
      });
    }
    return fetch(input, init);
  },
});

function extractUploadErrorMessage(err: unknown, fallback: string): string {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' && err.trim() ? err.trim() : fallback;
  }

  const record = err as {
    message?: unknown;
    data?: { error?: unknown; message?: unknown };
    cause?: unknown;
  };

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

  // Run 4 parallel chunk workers on persistent hosts, or 1 sequential stream on serverless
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
  const maxAttempts = 3;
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
        await new Promise((r) => setTimeout(r, 400 * attempt));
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

  let uploadedResult: Awaited<ReturnType<typeof uploadFiles>>;
  try {
    uploadedResult = await uploadFiles('assetUploader', {
      files: [file],
      signal: controller.signal,
      headers: extraHeaders,
      onUploadProgress: ({ loaded }) => {
        const safeLoaded = Math.min(Math.max(Number(loaded || 0), 0), totalBytes);
        const elapsedSec = Math.max((performance.now() - startTime) / 1000, 0.1);
        const progressPct =
          totalBytes > 0 ? Math.min((safeLoaded / totalBytes) * 100, 99.5) : 95;
        onProgress({
          uploadedBytes: safeLoaded,
          fileSize: totalBytes,
          progressPct,
          speedBytesPerSec: safeLoaded / elapsedSec,
        });
      },
    });
  } catch (err) {
    if (
      cancelled ||
      controller.signal.aborted ||
      err instanceof UploadAbortedError ||
      (err as { _tag?: string; name?: string } | null)?._tag === 'UploadAborted' ||
      (err as { name?: string } | null)?.name === 'UploadAbortedError'
    ) {
      throw new UploadCancelledError();
    }
    throw new Error(extractUploadErrorMessage(err, 'Direct upload to UploadThing failed.'));
  }

  if (cancelled || controller.signal.aborted) {
    throw new UploadCancelledError();
  }

  const uploaded = uploadedResult[0];
  if (!uploaded || !uploaded.key) {
    throw new Error('UploadThing did not return a valid file record.');
  }

  onPhaseChange?.('finalizing');

  const completeRes = await fetch('/api/uploads/uploadthing/complete', {
    method: 'POST',
    credentials: 'include',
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
      fileKey: uploaded.key,
      ufsUrl: uploaded.ufsUrl,
    }),
  });

  if (!completeRes.ok) {
    const errBody = await completeRes.json().catch(() => ({}));
    throw new Error(errBody.error || 'Failed to save uploaded file metadata.');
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
