import type { AnalyzeResponse } from '../../types/study';
import { computeContentFingerprint } from '../../utils/mcqParser';
import { devLog, devWarn } from '../../utils/devLogger';

export interface AnalyzePayload {
  question?: string;
  options?: string[];
  recognizedText?: string;
  imageBase64?: string;
  mimeType?: 'image/jpeg' | 'image/png' | 'image/webp';
  maxOutputTokens?: number;
}

export interface AnalyzeClientResult {
  data: AnalyzeResponse;
  durationMs: number;
  fingerprint: string;
}

export type PracticeApiErrorCode =
  | 'NETWORK_ERROR'
  | 'QUOTA_EXCEEDED'
  | 'TIMEOUT'
  | 'INVALID_RESPONSE'
  | 'API_ERROR';

export class PracticeApiError extends Error {
  readonly code: PracticeApiErrorCode;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    code: PracticeApiErrorCode,
    status?: number,
    retryAfterMs?: number
  ) {
    super(message);
    this.name = 'PracticeApiError';
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Parses an HTTP Retry-After header (seconds or HTTP-date) into milliseconds.
 */
export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(120_000, Math.round(seconds * 1000));
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const diff = parsedDate - nowMs;
    if (diff > 0) {
      return Math.min(120_000, diff);
    }
  }

  return undefined;
}

const inFlightRequests = new Map<string, Promise<AnalyzeClientResult>>();

export async function checkApiHealth(): Promise<{
  ok: boolean;
  aiConfigured: boolean;
  model: string;
}> {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (!res.ok) {
      return { ok: false, aiConfigured: false, model: 'unknown' };
    }
    const data = (await res.json()) as {
      ok?: boolean;
      aiConfigured?: boolean;
      model?: string;
    };
    return {
      ok: Boolean(data.ok),
      aiConfigured: Boolean(data.aiConfigured),
      model: typeof data.model === 'string' ? data.model : 'gemini-3.5-flash-lite',
    };
  } catch {
    return { ok: false, aiConfigured: false, model: 'offline' };
  }
}

export async function analyzePracticeQuestionRequest(
  payload: AnalyzePayload,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<AnalyzeClientResult> {
  const dedupKey = payload.imageBase64
    ? `img_${payload.imageBase64.slice(0, 48)}_${payload.imageBase64.length}`
    : computeContentFingerprint(payload.question ?? '', payload.options ?? []);

  const existing = inFlightRequests.get(dedupKey);
  if (existing && !options.signal) {
    return existing;
  }

  const run = async (): Promise<AnalyzeClientResult> => {
    const start = performance.now();
    const timeoutMs = options.timeoutMs ?? 24000;
    const controller = new AbortController();

    const onAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    devLog('api-analyze-start', {
      mode: payload.imageBase64 ? 'vision-image' : 'text',
      questionChars: payload.question?.length ?? 0,
      imageKb: payload.imageBase64
        ? Math.round((payload.imageBase64.length * 3) / 4 / 1024)
        : 0,
    });

    try {
      let response: Response;
      try {
        response = await fetch('/api/practice/analyze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            question: payload.question,
            options: payload.options,
            recognizedText: payload.recognizedText,
            imageBase64: payload.imageBase64,
            mimeType: payload.mimeType,
            maxOutputTokens: payload.maxOutputTokens,
          }),
          signal: controller.signal,
        });
      } catch (fetchErr: unknown) {
        if (fetchErr instanceof DOMException && fetchErr.name === 'AbortError') {
          throw fetchErr;
        }
        throw new PracticeApiError(
          'Network error: Unable to reach the AI analysis backend. Check your connection and retry.',
          'NETWORK_ERROR'
        );
      }

      const retryAfterMs = parseRetryAfterMs(response.headers.get('Retry-After'));
      const body = (await response.json().catch(() => ({}))) as Partial<AnalyzeResponse> & {
        error?: string;
        code?: string;
      };

      if (!response.ok) {
        if (
          response.status === 429 ||
          body.code === 'RESOURCE_EXHAUSTED' ||
          body.code === 'RATE_LIMITED'
        ) {
          throw new PracticeApiError(
            body.error || 'AI usage quota or rate limit exceeded. Wait briefly before retrying.',
            'QUOTA_EXCEEDED',
            response.status,
            retryAfterMs
          );
        }
        throw new PracticeApiError(
          body.error || `Analysis failed with HTTP ${response.status}.`,
          'API_ERROR',
          response.status,
          retryAfterMs
        );
      }

      const hasQuestion = body.hasQuestion !== false;

      if (
        hasQuestion &&
        (typeof body.answer !== 'string' ||
          typeof body.explanation !== 'string' ||
          typeof body.correctOption !== 'string')
      ) {
        throw new PracticeApiError(
          'Server returned an unexpected analysis format.',
          'INVALID_RESPONSE',
          response.status
        );
      }

      const headerDuration = Number(response.headers.get('X-Processing-Duration-Ms'));
      const elapsed = Math.round(performance.now() - start);
      const durationMs =
        Number.isFinite(headerDuration) && headerDuration > 0 ? headerDuration : elapsed;

      const cleanedOptions = Array.isArray(body.options)
        ? body.options.filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
        : (payload.options ?? []);

      const cleanQuestion = body.question?.trim() || (payload.question ?? '').trim();

      const data: AnalyzeResponse = {
        hasQuestion,
        question: cleanQuestion,
        options: cleanedOptions.length > 0 ? cleanedOptions : (payload.options ?? []),
        correctOption: (body.correctOption ?? 'N/A').trim(),
        answer: (body.answer ?? '').trim(),
        explanation: (body.explanation ?? '').trim(),
        confidence:
          typeof body.confidence === 'number' && Number.isFinite(body.confidence)
            ? Math.max(0, Math.min(1, body.confidence))
            : 0.5,
        ambiguity: typeof body.ambiguity === 'string' ? body.ambiguity.trim() : '',
        isIncomplete: Boolean(body.isIncomplete),
      };

      const fingerprint = data.hasQuestion
        ? computeContentFingerprint(data.question, data.options)
        : '';

      devLog('api-analyze-success', {
        durationMs,
        hasQuestion: data.hasQuestion,
        confidence: data.confidence,
        isIncomplete: data.isIncomplete,
      });

      return {
        data,
        durationMs,
        fingerprint,
      };
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        if (options.signal?.aborted) {
          throw err;
        }
        throw new PracticeApiError('Analysis request timed out. Please retry.', 'TIMEOUT');
      }
      if (err instanceof PracticeApiError) {
        devWarn('api-analyze-error', { code: err.code, status: err.status });
        throw err;
      }
      const msg = err instanceof Error ? err.message : 'Failed to reach the analysis service.';
      devWarn('api-analyze-error', { message: msg });
      throw new PracticeApiError(msg, 'API_ERROR');
    } finally {
      clearTimeout(timeoutId);
      options.signal?.removeEventListener('abort', onAbort);
    }
  };

  const promise = run().finally(() => {
    inFlightRequests.delete(dedupKey);
  });

  inFlightRequests.set(dedupKey, promise);
  return promise;
}
