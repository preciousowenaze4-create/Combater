import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, DragEvent, FormEvent } from 'react';
import {
  AlertCircle,
  Archive,
  Box,
  Check,
  CheckCircle2,
  ChevronRight,
  Code2,
  Copy,
  CornerLeftUp,
  Database,
  File as FileIcon,
  FileAudio,
  FileImage,
  FileVideo,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  KeyRound,
  Link2,
  LogOut,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  User as UserIcon,
  X,
} from 'lucide-react';
import type { AuthUser, RuntimeConfig, StorageBucket, UploadTask, UserFileRecord } from '../types';
import {
  formatBytes,
  formatDate,
  getAssetKind,
  resolvePublicFileUrl,
} from '../lib/formatters';
import { streamLargeFileUpload, UploadCancelledError } from '../lib/uploader';
import { FileDetailsPanel } from './FileDetailsPanel';
import { UploadQueueDrawer } from './UploadQueueDrawer';

interface DashboardProps {
  user: AuthUser;
  authToken: string;
  config: RuntimeConfig;
  onLoggedOut: () => void;
}

type NavTab = 'storage' | 'files' | 'links' | 'account';

export function Dashboard({ user, authToken, config, onLoggedOut }: DashboardProps) {
  const [activeTab, setActiveTab] = useState<NavTab>('storage');
  const [buckets, setBuckets] = useState<StorageBucket[]>([]);
  const [activeBucket, setActiveBucket] = useState<StorageBucket | null>(null);
  const [bucketsLoading, setBucketsLoading] = useState(true);

  const [currentFolder, setCurrentFolder] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [files, setFiles] = useState<UserFileRecord[]>([]);
  const [allLinks, setAllLinks] = useState<UserFileRecord[]>([]);
  const [totalBytes, setTotalBytes] = useState(0);
  const [totalFiles, setTotalFiles] = useState(0);
  const [filesLoading, setFilesLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [selectedFile, setSelectedFile] = useState<UserFileRecord | null>(null);
  const [mobileDetailsOpen, setMobileDetailsOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string>('');

  // Create Storage Bucket modal
  const [bucketModalOpen, setBucketModalOpen] = useState(false);
  const [newBucketName, setNewBucketName] = useState('');
  const [creatingBucket, setCreatingBucket] = useState(false);
  const [bucketError, setBucketError] = useState('');

  // Create Folder modal
  const [folderModalOpen, setFolderModalOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [folderError, setFolderError] = useState('');

  const [isDragging, setIsDragging] = useState(false);
  const [uploadTasks, setUploadTasks] = useState<UploadTask[]>([]);
  const [logoFailed, setLogoFailed] = useState(false);

  // Account password change
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState('');
  const [passwordSuccess, setPasswordSuccess] = useState('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragCounterRef = useRef(0);
  const recentUploadsRef = useRef<Map<string, { record: UserFileRecord; expiresAt: number }>>(
    new Map()
  );

  const buildAuthHeaders = useCallback(
    (extra?: Record<string, string>) => {
      const headers: Record<string, string> = {
        'X-Requested-With': 'AssetVault',
        ...extra,
      };
      if (authToken) {
        headers.Authorization = `Bearer ${authToken}`;
      }
      return headers;
    },
    [authToken]
  );

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchInput.trim()), 200);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const fetchBuckets = useCallback(async () => {
    setBucketsLoading(true);
    try {
      const res = await fetch('/api/buckets', {
        credentials: 'include',
        headers: buildAuthHeaders(),
      });
      if (res.status === 401) {
        onLoggedOut();
        return;
      }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body.error || 'Failed to load storage buckets.');
      }
      const loaded = (body.buckets || []) as StorageBucket[];
      setBuckets(loaded);
      setActiveBucket((prev) => {
        if (prev) {
          return loaded.find((b) => b.id === prev.id) || loaded[0] || null;
        }
        return loaded[0] || null;
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load storages.');
    } finally {
      setBucketsLoading(false);
    }
  }, [buildAuthHeaders, onLoggedOut]);

  const fetchFiles = useCallback(async () => {
    if (!activeBucket) {
      setFiles([]);
      return;
    }
    setFilesLoading(true);
    setErrorMsg('');
    try {
      const params = new URLSearchParams();
      params.set('bucketId', activeBucket.id);
      if (currentFolder) params.set('folder', currentFolder);
      if (debouncedSearch) params.set('search', debouncedSearch);

      const res = await fetch(`/api/files?${params.toString()}`, {
        credentials: 'include',
        headers: buildAuthHeaders(),
      });
      if (res.status === 401) {
        onLoggedOut();
        return;
      }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body.error || 'Failed to load files.');
      }
      const serverFiles = (body.files || []) as UserFileRecord[];
      const now = Date.now();
      const extraRecent: UserFileRecord[] = [];
      for (const [id, entry] of recentUploadsRef.current.entries()) {
        if (entry.expiresAt <= now) {
          recentUploadsRef.current.delete(id);
          continue;
        }
        if (
          !debouncedSearch &&
          entry.record.bucket_id === activeBucket.id &&
          entry.record.folder_path === currentFolder &&
          !serverFiles.some((f) => f.id === entry.record.id)
        ) {
          extraRecent.push(entry.record);
        }
      }
      const nextFiles = extraRecent.length > 0 ? [...extraRecent, ...serverFiles] : serverFiles;

      setFiles(nextFiles);
      setTotalBytes(Number(body.totalBytes || 0));
      setTotalFiles(Number(body.totalFiles || 0));
      setSelectedFile((prev) => {
        if (!prev) return null;
        const matched = nextFiles.find((f) => f.id === prev.id);
        if (matched) return matched;
        const recent = recentUploadsRef.current.get(prev.id);
        return recent && recent.expiresAt > now ? recent.record : null;
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load files.');
    } finally {
      setFilesLoading(false);
    }
  }, [activeBucket, currentFolder, debouncedSearch, buildAuthHeaders, onLoggedOut]);

  const fetchAllLinks = useCallback(async () => {
    setFilesLoading(true);
    try {
      const params = new URLSearchParams({ all: '1' });
      if (debouncedSearch) params.set('search', debouncedSearch);

      const res = await fetch(`/api/files?${params.toString()}`, {
        credentials: 'include',
        headers: buildAuthHeaders(),
      });
      if (res.status === 401) {
        onLoggedOut();
        return;
      }
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        setAllLinks((body.files || []) as UserFileRecord[]);
        setTotalBytes(Number(body.totalBytes || 0));
        setTotalFiles(Number(body.totalFiles || 0));
      }
    } finally {
      setFilesLoading(false);
    }
  }, [debouncedSearch, buildAuthHeaders, onLoggedOut]);

  useEffect(() => {
    fetchBuckets();
  }, [fetchBuckets]);

  useEffect(() => {
    if (activeTab === 'files') {
      fetchFiles();
    } else if (activeTab === 'links' || activeTab === 'account') {
      fetchAllLinks();
    }
  }, [activeTab, fetchFiles, fetchAllLinks]);

  const handleLogOut = async () => {
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'include',
      headers: buildAuthHeaders(),
    }).catch(() => undefined);
    onLoggedOut();
  };

  const handleChangePassword = async (e: FormEvent) => {
    e.preventDefault();
    setPasswordError('');
    setPasswordSuccess('');

    if (!currentPassword) {
      setPasswordError('Enter your current password.');
      return;
    }
    if (newPassword.length < 6) {
      setPasswordError('New password must be at least 6 characters.');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setPasswordError('New passwords do not match.');
      return;
    }

    setChangingPassword(true);
    try {
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        credentials: 'include',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          currentPassword,
          newPassword,
          confirmPassword: confirmNewPassword,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setPasswordError(body.error || 'Unable to update password.');
        return;
      }

      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      setPasswordSuccess(body.message || 'Password updated successfully.');
    } catch (err) {
      setPasswordError(err instanceof Error ? err.message : 'Unable to update password.');
    } finally {
      setChangingPassword(false);
    }
  };

  const handleCreateBucket = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = newBucketName.trim();
    if (trimmed.length < 2) {
      setBucketError('Enter a storage name (at least 2 characters).');
      return;
    }

    setCreatingBucket(true);
    setBucketError('');
    try {
      const res = await fetch('/api/buckets', {
        method: 'POST',
        credentials: 'include',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ name: trimmed }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body.error || 'Failed to create storage.');
      }

      const createdBucket = body.bucket as StorageBucket;
      setNewBucketName('');
      setBucketModalOpen(false);
      await fetchBuckets();
      setActiveBucket(createdBucket);
      setCurrentFolder('');
      setSelectedFile(null);
      setActiveTab('files');
    } catch (err) {
      setBucketError(err instanceof Error ? err.message : 'Unable to create storage.');
    } finally {
      setCreatingBucket(false);
    }
  };

  const handleDeleteBucket = async (bucket: StorageBucket) => {
    const res = await fetch(`/api/buckets/${encodeURIComponent(bucket.id)}`, {
      method: 'DELETE',
      credentials: 'include',
      headers: buildAuthHeaders(),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      setErrorMsg(body.error || 'Failed to delete storage.');
      return;
    }
    if (activeBucket?.id === bucket.id) {
      setActiveBucket(null);
      setCurrentFolder('');
      setSelectedFile(null);
    }
    await fetchBuckets();
  };

  const startUploadForFiles = async (fileList: FileList | File[]) => {
    if (!activeBucket) {
      setBucketModalOpen(true);
      return;
    }
    const picked = Array.from(fileList);
    if (picked.length === 0) return;

    const targetBucketId = activeBucket.id;
    const targetBucketName = activeBucket.name;
    const targetBucketSlug = activeBucket.slug;
    const targetFolder = currentFolder;
    const limitLabel = config.maxFileSizeLabel || (config.uploadthingConfigured ? '2 GB' : '6 GB');

    const queuedItems: Array<{ file: File; taskId: string }> = [];
    const newTasks: UploadTask[] = [];

    for (const file of picked) {
      const taskId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      if (file.size > config.maxFileSizeBytes) {
        newTasks.push({
          id: taskId,
          fileName: file.name,
          fileSize: file.size,
          uploadedBytes: 0,
          progressPct: 0,
          speedBytesPerSec: 0,
          status: 'error',
          error: `Exceeds ${limitLabel} per-file upload limit.`,
        });
      } else {
        newTasks.push({
          id: taskId,
          fileName: file.name,
          fileSize: file.size,
          uploadedBytes: 0,
          progressPct: 0,
          speedBytesPerSec: 0,
          status: 'queued',
        });
        queuedItems.push({ file, taskId });
      }
    }

    if (newTasks.length > 0) {
      setUploadTasks((prev) => [...newTasks.reverse(), ...prev]);
    }
    if (queuedItems.length === 0) return;

    let nextIndex = 0;
    const uploadSingleItem = async ({ file, taskId }: { file: File; taskId: string }) => {
      try {
        const uploadedRecord = await streamLargeFileUpload({
          file,
          bucketId: targetBucketId,
          bucketName: targetBucketName,
          bucketSlug: targetBucketSlug,
          folderPath: targetFolder,
          authToken,
          storageBackend: config.storageBackend,
          directThresholdBytes: config.chunkSizeBytes,
          sequentialChunks: Boolean(config.isServerless),
          registerAbort: (abortFn) => {
            setUploadTasks((prev) =>
              prev.map((t) => (t.id === taskId ? { ...t, abort: abortFn } : t))
            );
          },
          onPhaseChange: (phase) => {
            setUploadTasks((prev) =>
              prev.map((t) => (t.id === taskId ? { ...t, status: phase } : t))
            );
          },
          onProgress: (progress) => {
            setUploadTasks((prev) =>
              prev.map((t) =>
                t.id === taskId
                  ? {
                      ...t,
                      uploadedBytes: progress.uploadedBytes,
                      progressPct: progress.progressPct,
                      speedBytesPerSec: progress.speedBytesPerSec,
                    }
                  : t
              )
            );
          },
        });

        setUploadTasks((prev) =>
          prev.map((t) =>
            t.id === taskId
              ? {
                  ...t,
                  uploadedBytes: file.size,
                  progressPct: 100,
                  status: 'completed',
                  retry: undefined,
                }
              : t
          )
        );

        recentUploadsRef.current.set(uploadedRecord.id, {
          record: uploadedRecord,
          expiresAt: Date.now() + 30_000,
        });
        setSelectedFile(uploadedRecord);
        setFiles((prev) => [uploadedRecord, ...prev.filter((item) => item.id !== uploadedRecord.id)]);
      } catch (err) {
        if (err instanceof UploadCancelledError) {
          setUploadTasks((prev) =>
            prev.map((t) => (t.id === taskId ? { ...t, status: 'cancelled' } : t))
          );
        } else {
          setUploadTasks((prev) =>
            prev.map((t) =>
              t.id === taskId
                ? {
                    ...t,
                    status: 'error',
                    error: err instanceof Error ? err.message : 'Upload failed.',
                    retry: () => {
                      setUploadTasks((curr) => curr.filter((item) => item.id !== taskId));
                      startUploadForFiles([file]);
                    },
                  }
                : t
            )
          );
        }
      }
    };

    // Keep full uplink bandwidth dedicated to large files so mobile/slow networks finish fast without dropping
    const hasLargeFile = queuedItems.some((item) => item.file.size > 15 * 1024 * 1024);
    const workerCount = hasLargeFile ? 1 : Math.min(2, queuedItems.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIndex < queuedItems.length) {
          const item = queuedItems[nextIndex];
          nextIndex += 1;
          if (item) {
            await uploadSingleItem(item);
          }
        }
      })
    );

    fetchBuckets().catch(() => undefined);
    fetchFiles().catch(() => undefined);
  };

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      startUploadForFiles(e.target.files);
      e.target.value = '';
    }
  };

  const handleCreateFolder = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeBucket) return;
    const trimmed = newFolderName.trim();
    if (!trimmed) {
      setFolderError('Enter a folder name.');
      return;
    }

    setCreatingFolder(true);
    setFolderError('');
    try {
      const res = await fetch('/api/folders', {
        method: 'POST',
        credentials: 'include',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          bucketId: activeBucket.id,
          bucketName: activeBucket.name,
          bucketSlug: activeBucket.slug,
          name: trimmed,
          folderPath: currentFolder,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body.error || 'Failed to create folder.');
      }

      setNewFolderName('');
      setFolderModalOpen(false);
      await fetchFiles();
    } catch (err) {
      setFolderError(err instanceof Error ? err.message : 'Unable to create folder.');
    } finally {
      setCreatingFolder(false);
    }
  };

  const handleDeleteRecord = async (record: UserFileRecord) => {
    const res = await fetch(`/api/files/${encodeURIComponent(record.id)}`, {
      method: 'DELETE',
      credentials: 'include',
      headers: buildAuthHeaders(),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      setErrorMsg(body.error || 'Failed to delete item.');
      return;
    }
    recentUploadsRef.current.delete(record.id);
    if (selectedFile?.id === record.id) {
      setSelectedFile(null);
      setMobileDetailsOpen(false);
    }
    await Promise.all([fetchBuckets(), fetchFiles(), fetchAllLinks()]);
  };

  const handleCopyQuickUrl = async (item: UserFileRecord) => {
    try {
      await navigator.clipboard.writeText(resolvePublicFileUrl(item));
      setCopiedId(item.id);
      setTimeout(() => setCopiedId(''), 1800);
    } catch {
      // Clipboard fallback ignored
    }
  };

  const handleRowClick = (item: UserFileRecord) => {
    if (item.is_folder) {
      const nextFolder = item.folder_path ? `${item.folder_path}/${item.file_name}` : item.file_name;
      setCurrentFolder(nextFolder);
      setSearchInput('');
      setSelectedFile(null);
      setMobileDetailsOpen(false);
      return;
    }
    setSelectedFile(item);
    setMobileDetailsOpen(true);
  };

  const navigateUpFolder = () => {
    if (!currentFolder) return;
    const parts = currentFolder.split('/').filter(Boolean);
    parts.pop();
    setCurrentFolder(parts.join('/'));
    setSelectedFile(null);
  };

  const breadcrumbs = useMemo(() => {
    if (!currentFolder) return [];
    const parts = currentFolder.split('/').filter(Boolean);
    return parts.map((name, idx) => ({
      name,
      path: parts.slice(0, idx + 1).join('/'),
    }));
  }, [currentFolder]);

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragCounterRef.current += 1;
    if (e.dataTransfer.types.includes('Files') && activeBucket) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragCounterRef.current -= 1;
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0;
      setIsDragging(false);
    }
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragCounterRef.current = 0;
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0 && activeBucket) {
      setActiveTab('files');
      startUploadForFiles(e.dataTransfer.files);
    }
  };

  const renderRowIcon = (item: UserFileRecord) => {
    if (item.is_folder) {
      return <Folder className="h-4.5 w-4.5 shrink-0 text-slate-600" />;
    }
    const kind = getAssetKind(item.file_name, item.mime_type);
    if (kind === '3d') return <Box className="h-4.5 w-4.5 shrink-0 text-emerald-700" />;
    if (kind === 'audio') return <FileAudio className="h-4.5 w-4.5 shrink-0 text-slate-600" />;
    if (kind === 'archive') return <Archive className="h-4.5 w-4.5 shrink-0 text-slate-600" />;
    if (kind === 'image') return <FileImage className="h-4.5 w-4.5 shrink-0 text-slate-600" />;
    if (kind === 'video') return <FileVideo className="h-4.5 w-4.5 shrink-0 text-slate-600" />;
    if (kind === 'data') return <Code2 className="h-4.5 w-4.5 shrink-0 text-slate-600" />;
    return <FileIcon className="h-4.5 w-4.5 shrink-0 text-slate-500" />;
  };

  const totalUsedAcrossBuckets = useMemo(
    () => buckets.reduce((acc, b) => acc + Number(b.total_bytes || 0), 0),
    [buckets]
  );

  const totalCountAcrossBuckets = useMemo(
    () => buckets.reduce((acc, b) => acc + Number(b.file_count || 0), 0),
    [buckets]
  );

  return (
    <div
      className="flex h-[100dvh] flex-col overflow-hidden bg-slate-50 text-slate-900"
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {/* Accept ANY file type from tiny KB assets up to 6GB */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        onChange={handleFileInputChange}
        className="hidden"
        aria-label="Choose any files to upload"
      />

      {/* Compact Top App Bar */}
      <header className="shrink-0 border-b border-slate-200 bg-white">
        <div className="flex h-12 items-center justify-between gap-4 px-4 sm:px-6">
          <div className="flex items-center gap-2.5 min-w-0">
            {logoFailed ? (
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-emerald-600 text-xs font-bold text-white">
                A
              </span>
            ) : (
              <img
                src="/app-logo.jpg"
                alt="AssetVault"
                referrerPolicy="no-referrer"
                onError={() => setLogoFailed(true)}
                className="h-7 w-7 shrink-0 rounded-lg object-cover border border-slate-200/70"
              />
            )}
            <span className="truncate text-sm font-semibold tracking-tight text-slate-900 whitespace-nowrap">
              AssetVault
            </span>
          </div>

          {/* Desktop Navigation Tabs */}
          <nav className="hidden md:flex items-center gap-1" aria-label="Primary navigation">
            <button
              type="button"
              onClick={() => setActiveTab('storage')}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                activeTab === 'storage'
                  ? 'bg-slate-100 text-slate-900 font-semibold'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Storage
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('files')}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                activeTab === 'files'
                  ? 'bg-slate-100 text-slate-900 font-semibold'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Files
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('links')}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                activeTab === 'links'
                  ? 'bg-slate-100 text-slate-900 font-semibold'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Links
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('account')}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                activeTab === 'account'
                  ? 'bg-slate-100 text-slate-900 font-semibold'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Account
            </button>
          </nav>

          <div className="flex items-center gap-2 shrink-0">
            <span className="hidden sm:inline truncate max-w-[140px] text-xs font-medium text-slate-600">
              {user.displayName}
            </span>
            <button
              type="button"
              onClick={handleLogOut}
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <LogOut className="h-3.5 w-3.5 text-slate-500" />
              <span>Log Out</span>
            </button>
          </div>
        </div>
      </header>

      {errorMsg && (
        <div
          role="alert"
          className="shrink-0 flex items-center justify-between gap-3 border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-700 sm:px-6"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorMsg('')}
            className="text-red-700 hover:text-red-900"
            aria-label="Dismiss error"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* TAB 1: STORAGE BUCKETS */}
      {activeTab === 'storage' && (
        <main className="flex-1 overflow-y-auto bg-slate-50 pb-24 md:pb-8">
          <div className="mx-auto max-w-4xl px-4 py-4 sm:px-6 sm:py-6 space-y-4">
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs sm:p-5">
              <div>
                <h1 className="text-base font-semibold tracking-tight text-slate-900 sm:text-lg">
                  Your Storages
                </h1>
                <p className="mt-0.5 font-mono text-[11px] text-slate-500">
                  {buckets.length} {buckets.length === 1 ? 'storage' : 'storages'} ·{' '}
                  {totalCountAcrossBuckets} files · {formatBytes(totalUsedAcrossBuckets)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setBucketError('');
                  setNewBucketName('');
                  setBucketModalOpen(true);
                }}
                className="inline-flex min-h-[42px] items-center gap-1.5 rounded-xl bg-emerald-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 active:scale-[0.99] whitespace-nowrap shrink-0"
              >
                <Plus className="h-4 w-4" />
                <span>Create Storage</span>
              </button>
            </div>

            {config.uploadthingError ? (
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-amber-950"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                <span>{config.uploadthingError}</span>
              </div>
            ) : (
              config.isServerless &&
              !config.uploadthingConfigured && (
                <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-amber-900">
                  Running on Vercel serverless without cloud storage: Vercel limits direct uploads to{' '}
                  <span className="font-mono">/tmp</span> per container. Add{' '}
                  <span className="font-mono">UPLOADTHING_TOKEN</span> in your Vercel Environment
                  Variables for fast, permanent CORS-enabled CDN links.
                </div>
              )
            )}

            {bucketsLoading ? (
              <div className="space-y-2.5">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-18 rounded-2xl border border-slate-200 bg-white animate-pulse" />
                ))}
              </div>
            ) : buckets.length === 0 ? (
              <div className="rounded-2xl border border-slate-200 bg-white p-7 text-center shadow-2xs sm:p-10">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-emerald-200 bg-emerald-50 text-emerald-700">
                  <Database className="h-6 w-6" />
                </div>
                <h2 className="mt-4 text-base font-semibold tracking-tight text-slate-900">
                  Create your first storage
                </h2>
                <p className="mx-auto mt-1.5 max-w-sm text-xs leading-relaxed text-slate-500">
                  Create a storage bucket first (for example <span className="font-mono text-slate-700">City online</span> or{' '}
                  <span className="font-mono text-slate-700">Game Assets</span>). Once created, upload any files up to{' '}
                  {config.maxFileSizeLabel || (config.uploadthingConfigured ? '2 GB' : '6 GB')} and copy their permanent URLs.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setBucketError('');
                    setNewBucketName('');
                    setBucketModalOpen(true);
                  }}
                  className="mt-5 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-emerald-600 px-5 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-700"
                >
                  <Plus className="h-4 w-4" />
                  <span>Create Storage</span>
                </button>
              </div>
            ) : (
              <div className="divide-y divide-slate-200 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs">
                {buckets.map((bucket) => {
                  const isCurrent = activeBucket?.id === bucket.id;
                  return (
                    <div
                      key={bucket.id}
                      onClick={() => {
                        setActiveBucket(bucket);
                        setCurrentFolder('');
                        setSelectedFile(null);
                        setActiveTab('files');
                      }}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setActiveBucket(bucket);
                          setCurrentFolder('');
                          setSelectedFile(null);
                          setActiveTab('files');
                        }
                      }}
                      className="flex min-h-[68px] cursor-pointer items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-slate-50 active:bg-slate-100/70"
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <span
                          className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border ${
                            isCurrent
                              ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                              : 'border-slate-200 bg-slate-50 text-slate-600'
                          }`}
                        >
                          <HardDrive className="h-5 w-5" />
                        </span>
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold text-slate-900">
                            {bucket.name}
                          </p>
                          <p className="mt-0.5 font-mono text-[11px] text-slate-500">
                            {bucket.file_count} {bucket.file_count === 1 ? 'file' : 'files'} ·{' '}
                            {formatBytes(bucket.total_bytes)} ·{' '}
                            {config.uploadthingConfigured ? 'UploadThing CDN' : 'Direct URLs'}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeleteBucket(bucket);
                          }}
                          title="Delete storage"
                          aria-label={`Delete storage ${bucket.name}`}
                          className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-red-50 hover:text-red-600"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                        <ChevronRight className="h-4 w-4 text-slate-400" />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </main>
      )}

      {/* TAB 2: FILES & UPLOAD (Unlocked once a storage bucket exists) */}
      {activeTab === 'files' && (
        <div className="relative flex flex-1 min-h-0 flex-col bg-slate-50">
          {!activeBucket ? (
            <div className="flex flex-1 flex-col items-center justify-center px-4 pb-24 text-center">
              <div className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-7 shadow-2xs">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-emerald-200 bg-emerald-50 text-emerald-700">
                  <Database className="h-6 w-6" />
                </div>
                <h2 className="mt-4 text-base font-semibold tracking-tight text-slate-900">
                  Create a storage first
                </h2>
                <p className="mt-1.5 text-xs leading-relaxed text-slate-500">
                  Create a storage bucket to organize your files and unlock uploading.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setBucketError('');
                    setNewBucketName('');
                    setBucketModalOpen(true);
                  }}
                  className="mt-5 inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-5 text-xs font-semibold text-white hover:bg-emerald-700"
                >
                  <Plus className="h-4 w-4" />
                  <span>Create Storage</span>
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* Bucket Breadcrumb */}
              <div className="shrink-0 border-b border-slate-200 bg-white px-4 py-2.5 sm:px-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1 text-xs sm:text-sm">
                    <button
                      type="button"
                      onClick={() => setActiveTab('storage')}
                      className="text-slate-500 hover:text-slate-900 whitespace-nowrap"
                    >
                      Storages
                    </button>
                    <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                    <button
                      type="button"
                      onClick={() => {
                        setCurrentFolder('');
                        setSearchInput('');
                        setSelectedFile(null);
                      }}
                      className={`whitespace-nowrap ${
                        breadcrumbs.length === 0
                          ? 'font-semibold text-slate-900'
                          : 'text-slate-500 hover:text-slate-900'
                      }`}
                    >
                      {activeBucket.name}
                    </button>

                    {breadcrumbs.map((crumb, idx) => (
                      <span key={crumb.path} className="flex items-center gap-1">
                        <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                        <button
                          type="button"
                          onClick={() => {
                            setCurrentFolder(crumb.path);
                            setSelectedFile(null);
                          }}
                          className={`max-w-[140px] truncate ${
                            idx === breadcrumbs.length - 1
                              ? 'font-semibold text-slate-900'
                              : 'text-slate-500 hover:text-slate-900'
                          }`}
                        >
                          {crumb.name}
                        </button>
                      </span>
                    ))}
                  </nav>

                  <span className="font-mono text-[11px] text-slate-500">
                    {totalFiles} {totalFiles === 1 ? 'file' : 'files'} · {formatBytes(totalBytes)}
                  </span>
                </div>
              </div>

              {/* Search + Upload Toolbar */}
              <div className="shrink-0 border-b border-slate-200 bg-white/80 px-4 py-2.5 sm:px-6">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="relative flex-1 sm:max-w-sm">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                    <input
                      type="search"
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                      placeholder={`Search in ${activeBucket.name}...`}
                      className="h-10 w-full rounded-xl border border-slate-200 bg-slate-50/70 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600/15"
                    />
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => fetchFiles()}
                      disabled={filesLoading}
                      className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                      aria-label="Refresh files"
                    >
                      <RefreshCw className={`h-4 w-4 ${filesLoading ? 'animate-spin' : ''}`} />
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setFolderError('');
                        setNewFolderName('');
                        setFolderModalOpen(true);
                      }}
                      className="inline-flex h-10 flex-1 sm:flex-none items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                    >
                      <FolderPlus className="h-4 w-4 text-slate-500" />
                      <span>Create folder</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="inline-flex h-10 flex-1 sm:flex-none items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-700 active:scale-[0.99] whitespace-nowrap shrink-0"
                    >
                      <Upload className="h-4 w-4" />
                      <span>Upload files</span>
                    </button>
                  </div>
                </div>
              </div>

              {config.uploadthingError && (
                <div
                  role="alert"
                  className="shrink-0 flex items-start gap-2 border-b border-amber-300 bg-amber-50 px-4 py-2.5 text-xs leading-relaxed text-amber-950 sm:px-6"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                  <span>{config.uploadthingError}</span>
                </div>
              )}

              {/* Split View: Files + Desktop Inspector */}
              <div className="relative flex flex-1 min-h-0">
                {isDragging && (
                  <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center border-2 border-dashed border-emerald-500 bg-emerald-50/90 p-6">
                    <div className="text-center">
                      <Upload className="mx-auto h-8 w-8 text-emerald-600" />
                      <p className="mt-2 text-sm font-semibold text-slate-900">
                        Drop any files to upload into {activeBucket.name}
                      </p>
                    </div>
                  </div>
                )}

                <section
                  aria-label="Files and folders"
                  className="flex-1 min-w-0 overflow-y-auto bg-slate-50 px-3 py-3 pb-24 sm:px-6 sm:py-4 md:pb-6"
                >
                  {currentFolder && !debouncedSearch && (
                    <button
                      type="button"
                      onClick={navigateUpFolder}
                      className="mb-2.5 flex min-h-[44px] w-full items-center gap-2.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-left text-xs font-medium text-slate-600 shadow-2xs hover:bg-slate-50"
                    >
                      <CornerLeftUp className="h-4 w-4 text-slate-400" />
                      <span>Back to parent folder</span>
                    </button>
                  )}

                  {filesLoading ? (
                    <div className="divide-y divide-slate-100 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs">
                      {[0, 1, 2, 3].map((idx) => (
                        <div key={idx} className="flex h-15 items-center justify-between px-4">
                          <div className="flex items-center gap-3">
                            <div className="h-9 w-9 rounded-xl bg-slate-100 animate-pulse" />
                            <div className="h-3.5 w-44 rounded bg-slate-200 animate-pulse" />
                          </div>
                          <div className="h-3 w-16 rounded bg-slate-100 animate-pulse" />
                        </div>
                      ))}
                    </div>
                  ) : files.length === 0 ? (
                    <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-6 text-center shadow-2xs sm:p-10">
                      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-emerald-200 bg-emerald-50 text-emerald-700">
                        <Upload className="h-5 w-5" />
                      </div>
                      <h3 className="mt-4 text-base font-semibold tracking-tight text-slate-900">
                        {debouncedSearch
                          ? `No matches for "${debouncedSearch}"`
                          : currentFolder
                            ? 'This folder is empty'
                            : `Ready to upload to ${activeBucket.name}`}
                      </h3>
                      <p className="mx-auto mt-1.5 max-w-sm text-xs leading-relaxed text-slate-500">
                        {debouncedSearch
                          ? 'Try another search term or clear your filter.'
                          : `Upload 3D models (.glb, .fbx, .obj), audio (.mp3, .wav, .ogg), archives, videos, or any file from small KB assets up to ${config.maxFileSizeLabel || (config.uploadthingConfigured ? '2 GB' : '6 GB')}.`}
                      </p>

                      {!debouncedSearch && (
                        <>
                          <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:justify-center">
                            <button
                              type="button"
                              onClick={() => fileInputRef.current?.click()}
                              className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-emerald-600 px-5 py-2.5 text-xs font-semibold text-white hover:bg-emerald-700 active:scale-[0.99]"
                            >
                              <Upload className="h-4 w-4" />
                              <span>Choose Files to Upload</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setFolderError('');
                                setNewFolderName('');
                                setFolderModalOpen(true);
                              }}
                              className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                            >
                              <FolderPlus className="h-4 w-4 text-slate-500" />
                              <span>New Folder</span>
                            </button>
                          </div>

                          <div className="mt-6 grid grid-cols-3 divide-x divide-slate-200 rounded-xl border border-slate-200 bg-slate-50/70 py-3 text-center">
                            <div className="px-2">
                              <p className="font-mono text-xs font-semibold text-slate-900">
                                {config.maxFileSizeLabel || (config.uploadthingConfigured ? '2 GB' : '6 GB')}
                              </p>
                              <p className="mt-0.5 text-[11px] text-slate-500">Max file</p>
                            </div>
                            <div className="px-2">
                              <p className="font-mono text-xs font-semibold text-slate-900">
                                {config.uploadthingConfigured ? 'Direct' : 'Fast'}
                              </p>
                              <p className="mt-0.5 text-[11px] text-slate-500">
                                {config.uploadthingConfigured ? 'Browser to CDN' : 'Parallel upload'}
                              </p>
                            </div>
                            <div className="px-2">
                              <p className="font-mono text-xs font-semibold text-slate-900">CDN</p>
                              <p className="mt-0.5 text-[11px] text-slate-500">Direct URL</p>
                            </div>
                          </div>
                        </>
                      )}
                    </div>
                  ) : (
                    <ul className="divide-y divide-slate-100 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs">
                      {files.map((item) => {
                        const isSelected = selectedFile?.id === item.id;
                        return (
                          <li key={item.id}>
                            <div
                              onClick={() => handleRowClick(item)}
                              role="button"
                              tabIndex={0}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  handleRowClick(item);
                                }
                              }}
                              className={`group flex min-h-[60px] cursor-pointer items-center justify-between gap-3 px-4 py-2.5 transition-colors ${
                                isSelected ? 'bg-emerald-50/70' : 'hover:bg-slate-50'
                              }`}
                            >
                              <div className="flex min-w-0 flex-1 items-center gap-3">
                                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-slate-200/80 bg-slate-50">
                                  {renderRowIcon(item)}
                                </span>
                                <div className="min-w-0 flex-1">
                                  <p
                                    className={`truncate text-sm ${
                                      isSelected
                                        ? 'font-semibold text-emerald-950'
                                        : 'font-medium text-slate-900'
                                    }`}
                                  >
                                    {item.file_name}
                                  </p>
                                  <p className="mt-0.5 truncate font-mono text-[11px] text-slate-400">
                                    {item.is_folder
                                      ? 'Folder'
                                      : `${formatBytes(item.size_bytes)} · ${formatDate(item.created_at)}`}
                                  </p>
                                </div>
                              </div>

                              <div className="flex items-center gap-1.5 shrink-0">
                                {item.is_folder ? (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleDeleteRecord(item);
                                    }}
                                    title="Delete folder"
                                    aria-label={`Delete folder ${item.file_name}`}
                                    className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-400 hover:bg-red-50 hover:text-red-600"
                                  >
                                    <Trash2 className="h-4 w-4" />
                                  </button>
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleCopyQuickUrl(item);
                                      }}
                                      className="inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                                      title="Copy direct URL"
                                    >
                                      {copiedId === item.id ? (
                                        <>
                                          <Check className="h-3 w-3 text-emerald-600" />
                                          <span className="text-emerald-700">Copied</span>
                                        </>
                                      ) : (
                                        <>
                                          <Copy className="h-3 w-3 text-slate-500" />
                                          <span>Copy</span>
                                        </>
                                      )}
                                    </button>
                                    <ChevronRight className="h-4 w-4 text-slate-400 md:hidden" />
                                  </>
                                )}
                              </div>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>

                <aside
                  aria-label="Selected asset details"
                  className="hidden md:flex md:w-[360px] lg:w-[420px] shrink-0 flex-col border-l border-slate-200 bg-white"
                >
                  <FileDetailsPanel
                    file={selectedFile}
                    authToken={authToken}
                    onClose={() => setSelectedFile(null)}
                    onDelete={handleDeleteRecord}
                  />
                </aside>
              </div>
            </>
          )}
        </div>
      )}

      {/* TAB 3: QUICK PUBLIC LINKS */}
      {activeTab === 'links' && (
        <main className="flex-1 overflow-y-auto bg-slate-50 pb-24 md:pb-8">
          <div className="mx-auto max-w-4xl px-4 py-4 sm:px-6 sm:py-6 space-y-4">
            <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs sm:flex-row sm:items-center sm:justify-between sm:p-5">
              <div>
                <h1 className="text-base font-semibold tracking-tight text-slate-900 sm:text-lg">
                  Saved Public Links
                </h1>
                <p className="mt-0.5 text-xs text-slate-500">
                  Every uploaded file keeps its permanent CORS link even after logging out.
                </p>
              </div>
              <div className="relative sm:w-64">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  type="search"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  placeholder="Filter links..."
                  className="h-10 w-full rounded-xl border border-slate-200 bg-slate-50/70 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:bg-white focus:outline-none"
                />
              </div>
            </div>

            {allLinks.length === 0 ? (
              <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-2xs">
                <Link2 className="mx-auto h-7 w-7 text-slate-400" />
                <p className="mt-3 text-sm font-semibold text-slate-900">No links saved yet</p>
                <p className="mt-1 text-xs text-slate-500">
                  Upload any file inside a storage bucket to generate a permanent CORS-enabled URL.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-200 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs">
                {allLinks.map((item) => (
                  <div
                    key={item.id}
                    onClick={() => {
                      setSelectedFile(item);
                      setMobileDetailsOpen(true);
                    }}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedFile(item);
                        setMobileDetailsOpen(true);
                      }
                    }}
                    className="flex min-h-[64px] cursor-pointer items-center justify-between gap-3 px-4 py-3 hover:bg-slate-50"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-slate-50">
                        {renderRowIcon(item)}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-slate-900">
                          {item.file_name}
                        </p>
                        <p className="truncate font-mono text-[11px] text-slate-400">
                          {resolvePublicFileUrl(item)}
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleCopyQuickUrl(item);
                      }}
                      className="inline-flex min-h-[38px] shrink-0 items-center gap-1.5 rounded-xl bg-emerald-600 px-3 text-xs font-semibold text-white hover:bg-emerald-700"
                    >
                      {copiedId === item.id ? (
                        <>
                          <Check className="h-3.5 w-3.5" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          <span>Copy URL</span>
                        </>
                      )}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </main>
      )}

      {/* TAB 4: ACCOUNT */}
      {activeTab === 'account' && (
        <main className="flex-1 overflow-y-auto bg-slate-50 pb-24 md:pb-8">
          <div className="mx-auto max-w-xl px-4 py-4 sm:px-6 sm:py-6 space-y-4">
            <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs space-y-4">
              <div className="flex items-center gap-3.5">
                <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-600 text-base font-bold text-white">
                  {user.displayName.charAt(0).toUpperCase()}
                </span>
                <div className="min-w-0">
                  <h1 className="truncate text-base font-semibold text-slate-900">
                    {user.displayName}
                  </h1>
                  <p className="truncate text-xs text-slate-500">{user.email}</p>
                </div>
              </div>

              <div className="divide-y divide-slate-100 border-y border-slate-200 text-xs">
                <div className="flex items-center justify-between py-3">
                  <span className="text-slate-500">Storage Buckets</span>
                  <span className="font-mono font-semibold text-slate-900">{buckets.length}</span>
                </div>
                <div className="flex items-center justify-between py-3">
                  <span className="text-slate-500">Total Saved Files</span>
                  <span className="font-mono font-semibold text-slate-900">
                    {totalCountAcrossBuckets}
                  </span>
                </div>
                <div className="flex items-center justify-between py-3">
                  <span className="text-slate-500">Total Storage Used</span>
                  <span className="font-mono font-semibold text-slate-900">
                    {formatBytes(totalUsedAcrossBuckets)}
                  </span>
                </div>
                <div className="flex items-center justify-between py-3">
                  <span className="text-slate-500">Max Upload Size</span>
                  <span className="font-mono font-semibold text-slate-900">
                    {config.maxFileSizeLabel || (config.uploadthingConfigured ? '2 GB' : '6 GB')} / file
                  </span>
                </div>
                {config.uploadthingConfigured && (
                  <div className="flex items-center justify-between py-3">
                    <span className="text-slate-500">Storage Host</span>
                    <span className="font-mono font-semibold text-slate-900">UploadThing CDN</span>
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={handleLogOut}
                className="flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-red-200 bg-white text-xs font-semibold text-red-600 hover:bg-red-50"
              >
                <LogOut className="h-4 w-4" />
                <span>Log Out</span>
              </button>
            </div>

            <form
              onSubmit={handleChangePassword}
              className="rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs space-y-3"
              noValidate
            >
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-emerald-600" />
                <h2 className="text-sm font-semibold text-slate-900">Change Password</h2>
              </div>

              {passwordError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
                >
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600" />
                  <span>{passwordError}</span>
                </div>
              )}

              {passwordSuccess && (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800"
                >
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" />
                  <span>{passwordSuccess}</span>
                </div>
              )}

              <div>
                <label
                  htmlFor="acct-current-password"
                  className="mb-1 block text-xs font-medium text-slate-700"
                >
                  Current Password
                </label>
                <input
                  id="acct-current-password"
                  type="password"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  placeholder="Enter current password"
                  className="h-10.5 w-full rounded-xl border border-slate-200 bg-slate-50/50 px-3.5 text-sm text-slate-900 focus:border-emerald-600 focus:bg-white focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="acct-new-password"
                    className="mb-1 block text-xs font-medium text-slate-700"
                  >
                    New Password
                  </label>
                  <input
                    id="acct-new-password"
                    type="password"
                    autoComplete="new-password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="Min 6 characters"
                    className="h-10.5 w-full rounded-xl border border-slate-200 bg-slate-50/50 px-3.5 text-sm text-slate-900 focus:border-emerald-600 focus:bg-white focus:outline-none"
                  />
                </div>
                <div>
                  <label
                    htmlFor="acct-confirm-password"
                    className="mb-1 block text-xs font-medium text-slate-700"
                  >
                    Confirm Password
                  </label>
                  <input
                    id="acct-confirm-password"
                    type="password"
                    autoComplete="new-password"
                    value={confirmNewPassword}
                    onChange={(e) => setConfirmNewPassword(e.target.value)}
                    placeholder="Re-enter new password"
                    className="h-10.5 w-full rounded-xl border border-slate-200 bg-slate-50/50 px-3.5 text-sm text-slate-900 focus:border-emerald-600 focus:bg-white focus:outline-none"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={changingPassword}
                className="flex h-10.5 w-full items-center justify-center rounded-xl bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
              >
                {changingPassword ? 'Updating Password...' : 'Update Password'}
              </button>
            </form>
          </div>
        </main>
      )}

      {/* Mobile Bottom Navigation Bar (Lifted above iPhone home indicator, original colors preserved) */}
      <nav
        aria-label="Mobile bottom navigation"
        className="shrink-0 grid grid-cols-4 border-t border-slate-200 bg-white/95 pt-1.5 pb-[max(1.35rem,env(safe-area-inset-bottom))] backdrop-blur-md md:hidden"
      >
        <button
          type="button"
          onClick={() => setActiveTab('storage')}
          className={`flex min-h-[48px] flex-col items-center justify-center gap-1 py-1 ${
            activeTab === 'storage' ? 'text-emerald-700 font-semibold' : 'text-slate-500'
          }`}
        >
          <HardDrive className="h-5 w-5" />
          <span className="text-[11px] leading-none">Storage</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('files')}
          className={`flex min-h-[48px] flex-col items-center justify-center gap-1 py-1 ${
            activeTab === 'files' ? 'text-emerald-700 font-semibold' : 'text-slate-500'
          }`}
        >
          <FolderOpen className="h-5 w-5" />
          <span className="text-[11px] leading-none">Files</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('links')}
          className={`flex min-h-[48px] flex-col items-center justify-center gap-1 py-1 ${
            activeTab === 'links' ? 'text-emerald-700 font-semibold' : 'text-slate-500'
          }`}
        >
          <Link2 className="h-5 w-5" />
          <span className="text-[11px] leading-none">Links</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('account')}
          className={`flex min-h-[48px] flex-col items-center justify-center gap-1 py-1 ${
            activeTab === 'account' ? 'text-emerald-700 font-semibold' : 'text-slate-500'
          }`}
        >
          <UserIcon className="h-5 w-5" />
          <span className="text-[11px] leading-none">Account</span>
        </button>
      </nav>

      {/* Mobile / Links Asset Details Bottom Sheet */}
      {mobileDetailsOpen && selectedFile && (
        <div
          className={`fixed inset-0 z-50 flex flex-col justify-end bg-slate-900/45 backdrop-blur-[1px] ${
            activeTab === 'files' ? 'md:hidden' : ''
          }`}
          role="dialog"
          aria-modal="true"
        >
          <div className="mx-auto flex max-h-[88dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-3xl border-t border-slate-200 bg-white shadow-2xl">
            <div className="flex justify-center pt-2.5 pb-1 bg-white">
              <span className="h-1.5 w-10 rounded-full bg-slate-300" aria-hidden="true" />
            </div>
            <div className="flex-1 min-h-0 overflow-hidden">
              <FileDetailsPanel
                file={selectedFile}
                authToken={authToken}
                onClose={() => setMobileDetailsOpen(false)}
                onDelete={handleDeleteRecord}
              />
            </div>
          </div>
        </div>
      )}

      {/* Create Storage Bucket Modal */}
      {bucketModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="create-storage-title"
        >
          <form
            onSubmit={handleCreateBucket}
            className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <h2 id="create-storage-title" className="text-base font-semibold text-slate-900">
                Create Storage
              </h2>
              <button
                type="button"
                onClick={() => setBucketModalOpen(false)}
                className="flex h-9 w-9 items-center justify-center rounded-xl text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                aria-label="Close"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="mt-1 text-xs text-slate-500">
              Create a bucket to store files and generate permanent public URLs.
            </p>

            {bucketError && (
              <p className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                {bucketError}
              </p>
            )}

            <div className="mt-4">
              <label
                htmlFor="new-bucket-input"
                className="mb-1.5 block text-xs font-medium text-slate-700"
              >
                Storage Name
              </label>
              <input
                id="new-bucket-input"
                type="text"
                autoFocus
                value={newBucketName}
                onChange={(e) => setNewBucketName(e.target.value)}
                placeholder="e.g. City online, 3D Models, Audio"
                className="h-11 w-full rounded-xl border border-slate-200 px-3.5 text-sm text-slate-900 focus:border-emerald-600 focus:outline-none focus:ring-2 focus:ring-emerald-600/15"
              />
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setBucketModalOpen(false)}
                className="min-h-[44px] rounded-xl border border-slate-200 bg-white px-4 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={creatingBucket}
                className="min-h-[44px] rounded-xl bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
              >
                {creatingBucket ? 'Creating...' : 'Create Storage'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Create Folder Modal */}
      {folderModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="create-folder-title"
        >
          <form
            onSubmit={handleCreateFolder}
            className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <h2 id="create-folder-title" className="text-base font-semibold text-slate-900">
                Create folder
              </h2>
              <button
                type="button"
                onClick={() => setFolderModalOpen(false)}
                className="flex h-9 w-9 items-center justify-center rounded-xl text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                aria-label="Close"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="mt-1 text-xs text-slate-500">
              Directory: <span className="font-mono">/{currentFolder || 'root'}</span>
            </p>

            {folderError && (
              <p className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                {folderError}
              </p>
            )}

            <div className="mt-4">
              <label
                htmlFor="new-folder-input"
                className="mb-1.5 block text-xs font-medium text-slate-700"
              >
                Folder name
              </label>
              <input
                id="new-folder-input"
                type="text"
                autoFocus
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                placeholder="e.g. models, audio, levels"
                className="h-11 w-full rounded-xl border border-slate-200 px-3.5 text-sm text-slate-900 focus:border-emerald-600 focus:outline-none focus:ring-2 focus:ring-emerald-600/15"
              />
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setFolderModalOpen(false)}
                className="min-h-[44px] rounded-xl border border-slate-200 bg-white px-4 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={creatingFolder}
                className="min-h-[44px] rounded-xl bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
              >
                {creatingFolder ? 'Creating...' : 'Create folder'}
              </button>
            </div>
          </form>
        </div>
      )}

      <UploadQueueDrawer
        tasks={uploadTasks}
        onCancel={(taskId) => {
          const target = uploadTasks.find((t) => t.id === taskId);
          target?.abort?.();
        }}
        onDismiss={(taskId) => {
          setUploadTasks((prev) => prev.filter((t) => t.id !== taskId));
        }}
        onClearCompleted={() => {
          setUploadTasks((prev) => prev.filter((t) => t.status !== 'completed'));
        }}
      />
    </div>
  );
}
