import { useEffect, useState } from 'react';
import {
  Archive,
  Box,
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  File as FileIcon,
  FileAudio,
  Trash2,
  X,
} from 'lucide-react';
import type { UserFileRecord } from '../types';
import {
  buildGameSnippet,
  formatBytes,
  formatDate,
  getAssetKind,
  resolvePublicFileUrl,
} from '../lib/formatters';

interface FileDetailsPanelProps {
  file: UserFileRecord | null;
  authToken?: string;
  onClose: () => void;
  onDelete: (file: UserFileRecord) => Promise<void>;
}

export function FileDetailsPanel({ file, authToken, onClose, onDelete }: FileDetailsPanelProps) {
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [urlStatus, setUrlStatus] = useState<'idle' | 'checking' | 'live' | 'error'>('idle');

  const directUrl = file ? resolvePublicFileUrl(file) : '';
  const isUploadThingHosted = Boolean(
    file &&
      (file.storage_backend === 'uploadthing' ||
        directUrl.includes('.ufs.sh/') ||
        directUrl.includes('utfs.io/'))
  );
  const isPrivatePreviewHost =
    typeof window !== 'undefined' &&
    window.location.hostname.startsWith('ais-dev-') &&
    !isUploadThingHosted;

  const checkLiveUrl = async (targetFile: UserFileRecord, targetUrl: string): Promise<boolean> => {
    const external =
      targetFile.storage_backend === 'uploadthing' ||
      targetUrl.includes('.ufs.sh/') ||
      targetUrl.includes('utfs.io/');
    if (external) {
      const headers: Record<string, string> = {};
      if (authToken) {
        headers.Authorization = `Bearer ${authToken}`;
      }
      const res = await fetch(`/api/files/${encodeURIComponent(targetFile.id)}/verify`, {
        credentials: 'include',
        headers,
      });
      if (!res.ok) return false;
      const body = (await res.json().catch(() => ({}))) as { live?: boolean };
      return Boolean(body.live);
    }

    const res = await fetch(targetUrl, { method: 'HEAD', credentials: 'include' });
    return res.ok;
  };

  useEffect(() => {
    setCopiedUrl(false);
    setCopiedSnippet(false);
    setConfirmingDelete(false);
    setDeleting(false);

    if (!file || !directUrl) {
      setUrlStatus('idle');
      return;
    }

    let active = true;
    setUrlStatus('checking');
    checkLiveUrl(file, directUrl)
      .then((live) => {
        if (active) setUrlStatus(live ? 'live' : 'error');
      })
      .catch(() => {
        if (active) setUrlStatus('error');
      });

    return () => {
      active = false;
    };
  }, [file?.id, directUrl, authToken]);

  if (!file) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-8 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-400">
          <FileIcon className="h-5 w-5" />
        </div>
        <p className="mt-3 text-sm font-medium text-slate-900">No asset selected</p>
        <p className="mt-1 max-w-xs text-xs leading-relaxed text-slate-500">
          Tap any uploaded 3D model, audio file, or archive to get its live direct URL for your
          app or game.
        </p>
      </div>
    );
  }

  const kind = getAssetKind(file.file_name, file.mime_type);
  const snippet = buildGameSnippet(file);

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(directUrl);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 2000);
    } catch {
      // Clipboard fallback ignored
    }
  };

  const handleCopySnippet = async () => {
    try {
      await navigator.clipboard.writeText(snippet.code);
      setCopiedSnippet(true);
      setTimeout(() => setCopiedSnippet(false), 2000);
    } catch {
      // Clipboard fallback ignored
    }
  };

  const handleVerifyLiveUrl = async () => {
    setUrlStatus('checking');
    try {
      const live = await checkLiveUrl(file, directUrl);
      setUrlStatus(live ? 'live' : 'error');
    } catch {
      setUrlStatus('error');
    }
  };

  const handleDelete = async () => {
    setDeleting(true);
    try {
      await onDelete(file);
    } finally {
      setDeleting(false);
    }
  };

  const renderPreview = () => {
    if (kind === 'image') {
      return (
        <div className="overflow-hidden rounded-lg border border-slate-200 bg-slate-50">
          <img
            src={directUrl}
            alt={file.file_name}
            referrerPolicy="no-referrer"
            className="max-h-52 w-full object-contain"
          />
        </div>
      );
    }

    if (kind === 'audio') {
      return (
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 space-y-3">
          <div className="flex items-center gap-2.5 text-slate-700">
            <FileAudio className="h-5 w-5 text-emerald-600" />
            <span className="text-xs font-medium">Audio Stream Preview</span>
          </div>
          <audio controls preload="metadata" src={directUrl} className="w-full" />
        </div>
      );
    }

    if (kind === 'video') {
      return (
        <div className="overflow-hidden rounded-lg border border-slate-200 bg-slate-950">
          <video controls preload="metadata" src={directUrl} className="max-h-52 w-full" />
        </div>
      );
    }

    const IconComponent =
      kind === '3d'
        ? Box
        : kind === 'archive'
          ? Archive
          : kind === 'data'
            ? Code2
            : FileIcon;

    const kindLabel =
      kind === '3d'
        ? '3D Asset (Ready for GLTFLoader / Three.js)'
        : kind === 'archive'
          ? 'Compressed Archive'
          : kind === 'data'
            ? 'Binary / Data Asset'
            : 'Hosted Asset File';

    return (
      <div className="flex items-center gap-3.5 rounded-lg border border-slate-200 bg-slate-50 p-4">
        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-emerald-700">
          <IconComponent className="h-5 w-5" />
        </div>
        <div className="min-w-0">
          <p className="text-xs font-semibold text-slate-900">{kindLabel}</p>
          <p className="mt-0.5 truncate font-mono text-[11px] text-slate-500">{file.mime_type}</p>
        </div>
      </div>
    );
  };

  return (
    <div className="flex h-full flex-col bg-white">
      <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
        <div className="min-w-0">
          <p className="text-[11px] font-medium text-slate-500">Asset Inspector</p>
          <h2 className="truncate text-sm font-semibold text-slate-900" title={file.file_name}>
            {file.file_name}
          </h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900"
          aria-label="Close file details"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-5">
        {renderPreview()}

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="direct-public-url" className="text-xs font-semibold text-slate-900">
              Public Direct URL
            </label>
            <button
              type="button"
              onClick={handleVerifyLiveUrl}
              className="text-[11px] font-medium text-emerald-700 hover:underline whitespace-nowrap"
            >
              {urlStatus === 'checking'
                ? 'Checking...'
                : urlStatus === 'live'
                  ? 'Verified live (CORS OK)'
                  : urlStatus === 'error'
                    ? 'Check failed — retry'
                    : 'Test live URL'}
            </button>
          </div>

          <div className="flex flex-col gap-2">
            <input
              id="direct-public-url"
              type="text"
              readOnly
              value={directUrl}
              onFocus={(e) => e.currentTarget.select()}
              className="h-10 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 font-mono text-xs text-slate-800 focus:border-emerald-600 focus:outline-none"
            />
            {isPrivatePreviewHost && (
              <p className="text-[11px] leading-relaxed text-amber-700">
                Private dev preview URL: external AIs and other devices require publishing this app
                or hosting on a public server so they are not blocked by AI Studio login.
              </p>
            )}
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={handleCopyUrl}
                className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 whitespace-nowrap"
              >
                {copiedUrl ? (
                  <>
                    <Check className="h-3.5 w-3.5" />
                    <span>Copied URL</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span>Copy URL</span>
                  </>
                )}
              </button>

              <a
                href={directUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap"
              >
                <ExternalLink className="h-3.5 w-3.5 text-slate-500" />
                <span>Open Link</span>
              </a>
            </div>
          </div>
        </div>

        <div className="divide-y divide-slate-100 border-y border-slate-200 text-xs">
          <div className="flex items-center justify-between py-2.5">
            <span className="text-slate-500">Size</span>
            <span className="font-mono font-medium text-slate-900">
              {formatBytes(file.size_bytes)} ({file.size_bytes.toLocaleString()} B)
            </span>
          </div>
          <div className="flex items-center justify-between py-2.5">
            <span className="text-slate-500">MIME Type</span>
            <span className="max-w-[220px] truncate font-mono text-slate-800">
              {file.mime_type}
            </span>
          </div>
          <div className="flex items-center justify-between py-2.5">
            <span className="text-slate-500">Directory</span>
            <span className="font-mono text-slate-800">/{file.folder_path || 'root'}</span>
          </div>
          {isUploadThingHosted && (
            <div className="flex items-center justify-between py-2.5">
              <span className="text-slate-500">Storage Host</span>
              <span className="font-mono text-slate-800">UploadThing CDN</span>
            </div>
          )}
          <div className="flex items-center justify-between py-2.5">
            <span className="text-slate-500">Uploaded</span>
            <span className="font-mono text-slate-800">{formatDate(file.created_at)}</span>
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-900">{snippet.label}</span>
            <button
              type="button"
              onClick={handleCopySnippet}
              className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap"
            >
              {copiedSnippet ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-600" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  <span>Copy snippet</span>
                </>
              )}
            </button>
          </div>
          <pre className="overflow-x-auto rounded-lg border border-slate-200 bg-slate-950 p-3 font-mono text-[11px] leading-relaxed text-slate-100">
            {snippet.code}
          </pre>
        </div>
      </div>

      <div className="border-t border-slate-200 bg-slate-50 px-5 py-3.5">
        {confirmingDelete ? (
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-red-700">Delete permanently?</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setConfirmingDelete(false)}
                disabled={deleting}
                className="min-h-[36px] rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleDelete}
                disabled={deleting}
                className="min-h-[36px] rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-60 whitespace-nowrap"
              >
                {deleting ? 'Deleting...' : 'Confirm Delete'}
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-3">
            <a
              href={directUrl}
              download={file.file_name}
              className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5 text-slate-500" />
              <span>Download</span>
            </a>

            <button
              type="button"
              onClick={() => setConfirmingDelete(true)}
              className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg border border-red-200 bg-white px-3.5 py-2 text-xs font-medium text-red-600 transition-colors hover:bg-red-50 whitespace-nowrap"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>Delete</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
