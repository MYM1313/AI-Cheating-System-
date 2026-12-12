import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { Camera, History, Home, Loader2, ScanLine, Settings as SettingsIcon } from 'lucide-react';
import type {
  AppView,
  ParsedMcqQuestion,
  PipelineDiagnostics,
  PracticeResultRecord,
  ScannerPipelineStatus,
  ScannerSettings,
  UsageStats,
} from './types/study';
import {
  DEFAULT_SCANNER_SETTINGS,
  DEFAULT_USAGE_STATS,
  studyIndexedDb,
} from './services/storage/indexedDbAdapter';
import {
  analyzePracticeQuestionRequest,
  checkApiHealth,
  PracticeApiError,
} from './services/api/practiceClient';
import { ContinuousScanner } from './components/ContinuousScanner';
import { CompactResultPanel } from './components/CompactResultPanel';
import { HomeView } from './components/HomeView';
import { DevDiagnosticsPanel } from './components/DevDiagnosticsPanel';
import { ToastStack, type ToastMessage } from './components/Toast';

const HistoryView = lazy(() =>
  import('./components/HistoryView').then((m) => ({ default: m.HistoryView }))
);
const SettingsView = lazy(() =>
  import('./components/SettingsView').then((m) => ({ default: m.SettingsView }))
);

const INITIAL_DIAGNOSTICS: PipelineDiagnostics = {
  cameraState: 'idle',
  videoResolution: 'none',
  detectorState: 'waiting-initial',
  lastSceneDelta: null,
  lastCaptureSizeKb: null,
  apiHealthOk: null,
  apiConfigured: null,
  lastApiDurationMs: null,
  lastApiStatus: 'none',
};

export default function App() {
  const [view, setView] = useState<AppView>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (params.get('autostart') === '1') {
        return 'scanner';
      }
    }
    return 'home';
  });
  const [settings, setSettings] = useState<ScannerSettings>(DEFAULT_SCANNER_SETTINGS);
  const [usageStats, setUsageStats] = useState<UsageStats>(DEFAULT_USAGE_STATS);
  const [history, setHistory] = useState<PracticeResultRecord[]>([]);
  const [selectedHistoryId, setSelectedHistoryId] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  // Live Scanner + Compact Result Panel state
  const [pipelineStatus, setPipelineStatus] = useState<ScannerPipelineStatus>('idle');
  const [statusDetail, setStatusDetail] = useState<string>('Ready to scan');
  const [parsedQuestion, setParsedQuestion] = useState<ParsedMcqQuestion | null>(null);
  const [activeResult, setActiveResult] = useState<PracticeResultRecord | null>(null);
  const [resultSource, setResultSource] = useState<'live-ai' | 'cached' | null>(null);
  const [historySaveStatus, setHistorySaveStatus] = useState<'saved' | 'error' | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<PipelineDiagnostics>(INITIAL_DIAGNOSTICS);
  const [lastSubmittedPayload, setLastSubmittedPayload] = useState<{
    question: string;
    options: string[];
    recognizedText: string;
  } | null>(null);

  const pushToast = useCallback((tone: ToastMessage['tone'], text: string) => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => {
      const filtered = prev.filter((t) => t.text !== text);
      return [...filtered.slice(-2), { id, tone, text }];
    });
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const refreshHealthDiagnostics = useCallback(() => {
    if (!import.meta.env.DEV) return;
    void checkApiHealth().then((health) => {
      setDiagnostics((prev) => ({
        ...prev,
        apiHealthOk: health.ok,
        apiConfigured: health.aiConfigured,
      }));
    });
  }, []);

  // Load IndexedDB settings & history on mount
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [loadedSettings, loadedHistory] = await Promise.all([
          studyIndexedDb.getSettings(),
          studyIndexedDb.getHistory(),
        ]);
        if (!active) return;
        setSettings(loadedSettings);
        setHistory(loadedHistory);
      } catch (err: unknown) {
        if (!active) return;
        pushToast(
          'error',
          err instanceof Error
            ? err.message
            : 'IndexedDB storage is unavailable in this browser session.'
        );
      }
    })();
    return () => {
      active = false;
    };
  }, [pushToast]);

  // Check backend health once when entering scanner in DEV
  useEffect(() => {
    if (import.meta.env.DEV && view === 'scanner') {
      refreshHealthDiagnostics();
    }
  }, [refreshHealthDiagnostics, view]);

  // Keyboard shortcuts for desktop accessibility
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (e.key === 'Escape' && view === 'scanner') {
        e.preventDefault();
        setView('home');
        return;
      }
      if (isTyping || !e.altKey) return;
      if (e.key === '1') setView('home');
      else if (e.key === '2') setView('scanner');
      else if (e.key === '3') setView('history');
      else if (e.key === '4') setView('settings');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [view]);

  const handleStartScanning = () => {
    setAnalysisError(null);
    setView('scanner');
  };

  const handleResultReady = useCallback(
    (record: PracticeResultRecord, source: 'live-ai' | 'cached', saveStatus: 'saved' | 'error') => {
      setActiveResult(record);
      setResultSource(source);
      setHistorySaveStatus(saveStatus);
      setAnalysisError(null);

      if (source === 'live-ai' && saveStatus === 'saved') {
        void studyIndexedDb
          .getHistory()
          .then(setHistory)
          .catch(() => undefined);
      }
    },
    []
  );

  const submitQuestionForAnalysis = useCallback(
    async (payload: { question: string; options: string[]; recognizedText: string }) => {
      setLastSubmittedPayload(payload);
      setAnalysisError(null);
      setPipelineStatus('processing-question');
      setStatusDetail('Processing practice question with AI...');

      try {
        const res = await analyzePracticeQuestionRequest(payload);
        setPipelineStatus('preparing-explanation');
        setStatusDetail('Preparing explanation...');

        const record: PracticeResultRecord = {
          id:
            typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
              ? crypto.randomUUID()
              : `manual_${Date.now()}`,
          fingerprint: res.fingerprint,
          question: res.data.question,
          recognizedText: payload.recognizedText,
          options: res.data.options.length > 0 ? res.data.options : payload.options,
          correctOption: res.data.correctOption,
          answer: res.data.answer,
          explanation: res.data.explanation,
          confidence: res.data.confidence,
          ambiguity: res.data.ambiguity,
          isIncomplete: res.data.isIncomplete,
          processingDurationMs: res.durationMs,
          timestamp: new Date().toISOString(),
        };

        let saveStatus: 'saved' | 'error' = 'saved';
        try {
          await studyIndexedDb.cacheResult(record);
          const updated = await studyIndexedDb.saveHistoryItem(record);
          setHistory(updated);
        } catch {
          saveStatus = 'error';
        }

        setUsageStats((prev) => ({
          ...prev,
          sessionRequests: prev.sessionRequests + 1,
          lastRequestTimestamp: Date.now(),
        }));
        setDiagnostics((prev) => ({
          ...prev,
          lastApiDurationMs: res.durationMs,
          lastApiStatus: '200 OK',
        }));

        setActiveResult(record);
        setResultSource('live-ai');
        setHistorySaveStatus(saveStatus);
        setPipelineStatus('completed');
        setStatusDetail('Completed — explanation ready');
      } catch (err: unknown) {
        if (err instanceof PracticeApiError) {
          setDiagnostics((prev) => ({
            ...prev,
            lastApiStatus: `${err.code}${err.status ? ` (${err.status})` : ''}`,
          }));
          if (err.code === 'NETWORK_ERROR') {
            setPipelineStatus('network-error');
          } else if (err.code === 'QUOTA_EXCEEDED') {
            setPipelineStatus('quota-exceeded');
          } else {
            setPipelineStatus('error');
          }
          setStatusDetail(err.message);
          setAnalysisError(err.message);
        } else {
          const msg = err instanceof Error ? err.message : 'Submission failed.';
          setPipelineStatus('error');
          setStatusDetail(msg);
          setAnalysisError(msg);
        }
      }
    },
    []
  );

  const handleRetryAnalyze = async () => {
    const payload = lastSubmittedPayload ?? (
      parsedQuestion?.isValidPracticeQuestion
        ? {
            question: parsedQuestion.question,
            options: parsedQuestion.options,
            recognizedText: parsedQuestion.rawText,
          }
        : null
    );
    if (!payload) return;
    await submitQuestionForAnalysis(payload);
  };

  const handleUpdateSettings = async (next: ScannerSettings) => {
    setSettings(next);
    try {
      await studyIndexedDb.saveSettings(next);
      pushToast('success', 'Settings saved.');
    } catch {
      pushToast('error', 'Failed to persist settings to IndexedDB.');
    }
  };

  const handleDeleteHistoryItem = async (id: string) => {
    try {
      const updated = await studyIndexedDb.deleteHistoryItem(id);
      setHistory(updated);
      pushToast('info', 'Removed from history.');
    } catch {
      pushToast('error', 'Could not delete item from IndexedDB.');
    }
  };

  const handleClearHistory = async () => {
    try {
      await studyIndexedDb.clearHistory();
      setHistory([]);
      pushToast('info', 'History cleared.');
    } catch {
      pushToast('error', 'Could not clear IndexedDB history.');
    }
  };

  const handleClearCache = async () => {
    try {
      await studyIndexedDb.clearCache();
      pushToast('info', 'Deduplication cache cleared.');
    } catch {
      pushToast('error', 'Could not clear deduplication cache.');
    }
  };

  const navItems: Array<{ id: AppView; label: string; icon: typeof Home }> = [
    { id: 'home', label: 'Home', icon: Home },
    { id: 'scanner', label: 'Scanner', icon: Camera },
    { id: 'history', label: 'History', icon: History },
    { id: 'settings', label: 'Settings', icon: SettingsIcon },
  ];

  return (
    <div className="min-h-screen bg-white text-[#171717] flex flex-col">
      <ToastStack toasts={toasts} onDismiss={dismissToast} />

      {/* Minimalist Top Bar (Desktop + Mobile) */}
      <header className="sticky top-0 z-30 h-14 border-b border-[#E5E7EB] bg-white/95 backdrop-blur-md pt-safe">
        <div className="max-w-[1520px] mx-auto h-full px-4 sm:px-6 flex items-center justify-between gap-6">
          <button
            type="button"
            onClick={() => setView('home')}
            className="flex items-center gap-2.5 text-left focus:outline-none whitespace-nowrap shrink-0"
          >
            <span className="w-8 h-8 rounded-lg bg-[#6D5DFB] text-white flex items-center justify-center">
              <ScanLine className="w-4 h-4" aria-hidden="true" />
            </span>
            <span className="font-display text-sm sm:text-base font-semibold tracking-tight text-[#171717]">
              Practice Scanner
            </span>
          </button>

          {/* Desktop Navigation Links */}
          <nav aria-label="Main navigation" className="hidden md:flex items-center gap-6">
            {navItems.map((item) => {
              const active = view === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    if (item.id === 'scanner') {
                      handleStartScanning();
                    } else {
                      setView(item.id);
                    }
                  }}
                  className={`text-sm font-medium whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors ${
                    active
                      ? 'text-[#171717] border-[#6D5DFB]'
                      : 'text-[#52525B] border-transparent hover:text-[#171717]'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>

          {/* Single Primary Header Action */}
          <button
            type="button"
            onClick={handleStartScanning}
            className="min-h-[38px] px-3.5 py-1.5 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] text-white text-xs sm:text-sm font-medium whitespace-nowrap shrink-0 transition-colors"
          >
            {view === 'scanner' ? 'Scanning Live' : 'START SCANNING'}
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className={`flex-1 ${view === 'scanner' ? 'pb-16 md:pb-4' : 'pb-20 md:pb-10'}`}>
        <div
          className={
            view === 'scanner'
              ? 'w-full'
              : 'max-w-[1520px] mx-auto px-4 sm:px-6 py-5 sm:py-8'
          }
        >
          {view === 'home' && (
            <HomeView
              recentItems={history}
              onStartScanning={handleStartScanning}
              onSelectHistoryItem={(item) => {
                setSelectedHistoryId(item.id);
                setView('history');
              }}
              onViewAllHistory={() => {
                setSelectedHistoryId(null);
                setView('history');
              }}
            />
          )}

          {view === 'scanner' && (
            <div className="space-y-4">
              <div className="relative w-full">
                {/* Full-Viewport Width & Height Live Camera Preview */}
                <ContinuousScanner
                  settings={settings}
                  usageStats={usageStats}
                  autoStartCamera
                  onStatusChange={(status, detail) => {
                    setPipelineStatus(status);
                    setStatusDetail(detail);
                  }}
                  onParsedQuestionChange={setParsedQuestion}
                  onResultReady={handleResultReady}
                  onAnalysisError={setAnalysisError}
                  onUsageUpdate={setUsageStats}
                  onDiagnosticsChange={(patch) =>
                    setDiagnostics((prev) => ({ ...prev, ...patch }))
                  }
                  onExit={() => setView('home')}
                />

                {/* Compact Result Panel: Docked Cleanly Over Right Edge on Desktop, Stacked Below on Mobile */}
                <div className="px-3 pt-3 lg:p-0 lg:absolute lg:top-14 lg:right-4 lg:z-20 lg:w-[390px] lg:max-h-[calc(100%-5.5rem)] lg:overflow-y-auto lg:rounded-2xl lg:shadow-xl">
                  <CompactResultPanel
                    status={pipelineStatus}
                    statusDetail={statusDetail}
                    parsedQuestion={parsedQuestion}
                    result={activeResult}
                    resultSource={resultSource}
                    historySaveStatus={historySaveStatus}
                    error={analysisError}
                    onSubmitQuestion={(payload) => void submitQuestionForAnalysis(payload)}
                    onRetryAnalyze={() => void handleRetryAnalyze()}
                  />
                </div>
              </div>

              {import.meta.env.DEV && (
                <div className="px-3 sm:px-6">
                  <DevDiagnosticsPanel
                    pipelineStatus={pipelineStatus}
                    diagnostics={diagnostics}
                    onRefreshHealth={refreshHealthDiagnostics}
                  />
                </div>
              )}
            </div>
          )}

          {view === 'history' && (
            <Suspense
              fallback={
                <div className="flex items-center gap-2 text-sm text-[#52525B] py-8">
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  Loading history...
                </div>
              }
            >
              <HistoryView
                items={history}
                initialExpandedId={selectedHistoryId}
                onDeleteItem={(id) => void handleDeleteHistoryItem(id)}
                onClearAll={() => void handleClearHistory()}
                onStartScanning={handleStartScanning}
              />
            </Suspense>
          )}

          {view === 'settings' && (
            <Suspense
              fallback={
                <div className="flex items-center gap-2 text-sm text-[#52525B] py-8">
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  Loading settings...
                </div>
              }
            >
              <SettingsView
                settings={settings}
                usageStats={usageStats}
                historyCount={history.length}
                onUpdateSettings={(next) => void handleUpdateSettings(next)}
                onResetUsageCounter={() => {
                  setUsageStats(DEFAULT_USAGE_STATS);
                  pushToast('info', 'Session usage counter reset.');
                }}
                onClearHistory={() => void handleClearHistory()}
                onClearCache={() => void handleClearCache()}
              />
            </Suspense>
          )}
        </div>
      </main>

      {/* Mobile Bottom Navigation (<= 15% cap) */}
      <nav
        aria-label="Mobile navigation"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 border-t border-[#E5E7EB] bg-white/95 backdrop-blur-md pb-safe"
      >
        <div className="grid grid-cols-4 h-16 items-center">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = view === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  if (item.id === 'scanner') handleStartScanning();
                  else setView(item.id);
                }}
                className={`min-h-[48px] flex flex-col items-center justify-center gap-1 text-[11px] font-medium ${
                  active ? 'text-[#6D5DFB]' : 'text-[#52525B]'
                }`}
              >
                <Icon className="w-5 h-5" aria-hidden="true" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
