import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Edit3,
  Loader2,
  RefreshCw,
  Send,
  WifiOff,
} from 'lucide-react';
import type {
  ParsedMcqQuestion,
  PracticeResultRecord,
  ScannerPipelineStatus,
} from '../types/study';

interface CompactResultPanelProps {
  status: ScannerPipelineStatus;
  statusDetail: string;
  parsedQuestion: ParsedMcqQuestion | null;
  result: PracticeResultRecord | null;
  resultSource: 'live-ai' | 'cached' | null;
  historySaveStatus: 'saved' | 'error' | null;
  error: string | null;
  onSubmitQuestion: (payload: {
    question: string;
    options: string[];
    recognizedText: string;
  }) => void;
  onRetryAnalyze?: () => void;
}

const STATUS_BADGE_LABELS: Record<ScannerPipelineStatus, string> = {
  idle: 'Ready',
  'camera-starting': 'Camera starting',
  'camera-ready': 'Camera ready',
  'watching-scene': 'Auto-watching',
  stabilizing: 'Stabilizing',
  'capturing-frame': 'Capturing crop',
  'ocr-scanning': 'Reading OCR',
  'processing-question': 'Solving question',
  'preparing-explanation': 'Preparing answer',
  completed: 'Answered',
  'locked-waiting-next': 'Answered · Ready for next',
  'no-question-in-view': 'No question in box',
  duplicate: 'Same question',
  throttled: 'Cooldown active',
  'limit-reached': 'Session cap reached',
  offline: 'Offline',
  'network-error': 'Network error',
  'quota-exceeded': 'API quota exceeded',
  paused: 'Paused',
  error: 'Retry available',
};

function isLoadingStatus(status: ScannerPipelineStatus): boolean {
  return (
    status === 'camera-starting' ||
    status === 'stabilizing' ||
    status === 'capturing-frame' ||
    status === 'ocr-scanning' ||
    status === 'processing-question' ||
    status === 'preparing-explanation'
  );
}

function isWarningOrErrorStatus(status: ScannerPipelineStatus): boolean {
  return (
    status === 'no-question-in-view' ||
    status === 'limit-reached' ||
    status === 'offline' ||
    status === 'network-error' ||
    status === 'quota-exceeded' ||
    status === 'error'
  );
}

export function CompactResultPanel({
  status,
  statusDetail,
  parsedQuestion,
  result,
  resultSource,
  historySaveStatus,
  error,
  onSubmitQuestion,
  onRetryAnalyze,
}: CompactResultPanelProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [draftQuestion, setDraftQuestion] = useState('');
  const [draftOptionsText, setDraftOptionsText] = useState('');
  const [userEditedDraft, setUserEditedDraft] = useState(false);

  useEffect(() => {
    if (!parsedQuestion) return;
    if (userEditedDraft) return;
    setDraftQuestion(parsedQuestion.question || parsedQuestion.rawText || '');
    setDraftOptionsText(parsedQuestion.options.join('\n'));
  }, [parsedQuestion, userEditedDraft]);

  useEffect(() => {
    if ((status === 'completed' || status === 'locked-waiting-next') && result) {
      setUserEditedDraft(false);
      setIsEditing(false);
    }
  }, [status, result]);

  const confidencePct = result ? Math.round(result.confidence * 100) : 0;
  const ocrConfidencePct = parsedQuestion ? Math.round(parsedQuestion.confidence * 100) : null;
  const isBusy =
    status === 'ocr-scanning' ||
    status === 'processing-question' ||
    status === 'preparing-explanation' ||
    status === 'capturing-frame';

  const handleManualSubmit = () => {
    const cleanQuestion = draftQuestion.trim();
    if (cleanQuestion.length < 6) return;
    const options = draftOptionsText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    const formattedManualTranscript = [cleanQuestion, ...options].join('\n');

    onSubmitQuestion({
      question: cleanQuestion,
      options,
      recognizedText: userEditedDraft
        ? formattedManualTranscript
        : parsedQuestion?.rawText || cleanQuestion,
    });
  };

  return (
    <section
      aria-label="Recognized text and AI answer panel"
      aria-live="polite"
      className="rounded-2xl border border-[#E5E7EB] bg-white p-4 sm:p-5 space-y-4"
    >
      {/* Processing Status Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E5E7EB]">
        <div className="flex items-center gap-2 text-xs font-medium text-[#171717] min-w-0">
          {isLoadingStatus(status) ? (
            <Loader2 className="w-4 h-4 animate-spin text-[#6D5DFB] shrink-0" aria-hidden="true" />
          ) : status === 'offline' ? (
            <WifiOff className="w-4 h-4 text-amber-600 shrink-0" aria-hidden="true" />
          ) : status === 'completed' || status === 'locked-waiting-next' ? (
            <CheckCircle2 className="w-4 h-4 text-[#16A34A] shrink-0" aria-hidden="true" />
          ) : isWarningOrErrorStatus(status) ? (
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="w-4 h-4 text-[#6D5DFB] shrink-0" aria-hidden="true" />
          )}
          <span className="font-semibold text-[#171717] shrink-0">
            {STATUS_BADGE_LABELS[status]}
          </span>
          <span aria-hidden="true" className="text-[#D4D4D8]">·</span>
          <span className="text-[#52525B] truncate">{statusDetail}</span>
        </div>

        <div className="flex items-center gap-2">
          {historySaveStatus === 'saved' && (
            <span className="text-xs font-medium text-[#16A34A] whitespace-nowrap">Saved</span>
          )}
          {historySaveStatus === 'error' && (
            <span className="text-xs font-medium text-amber-600 whitespace-nowrap">
              Storage unavailable
            </span>
          )}
          <button
            type="button"
            onClick={() => {
              if (!isEditing && !draftQuestion && result) {
                setDraftQuestion(result.question);
                setDraftOptionsText(result.options.join('\n'));
              }
              setIsEditing((prev) => !prev);
            }}
            className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E5E7EB] bg-[#F7F8FA] hover:bg-[#EFEFF2] text-xs font-medium text-[#171717] transition-colors whitespace-nowrap shrink-0"
          >
            <Edit3 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{isEditing ? 'Hide Editor' : 'Review / Edit'}</span>
          </button>
        </div>
      </div>

      {/* Live Recognized Text Preview (updates immediately after local OCR) */}
      {parsedQuestion && parsedQuestion.rawText && !isEditing && (
        <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#52525B]">
            <span className="font-medium text-[#171717]">Recognized Text Preview</span>
            {ocrConfidencePct !== null && (
              <span className="tabular-nums">OCR confidence {ocrConfidencePct}%</span>
            )}
          </div>
          <p className="text-xs text-[#3F3F46] whitespace-pre-wrap leading-relaxed max-h-24 overflow-y-auto">
            {parsedQuestion.rawText}
          </p>
          {parsedQuestion.uncertaintyReasons.length > 0 && (
            <div className="flex items-start gap-1.5 text-xs text-amber-800 pt-1 border-t border-[#E5E7EB]">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{parsedQuestion.uncertaintyReasons.join(' ')}</span>
            </div>
          )}
        </div>
      )}

      {/* Error State with Retry */}
      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-3.5 space-y-2.5">
          <p className="text-xs sm:text-sm text-rose-700">{error}</p>
          {onRetryAnalyze &&
            (draftQuestion.trim().length >= 6 || parsedQuestion?.isValidPracticeQuestion) && (
              <button
                type="button"
                onClick={onRetryAnalyze}
                disabled={isBusy}
                className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#6D5DFB] hover:bg-[#5B4CE6] disabled:opacity-50 text-white text-xs font-medium transition-colors whitespace-nowrap"
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                Retry Analysis
              </button>
            )}
        </div>
      )}

      {/* No Question in Frame Guidance */}
      {status === 'no-question-in-view' && !error && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 space-y-1.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-amber-800">
            <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>No Complete Question Detected</span>
          </div>
          <p className="text-xs text-amber-700 leading-relaxed">
            Drag the scan box corners around the question and its options, or use Review / Edit to submit text directly.
          </p>
        </div>
      )}

      {/* Review & Correction Form */}
      {isEditing && (
        <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-3.5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold text-[#171717]">
              Review or Correct Recognized Question
            </p>
            {ocrConfidencePct !== null && (
              <span className="text-xs text-[#52525B] tabular-nums">
                OCR {ocrConfidencePct}%
              </span>
            )}
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="review-question-input"
              className="block text-xs font-medium text-[#52525B]"
            >
              Question Stem
            </label>
            <textarea
              id="review-question-input"
              rows={3}
              value={draftQuestion}
              onChange={(e) => {
                setUserEditedDraft(true);
                setDraftQuestion(e.target.value);
              }}
              placeholder="Enter or fix the recognized question..."
              className="w-full rounded-lg border border-[#E5E7EB] bg-white px-3 py-2 text-xs sm:text-sm text-[#171717] placeholder:text-[#737373] focus:outline-none focus:ring-2 focus:ring-[#6D5DFB]/40"
            />
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="review-options-input"
              className="block text-xs font-medium text-[#52525B]"
            >
              Answer Choices (one per line, optional)
            </label>
            <textarea
              id="review-options-input"
              rows={3}
              value={draftOptionsText}
              onChange={(e) => {
                setUserEditedDraft(true);
                setDraftOptionsText(e.target.value);
              }}
              placeholder={'A. First choice\nB. Second choice\nC. Third choice\nD. Fourth choice'}
              className="w-full rounded-lg border border-[#E5E7EB] bg-white px-3 py-2 text-xs text-[#171717] placeholder:text-[#737373] focus:outline-none focus:ring-2 focus:ring-[#6D5DFB]/40"
            />
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              onClick={handleManualSubmit}
              disabled={isBusy || draftQuestion.trim().length < 6}
              className="min-h-[42px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] disabled:opacity-45 text-white text-xs font-semibold transition-colors whitespace-nowrap"
            >
              <Send className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{isBusy ? 'Submitting...' : 'Submit Corrected Text'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Structured AI Result Display */}
      {result ? (
        <div className="space-y-4">
          {(result.isIncomplete || Boolean(result.ambiguity)) && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 space-y-1">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-800">
                <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>
                  {result.isIncomplete
                    ? 'Incomplete Question — Verify Missing Text'
                    : 'Question Ambiguity Warning'}
                </span>
              </div>
              {result.ambiguity && (
                <p className="text-xs text-amber-700 leading-relaxed">{result.ambiguity}</p>
              )}
            </div>
          )}

          {/* Question & Options */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#52525B]">
              <span>
                {resultSource === 'cached'
                  ? 'Cached match (0 tokens)'
                  : result.sourceMode === 'ocr-text'
                    ? 'Text-only AI (low token)'
                    : result.sourceMode === 'vision-crop'
                      ? 'Cropped Vision AI'
                      : 'AI Analysis'}
                {typeof result.ocrConfidence === 'number'
                  ? ` · OCR ${Math.round(result.ocrConfidence * 100)}%`
                  : ''}
              </span>
              <span className="inline-flex items-center gap-1 font-mono-tabular">
                <Clock className="w-3.5 h-3.5" aria-hidden="true" />
                {result.processingDurationMs} ms
              </span>
            </div>
            <p className="text-sm font-medium text-[#171717] leading-relaxed">
              {result.question}
            </p>
            {result.options.length > 0 && (
              <ul className="pt-1 space-y-1.5 text-xs">
                {result.options.map((opt, idx) => {
                  const isCorrectOpt =
                    result.correctOption !== 'N/A' &&
                    new RegExp(`^[(]?${result.correctOption}[).:\\s]`, 'i').test(opt.trim());
                  return (
                    <li
                      key={idx}
                      className={`rounded-lg px-2.5 py-1.5 border ${
                        isCorrectOpt
                          ? 'border-[#16A34A]/35 bg-[#16A34A]/10 text-[#171717] font-medium'
                          : 'border-[#E5E7EB] bg-[#F7F8FA] text-[#52525B]'
                      }`}
                    >
                      {opt}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <hr className="border-[#E5E7EB]" />

          {/* Answer Option + Answer Text */}
          <div className="flex items-start gap-3">
            {result.correctOption && result.correctOption !== 'N/A' && (
              <div className="w-9 h-9 rounded-xl bg-[#16A34A]/10 border border-[#16A34A]/25 text-[#16A34A] font-display font-bold text-sm flex items-center justify-center shrink-0">
                {result.correctOption}
              </div>
            )}
            <div className="min-w-0 space-y-0.5">
              <p className="text-xs font-medium text-[#16A34A]">
                {result.isIncomplete ? 'Tentative Answer' : 'Correct Answer'}
              </p>
              <p className="text-base font-semibold text-[#171717] leading-snug">
                {result.answer}
              </p>
            </div>
          </div>

          {/* Short Explanation */}
          <div className="rounded-xl bg-[#F7F8FA] border border-[#E5E7EB] p-3.5 space-y-1">
            <p className="text-xs font-medium text-[#52525B]">Explanation</p>
            <p className="text-sm text-[#171717] leading-relaxed">{result.explanation}</p>
          </div>

          {/* Confidence Indicator */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-[#52525B]">
              <span>
                {confidencePct >= 80
                  ? 'High confidence'
                  : confidencePct >= 55
                    ? 'Moderate confidence'
                    : 'Low confidence · review framing'}
              </span>
              <span className="font-mono-tabular font-medium text-[#171717]">
                {confidencePct}%
              </span>
            </div>
            <div
              role="progressbar"
              aria-valuenow={confidencePct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Answer confidence"
              className="h-1.5 w-full rounded-full bg-[#F7F8FA] overflow-hidden"
            >
              <div
                className={`h-full transition-all duration-300 ${
                  confidencePct >= 80
                    ? 'bg-[#16A34A]'
                    : confidencePct >= 55
                      ? 'bg-[#6D5DFB]'
                      : 'bg-amber-500'
                }`}
                style={{ width: `${confidencePct}%` }}
              />
            </div>
          </div>
        </div>
      ) : !isEditing ? (
        <div className="py-4 text-center space-y-1">
          <p className="text-sm font-medium text-[#171717]">
            Align a question inside the scan box
          </p>
          <p className="text-xs text-[#52525B] leading-relaxed">
            Local OCR reads clear questions first to save AI tokens, falling back to cropped Vision automatically when text is small, blurry, or math-heavy.
          </p>
        </div>
      ) : null}
    </section>
  );
}
