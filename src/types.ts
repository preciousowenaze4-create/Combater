export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
}

export interface StorageBucket {
  id: string;
  user_id: string;
  name: string;
  slug: string;
  created_at: string;
  file_count: number;
  total_bytes: number;
}

export interface UserFileRecord {
  id: string;
  user_id: string;
  bucket_id: string;
  file_name: string;
  folder_path: string;
  storage_key: string;
  mime_type: string;
  size_bytes: number;
  is_folder: boolean;
  public_url: string;
  storage_backend: 'disk' | 'uploadthing';
  created_at: string;
}

export interface RuntimeConfig {
  supabaseConfigured: boolean;
  uploadthingConfigured?: boolean;
  uploadthingError?: string;
  maxFileSizeBytes: number;
  maxFileSizeLabel?: string;
  chunkSizeBytes: number;
  storageBackend: 'disk' | 'uploadthing';
  isServerless?: boolean;
}

export type UploadStatus =
  | 'queued'
  | 'uploading'
  | 'finalizing'
  | 'completed'
  | 'error'
  | 'cancelled';

export interface UploadTask {
  id: string;
  fileName: string;
  fileSize: number;
  uploadedBytes: number;
  progressPct: number;
  speedBytesPerSec: number;
  status: UploadStatus;
  error?: string;
  abort?: () => void;
  retry?: () => void;
}
