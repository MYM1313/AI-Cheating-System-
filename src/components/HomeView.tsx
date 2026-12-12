import { Camera, ChevronRight } from 'lucide-react';
import type { PracticeResultRecord } from '../types/study';

interface HomeViewProps {
  recentItems: PracticeResultRecord[];
  onStartScanning: () => void;
  onSelectHistoryItem: (item: PracticeResultRecord) => void;
  onViewAllHistory: () => void;
}

export function HomeView({
  recentItems,
  onStartScanning,
  onSelectHistoryItem,
  onViewAllHistory,
}: HomeViewProps) {
  return (
    <div className="space-y-8">
      {/* Minimalist Hero with One Prominent CTA */}
      <section className="rounded-2xl border border-[#E5E7EB] bg-[#F7F8FA] px-6 py-10 sm:px-10 sm:py-14 text-center space-y-6">
        <div className="max-w-lg mx-auto space-y-2.5">
          <h1 className="text-2xl sm:text-4xl font-semibold tracking-tight text-[#171717] [text-wrap:balance]">
            Continuous AI Practice Scanner
          </h1>
          <p className="text-sm sm:text-base text-[#52525B] leading-relaxed">
            Point your camera at objective practice questions. Each steady question is captured automatically and updated as soon as you move to the next one.
          </p>
        </div>

        <div className="flex flex-col items-center gap-3">
          <button
            type="button"
            onClick={onStartScanning}
            className="min-h-[54px] w-full sm:w-auto sm:min-w-[240px] inline-flex items-center justify-center gap-2.5 px-7 py-3.5 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] text-white text-sm sm:text-base font-semibold tracking-wide transition-colors whitespace-nowrap"
          >
            <Camera className="w-5 h-5" aria-hidden="true" />
            START SCANNING
          </button>
          <p className="text-xs text-[#737373] max-w-sm">
            No manual capture needed. The camera stays live and only picks a frame when a new question appears.
          </p>
        </div>
      </section>

      {/* Recent History Summary */}
      {recentItems.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-[#171717]">Recent Practice History</h2>
            <button
              type="button"
              onClick={onViewAllHistory}
              className="text-xs font-medium text-[#6D5DFB] hover:underline min-h-[36px] px-2"
            >
              View All
            </button>
          </div>

          <div className="rounded-2xl border border-[#E5E7EB] bg-white divide-y divide-[#E5E7EB]">
            {recentItems.slice(0, 3).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectHistoryItem(item)}
                className="w-full flex items-center justify-between gap-3 p-4 text-left hover:bg-[#F7F8FA] transition-colors first:rounded-t-2xl last:rounded-b-2xl"
              >
                <div className="min-w-0 space-y-1">
                  <p className="text-sm font-medium text-[#171717] truncate">{item.question}</p>
                  <div className="flex items-center gap-1.5 text-xs text-[#52525B] tabular-nums">
                    <span className="font-medium text-[#16A34A]">
                      {item.correctOption !== 'N/A' ? `Option ${item.correctOption}` : 'Answer'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="truncate max-w-[200px] sm:max-w-md">{item.answer}</span>
                    <span aria-hidden="true">·</span>
                    <span>{Math.round(item.confidence * 100)}%</span>
                  </div>
                </div>
                <ChevronRight className="w-4 h-4 text-[#737373] shrink-0" aria-hidden="true" />
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
