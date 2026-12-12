import { Trash2 } from 'lucide-react';
import type { ScannerSettings, UsageStats } from '../types/study';

interface SettingsViewProps {
  settings: ScannerSettings;
  usageStats: UsageStats;
  historyCount: number;
  onUpdateSettings: (next: ScannerSettings) => void;
  onResetUsageCounter: () => void;
  onClearHistory: () => void;
  onClearCache: () => void;
}

export function SettingsView({
  settings,
  usageStats,
  historyCount,
  onUpdateSettings,
  onResetUsageCounter,
  onClearHistory,
  onClearCache,
}: SettingsViewProps) {
  const updateField = <K extends keyof ScannerSettings>(key: K, value: ScannerSettings[K]) => {
    onUpdateSettings({ ...settings, [key]: value });
  };

  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <h1 className="text-xl sm:text-2xl font-semibold text-[#171717]">Scanner Settings</h1>
        <p className="text-sm text-[#52525B] mt-0.5">
          Configure automatic scene-change detection, AI request limits, and IndexedDB storage.
        </p>
      </div>

      {/* Session Usage & Cost Control */}
      <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-[#171717]">Session AI Usage</h2>
            <p className="text-xs text-[#52525B] mt-0.5 tabular-nums">
              {usageStats.sessionRequests} / {settings.maxRequestsPerSession} AI analyses used ·{' '}
              {usageStats.totalCachedHits} duplicate requests avoided
            </p>
          </div>
          <button
            type="button"
            onClick={onResetUsageCounter}
            className="min-h-[38px] px-3 py-1.5 rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] hover:bg-[#EFEFF2] text-xs font-medium text-[#171717] transition-colors"
          >
            Reset Session Counter
          </button>
        </div>

        <hr className="border-[#E5E7EB]" />

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <label htmlFor="session-limit-select" className="text-sm font-medium text-[#171717]">
              Max AI Requests Per Session
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Caps Gemini API usage automatically to prevent unexpected quota exhaustion.
            </p>
          </div>
          <select
            id="session-limit-select"
            value={settings.maxRequestsPerSession}
            onChange={(e) => updateField('maxRequestsPerSession', Number(e.target.value))}
            className="min-h-[42px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={20}>20 requests</option>
            <option value={40}>40 requests</option>
            <option value={80}>80 requests</option>
            <option value={120}>120 requests</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <label htmlFor="cooldown-select" className="text-sm font-medium text-[#171717]">
              AI Request Cooldown
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Minimum delay between consecutive auto-captured questions.
            </p>
          </div>
          <select
            id="cooldown-select"
            value={settings.cooldownMs}
            onChange={(e) => updateField('cooldownMs', Number(e.target.value))}
            className="min-h-[42px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={1200}>1.2 seconds (Recommended)</option>
            <option value={2000}>2 seconds</option>
            <option value={4000}>4 seconds</option>
            <option value={6000}>6 seconds</option>
          </select>
        </div>
      </section>

      {/* Hands-Free Scene Detection */}
      <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <label htmlFor="sampling-interval-select" className="text-sm font-medium text-[#171717]">
              Scene Watch Cadence
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              How frequently the live video checks locally for movement to a new question.
            </p>
          </div>
          <select
            id="sampling-interval-select"
            value={settings.samplingIntervalMs}
            onChange={(e) => updateField('samplingIntervalMs', Number(e.target.value))}
            className="min-h-[42px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={250}>250 ms (Fastest)</option>
            <option value={300}>300 ms (Balanced)</option>
            <option value={600}>600 ms (Battery saver)</option>
          </select>
        </div>

        <hr className="border-[#E5E7EB]" />

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <label htmlFor="change-sensitivity-select" className="text-sm font-medium text-[#171717]">
              Question Change Sensitivity
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Controls how much visual change triggers an automatic pick for the next question.
            </p>
          </div>
          <select
            id="change-sensitivity-select"
            value={settings.changeSensitivity ?? 0.06}
            onChange={(e) => updateField('changeSensitivity', Number(e.target.value))}
            className="min-h-[42px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={0.045}>Sensitive (Small screen text change)</option>
            <option value={0.06}>Balanced (Recommended)</option>
            <option value={0.1}>Strict (Major page turn)</option>
          </select>
        </div>

        <hr className="border-[#E5E7EB]" />

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <label htmlFor="frame-size-select" className="text-sm font-medium text-[#171717]">
              Captured Frame Resolution
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Auto-captured JPEG frames are resized locally before sending to AI Vision.
            </p>
          </div>
          <select
            id="frame-size-select"
            value={settings.imageMaxDimension}
            onChange={(e) => updateField('imageMaxDimension', Number(e.target.value))}
            className="min-h-[42px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={800}>800 px (Fastest)</option>
            <option value={1024}>1024 px (Balanced)</option>
            <option value={1280}>1280 px (Small print)</option>
          </select>
        </div>
      </section>

      {/* IndexedDB & Privacy */}
      <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-4">
        <div className="flex items-center justify-between gap-4">
          <div>
            <label htmlFor="retain-image-toggle" className="text-sm font-medium text-[#171717]">
              Save Frame Snapshots with History
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Off by default. Raw video is never stored; enable only if you want frame thumbnails saved locally.
            </p>
          </div>
          <input
            id="retain-image-toggle"
            type="checkbox"
            checked={settings.retainImagesOnRequest}
            onChange={(e) => updateField('retainImagesOnRequest', e.target.checked)}
            className="w-5 h-5 accent-[#6D5DFB] rounded"
          />
        </div>

        <hr className="border-[#E5E7EB]" />

        <div className="flex flex-wrap gap-2.5">
          <button
            type="button"
            onClick={onClearCache}
            className="min-h-[42px] px-3.5 py-2 rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] hover:bg-[#EFEFF2] text-xs font-medium text-[#171717] transition-colors"
          >
            Clear Deduplication Cache
          </button>
          <button
            type="button"
            onClick={onClearHistory}
            disabled={historyCount === 0}
            className="min-h-[42px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border border-rose-200 bg-white hover:bg-rose-50 disabled:opacity-45 text-xs font-medium text-rose-600 transition-colors"
          >
            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            Clear IndexedDB History ({historyCount})
          </button>
        </div>
      </section>
    </div>
  );
}
