import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  Globe,
  HardDrive,
  KeyRound,
} from 'lucide-react';
import type { AuthUser, RuntimeConfig } from '../types';
import type { RecoveryTokens } from '../App';

interface AuthScreenProps {
  config?: RuntimeConfig;
  initialRecoveryTokens?: RecoveryTokens | null;
  onRecoveryConsumed?: () => void;
  onAuthenticated: (user: AuthUser, token: string) => void;
}

type AuthMode = 'signup' | 'signin' | 'forgot' | 'recovery';

export function AuthScreen({
  config,
  initialRecoveryTokens,
  onRecoveryConsumed,
  onAuthenticated,
}: AuthScreenProps) {
  const maxSizeLabel =
    config?.maxFileSizeLabel || (config?.uploadthingConfigured ? '2 GB' : '6 GB');
  const [mode, setMode] = useState<AuthMode>(() =>
    initialRecoveryTokens ? 'recovery' : 'signup'
  );
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [needsConfirmation, setNeedsConfirmation] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [logoFailed, setLogoFailed] = useState(false);

  useEffect(() => {
    if (initialRecoveryTokens) {
      setMode('recovery');
      setPassword('');
      setConfirmPassword('');
      setNeedsConfirmation(false);
      setErrorMsg('');
      setSuccessMsg('');
    }
  }, [initialRecoveryTokens]);

  const switchMode = (nextMode: AuthMode) => {
    if (mode === 'recovery' && nextMode !== 'recovery') {
      onRecoveryConsumed?.();
    }
    setMode(nextMode);
    setNeedsConfirmation(false);
    setErrorMsg('');
    setSuccessMsg('');
  };

  const handleResendConfirmation = async () => {
    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setErrorMsg('Enter your email address first.');
      return;
    }
    setResending(true);
    setErrorMsg('');
    setSuccessMsg('');
    try {
      const res = await fetch('/api/auth/resend-confirmation', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'AssetVault',
        },
        body: JSON.stringify({ email: trimmedEmail }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(data.error || 'Unable to resend confirmation email.');
        return;
      }
      setNeedsConfirmation(false);
      setSuccessMsg(data.message || 'Confirmation email sent! Check your inbox.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to resend email.');
    } finally {
      setResending(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setSuccessMsg('');

    const trimmedEmail = email.trim();
    const trimmedName = fullName.trim();

    if (mode === 'forgot') {
      if (!trimmedEmail) {
        setErrorMsg('Please enter your email address.');
        return;
      }

      setSubmitting(true);
      try {
        const res = await fetch('/api/auth/forgot-password', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'AssetVault',
          },
          body: JSON.stringify({ email: trimmedEmail }),
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setErrorMsg(data.error || 'Unable to send reset email.');
          return;
        }

        setSuccessMsg(
          data.message ||
            'Password reset link sent! Check your inbox and open the link to set your new password.'
        );
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to send reset email.');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (mode === 'recovery') {
      if (!initialRecoveryTokens?.accessToken) {
        setErrorMsg('Recovery link has expired. Request a new password reset.');
        return;
      }
      if (password.length < 6) {
        setErrorMsg('New password must be at least 6 characters.');
        return;
      }
      if (password !== confirmPassword) {
        setErrorMsg('Passwords do not match.');
        return;
      }

      setSubmitting(true);
      try {
        const res = await fetch('/api/auth/reset-password-token', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'AssetVault',
          },
          body: JSON.stringify({
            accessToken: initialRecoveryTokens.accessToken,
            refreshToken: initialRecoveryTokens.refreshToken,
            newPassword: password,
            confirmPassword,
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setErrorMsg(data.error || 'Unable to reset password.');
          return;
        }

        if (data.user) {
          onAuthenticated(data.user as AuthUser, String(data.token || ''));
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to reset password.');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!trimmedEmail) {
      setErrorMsg('Please enter your email address.');
      return;
    }

    if (mode === 'signup') {
      if (!trimmedName) {
        setErrorMsg('Please enter your full name.');
        return;
      }
      if (password.length < 6) {
        setErrorMsg('Password must be at least 6 characters.');
        return;
      }
      if (password !== confirmPassword) {
        setErrorMsg('Passwords do not match.');
        return;
      }

      setSubmitting(true);
      try {
        const res = await fetch('/api/auth/signup', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'AssetVault',
          },
          body: JSON.stringify({
            fullName: trimmedName,
            email: trimmedEmail,
            password,
            confirmPassword,
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setErrorMsg(data.error || 'Unable to create account.');
          return;
        }

        if (data.user) {
          onAuthenticated(data.user as AuthUser, String(data.token || ''));
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to create account.');
      } finally {
        setSubmitting(false);
      }
    } else {
      if (!password) {
        setErrorMsg('Please enter your password.');
        return;
      }

      setSubmitting(true);
      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'AssetVault',
          },
          body: JSON.stringify({
            email: trimmedEmail,
            password,
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setNeedsConfirmation(data.code === 'EMAIL_NOT_CONFIRMED');
          setErrorMsg(data.error || 'Incorrect email or password.');
          return;
        }
        setNeedsConfirmation(false);

        if (data.user) {
          onAuthenticated(data.user as AuthUser, String(data.token || ''));
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to sign in.');
      } finally {
        setSubmitting(false);
      }
    }
  };

  return (
    <div className="min-h-[100dvh] bg-white lg:bg-slate-50 text-slate-900 flex flex-col">
      <header className="shrink-0 border-b border-slate-100 lg:border-slate-200 bg-white">
        <div className="mx-auto flex h-12 max-w-5xl items-center justify-between px-4 sm:px-6">
          <div className="flex items-center gap-2.5 whitespace-nowrap shrink-0">
            {logoFailed ? (
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-600 text-xs font-bold text-white">
                A
              </span>
            ) : (
              <img
                src="/app-logo.jpg"
                alt="AssetVault"
                referrerPolicy="no-referrer"
                onError={() => setLogoFailed(true)}
                className="h-8 w-8 rounded-xl object-cover border border-slate-200/70"
              />
            )}
            <span className="text-sm font-semibold tracking-tight text-slate-900">
              AssetVault
            </span>
          </div>
          <span className="font-mono text-[11px] font-medium text-slate-500 whitespace-nowrap shrink-0">
            {maxSizeLabel} Asset Storage
          </span>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 items-start lg:items-center justify-center px-4 py-3 sm:px-6 lg:py-8">
        <div className="grid w-full grid-cols-1 items-center gap-12 lg:grid-cols-12">
          <div className="hidden lg:block lg:col-span-6 space-y-6">
            <div className="space-y-3">
              <p className="text-xs font-medium text-emerald-700">
                Built-In Large File Storage · Public Direct Links
              </p>
              <h1 className="text-3xl font-semibold tracking-tight text-slate-900 [text-wrap:balance]">
                Create storage buckets, upload files up to {maxSizeLabel}, and share live public links.
              </h1>
              <p className="text-sm leading-relaxed text-slate-600">
                Upload 3D models, audio, images, archives, or any file format. Every asset gets a
                permanent CORS-ready URL you can paste directly into AI previews, Three.js, or web
                apps.
              </p>
            </div>

            <div className="divide-y divide-slate-200 border-y border-slate-200 bg-white/60">
              <div className="flex items-start gap-3 py-3.5">
                <HardDrive className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                <div>
                  <p className="text-sm font-medium text-slate-900">
                    Dedicated Storage Buckets
                  </p>
                  <p className="text-xs text-slate-600">
                    Organize thousands of small or multi-gigabyte files inside your own storages.
                  </p>
                </div>
              </div>
              <div className="flex items-start gap-3 py-3.5">
                <Globe className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                <div>
                  <p className="text-sm font-medium text-slate-900">
                    Permanent CORS Direct URLs
                  </p>
                  <p className="text-xs text-slate-600">
                    Links stay active even after logging out and back in—ready for{' '}
                    <span className="font-mono">GLTFLoader</span> and{' '}
                    <span className="font-mono">fetch()</span>.
                  </p>
                </div>
              </div>
            </div>
          </div>

          <div className="lg:col-span-6">
            <div className="mx-auto w-full max-w-md lg:rounded-2xl lg:border lg:border-slate-200 lg:bg-white lg:p-7 lg:shadow-sm">
              {(mode === 'signup' || mode === 'signin') && (
                <div
                  className="mb-3.5 grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1"
                  role="tablist"
                  aria-label="Authentication mode"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={mode === 'signup'}
                    onClick={() => switchMode('signup')}
                    className={`min-h-[38px] rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                      mode === 'signup'
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Create Account
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={mode === 'signin'}
                    onClick={() => switchMode('signin')}
                    className={`min-h-[38px] rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                      mode === 'signin'
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Sign In
                  </button>
                </div>
              )}

              {(mode === 'forgot' || mode === 'recovery') && (
                <button
                  type="button"
                  onClick={() => switchMode('signin')}
                  className="mb-3 inline-flex min-h-[34px] items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  <span>Back to Sign In</span>
                </button>
              )}

              <div className="mb-3">
                <h1 className="text-lg font-semibold text-slate-900">
                  {mode === 'signup'
                    ? 'Create your account'
                    : mode === 'signin'
                      ? 'Welcome back'
                      : mode === 'forgot'
                        ? 'Reset your password'
                        : 'Set a new password'}
                </h1>
                <p className="text-xs text-slate-500">
                  {mode === 'signup'
                    ? 'Sign up once to access your personal storage right away.'
                    : mode === 'signin'
                      ? 'Sign in with your email and password.'
                      : mode === 'forgot'
                        ? 'Enter your account email and we will send a real-time reset link.'
                        : 'Choose a new password for your AssetVault account.'}
                </p>
              </div>

              {errorMsg && (
                <div
                  role="alert"
                  className="mb-3 space-y-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
                >
                  <div className="flex items-start gap-2">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600" />
                    <span>{errorMsg}</span>
                  </div>
                  {needsConfirmation && (
                    <button
                      type="button"
                      onClick={handleResendConfirmation}
                      disabled={resending}
                      className="inline-flex min-h-[32px] items-center rounded-lg border border-red-300 bg-white px-2.5 text-[11px] font-semibold text-red-700 hover:bg-red-100 disabled:opacity-60"
                    >
                      {resending ? 'Sending confirmation...' : 'Resend confirmation email'}
                    </button>
                  )}
                </div>
              )}

              {successMsg && (
                <div
                  role="status"
                  className="mb-3 flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-xs text-emerald-800"
                >
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                  <span>{successMsg}</span>
                </div>
              )}

              <form onSubmit={handleSubmit} className="space-y-2.5" noValidate>
                {mode === 'signup' && (
                  <div>
                    <label
                      htmlFor="auth-fullname"
                      className="mb-1 block text-xs font-medium text-slate-700"
                    >
                      Full Name
                    </label>
                    <input
                      id="auth-fullname"
                      type="text"
                      autoComplete="name"
                      required
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      placeholder="Alex Mercer"
                      className="h-10.5 w-full rounded-xl border border-slate-200 bg-slate-50/50 px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600/15"
                    />
                  </div>
                )}

                {mode !== 'recovery' && (
                  <div>
                    <label
                      htmlFor="auth-email"
                      className="mb-1 block text-xs font-medium text-slate-700"
                    >
                      Email Address
                    </label>
                    <input
                      id="auth-email"
                      type="email"
                      autoComplete="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="you@studio.dev"
                      className="h-10.5 w-full rounded-xl border border-slate-200 bg-slate-50/50 px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600/15"
                    />
                  </div>
                )}

                {mode !== 'forgot' && (
                  <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <label
                        htmlFor="auth-password"
                        className="block text-xs font-medium text-slate-700"
                      >
                        {mode === 'recovery' ? 'New Password' : 'Password'}
                      </label>
                      {mode === 'signin' && (
                        <button
                          type="button"
                          onClick={() => switchMode('forgot')}
                          className="text-xs font-semibold text-emerald-700 hover:underline whitespace-nowrap"
                        >
                          Forgot password?
                        </button>
                      )}
                    </div>
                    <div className="relative">
                      <input
                        id="auth-password"
                        type={showPassword ? 'text' : 'password'}
                        autoComplete={
                          mode === 'signup' || mode === 'recovery'
                            ? 'new-password'
                            : 'current-password'
                        }
                        required
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder={
                          mode === 'signup' || mode === 'recovery'
                            ? 'Minimum 6 characters'
                            : 'Enter password'
                        }
                        className="h-10.5 w-full rounded-xl border border-slate-200 bg-slate-50/50 pl-3.5 pr-11 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600/15"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((prev) => !prev)}
                        className="absolute right-1 top-0.5 flex h-9.5 w-9.5 items-center justify-center rounded-lg text-slate-400 hover:text-slate-700"
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                      >
                        {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    </div>
                  </div>
                )}

                {(mode === 'signup' || mode === 'recovery') && (
                  <div>
                    <label
                      htmlFor="auth-confirm-password"
                      className="mb-1 block text-xs font-medium text-slate-700"
                    >
                      Confirm Password
                    </label>
                    <input
                      id="auth-confirm-password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      required
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="Re-enter password"
                      className={`h-10.5 w-full rounded-xl border bg-slate-50/50 px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:bg-white focus:outline-none focus:ring-2 ${
                        confirmPassword && confirmPassword !== password
                          ? 'border-red-300 focus:border-red-500 focus:ring-red-500/15'
                          : 'border-slate-200 focus:border-emerald-600 focus:ring-emerald-600/15'
                      }`}
                    />
                    {confirmPassword && confirmPassword !== password && (
                      <p className="mt-1 text-xs text-red-600">Passwords do not match.</p>
                    )}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className="mt-1.5 flex h-11.5 w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 text-sm font-semibold text-white transition-colors hover:bg-emerald-700 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {mode === 'forgot' && !submitting && <KeyRound className="h-4 w-4" />}
                  <span>
                    {submitting
                      ? mode === 'signup'
                        ? 'Creating Account...'
                        : mode === 'signin'
                          ? 'Signing In...'
                          : mode === 'forgot'
                            ? 'Sending Reset Link...'
                            : 'Updating Password...'
                      : mode === 'signup'
                        ? 'Create Account'
                        : mode === 'signin'
                          ? 'Sign In'
                          : mode === 'forgot'
                            ? 'Send Reset Link'
                            : 'Save New Password'}
                  </span>
                  {mode !== 'forgot' && !submitting && <ArrowRight className="h-4 w-4" />}
                </button>
              </form>

              {(mode === 'signup' || mode === 'signin') && (
                <p className="mt-3.5 text-center text-xs text-slate-500">
                  {mode === 'signup' ? (
                    <>
                      Already have an account?{' '}
                      <button
                        type="button"
                        onClick={() => switchMode('signin')}
                        className="font-semibold text-emerald-700 hover:underline"
                      >
                        Sign In
                      </button>
                    </>
                  ) : (
                    <>
                      New here?{' '}
                      <button
                        type="button"
                        onClick={() => switchMode('signup')}
                        className="font-semibold text-emerald-700 hover:underline"
                      >
                        Create Account
                      </button>
                    </>
                  )}
                </p>
              )}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
