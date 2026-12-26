import React, { useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
import {
  ChevronDown,
  Download,
  FileCode,
  FileText,
  Film,
  FolderOpen,
  HardDrive,
  LayoutDashboard,
  Package,
  Play,
  Radio,
  Settings as SettingsIcon,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  db,
  deleteSessionCompletely,
  getSettings,
  getStorageStats,
  updateSettings,
} from '../database/db';
import {
  exportSessionAsZip,
  exportSessionLogsJson,
  exportSessionLogsTxt,
  exportSessionMp4,
  exportSessionVideo,
  importSessionFromZip,
  type ExportFormat,
} from '../services/archive-service';
import { DEFAULT_CHOICE, RecordingOptions } from '../components/RecordingOptions';
import { ReplayViewer } from '../features/replay/ReplayViewer';
import {
  SELECTION_CANCELLED,
  TAB_NOT_ACTIVATED,
  type ActiveRecordingState,
  type ExtensionSettings,
  type Session,
} from '../types/session';
import '../index.css';

type Route =
  | 'dashboard'
  | 'recorder'
  | 'sessions'
  | 'replay'
  | 'import'
  | 'settings';

function DashboardApp() {
  const [route, setRoute] = useState<Route>('dashboard');
  const [sessions, setSessions] = useState<Session[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    null,
  );
  const [recState, setRecState] = useState<ActiveRecordingState | null>(null);
  const [tabs, setTabs] = useState<chrome.tabs.Tab[]>([]);
  const [selectedTabId, setSelectedTabId] = useState<number | null>(null);
  const [settings, setSettings] = useState<ExtensionSettings | null>(null);
  const [storageStats, setStorageStats] = useState<{
    totalSessions: number;
    totalDurationMs: number;
    totalVideoBytes: number;
    quotaBytes?: number;
    usageBytes?: number;
  }>({ totalSessions: 0, totalDurationMs: 0, totalVideoBytes: 0 });
  const [importProgress, setImportProgress] = useState<{
    pct: number;
    stage: string;
  } | null>(null);
  const [bannerError, setBannerError] = useState<string>('');
  const [tabToActivate, setTabToActivate] = useState<number | null>(null);
  const [choice, setChoice] = useState(DEFAULT_CHOICE);
  const [conversion, setConversion] = useState<{ name: string; pct: number } | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [openExportMenuId, setOpenExportMenuId] = useState<string | null>(null);

  const refreshData = async () => {
    const all = await db.sessions.orderBy('startedAt').reverse().toArray();
    setSessions(all);
    setStorageStats(await getStorageStats());
    setSettings(await getSettings());
  };

  useEffect(() => {
    void refreshData();
    chrome.runtime.sendMessage({ type: 'GET_RECORDING_STATE' }).then((res) => {
      if (res?.state) setRecState(res.state);
    });
    chrome.tabs.query({ windowType: 'normal' }).then((list) => {
      const recordable = list.filter(
        (t) =>
          t.id &&
          t.url &&
          !t.url.startsWith('chrome://') &&
          !t.url.startsWith('chrome-extension://'),
      );
      setTabs(recordable);
      if (recordable[0]?.id) setSelectedTabId(recordable[0].id);
    });

    const listener = (msg: any) => {
      if (msg?.type === 'RECORDING_STATE_UPDATED') {
        setRecState(msg.payload);
        if (msg.payload.status === 'idle') {
          void refreshData();
        }
      }
    };
    chrome.runtime.onMessage.addListener(listener);

    const pollId = setInterval(() => {
      chrome.runtime
        .sendMessage({ type: 'GET_RECORDING_STATE' })
        .then((res) => {
          if (res?.state) {
            setRecState(res.state);
          }
        })
        .catch(() => {});
    }, 1000);

    return () => {
      chrome.runtime.onMessage.removeListener(listener);
      clearInterval(pollId);
    };
  }, []);

  const formatBytes = (bytes: number) => {
    if (bytes === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
  };

  const formatDuration = (ms: number) => {
    const s = Math.floor(ms / 1000);
    return `${Math.floor(s / 60)}m ${s % 60}s`;
  };

  const handleStartRecording = async () => {
    if (!selectedTabId) return;
    setBannerError('');
    setTabToActivate(null);
    const res = await chrome.runtime.sendMessage({
      type: 'START_RECORDING',
      tabId: selectedTabId,
      ...choice,
    });
    if (res?.code === TAB_NOT_ACTIVATED) setTabToActivate(selectedTabId);
    else if (!res?.ok && res?.code !== SELECTION_CANCELLED) setBannerError(res?.error || 'Failed to start recording');
  };

  const handleSwitchToTab = async (tabId: number) => {
    try {
      const tab = await chrome.tabs.update(tabId, { active: true });
      if (tab) await chrome.windows.update(tab.windowId, { focused: true });
    } catch {
      setTabToActivate(null);
      setBannerError('That tab is no longer open. Reload this page to refresh the list.');
    }
  };

  const triggerDownload = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExport = async (
    session: Session,
    format: ExportFormat = 'full-zip',
  ) => {
    setBannerError('');
    setOpenExportMenuId(null);
    try {
      const safeName = session.name.replace(/[^a-z0-9-_]+/gi, '_');
      if (format === 'full-zip') {
        const blob = await exportSessionAsZip(session.id);
        triggerDownload(blob, `${safeName}.zip`);
      } else if (format === 'video-webm') {
        const { blob, filename } = await exportSessionVideo(session.id);
        triggerDownload(blob, filename);
      } else if (format === 'video-mp4') {
        setConversion({ name: session.name, pct: 0 });
        const { blob, filename } = await exportSessionMp4(session.id, (fraction) =>
          setConversion({ name: session.name, pct: Math.round(fraction * 100) }),
        );
        triggerDownload(blob, filename);
      } else if (format === 'logs-json') {
        const { blob, filename } = await exportSessionLogsJson(session.id);
        triggerDownload(blob, filename);
      } else if (format === 'logs-txt') {
        const { blob, filename } = await exportSessionLogsTxt(session.id);
        triggerDownload(blob, filename);
      } else if (format === 'network-json') {
        const { blob, filename } = await exportSessionLogsJson(
          session.id,
          'network',
        );
        triggerDownload(blob, filename);
      } else if (format === 'errors-json') {
        const { blob, filename } = await exportSessionLogsJson(
          session.id,
          'exception',
        );
        triggerDownload(blob, filename);
      }
    } catch (err) {
      setBannerError((err as Error).message);
    } finally {
      if (format === 'video-mp4') setConversion(null);
    }
  };

  const handleDelete = async (id: string) => {
    await deleteSessionCompletely(id);
    await refreshData();
  };

  const handleImportFile = async (file: File) => {
    setBannerError('');
    try {
      const imported = await importSessionFromZip(file, (pct, stage) => {
        setImportProgress({ pct, stage });
      });
      await refreshData();
      setSelectedSessionId(imported.id);
      setRoute('replay');
    } catch (err) {
      setBannerError((err as Error).message);
    } finally {
      setImportProgress(null);
    }
  };

  const filteredSessions = sessions.filter(
    (s) =>
      s.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      s.tab.initialUrl.toLowerCase().includes(searchTerm.toLowerCase()),
  );

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900">
      <aside className="w-60 bg-white border-r border-slate-200 p-4 flex flex-col gap-1">
        <div className="px-2 py-3 mb-2 font-bold text-base tracking-tight text-slate-900 flex items-center gap-2">
          <Radio className="w-5 h-5 text-red-600" />
          Session Recorder
        </div>

        {(
          [
            { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
            { id: 'recorder', label: 'Recorder', icon: Radio },
            { id: 'sessions', label: 'Sessions', icon: FolderOpen },
            { id: 'import', label: 'Import ZIP', icon: Upload },
            { id: 'settings', label: 'Settings', icon: SettingsIcon },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              onClick={() => setRoute(item.id)}
              className={`flex items-center gap-2.5 px-3 py-2 rounded-md text-sm font-medium cursor-pointer ${
                route === item.id
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              <Icon className="w-4 h-4" />
              {item.label}
            </button>
          );
        })}
      </aside>

      <main className="flex-1 p-6 max-w-6xl mx-auto w-full">
        {bannerError && (
          <div className="mb-4 p-3 rounded-md bg-red-50 border border-red-200 text-red-700 text-sm">
            {bannerError}
          </div>
        )}
        {conversion && (
          <div
            role="status"
            className="mb-4 p-3 rounded-md bg-blue-50 border border-blue-200 text-blue-800 text-sm"
          >
            Converting “{conversion.name}” to MP4: {conversion.pct}%. Keep this
            page open.
          </div>
        )}

        {route === 'replay' && selectedSessionId && (
          <ReplayViewer
            sessionId={selectedSessionId}
            onBack={() => setRoute('sessions')}
          />
        )}

        {route === 'dashboard' && (
          <div className="flex flex-col gap-6">
            <div className="flex items-center justify-between">
              <h1 className="text-xl font-bold text-slate-900">Overview</h1>
              <div className="flex gap-2">
                <button
                  onClick={() => setRoute('import')}
                  className="px-3 py-2 text-xs font-medium bg-white border border-slate-300 rounded-md hover:bg-slate-50 cursor-pointer"
                >
                  Import ZIP
                </button>
                <button
                  onClick={() => setRoute('recorder')}
                  className="px-3 py-2 text-xs font-medium bg-red-600 text-white rounded-md hover:bg-red-700 cursor-pointer"
                >
                  New Recording
                </button>
              </div>
            </div>

            {(() => {
              const usedBytes =
                storageStats.usageBytes ?? storageStats.totalVideoBytes;
              const availableBytes =
                storageStats.quotaBytes !== undefined
                  ? Math.max(0, storageStats.quotaBytes - usedBytes)
                  : undefined;
              const usagePct =
                storageStats.quotaBytes && storageStats.quotaBytes > 0
                  ? Math.min(100, (usedBytes / storageStats.quotaBytes) * 100)
                  : undefined;

              return (
                <div className="flex flex-col gap-4">
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                    <div className="bg-white border border-slate-200 rounded-lg p-4">
                      <div className="text-xs text-slate-500">
                        Total Sessions
                      </div>
                      <div className="text-2xl font-bold mt-1">
                        {storageStats.totalSessions}
                      </div>
                    </div>
                    <div className="bg-white border border-slate-200 rounded-lg p-4">
                      <div className="text-xs text-slate-500">
                        Total Recorded Time
                      </div>
                      <div className="text-2xl font-bold mt-1">
                        {formatDuration(storageStats.totalDurationMs)}
                      </div>
                    </div>
                    <div className="bg-white border border-slate-200 rounded-lg p-4">
                      <div className="text-xs text-slate-500 flex items-center gap-1">
                        <HardDrive className="w-3.5 h-3.5" /> Used Storage
                      </div>
                      <div className="text-2xl font-bold mt-1">
                        {formatBytes(usedBytes)}
                      </div>
                      <div className="text-[11px] text-slate-400 mt-1">
                        Videos: {formatBytes(storageStats.totalVideoBytes)}
                      </div>
                    </div>
                    <div className="bg-white border border-slate-200 rounded-lg p-4">
                      <div className="text-xs text-slate-500 flex items-center gap-1">
                        <HardDrive className="w-3.5 h-3.5" /> Available Storage
                      </div>
                      <div className="text-2xl font-bold mt-1">
                        {availableBytes !== undefined
                          ? formatBytes(availableBytes)
                          : 'Estimating...'}
                      </div>
                      <div className="text-[11px] text-slate-400 mt-1">
                        {storageStats.quotaBytes !== undefined
                          ? `Quota: ${formatBytes(storageStats.quotaBytes)}`
                          : 'Browser storage estimate'}
                      </div>
                    </div>
                  </div>

                  {usagePct !== undefined && (
                    <div className="bg-white border border-slate-200 rounded-lg p-4">
                      <div className="flex items-center justify-between text-xs mb-2">
                        <span className="font-medium text-slate-700">
                          Browser Storage Quota Usage
                        </span>
                        <span className="font-mono text-slate-600">
                          {formatBytes(usedBytes)} used /{' '}
                          {formatBytes(availableBytes ?? 0)} available (
                          {usagePct.toFixed(1)}%)
                        </span>
                      </div>
                      <div className="w-full h-2.5 bg-slate-100 rounded-full overflow-hidden">
                        <div
                          className={`h-full transition-all ${
                            usagePct > 85
                              ? 'bg-red-600'
                              : usagePct > 65
                                ? 'bg-amber-500'
                                : 'bg-blue-600'
                          }`}
                          style={{ width: `${usagePct}%` }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <h2 className="text-sm font-semibold mb-3">Recent Sessions</h2>
              {sessions.length === 0 ? (
                <p className="text-xs text-slate-500">
                  No sessions recorded yet.
                </p>
              ) : (
                <div className="divide-y divide-slate-100">
                  {sessions.slice(0, 5).map((s) => (
                    <div
                      key={s.id}
                      className="py-2.5 flex items-center justify-between text-xs"
                    >
                      <div>
                        <div className="font-medium text-slate-900">
                          {s.name}
                        </div>
                        <div className="text-slate-500">{s.tab.initialUrl}</div>
                      </div>
                      <button
                        onClick={() => {
                          setSelectedSessionId(s.id);
                          setRoute('replay');
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-900 text-white rounded cursor-pointer"
                      >
                        <Play className="w-3 h-3" /> Replay
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {route === 'recorder' && (
          <div className="bg-white border border-slate-200 rounded-lg p-6 max-w-2xl flex flex-col gap-4">
            <h1 className="text-lg font-bold">Tab Session Recorder</h1>
            <p className="text-xs text-slate-600">
              Attaches Chrome DevTools Protocol to capture network and console
              diagnostics alongside tab video. Chrome will display a debugging
              banner on the target tab while recording.
            </p>

            {(!recState || recState.status === 'idle') && (
              <RecordingOptions
                value={choice}
                onChange={(next) => {
                  setChoice(next);
                  setTabToActivate(null);
                }}
              />
            )}

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                {choice.mode === 'active-tab'
                  ? 'Start On This Tab'
                  : 'Target Browser Tab'}
              </label>
              <select
                value={selectedTabId ?? ''}
                onChange={(e) => {
                  setSelectedTabId(Number(e.target.value));
                  setTabToActivate(null);
                }}
                disabled={
                  recState?.status === 'recording' ||
                  recState?.status === 'paused'
                }
                className="w-full border border-slate-300 rounded-md px-3 py-2 text-xs"
              >
                {tabs.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title} — {t.url}
                  </option>
                ))}
              </select>
            </div>

            {tabToActivate !== null &&
              (!recState || recState.status === 'idle') && (
                <div
                  role="status"
                  className="bg-amber-50 border border-amber-200 rounded-md p-3 text-xs text-amber-900 flex flex-col gap-2"
                >
                  <div className="font-semibold">
                    Chrome needs one click from you on that tab
                  </div>
                  <ol className="list-decimal pl-4 flex flex-col gap-0.5">
                    <li>Switch to the tab.</li>
                    <li>
                      Click the Session Recorder icon in the toolbar. If you
                      don&apos;t see it, look under the puzzle-piece Extensions
                      button.
                    </li>
                    <li>Press Start Recording in the popup.</li>
                  </ol>
                  <p>
                    The Chrome Web Store and Chrome&apos;s own pages can&apos;t
                    be recorded.
                  </p>
                  <button
                    onClick={() => void handleSwitchToTab(tabToActivate)}
                    className="self-start px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white font-medium rounded-md cursor-pointer"
                  >
                    Switch to tab
                  </button>
                </div>
              )}

            {recState && recState.status !== 'idle' && (
              <div className="bg-slate-50 border border-slate-200 rounded-md p-3 text-xs grid grid-cols-2 gap-2">
                <div>
                  Status:{' '}
                  <strong className="uppercase">{recState.status}</strong>
                </div>
                <div>
                  Video Collector: <strong>{recState.collectors.video}</strong>
                </div>
                <div>
                  Network Events: <strong>{recState.counters.network}</strong>
                </div>
                <div>
                  Console / Errors:{' '}
                  <strong>
                    {recState.counters.console} / {recState.counters.errors}
                  </strong>
                </div>
              </div>
            )}

            <div className="flex gap-2">
              {recState?.status === 'idle' || !recState ? (
                <button
                  onClick={handleStartRecording}
                  className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-xs font-medium rounded-md cursor-pointer"
                >
                  Start Recording
                </button>
              ) : (
                <>
                  <button
                    onClick={() =>
                      chrome.runtime.sendMessage({
                        type:
                          recState.status === 'paused'
                            ? 'RESUME_RECORDING'
                            : 'PAUSE_RECORDING',
                      })
                    }
                    className="px-4 py-2 bg-slate-200 text-slate-900 text-xs font-medium rounded-md cursor-pointer"
                  >
                    {recState.status === 'paused' ? 'Resume' : 'Pause'}
                  </button>
                  <button
                    onClick={() =>
                      chrome.runtime.sendMessage({ type: 'STOP_RECORDING' })
                    }
                    className="px-4 py-2 bg-slate-900 text-white text-xs font-medium rounded-md cursor-pointer"
                  >
                    Stop & Save
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        {route === 'sessions' && (
          <div className="flex flex-col gap-4">
            <div className="flex items-center justify-between">
              <h1 className="text-xl font-bold">Saved Sessions</h1>
              <input
                type="text"
                placeholder="Search sessions..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="border border-slate-300 bg-white rounded-md px-3 py-1.5 text-xs w-64"
              />
            </div>

            <div className="bg-white border border-slate-200 rounded-lg overflow-visible">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="p-3">Name</th>
                    <th className="p-3">Duration</th>
                    <th className="p-3">Size</th>
                    <th className="p-3">Diagnostics</th>
                    <th className="p-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredSessions.map((s) => (
                    <tr key={s.id} className="hover:bg-slate-50">
                      <td className="p-3">
                        <div className="font-medium text-slate-900">
                          {s.name}
                        </div>
                        <div className="text-slate-500 truncate max-w-xs">
                          {s.tab.initialUrl}
                        </div>
                      </td>
                      <td className="p-3">{formatDuration(s.durationMs)}</td>
                      <td className="p-3">{formatBytes(s.video.totalBytes)}</td>
                      <td className="p-3">
                        {s.statistics.networkRequests} req ·{' '}
                        {s.statistics.errors} err
                      </td>
                      <td className="p-3 text-right">
                        <div className="inline-flex gap-1.5">
                          <button
                            onClick={() => {
                              setSelectedSessionId(s.id);
                              setRoute('replay');
                            }}
                            className="p-1.5 bg-slate-900 text-white rounded hover:bg-slate-800 cursor-pointer"
                            title="Replay"
                          >
                            <Play className="w-3.5 h-3.5" />
                          </button>
                          <div className="relative">
                            <button
                              onClick={() =>
                                setOpenExportMenuId((prev) =>
                                  prev === s.id ? null : s.id,
                                )
                              }
                              className="inline-flex items-center gap-1 px-2 py-1.5 bg-slate-100 text-slate-700 rounded hover:bg-slate-200 cursor-pointer text-[11px] font-medium"
                              title="Download options"
                            >
                              <Download className="w-3.5 h-3.5" />
                              Export
                              <ChevronDown className="w-3 h-3" />
                            </button>

                            {openExportMenuId === s.id && (
                              <div
                                className={`absolute right-0 ${
                                  filteredSessions.indexOf(s) >=
                                    filteredSessions.length - 1 &&
                                  filteredSessions.length > 1
                                    ? 'bottom-full mb-1'
                                    : 'mt-1'
                                } w-52 bg-white border border-slate-200 rounded-md shadow-lg py-1 z-50 text-left text-xs`}
                              >
                                <button
                                  onClick={() =>
                                    void handleExport(s, 'full-zip')
                                  }
                                  className="w-full px-3 py-1.5 hover:bg-slate-50 flex items-center gap-2 text-slate-800 cursor-pointer"
                                >
                                  <Package className="w-3.5 h-3.5 text-slate-500" />
                                  Full Session (.zip)
                                </button>
                                <button
                                  onClick={() =>
                                    void handleExport(s, 'video-webm')
                                  }
                                  className="w-full px-3 py-1.5 hover:bg-slate-50 flex items-center gap-2 text-slate-800 cursor-pointer"
                                >
                                  <Film className="w-3.5 h-3.5 text-blue-600" />
                                  Video Alone (.webm)
                                </button>
                                <button
                                  onClick={() =>
                                    void handleExport(s, 'video-mp4')
                                  }
                                  disabled={conversion !== null}
                                  className="w-full px-3 py-1.5 hover:bg-slate-50 disabled:opacity-50 flex items-center gap-2 text-slate-800 cursor-pointer"
                                >
                                  <Film className="w-3.5 h-3.5 text-violet-600" />
                                  Video Alone (.mp4)
                                </button>
                                <div className="my-1 border-t border-slate-100" />
                                <button
                                  onClick={() =>
                                    void handleExport(s, 'logs-json')
                                  }
                                  className="w-full px-3 py-1.5 hover:bg-slate-50 flex items-center gap-2 text-slate-800 cursor-pointer"
                                >
                                  <FileCode className="w-3.5 h-3.5 text-emerald-600" />
                                  Full Logs (.json)
                                </button>
                                <button
                                  onClick={() =>
                                    void handleExport(s, 'logs-txt')
                                  }
                                  className="w-full px-3 py-1.5 hover:bg-slate-50 flex items-center gap-2 text-slate-800 cursor-pointer"
                                >
                                  <FileText className="w-3.5 h-3.5 text-slate-600" />
                                  Full Logs (.txt)
                                </button>
                                <div className="my-1 border-t border-slate-100" />
                                <button
                                  onClick={() =>
                                    void handleExport(s, 'network-json')
                                  }
                                  className="w-full px-3 py-1.5 hover:bg-slate-50 flex items-center gap-2 text-slate-800 cursor-pointer"
                                >
                                  <FileCode className="w-3.5 h-3.5 text-indigo-600" />
                                  Network Only (.json)
                                </button>
                                <button
                                  onClick={() =>
                                    void handleExport(s, 'errors-json')
                                  }
                                  className="w-full px-3 py-1.5 hover:bg-slate-50 flex items-center gap-2 text-slate-800 cursor-pointer"
                                >
                                  <FileCode className="w-3.5 h-3.5 text-red-600" />
                                  Errors Only (.json)
                                </button>
                              </div>
                            )}
                          </div>
                          <button
                            onClick={() => handleDelete(s.id)}
                            className="p-1.5 bg-red-50 text-red-600 rounded hover:bg-red-100 cursor-pointer"
                            title="Delete"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {route === 'import' && (
          <div className="bg-white border border-slate-200 rounded-lg p-6 max-w-xl flex flex-col gap-4">
            <h1 className="text-lg font-bold">Import Session ZIP</h1>
            <label className="border-2 border-dashed border-slate-300 rounded-lg p-8 text-center cursor-pointer hover:border-blue-500">
              <Upload className="w-6 h-6 mx-auto text-slate-400 mb-2" />
              <div className="text-xs font-medium text-slate-700">
                Select a `.zip` session archive
              </div>
              <input
                type="file"
                accept=".zip,application/zip"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleImportFile(file);
                }}
              />
            </label>
            {importProgress && (
              <div className="text-xs text-blue-700">
                {importProgress.stage} ({importProgress.pct}%)
              </div>
            )}
          </div>
        )}

        {route === 'settings' && settings && (
          <div className="bg-white border border-slate-200 rounded-lg p-6 max-w-xl flex flex-col gap-4 text-xs">
            <h1 className="text-lg font-bold">Privacy & Recording Settings</h1>

            <label className="flex items-center justify-between">
              <span>Capture Tab Audio</span>
              <input
                type="checkbox"
                checked={settings.captureAudio}
                onChange={async (e) => {
                  setSettings(
                    await updateSettings({ captureAudio: e.target.checked }),
                  );
                }}
              />
            </label>

            <label className="flex items-center justify-between">
              <span>
                Show Recording Controls on the Page (Also Visible in the Video)
              </span>
              <input
                type="checkbox"
                checked={settings.showControls}
                onChange={async (e) => {
                  setSettings(
                    await updateSettings({ showControls: e.target.checked }),
                  );
                }}
              />
            </label>

            <label className="flex items-center justify-between">
              <span>Capture Request Payloads & Response Bodies</span>
              <input
                type="checkbox"
                checked={settings.captureNetworkBodies}
                onChange={async (e) => {
                  setSettings(
                    await updateSettings({
                      captureNetworkBodies: e.target.checked,
                    }),
                  );
                }}
              />
            </label>

            <label className="flex items-center justify-between">
              <span>
                Redact Sensitive Headers & JSON Fields (Passwords, Tokens, API
                Keys)
              </span>
              <input
                type="checkbox"
                checked={settings.redactHeaders}
                onChange={async (e) => {
                  setSettings(
                    await updateSettings({ redactHeaders: e.target.checked }),
                  );
                }}
              />
            </label>

            <label className="flex items-center justify-between">
              <span>Redact Sensitive URL Query Parameters</span>
              <input
                type="checkbox"
                checked={settings.redactQueryParams}
                onChange={async (e) => {
                  setSettings(
                    await updateSettings({
                      redactQueryParams: e.target.checked,
                    }),
                  );
                }}
              />
            </label>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block font-medium mb-1">
                  Max Body Size per Request (KB)
                </label>
                <input
                  type="number"
                  min={16}
                  max={2048}
                  value={settings.maxBodySizeKb}
                  onChange={async (e) => {
                    setSettings(
                      await updateSettings({
                        maxBodySizeKb: Number(e.target.value),
                      }),
                    );
                  }}
                  className="border border-slate-300 rounded px-2.5 py-1.5 w-full"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">
                  Max Session Size Limit (MB)
                </label>
                <input
                  type="number"
                  min={50}
                  max={4096}
                  value={settings.maxSessionSizeMb}
                  onChange={async (e) => {
                    setSettings(
                      await updateSettings({
                        maxSessionSizeMb: Number(e.target.value),
                      }),
                    );
                  }}
                  className="border border-slate-300 rounded px-2.5 py-1.5 w-full"
                />
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <DashboardApp />
  </React.StrictMode>,
);
