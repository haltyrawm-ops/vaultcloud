import React, { useEffect, useRef, useState } from 'react';
import {
  Plus, Power, Code2, FileDown, FileUp, Trash2, X,
  CheckCircle2, AlertTriangle, Save, Sliders, RefreshCw, ShieldAlert,
} from 'lucide-react';
import { BLANK_PLUGIN_CODE, BLANK_PLUGIN_FIELDS, roleMeta } from '../utils';
import CodeEditor from './CodeEditor';

export default function PluginsTab({
  dark, api, plugins, onReload, onConnectNode, onConnectBuiltin,
}: {
  dark: boolean;
  api: (path: string, opts?: RequestInit) => Promise<any>;
  plugins: any[];
  onReload: () => void;
  onConnectNode: (service: any) => void;
  onConnectBuiltin: (key: 'tg' | 'st' | 'mx' | 'vk') => void;
}) {
  const importRef = useRef<HTMLInputElement>(null);
  const [services, setServices] = useState<any[]>([]);
  const [settingsModal, setSettingsModal] = useState<any>(null);
  const [codeEditor, setCodeEditor] = useState<any>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const loadServices = async () => {
    try { setServices(await api('/api/services')); } catch {}
  };

  useEffect(() => { loadServices(); }, [plugins]); // eslint-disable-line react-hooks/exhaustive-deps

  const refreshAll = () => {
    onReload();
    loadServices();
  };

  const openNew = () => {
    setMsg(null);
    setCodeEditor({
      slug: '', name: '', badge: '', color: '#8b5cf6',
      throttle_ms: 500, cooldown_sec: 5, max_retries: 4, timeout_sec: 120, max_chunk_mb: 16,
      role: 'warm', write_weight: 70, read_priority: 60, daily_quota_mb: 0, only_fallback: false,
      fieldsText: BLANK_PLUGIN_FIELDS, code: BLANK_PLUGIN_CODE,
    });
  };

  const openSettings = (s: any) => {
    setMsg(null);
    setSettingsModal({
      ...s,
      throttle_ms: s.profile?.throttle_ms ?? 400,
      cooldown_sec: s.profile?.cooldown_sec ?? 5,
      max_retries: s.profile?.max_retries ?? 4,
      timeout_sec: s.profile?.timeout_sec ?? 120,
      max_chunk_mb: s.profile?.max_chunk_mb ?? 16,
      role: s.profile?.role ?? 'warm',
      write_weight: s.profile?.write_weight ?? 70,
      read_priority: s.profile?.read_priority ?? 60,
      daily_quota_mb: s.profile?.daily_quota_mb ?? 0,
      only_fallback: Boolean(s.profile?.only_fallback),
    });
  };

  const openCodeEditor = (s: any) => {
    setMsg(null);
    setCodeEditor({
      id: s.id, slug: s.slug, name: s.name, badge: s.badge, color: s.color || '#8b5cf6',
      throttle_ms: s.profile?.throttle_ms ?? s.settings_json?.throttle_ms ?? s.throttle_ms ?? 500,
      cooldown_sec: s.profile?.cooldown_sec ?? s.settings_json?.cooldown_sec ?? 5,
      max_retries: s.profile?.max_retries ?? s.settings_json?.max_retries ?? 4,
      timeout_sec: s.profile?.timeout_sec ?? s.settings_json?.timeout_sec ?? 120,
      max_chunk_mb: s.profile?.max_chunk_mb ?? s.settings_json?.max_chunk_mb ?? s.max_chunk_mb ?? 16,
      role: s.profile?.role ?? s.settings_json?.role ?? 'warm',
      write_weight: s.profile?.write_weight ?? s.settings_json?.write_weight ?? 70,
      read_priority: s.profile?.read_priority ?? s.settings_json?.read_priority ?? 60,
      daily_quota_mb: s.profile?.daily_quota_mb ?? s.settings_json?.daily_quota_mb ?? 0,
      only_fallback: Boolean(s.profile?.only_fallback ?? s.settings_json?.only_fallback),
      fieldsText: JSON.stringify(s.fields_json || [], null, 2),
      code: s.code || '',
    });
  };

  const saveServiceSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settingsModal) return;
    const profile = {
      throttle_ms: Number(settingsModal.throttle_ms),
      cooldown_sec: Number(settingsModal.cooldown_sec),
      max_retries: Number(settingsModal.max_retries),
      timeout_sec: Number(settingsModal.timeout_sec),
      max_chunk_mb: Number(settingsModal.max_chunk_mb),
      role: settingsModal.role,
      write_weight: Number(settingsModal.write_weight),
      read_priority: Number(settingsModal.read_priority),
      daily_quota_mb: Number(settingsModal.daily_quota_mb),
      only_fallback: Boolean(settingsModal.only_fallback),
    };
    if (settingsModal.is_builtin) {
      await api(`/api/services/${settingsModal.key}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profile),
      });
    } else {
      await api(`/api/plugins/${settingsModal.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          throttle_ms: profile.throttle_ms,
          max_chunk_mb: profile.max_chunk_mb,
          settings_json: profile,
        }),
      });
    }
    setSettingsModal(null);
    refreshAll();
  };

  const validateCode = async () => {
    if (!codeEditor) return;
    setMsg(null);
    try {
      JSON.parse(codeEditor.fieldsText);
      await api('/api/plugins/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: codeEditor.slug || 'draft', code: codeEditor.code }),
      });
      setMsg({ ok: true, text: 'JS-код и fields JSON валидны!' });
    } catch (e: any) { setMsg({ ok: false, text: e.message }); }
  };

  const saveCodeEditor = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!codeEditor) return;
    setMsg(null);
    try {
      const fields_json = JSON.parse(codeEditor.fieldsText);
      const settings_json = {
        throttle_ms: Number(codeEditor.throttle_ms),
        cooldown_sec: Number(codeEditor.cooldown_sec),
        max_retries: Number(codeEditor.max_retries),
        timeout_sec: Number(codeEditor.timeout_sec),
        max_chunk_mb: Number(codeEditor.max_chunk_mb),
        role: codeEditor.role,
        write_weight: Number(codeEditor.write_weight),
        read_priority: Number(codeEditor.read_priority),
        daily_quota_mb: Number(codeEditor.daily_quota_mb),
        only_fallback: Boolean(codeEditor.only_fallback),
      };
      const payload = {
        slug: codeEditor.slug, name: codeEditor.name, badge: codeEditor.badge, color: codeEditor.color,
        max_chunk_mb: settings_json.max_chunk_mb, throttle_ms: settings_json.throttle_ms,
        settings_json, fields_json, code: codeEditor.code,
      };
      if (codeEditor.id) {
        await api(`/api/plugins/${codeEditor.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      } else {
        await api('/api/plugins', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      }
      setCodeEditor(null);
      refreshAll();
    } catch (e: any) { setMsg({ ok: false, text: e.message }); }
  };

  const exportJson = (s: any) => {
    const data = {
      slug: s.slug, name: s.name, badge: s.badge, color: s.color,
      max_chunk_mb: s.profile?.max_chunk_mb ?? s.max_chunk_mb,
      throttle_ms: s.profile?.throttle_ms ?? s.throttle_ms,
      settings_json: s.profile || s.settings_json || {},
      fields_json: s.fields_json,
      code: s.code,
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = `vaultcloud-service-${s.slug}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const importJson = async (file: File) => {
    try {
      const o = JSON.parse(await file.text());
      setMsg(null);
      setCodeEditor({
        slug: o.slug || '', name: o.name || '', badge: o.badge || '', color: o.color || '#8b5cf6',
        throttle_ms: o.settings_json?.throttle_ms ?? o.throttle_ms ?? 500,
        cooldown_sec: o.settings_json?.cooldown_sec ?? 5,
        max_retries: o.settings_json?.max_retries ?? 4,
        timeout_sec: o.settings_json?.timeout_sec ?? 120,
        max_chunk_mb: o.settings_json?.max_chunk_mb ?? o.max_chunk_mb ?? 16,
        role: o.settings_json?.role ?? 'warm',
        write_weight: o.settings_json?.write_weight ?? 70,
        read_priority: o.settings_json?.read_priority ?? 60,
        daily_quota_mb: o.settings_json?.daily_quota_mb ?? 0,
        only_fallback: Boolean(o.settings_json?.only_fallback),
        fieldsText: JSON.stringify(o.fields_json || [], null, 2),
        code: o.code || BLANK_PLUGIN_CODE,
      });
    } catch (e: any) { alert(`Ошибка импорта: ${e.message}`); }
  };

  const profileFields = [
    { k: 'throttle_ms', label: 'Пауза (мс)' },
    { k: 'cooldown_sec', label: 'Cooldown (сек)' },
    { k: 'max_retries', label: 'Повторы' },
    { k: 'timeout_sec', label: 'Таймаут (сек)' },
    { k: 'max_chunk_mb', label: 'Макс. чанк (МБ)' },
  ];

  const balancerFields = [
    { k: 'write_weight', label: 'Вес записи (0–100)' },
    { k: 'read_priority', label: 'Приоритет чтения (0–100)' },
    { k: 'daily_quota_mb', label: 'Лимит МБ/сутки (0=∞)' },
  ];

  return (
    <div className="space-y-4 pb-12">
      <input type="file" accept=".json" ref={importRef} className="hidden" onChange={(e) => { if (e.target.files?.[0]) importJson(e.target.files[0]); e.target.value = ''; }} />

      <div className="flex flex-wrap justify-between items-center gap-3">
        <div>
          <h2 className="text-lg font-semibold">Сервисы и балансировка ({services.length})</h2>
          <p className="text-xs text-zinc-400">Роли HOT / WARM / COLD, защита от суточных квот и приоритеты чтения без опоры на Telegram</p>
        </div>
        <div className="flex gap-2">
          <button onClick={() => importRef.current?.click()} className="px-3.5 py-2 rounded-xl border border-zinc-700 hover:bg-zinc-800 text-xs font-medium flex items-center gap-1.5">
            <FileUp size={14} /> Импорт JSON
          </button>
          <button onClick={openNew} className="px-3.5 py-2 rounded-xl bg-violet-600 hover:bg-violet-700 text-white text-xs font-medium flex items-center gap-1.5">
            <Plus size={15} /> Новый сервис
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {services.map((s) => {
          const rm = roleMeta(s.profile?.role);
          const quotaBlocked = Boolean(s.quota_blocked_until && s.quota_blocked_until > Date.now());
          return (
            <div key={s.key} className={`p-4 rounded-xl border space-y-3 ${dark ? 'bg-[#18181B] border-zinc-800' : 'bg-white border-slate-200'}`}>
              <div className="flex justify-between items-start gap-2">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl flex items-center justify-center font-bold text-white text-xs shrink-0" style={{ backgroundColor: s.color || '#8b5cf6' }}>
                    {s.badge}
                  </div>
                  <div className="min-w-0">
                    <div className="font-semibold text-sm flex flex-wrap items-center gap-1.5">
                      <span>{s.name}</span>
                      <span className={`text-[10px] px-1.5 py-0.5 rounded border font-mono ${rm.cls}`}>{rm.label}</span>
                      {s.profile?.only_fallback && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded border border-zinc-600 bg-zinc-800 text-zinc-300 flex items-center gap-0.5">
                          <ShieldAlert size={10} /> РЕЗЕРВ
                        </span>
                      )}
                      {!s.is_enabled && <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-700 text-zinc-300">Выкл</span>}
                    </div>
                    <div className="text-[11px] text-zinc-400 font-mono mt-0.5">
                      ≤{s.profile?.max_chunk_mb}МБ • {s.profile?.throttle_ms}мс • W:{s.profile?.write_weight ?? 70} • R:{s.profile?.read_priority ?? 60} • нод: {s.active_nodes_count}/{s.nodes_count}
                    </div>
                    {(s.daily_uploaded_mb > 0 || s.profile?.daily_quota_mb > 0) && (
                      <div className="text-[10px] text-zinc-500 font-mono mt-0.5">
                        Сегодня: {s.daily_uploaded_mb || 0} МБ{s.profile?.daily_quota_mb > 0 ? ` / ${s.profile.daily_quota_mb} МБ` : ''}
                      </div>
                    )}
                  </div>
                </div>
                {!s.is_builtin && (
                  <button onClick={async () => { await api(`/api/plugins/${s.id}/toggle`, { method: 'PATCH' }); refreshAll(); }}
                    title={s.is_enabled ? 'Выключить сервис' : 'Включить сервис'}
                    className={`p-1.5 rounded-lg border ${s.is_enabled ? 'border-emerald-500/30 text-emerald-400' : 'border-zinc-700 text-zinc-500'}`}>
                    <Power size={14} />
                  </button>
                )}
              </div>

              {quotaBlocked && (
                <div className="px-2.5 py-1.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-300 text-[11px] flex items-center justify-between gap-2">
                  <span>Пауза по квоте до {new Date(s.quota_blocked_until).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</span>
                  <button
                    onClick={async () => { await api(`/api/services/${encodeURIComponent(s.slug)}/reset-quota`, { method: 'POST' }); refreshAll(); }}
                    className="px-2 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/30 flex items-center gap-1"
                  >
                    <RefreshCw size={10} /> Сбросить
                  </button>
                </div>
              )}

              <div className="flex flex-wrap gap-2">
                <button
                  onClick={() => (s.is_builtin ? onConnectBuiltin(s.key) : onConnectNode(s))}
                  disabled={!s.is_enabled}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium text-white disabled:opacity-40 flex items-center gap-1"
                  style={{ backgroundColor: s.color || '#8b5cf6' }}
                >
                  <Plus size={13} /> Нода
                </button>

                <button onClick={() => openSettings(s)} className="px-3 py-1.5 rounded-lg border border-zinc-700 hover:bg-zinc-800 text-xs flex items-center gap-1">
                  <Sliders size={13} /> Настройки
                </button>

                {!s.is_builtin && (
                  <>
                    <button onClick={() => openCodeEditor(s)} className="px-3 py-1.5 rounded-lg border border-zinc-700 hover:bg-zinc-800 text-xs flex items-center gap-1">
                      <Code2 size={13} /> Код
                    </button>
                    <button onClick={() => exportJson(s)} title="Экспортировать в JSON" className="px-2.5 py-1.5 rounded-lg border border-zinc-700 hover:bg-zinc-800 text-xs flex items-center gap-1">
                      <FileDown size={13} /> JSON
                    </button>
                    <button onClick={async () => {
                      if (!confirm(`Удалить сервис "${s.name}"?`)) return;
                      try { await api(`/api/plugins/${s.id}`, { method: 'DELETE' }); refreshAll(); } catch (e: any) { alert(e.message); }
                    }} title="Удалить сервис" className="p-1.5 rounded-lg border border-zinc-800 text-red-400 hover:bg-red-500/10 ml-auto">
                      <Trash2 size={14} />
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {settingsModal && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <form onSubmit={saveServiceSettings} className="w-full max-w-xl bg-zinc-900 border border-zinc-800 rounded-2xl p-6 space-y-4 text-white">
            <div className="flex justify-between items-center">
              <div className="flex items-center gap-2.5">
                <span className="px-2 py-0.5 rounded text-xs font-bold text-white" style={{ backgroundColor: settingsModal.color }}>{settingsModal.badge}</span>
                <h3 className="font-semibold">Настройки сервиса: {settingsModal.name}</h3>
              </div>
              <button type="button" onClick={() => setSettingsModal(null)}><X size={18} /></button>
            </div>

            <div className="space-y-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Балансировка</div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div>
                  <label className="text-zinc-400 block mb-1">Роль</label>
                  <select value={settingsModal.role} onChange={(e) => setSettingsModal({ ...settingsModal, role: e.target.value })}
                    className="w-full px-2.5 py-2 rounded-lg bg-zinc-950 border border-zinc-800">
                    <option value="hot">HOT (основной)</option>
                    <option value="warm">WARM (зеркало)</option>
                    <option value="cold">COLD (резерв)</option>
                  </select>
                </div>
                {balancerFields.map((f) => (
                  <div key={f.k}>
                    <label className="text-zinc-400 block mb-1">{f.label}</label>
                    <input type="number" min={0} max={f.k === 'daily_quota_mb' ? 1000000 : 100}
                      value={settingsModal[f.k] ?? 0}
                      onChange={(e) => setSettingsModal({ ...settingsModal, [f.k]: Number(e.target.value) })}
                      className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                  </div>
                ))}
              </div>
              <label className="flex items-start gap-2.5 text-xs text-zinc-300 bg-zinc-950/60 border border-zinc-800 rounded-xl p-3 cursor-pointer">
                <input type="checkbox" className="mt-0.5" checked={Boolean(settingsModal.only_fallback)} onChange={(e) => setSettingsModal({ ...settingsModal, only_fallback: e.target.checked })} />
                <span>
                  <b className="text-white">Только как резерв (only_fallback)</b><br />
                  <span className="text-zinc-400 text-[11px]">Не использовать как основную опору при записи и чтении, пока есть здоровые основные зеркала.</span>
                </span>
              </label>
            </div>

            <div className="space-y-3 pt-2 border-t border-zinc-800">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Сеть и лимиты</div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
                {profileFields.map((f) => (
                  <div key={f.k}>
                    <label className="text-zinc-400 block mb-1">{f.label}</label>
                    <input type="number" value={settingsModal[f.k] ?? ''} onChange={(e) => setSettingsModal({ ...settingsModal, [f.k]: Number(e.target.value) })}
                      className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" />
                  </div>
                ))}
              </div>
            </div>

            <button type="submit" className="w-full py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-xs font-medium flex items-center justify-center gap-1.5">
              <Save size={14} /> Сохранить
            </button>
          </form>
        </div>
      )}

      {codeEditor && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <form onSubmit={saveCodeEditor} className="w-full max-w-5xl max-h-[94vh] overflow-y-auto bg-zinc-900 border border-zinc-800 rounded-2xl p-6 space-y-4 text-white">
            <div className="flex justify-between items-center">
              <h3 className="font-semibold">{codeEditor.id ? `Редактировать сервис: ${codeEditor.name}` : 'Новый сервис'}</h3>
              <button type="button" onClick={() => setCodeEditor(null)}><X size={18} /></button>
            </div>

            {msg && (
              <div className={`text-xs p-2.5 rounded-lg flex items-center gap-2 ${msg.ok ? 'bg-emerald-500/15 text-emerald-300' : 'bg-red-500/15 text-red-300'}`}>
                {msg.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
                <span className="break-all">{msg.text}</span>
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div><label className="text-zinc-400 block mb-1">Название</label><input required value={codeEditor.name} onChange={(e) => setCodeEditor({ ...codeEditor, name: e.target.value })} className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800" /></div>
              <div><label className="text-zinc-400 block mb-1">Slug (lat)</label><input required disabled={Boolean(codeEditor.id)} value={codeEditor.slug} onChange={(e) => setCodeEditor({ ...codeEditor, slug: e.target.value })} placeholder="taverns" className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono disabled:opacity-50" /></div>
              <div><label className="text-zinc-400 block mb-1">Бейдж (2–3 симв.)</label><input required maxLength={4} value={codeEditor.badge} onChange={(e) => setCodeEditor({ ...codeEditor, badge: e.target.value })} placeholder="TV" className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 font-mono uppercase" /></div>
              <div><label className="text-zinc-400 block mb-1">Цвет</label><input type="color" value={codeEditor.color} onChange={(e) => setCodeEditor({ ...codeEditor, color: e.target.value })} className="w-full h-9 rounded-lg bg-zinc-950 border border-zinc-800 cursor-pointer" /></div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs">
              {profileFields.map((f) => (
                <div key={f.k}><label className="text-zinc-400 block mb-1">{f.label}</label><input type="number" value={codeEditor[f.k]} onChange={(e) => setCodeEditor({ ...codeEditor, [f.k]: Number(e.target.value) })} className="w-full px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" /></div>
              ))}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs items-end">
              <div>
                <label className="text-zinc-400 block mb-1">Роль</label>
                <select value={codeEditor.role} onChange={(e) => setCodeEditor({ ...codeEditor, role: e.target.value })} className="w-full px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-zinc-800">
                  <option value="hot">HOT</option><option value="warm">WARM</option><option value="cold">COLD</option>
                </select>
              </div>
              {balancerFields.map((f) => (
                <div key={f.k}><label className="text-zinc-400 block mb-1">{f.label}</label><input type="number" min={0} value={codeEditor[f.k]} onChange={(e) => setCodeEditor({ ...codeEditor, [f.k]: Number(e.target.value) })} className="w-full px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-zinc-800 font-mono" /></div>
              ))}
              <label className="flex items-center gap-2 pb-1.5 cursor-pointer">
                <input type="checkbox" checked={Boolean(codeEditor.only_fallback)} onChange={(e) => setCodeEditor({ ...codeEditor, only_fallback: e.target.checked })} />
                <span>Резерв</span>
              </label>
            </div>

            <div className="text-xs space-y-1">
              <label className="text-zinc-400 block">Поля формы подключения (fields_json)</label>
              <CodeEditor lang="json" heightClass="h-40" value={codeEditor.fieldsText} onChange={(fieldsText) => setCodeEditor({ ...codeEditor, fieldsText })} />
            </div>

            <div className="text-xs space-y-1">
              <label className="text-zinc-400 block">Код адаптера (JS: return {'{ test, upload, finalize?, download, remove?, removeBatch? }'})</label>
              <CodeEditor lang="js" heightClass="h-96" value={codeEditor.code} onChange={(code) => setCodeEditor({ ...codeEditor, code })} />
            </div>

            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={validateCode} className="px-4 py-2 rounded-xl border border-zinc-700 hover:bg-zinc-800 text-xs font-medium">Проверить синтаксис</button>
              <button type="submit" className="flex-1 py-2 rounded-xl bg-violet-600 hover:bg-violet-700 text-xs font-medium flex items-center justify-center gap-1.5"><Save size={14} /> Сохранить и применить</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}