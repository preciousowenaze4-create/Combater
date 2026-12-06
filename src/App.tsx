import { useEffect, useState } from 'react';
import type { AuthUser, RuntimeConfig } from './types';
import { AuthScreen } from './components/AuthScreen';
import { Dashboard } from './components/Dashboard';

export interface RecoveryTokens {
  accessToken: string;
  refreshToken: string;
}

const TOKEN_STORAGE_KEY = 'av_auth_token';

function readStoredToken(): string {
  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function writeStoredToken(token: string): void {
  try {
    if (token) {
      window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      window.localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors
  }
}

function extractRecoveryTokens(): RecoveryTokens | null {
  if (typeof window === 'undefined') return null;
  const hashStr = window.location.hash.startsWith('#')
    ? window.location.hash.slice(1)
    : window.location.hash;
  const searchStr = window.location.search.startsWith('?')
    ? window.location.search.slice(1)
    : window.location.search;

  const hashParams = new URLSearchParams(hashStr);
  const searchParams = new URLSearchParams(searchStr);

  const type = hashParams.get('type') || searchParams.get('type');
  const accessToken = hashParams.get('access_token') || searchParams.get('access_token') || '';
  const refreshToken = hashParams.get('refresh_token') || searchParams.get('refresh_token') || '';

  if (type === 'recovery' && accessToken) {
    return { accessToken, refreshToken };
  }
  return null;
}

export default function App() {
  const [initializing, setInitializing] = useState(true);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authToken, setAuthToken] = useState<string>(() => readStoredToken());
  const [recoveryTokens, setRecoveryTokens] = useState<RecoveryTokens | null>(() =>
    extractRecoveryTokens()
  );
  const [config, setConfig] = useState<RuntimeConfig>({
    supabaseConfigured: false,
    maxFileSizeBytes: 6 * 1024 * 1024 * 1024,
    chunkSizeBytes: 8 * 1024 * 1024,
    storageBackend: 'disk',
    isServerless: false,
  });

  useEffect(() => {
    let active = true;

    const detectedRecovery = extractRecoveryTokens();
    if (detectedRecovery) {
      setRecoveryTokens(detectedRecovery);
      window.history.replaceState({}, document.title, window.location.pathname);
    }

    async function bootstrap() {
      const savedToken = readStoredToken();
      const meHeaders: Record<string, string> = {};
      if (savedToken) {
        meHeaders.Authorization = `Bearer ${savedToken}`;
      }

      try {
        const [configRes, meRes] = await Promise.all([
          fetch('/api/config', { credentials: 'include' }),
          fetch('/api/auth/me', { credentials: 'include', headers: meHeaders }),
        ]);

        if (active && configRes.ok) {
          const loadedConfig = (await configRes.json()) as RuntimeConfig;
          setConfig(loadedConfig);
        }

        if (active && meRes.ok && !detectedRecovery) {
          const meData = (await meRes.json()) as { user: AuthUser | null };
          if (meData.user) {
            setUser(meData.user);
            if (savedToken) setAuthToken(savedToken);
          } else {
            writeStoredToken('');
            setAuthToken('');
          }
        } else if (active && meRes.status === 401) {
          writeStoredToken('');
          setAuthToken('');
        }
      } catch {
        // Ignore transient startup check errors
      } finally {
        if (active) {
          setInitializing(false);
        }
      }
    }

    bootstrap();
    return () => {
      active = false;
    };
  }, []);

  if (initializing) {
    return (
      <div className="flex min-h-[100dvh] items-center justify-center bg-slate-50 text-slate-600">
        <div className="flex items-center gap-3 text-sm font-medium">
          <div className="h-4 w-4 animate-spin rounded-full border-2 border-slate-300 border-t-emerald-600" />
          <span>Loading AssetVault...</span>
        </div>
      </div>
    );
  }

  return user && !recoveryTokens ? (
    <Dashboard
      user={user}
      authToken={authToken}
      config={config}
      onLoggedOut={() => {
        writeStoredToken('');
        setUser(null);
        setAuthToken('');
      }}
    />
  ) : (
    <AuthScreen
      config={config}
      initialRecoveryTokens={recoveryTokens}
      onRecoveryConsumed={() => setRecoveryTokens(null)}
      onAuthenticated={(authedUser, token) => {
        setRecoveryTokens(null);
        if (token) {
          writeStoredToken(token);
          setAuthToken(token);
        }
        setUser(authedUser);
      }}
    />
  );
}
