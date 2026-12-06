import type { UserFileRecord } from '../types';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, exponent);
  const decimals = exponent === 0 ? 0 : exponent >= 3 ? 2 : 1;
  return `${value.toFixed(decimals)} ${units[exponent]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 MB/s';
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatEta(remainingBytes: number, bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 1024 || remainingBytes <= 0) return '';
  const seconds = Math.ceil(remainingBytes / bytesPerSec);
  if (seconds < 60) return `${seconds}s left`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins < 60) return `${mins}m ${secs}s left`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m left`;
}

export function formatDate(isoString: string): string {
  if (!isoString) return '—';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

export type AssetKind = '3d' | 'audio' | 'archive' | 'image' | 'video' | 'data' | 'file';

export function getAssetKind(fileName: string, mimeType = ''): AssetKind {
  const lower = fileName.toLowerCase();
  if (/\.(glb|gltf|fbx|obj|usdz|stl|dae|ply)$/.test(lower) || mimeType.startsWith('model/')) {
    return '3d';
  }
  if (/\.(mp3|wav|ogg|flac|m4a|aac)$/.test(lower) || mimeType.startsWith('audio/')) {
    return 'audio';
  }
  if (/\.(zip|tar|gz|7z|rar|pak)$/.test(lower) || mimeType.includes('zip') || mimeType.includes('tar')) {
    return 'archive';
  }
  if (/\.(png|jpg|jpeg|webp|gif|svg|ktx2)$/.test(lower) || mimeType.startsWith('image/')) {
    return 'image';
  }
  if (/\.(mp4|webm|mov)$/.test(lower) || mimeType.startsWith('video/')) {
    return 'video';
  }
  if (/\.(json|wasm|bin|csv|txt)$/.test(lower)) {
    return 'data';
  }
  return 'file';
}

export function resolvePublicFileUrl(file: Pick<UserFileRecord, 'public_url' | 'storage_key'>): string {
  const raw = file.public_url || '';
  if (typeof window === 'undefined') return raw;

  const encodeStoragePath = (key: string) =>
    key
      .split('/')
      .filter(Boolean)
      .map((part) => encodeURIComponent(part))
      .join('/');

  const currentOrigin = window.location.origin;
  const isLocalBrowser =
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1' ||
    window.location.hostname === '0.0.0.0';

  if (!raw) {
    return file.storage_key ? `${currentOrigin}/files/${encodeStoragePath(file.storage_key)}` : '';
  }

  try {
    const parsed = new URL(raw, currentOrigin);
    const urlIsLocal =
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '0.0.0.0';

    if (
      (urlIsLocal && !isLocalBrowser) ||
      (window.location.protocol === 'https:' && parsed.protocol === 'http:' && urlIsLocal)
    ) {
      return `${currentOrigin}${parsed.pathname}${parsed.search}`;
    }
    return parsed.toString();
  } catch {
    return file.storage_key ? `${currentOrigin}/files/${encodeStoragePath(file.storage_key)}` : raw;
  }
}

export function buildGameSnippet(file: UserFileRecord): { label: string; code: string } {
  const url = resolvePublicFileUrl(file);
  const lower = file.file_name.toLowerCase();

  if (/\.(glb|gltf)$/.test(lower)) {
    return {
      label: 'Three.js GLTFLoader',
      code: `import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';\n\nconst loader = new GLTFLoader();\nloader.load('${url}', (gltf) => {\n  scene.add(gltf.scene);\n});`,
    };
  }

  if (/\.(mp3|wav|ogg|m4a|flac)$/.test(lower)) {
    return {
      label: 'Browser Audio / Web Audio',
      code: `const audio = new Audio('${url}');\naudio.crossOrigin = 'anonymous';\naudio.play();`,
    };
  }

  return {
    label: 'Fetch API (CORS Enabled)',
    code: `const response = await fetch('${url}');\nconst buffer = await response.arrayBuffer();`,
  };
}
