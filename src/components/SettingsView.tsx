import { Trash2 } from 'lucide-react';
import type { AnalysisMode, ScannerSettings, UsageStats } from '../types/study';
import { DEFAULT_SCAN_REGION } from '../services/vision/scanGeometry';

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
          Configure OCR confidence thresholds, Gemini token efficiency, scan box defaults, and local storage.
        </p>
      </div>

      {/* Gemini Token Efficiency & Usage Caps */}
      <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-[#171717]">Session AI Usage</h2>
            <p className="text-xs text-[#52525B] mt-0.5 tabular-nums">
              {usageStats.sessionRequests} / {settings.maxRequestsPerSession} AI requests used ·{' '}
              {usageStats.totalCachedHits} cached matches served at 0 tokens
            </p>
          </div>
          <button
            type="button"
            onClick={onResetUsageCounter}
            className="min-h-[40px] px-3.5 py-2 rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] hover:bg-[#EFEFF2] text-xs font-medium text-[#171717] transition-colors whitespace-nowrap"
          >
            Reset Session Counter
          </button>
        </div>

        <hr className="border-[#E5E7EB]" />

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-sm">
            <label htmlFor="analysis-mode-select" className="text-sm font-medium text-[#171717]">
              AI Request Mode
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Smart Hybrid sends compact local OCR text first and only sends cropped images when OCR confidence is low.
            </p>
          </div>
          <select
            id="analysis-mode-select"
            value={settings.analysisMode ?? 'smart-hybrid'}
            onChange={(e) => updateField('analysisMode', e.target.value as AnalysisMode)}
            className="min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value="smart-hybrid">Smart Hybrid (Recommended)</option>
            <option value="text-only">Text Only (Lowest tokens)</option>
            <option value="vision-fallback">Cropped Vision Always</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-sm">
            <label htmlFor="max-tokens-select" className="text-sm font-medium text-[#171717]">
              Output Token Budget
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Caps Gemini response length per question to keep answers fast and token-efficient.
            </p>
          </div>
          <select
            id="max-tokens-select"
            value={settings.maxOutputTokens ?? 420}
            onChange={(e) => updateField('maxOutputTokens', Number(e.target.value))}
            className="min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={280}>280 tokens (Ultra concise)</option>
            <option value={420}>420 tokens (Balanced)</option>
            <option value={600}>600 tokens (Detailed)</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-sm">
            <label htmlFor="session-limit-select" className="text-sm font-medium text-[#171717]">
              Max AI Requests Per Session
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Caps Gemini API usage per session to respect your quota.
            </p>
          </div>
          <select
            id="session-limit-select"
            value={settings.maxRequestsPerSession}
            onChange={(e) => updateField('maxRequestsPerSession', Number(e.target.value))}
            className="min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={50}>50 requests</option>
            <option value={200}>200 requests</option>
            <option value={99999}>Unlimited (Default)</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-sm">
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
            className="min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={350}>350 ms (Lightning Fast)</option>
            <option value={800}>800 ms (Fast)</option>
            <option value={1500}>1.5 seconds (Balanced)</option>
            <option value={3000}>3 seconds</option>
          </select>
        </div>
      </section>

      {/* Local OCR & Scene Detection */}
      <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-sm">
            <label htmlFor="min-ocr-select" className="text-sm font-medium text-[#171717]">
              Minimum Local OCR Confidence
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Below this score, results are flagged uncertain and Smart Hybrid sends the cropped frame to Vision.
            </p>
          </div>
          <select
            id="min-ocr-select"
            value={settings.minOcrConfidence}
            onChange={(e) => updateField('minOcrConfidence', Number(e.target.value))}
            className="min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={0.5}>50% (Permissive)</option>
            <option value={0.62}>62% (Balanced)</option>
            <option value={0.75}>75% (Strict)</option>
          </select>
        </div>

        <hr className="border-[#E5E7EB]" />

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-sm">
            <label htmlFor="sampling-interval-select" className="text-sm font-medium text-[#171717]">
              Scene Watch Cadence
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              How frequently the active scan box checks locally for movement to a new question.
            </p>
          </div>
          <select
            id="sampling-interval-select"
            value={settings.samplingIntervalMs}
            onChange={(e) => updateField('samplingIntervalMs', Number(e.target.value))}
            className="min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={140}>140 ms (Lightning Fast)</option>
            <option value={220}>220 ms (Fast)</option>
            <option value={320}>320 ms (Balanced)</option>
          </select>
        </div>

        <hr className="border-[#E5E7EB]" />

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-sm">
            <label htmlFor="change-sensitivity-select" className="text-sm font-medium text-[#171717]">
              Question Change Sensitivity
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Controls how much visual change inside the scan box triggers a new scan.
            </p>
          </div>
          <select
            id="change-sensitivity-select"
            value={settings.changeSensitivity ?? 0.06}
            onChange={(e) => updateField('changeSensitivity', Number(e.target.value))}
            className="min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={0.045}>Sensitive (Small screen text change)</option>
            <option value={0.06}>Balanced (Recommended)</option>
            <option value={0.1}>Strict (Major page turn)</option>
          </select>
        </div>

        <hr className="border-[#E5E7EB]" />

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-sm">
            <label htmlFor="frame-size-select" className="text-sm font-medium text-[#171717]">
              Cropped Frame Resolution
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Higher resolution preserves tiny subscripts and small text; lower resolution uses fewer tokens.
            </p>
          </div>
          <select
            id="frame-size-select"
            value={settings.imageMaxDimension}
            onChange={(e) => updateField('imageMaxDimension', Number(e.target.value))}
            className="min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={800}>800 px (Fastest)</option>
            <option value={1024}>1024 px (Balanced)</option>
            <option value={1280}>1280 px (Small print &amp; math)</option>
          </select>
        </div>
      </section>

      {/* IndexedDB & Privacy */}
      <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-4">
        <div className="flex items-center justify-between gap-4">
          <div>
            <label htmlFor="retain-image-toggle" className="text-sm font-medium text-[#171717]">
              Save Cropped Snapshots with History
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Off by default. Live video is never recorded; enable only to keep cropped question thumbnails locally.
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
            onClick={() => updateField('scanRegion', DEFAULT_SCAN_REGION)}
            className="min-h-[42px] px-3.5 py-2 rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] hover:bg-[#EFEFF2] text-xs font-medium text-[#171717] transition-colors whitespace-nowrap"
          >
            Reset Scan Box
          </button>
          <button
            type="button"
            onClick={onClearCache}
            className="min-h-[42px] px-3.5 py-2 rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] hover:bg-[#EFEFF2] text-xs font-medium text-[#171717] transition-colors whitespace-nowrap"
          >
            Clear Deduplication Cache
          </button>
          <button
            type="button"
            onClick={onClearHistory}
            disabled={historyCount === 0}
            className="min-h-[42px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border border-rose-200 bg-white hover:bg-rose-50 disabled:opacity-45 text-xs font-medium text-rose-600 transition-colors whitespace-nowrap"
          >
            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            Clear IndexedDB History ({historyCount})
          </button>
        </div>
      </section>

      {/* Honest Browser & Hardware Constraints */}
      <section className="rounded-2xl border border-[#E5E7EB] bg-[#F7F8FA] p-5 space-y-2">
        <h2 className="text-sm font-semibold text-[#171717]">
          Browser &amp; Long-Session Constraints
        </h2>
        <p className="text-xs text-[#52525B] leading-relaxed">
          Web browsers and mobile operating systems automatically suspend background tabs, pause camera streams when the screen locks, revoke hardware access if permissions change, and throttle frame rates during thermal or low-battery states. Keep this tab active in the foreground while scanning; if interrupted or offline, use Resume Camera once back in view.
        </p>
      </section>
    </div>
  );
}
