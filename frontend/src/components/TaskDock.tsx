import React, { useState } from 'react';
import {
  Activity, AlertTriangle, CheckCircle2, ChevronDown, ChevronUp,
  CopyCheck, Download, Pause, Play, Upload, X,
} from 'lucide-react';

export default function TaskDock({
  replicationJobs,
  downloadState,
  uploadState,
  hasAudioBar,
  onToggleUploadPause,
  onCancelUpload,
  onDismissOrCancelReplication,
  mode = 'dock',
}: {
  replicationJobs: any[];
  downloadState: { name: string; pct: number; doneChunks: number; totalChunks: number } | null;
  uploadState: { name: string; pct: number; doneChunks: number; totalChunks: number; statusText: string; paused: boolean } | null;
  hasAudioBar: boolean;
  onToggleUploadPause: () => void;
  onCancelUpload: () => void;
  onDismissOrCancelReplication: (id: string) => void;
  mode?: 'pill' | 'dock';
}) {
  const [collapsed, setCollapsed] = useState(false);

  const runningCount =
    replicationJobs.filter((j) => j.status === 'running').length +
    (uploadState ? 1 : 0) +
    (downloadState ? 1 : 0);
  const totalCount = replicationJobs.length + (uploadState ? 1 : 0) + (downloadState ? 1 : 0);

  if (mode === 'pill') {
    if (totalCount === 0) return null;
    return (
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        className={`px-3 py-1.5 rounded-xl border text-xs font-medium flex items-center gap-2 transition ${
          runningCount > 0
            ? 'bg-indigo-500/15 border-indigo-500/40 text-indigo-300'
            : 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
        }`}
      >
        <Activity size={14} className={runningCount > 0 ? 'animate-pulse' : ''} />
        <span>{runningCount > 0 ? `Задачи: ${runningCount}` : `Завершено: ${totalCount}`}</span>
      </button>
    );
  }

  if (totalCount === 0) return null;

  return (
    <div
      className={`fixed left-4 lg:left-[268px] z-40 w-[340px] max-w-[calc(100vw-2rem)] rounded-2xl border border-zinc-800 bg-[#121216]/95 backdrop-blur-xl text-white shadow-2xl overflow-hidden transition-all ${
        hasAudioBar ? 'bottom-24' : 'bottom-4'
      }`}
    >
      <div
        onClick={() => setCollapsed(!collapsed)}
        className="px-4 py-2.5 bg-zinc-900/90 border-b border-zinc-800 flex items-center justify-between cursor-pointer select-none"
      >
        <div className="flex items-center gap-2 text-xs font-semibold">
          <Activity size={14} className={runningCount > 0 ? 'text-indigo-400 animate-pulse' : 'text-emerald-400'} />
          <span>Очередь задач ({totalCount})</span>
        </div>
        <button type="button" className="text-zinc-400 hover:text-white">
          {collapsed ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>
      </div>

      {!collapsed && (
        <div className="max-h-72 overflow-y-auto divide-y divide-zinc-800/60 p-2 space-y-2">
          {uploadState && (
            <div className="p-2.5 rounded-xl bg-zinc-950/70 space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-xs font-medium">
                <span className="truncate flex items-center gap-1.5 text-blue-400">
                  <Upload size={13} className="shrink-0" />
                  <span className="truncate text-zinc-100">{uploadState.name}</span>
                </span>
                <div className="flex gap-1 shrink-0">
                  <button onClick={onToggleUploadPause} className="p-1 rounded bg-zinc-800 hover:bg-zinc-700">
                    {uploadState.paused ? <Play size={11} /> : <Pause size={11} />}
                  </button>
                  <button onClick={onCancelUpload} className="p-1 rounded bg-zinc-800 hover:bg-red-600">
                    <X size={11} />
                  </button>
                </div>
              </div>
              <div className="w-full h-1.5 bg-zinc-800 rounded-full overflow-hidden">
                <div className="h-full bg-blue-500 transition-all" style={{ width: `${uploadState.pct}%` }} />
              </div>
              <div className="flex justify-between text-[11px] text-zinc-400 font-mono">
                <span className="truncate">{uploadState.statusText}</span>
                <span>{uploadState.doneChunks}/{uploadState.totalChunks} ({uploadState.pct}%)</span>
              </div>
            </div>
          )}

          {downloadState && (
            <div className="p-2.5 rounded-xl bg-zinc-950/70 space-y-1.5">
              <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-400">
                <Download size={13} className="shrink-0 animate-bounce" />
                <span className="truncate text-zinc-100">Сборка: {downloadState.name}</span>
              </div>
              <div className="w-full h-1.5 bg-zinc-800 rounded-full overflow-hidden">
                <div className="h-full bg-emerald-500 transition-all" style={{ width: `${downloadState.pct}%` }} />
              </div>
              <div className="flex justify-between text-[11px] text-zinc-400 font-mono">
                <span>Подготовка файла...</span>
                <span>{downloadState.doneChunks}/{downloadState.totalChunks} ({downloadState.pct}%)</span>
              </div>
            </div>
          )}

          {replicationJobs.map((j) => (
            <div key={j.id} className="p-2.5 rounded-xl bg-zinc-950/70 space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-xs font-medium">
                <span className="truncate flex items-center gap-1.5">
                  {j.status === 'done' ? (
                    <CheckCircle2 size={13} className="text-emerald-400 shrink-0" />
                  ) : j.status === 'error' ? (
                    <AlertTriangle size={13} className="text-red-400 shrink-0" />
                  ) : (
                    <CopyCheck size={13} className="text-indigo-400 shrink-0 animate-pulse" />
                  )}
                  <span className="truncate">{j.fileName} → <span className="text-indigo-300">{j.targetLabel}</span></span>
                </span>
                <button
                  onClick={() => onDismissOrCancelReplication(j.id)}
                  title={j.status === 'running' ? 'Отменить' : 'Скрыть'}
                  className="p-0.5 text-zinc-500 hover:text-white shrink-0"
                >
                  <X size={13} />
                </button>
              </div>
              <div className="w-full h-1.5 bg-zinc-800 rounded-full overflow-hidden">
                <div
                  className={`h-full transition-all ${
                    j.status === 'done' ? 'bg-emerald-500' : j.status === 'error' ? 'bg-red-500' : 'bg-indigo-500'
                  }`}
                  style={{ width: `${j.pct}%` }}
                />
              </div>
              <div className="flex justify-between text-[11px] text-zinc-400 font-mono">
                <span className="truncate">
                  {j.status === 'done'
                    ? 'Репликация готова'
                    : j.status === 'error'
                      ? j.error
                      : j.status === 'cancelled'
                        ? 'Отменено'
                        : `Копирование${j.skippedChunks ? ` (проп. ${j.skippedChunks})` : ''}...`}
                </span>
                <span>{j.doneChunks}/{j.totalChunks} ({j.pct}%)</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}