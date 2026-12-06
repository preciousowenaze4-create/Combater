import { CheckCircle2, FileUp, RotateCcw, X, AlertCircle } from 'lucide-react';
import type { UploadTask } from '../types';
import { formatBytes, formatEta, formatSpeed } from '../lib/formatters';

interface UploadQueueDrawerProps {
  tasks: UploadTask[];
  onCancel: (taskId: string) => void;
  onRetry?: (taskId: string) => void;
  onDismiss: (taskId: string) => void;
  onClearCompleted: () => void;
}

export function UploadQueueDrawer({
  tasks,
  onCancel,
  onRetry,
  onDismiss,
  onClearCompleted,
}: UploadQueueDrawerProps) {
  if (tasks.length === 0) return null;

  const activeCount = tasks.filter(
    (t) => t.status === 'queued' || t.status === 'uploading' || t.status === 'finalizing'
  ).length;
  const completedCount = tasks.filter((t) => t.status === 'completed').length;

  return (
    <aside
      aria-label="Upload progress"
      className="fixed bottom-24 right-3 z-40 w-[calc(100vw-1.5rem)] max-w-md overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-lg md:bottom-4 md:right-4"
    >
      <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <FileUp className="h-4 w-4 text-emerald-600" />
          <span className="text-xs font-semibold text-slate-900">
            {activeCount > 0
              ? `Uploading ${activeCount} ${activeCount === 1 ? 'file' : 'files'}`
              : 'Uploads finished'}
          </span>
        </div>
        {completedCount > 0 && activeCount === 0 && (
          <button
            type="button"
            onClick={onClearCompleted}
            className="text-xs font-medium text-slate-500 hover:text-slate-900 whitespace-nowrap shrink-0"
          >
            Clear list
          </button>
        )}
      </div>

      <div className="max-h-72 divide-y divide-slate-100 overflow-y-auto">
        {tasks.map((task) => {
          const isRunning =
            task.status === 'queued' || task.status === 'uploading' || task.status === 'finalizing';
          const remaining = Math.max(0, task.fileSize - task.uploadedBytes);
          const eta = isRunning ? formatEta(remaining, task.speedBytesPerSec) : '';

          return (
            <div key={task.id} className="px-4 py-3 space-y-2">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium text-slate-900">{task.fileName}</p>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-slate-500">
                    <span>
                      {formatBytes(task.uploadedBytes)} / {formatBytes(task.fileSize)}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-semibold text-slate-700">
                      {task.progressPct.toFixed(1)}%
                    </span>
                    {isRunning && task.speedBytesPerSec > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{formatSpeed(task.speedBytesPerSec)}</span>
                      </>
                    )}
                    {eta && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{eta}</span>
                      </>
                    )}
                  </div>
                </div>

                {isRunning ? (
                  <button
                    type="button"
                    onClick={() => onCancel(task.id)}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                    title="Cancel upload"
                    aria-label={`Cancel upload for ${task.fileName}`}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                ) : (
                  <div className="flex items-center gap-1 shrink-0">
                    {task.status === 'error' && (task.retry || onRetry) && (
                      <button
                        type="button"
                        onClick={() => (task.retry ? task.retry() : onRetry?.(task.id))}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                        title="Retry upload"
                        aria-label={`Retry upload for ${task.fileName}`}
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>Retry</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onDismiss(task.id)}
                      className="flex h-7 w-7 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                      aria-label={`Dismiss ${task.fileName}`}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>

              {task.status === 'error' ? (
                <div className="flex items-start gap-1.5 text-xs leading-relaxed text-red-600">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 break-words">{task.error || 'Upload failed'}</span>
                </div>
              ) : task.status === 'cancelled' ? (
                <p className="text-xs text-slate-500">Upload cancelled</p>
              ) : task.status === 'completed' ? (
                <div className="flex items-center gap-1.5 text-xs text-emerald-700">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  <span>Saved and public URL ready</span>
                </div>
              ) : (
                <div className="space-y-1">
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                    <div
                      className="h-full rounded-full bg-emerald-600 transition-[width] duration-150 ease-out"
                      style={{ width: `${Math.max(2, task.progressPct)}%` }}
                    />
                  </div>
                  {task.status === 'finalizing' && (
                    <p className="text-[11px] text-slate-500">
                      Finalizing object and saving metadata...
                    </p>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
}
