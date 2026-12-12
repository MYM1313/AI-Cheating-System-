import { useMemo, useState } from 'react';
import { BookOpen, ChevronDown, ChevronUp, Clock, Search, Trash2 } from 'lucide-react';
import type { PracticeResultRecord } from '../types/study';

interface HistoryViewProps {
  items: PracticeResultRecord[];
  initialExpandedId?: string | null;
  onDeleteItem: (id: string) => void;
  onClearAll: () => void;
  onStartScanning: () => void;
}

export function HistoryView({
  items,
  initialExpandedId = null,
  onDeleteItem,
  onClearAll,
  onStartScanning,
}: HistoryViewProps) {
  const [query, setQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(initialExpandedId);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.question.toLowerCase().includes(q) ||
        item.answer.toLowerCase().includes(q) ||
        item.explanation.toLowerCase().includes(q) ||
        item.options.some((o) => o.toLowerCase().includes(q))
    );
  }, [items, query]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-semibold text-[#171717]">Practice History</h1>
          <p className="text-sm text-[#52525B] mt-0.5 tabular-nums">
            {items.length} completed {items.length === 1 ? 'analysis' : 'analyses'} saved in IndexedDB
          </p>
        </div>

        {items.length > 0 && (
          <button
            type="button"
            onClick={onClearAll}
            className="min-h-[40px] px-3.5 py-2 rounded-xl border border-[#E5E7EB] bg-white hover:bg-rose-50 text-xs font-medium text-rose-600 transition-colors whitespace-nowrap"
          >
            Clear All
          </button>
        )}
      </div>

      {items.length > 0 && (
        <div className="relative">
          <Search
            className="w-4 h-4 text-[#737373] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="search"
            aria-label="Search practice history"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search questions, options, or answers..."
            className="w-full min-h-[44px] rounded-xl border border-[#E5E7EB] bg-white pl-10 pr-4 py-2 text-sm text-[#171717] placeholder:text-[#737373] focus:outline-none focus:ring-2 focus:ring-[#6D5DFB]/40"
          />
        </div>
      )}

      {items.length === 0 ? (
        <div className="rounded-2xl border border-[#E5E7EB] bg-[#F7F8FA] p-8 text-center space-y-3">
          <div className="mx-auto w-11 h-11 rounded-xl bg-white border border-[#E5E7EB] flex items-center justify-center text-[#737373]">
            <BookOpen className="w-5 h-5" aria-hidden="true" />
          </div>
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-[#171717]">No practice history yet</h2>
            <p className="text-sm text-[#52525B] max-w-sm mx-auto">
              Completed question analyses are stored automatically in your browser&apos;s IndexedDB.
            </p>
          </div>
          <button
            type="button"
            onClick={onStartScanning}
            className="min-h-[44px] inline-flex items-center justify-center px-5 py-2.5 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] text-white text-sm font-medium transition-colors"
          >
            START SCANNING
          </button>
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="rounded-2xl border border-[#E5E7EB] bg-[#F7F8FA] p-6 text-center text-sm text-[#52525B]">
          No saved questions match &ldquo;{query}&rdquo;.
        </div>
      ) : (
        <div className="rounded-2xl border border-[#E5E7EB] bg-white divide-y divide-[#E5E7EB]">
          {filteredItems.map((item) => {
            const expanded = expandedId === item.id;
            const dateLabel = new Date(item.timestamp).toLocaleString(undefined, {
              month: 'short',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
            });
            const confidencePct = Math.round(item.confidence * 100);

            return (
              <div key={item.id} className="p-4 space-y-3">
                <div className="flex items-start gap-2">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => setExpandedId(expanded ? null : item.id)}
                    className="flex-1 min-w-0 text-left space-y-1.5"
                  >
                    <p className="text-sm font-medium text-[#171717] leading-snug">
                      {item.question}
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-[#52525B] tabular-nums">
                      <span className="font-medium text-[#16A34A]">
                        {item.correctOption !== 'N/A'
                          ? `Option ${item.correctOption}: ${item.answer}`
                          : item.answer}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{confidencePct}% confidence</span>
                      <span aria-hidden="true">·</span>
                      <span className="inline-flex items-center gap-1">
                        <Clock className="w-3 h-3" aria-hidden="true" />
                        {item.processingDurationMs} ms
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{dateLabel}</span>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setExpandedId(expanded ? null : item.id)}
                    aria-label={expanded ? 'Collapse details' : 'Expand details'}
                    className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-[#737373] hover:text-[#171717] hover:bg-[#F7F8FA] transition-colors"
                  >
                    {expanded ? (
                      <ChevronUp className="w-4 h-4" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="w-4 h-4" aria-hidden="true" />
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => onDeleteItem(item.id)}
                    aria-label={`Delete "${item.question.slice(0, 32)}"`}
                    className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-[#737373] hover:text-rose-600 hover:bg-rose-50 transition-colors"
                  >
                    <Trash2 className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>

                {expanded && (
                  <div className="rounded-xl bg-[#F7F8FA] border border-[#E5E7EB] p-4 space-y-3">
                    {(item.isIncomplete || item.ambiguity) && (
                      <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                        {item.ambiguity || 'Marked as incomplete OCR during scanning.'}
                      </div>
                    )}
                    {item.options.length > 0 && (
                      <ul className="space-y-1 text-xs text-[#52525B]">
                        {item.options.map((opt, idx) => (
                          <li key={idx}>{opt}</li>
                        ))}
                      </ul>
                    )}
                    <div className="space-y-1">
                      <p className="text-xs font-medium text-[#52525B]">Explanation</p>
                      <p className="text-sm text-[#171717] leading-relaxed">{item.explanation}</p>
                    </div>
                    {item.recognizedText && item.recognizedText.trim() !== item.question.trim() && (
                      <div className="space-y-1">
                        <p className="text-[11px] font-medium text-[#737373]">Raw OCR Text</p>
                        <pre className="text-[11px] text-[#52525B] whitespace-pre-wrap font-sans bg-white border border-[#E5E7EB] rounded-lg p-2.5">
                          {item.recognizedText}
                        </pre>
                      </div>
                    )}
                    {item.savedImageDataUrl && (
                      <img
                        src={item.savedImageDataUrl}
                        alt="Saved practice question frame"
                        referrerPolicy="no-referrer"
                        className="max-h-48 rounded-lg border border-[#E5E7EB] object-contain"
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
