import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const MODEL_NAME = 'gemini-3.5-flash-lite';

export interface AnalyzeRequestPayload {
  question?: string;
  options?: string[];
  recognizedText?: string;
  imageBase64?: string;
  mimeType?: 'image/jpeg' | 'image/png' | 'image/webp';
  maxOutputTokens?: number;
}

export interface AnalyzeResponsePayload {
  hasQuestion: boolean;
  question: string;
  options: string[];
  correctOption: string;
  answer: string;
  explanation: string;
  confidence: number;
  ambiguity: string;
  isIncomplete: boolean;
}

export class GeminiServiceError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSec?: number;

  constructor(message: string, status: number, code: string, retryAfterSec?: number) {
    super(message);
    this.name = 'GeminiServiceError';
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

function sanitizeUpstreamMessage(raw: string): string {
  return raw
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]')
    .replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]');
}

function extractRetryAfterSec(err: unknown): number | undefined {
  const headers = (err as { headers?: Record<string, unknown>; response?: { headers?: Record<string, unknown> } })?.headers ??
    (err as { response?: { headers?: Record<string, unknown> } })?.response?.headers;
  const raw = headers && typeof headers === 'object' ? (headers['retry-after'] ?? headers['Retry-After']) : undefined;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.ceil(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const asSec = Number(trimmed);
    if (Number.isFinite(asSec) && asSec > 0) {
      return Math.ceil(asSec);
    }
    const asDate = Date.parse(trimmed);
    if (Number.isFinite(asDate)) {
      const diffSec = Math.ceil((asDate - Date.now()) / 1000);
      if (diffSec > 0) return diffSec;
    }
  }
  return undefined;
}

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new GeminiServiceError(
      'GEMINI_API_KEY is not configured on the server. Add GEMINI_API_KEY to your environment variables.',
      503,
      'API_KEY_MISSING'
    );
  }

  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs = 20000): Promise<T> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    handle = setTimeout(() => {
      reject(new GeminiServiceError('Gemini API request timed out.', 504, 'TIMEOUT'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (handle) clearTimeout(handle);
  }
}

async function withRetries<T>(fn: () => Promise<T>, maxAttempts = 2): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err: unknown) {
      lastErr = err;
      const status =
        typeof (err as { status?: unknown })?.status === 'number'
          ? (err as { status: number }).status
          : 0;
      // Only retry transient server/rate-limit errors; never retry permanent 400/401/403/404 errors
      const retryable = status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
      if (!retryable || attempt === maxAttempts) {
        throw err;
      }
      const retryAfterSec = extractRetryAfterSec(err);
      if (retryAfterSec && retryAfterSec > 4) {
        // Respect long upstream Retry-After instead of spinning inside a short HTTP timeout
        throw err;
      }
      const expBackoffMs = 450 * Math.pow(2, attempt - 1);
      const jitterMs = Math.round(Math.random() * 200);
      const delayMs = retryAfterSec ? Math.min(3500, retryAfterSec * 1000) : expBackoffMs + jitterMs;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

function mapGeminiError(err: unknown): GeminiServiceError {
  if (err instanceof GeminiServiceError) {
    return err;
  }
  const rawMessage = err instanceof Error ? err.message : 'Unexpected AI service error';
  const safeMessage = sanitizeUpstreamMessage(rawMessage);
  const rawStatus = (err as { status?: number })?.status;
  const retryAfterSec = extractRetryAfterSec(err);

  if (rawStatus === 400 || /API_KEY_INVALID/i.test(safeMessage)) {
    return new GeminiServiceError(
      'The configured Gemini API key was rejected. Verify GEMINI_API_KEY in your server environment variables.',
      400,
      'API_KEY_INVALID'
    );
  }
  if (rawStatus === 403 || /PERMISSION_DENIED/i.test(safeMessage)) {
    return new GeminiServiceError(
      'Gemini API access was denied. Check API key permissions in your server environment.',
      403,
      'PERMISSION_DENIED'
    );
  }
  if (rawStatus === 429 || /RESOURCE_EXHAUSTED/i.test(safeMessage)) {
    const waitNote = retryAfterSec ? ` Retry after ~${retryAfterSec}s.` : ' Wait briefly or review your quota.';
    return new GeminiServiceError(
      `Gemini API quota or rate limit reached.${waitNote}`,
      429,
      'RESOURCE_EXHAUSTED',
      retryAfterSec
    );
  }
  if (rawStatus === 404 || /NOT_FOUND/i.test(safeMessage)) {
    return new GeminiServiceError(
      `Requested AI model (${MODEL_NAME}) is unavailable.`,
      502,
      'MODEL_NOT_FOUND'
    );
  }

  console.error('Gemini upstream error:', safeMessage);
  return new GeminiServiceError(
    'The AI analysis service encountered a temporary upstream error. Please try again.',
    502,
    'AI_UPSTREAM_ERROR',
    retryAfterSec
  );
}

export async function analyzePracticeQuestion(
  payload: AnalyzeRequestPayload
): Promise<AnalyzeResponsePayload> {
  const ai = getAiClient();
  const hasImage = Boolean(payload.imageBase64 && payload.mimeType);
  const maxOutputTokens = Math.max(
    220,
    Math.min(700, Math.round(payload.maxOutputTokens ?? 420))
  );

  let contents: string | { parts: Array<{ inlineData: { mimeType: string; data: string } } | { text: string }> };
  if (hasImage && payload.imageBase64 && payload.mimeType) {
    const hintText = payload.question?.trim()
      ? `\nOCR hint (verify against image): ${payload.question.trim().slice(0, 600)}`
      : '';
    contents = {
      parts: [
        {
          inlineData: {
            mimeType: payload.mimeType,
            data: payload.imageBase64,
          },
        },
        {
          text:
            'Extract the centered practice question and choices from this cropped region, solve it, and explain in 1-2 concise sentences.' +
            hintText,
        },
      ],
    };
  } else {
    const cleanQuestion = payload.question?.trim() ?? '';
    const options = payload.options ?? [];
    const optionsBlock =
      options.length > 0 ? `\nOptions:\n${options.join('\n')}` : '';
    const rawBlock =
      payload.recognizedText &&
      payload.recognizedText.trim() !== cleanQuestion &&
      options.length === 0
        ? `\nContext:\n${payload.recognizedText.trim().slice(0, 900)}`
        : '';
    contents = `Question:\n${cleanQuestion}${optionsBlock}${rawBlock}`;
  }

  try {
    const response = await withTimeout(
      withRetries(() =>
        ai.models.generateContent({
          model: MODEL_NAME,
          contents,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
            maxOutputTokens,
            systemInstruction: [
              'Academic practice-question solver. Output compact JSON only.',
              '1. If no readable question is present, set hasQuestion=false, question="", options=[], correctOption="N/A", answer="No question in view", explanation="No readable question detected.", confidence=0, ambiguity="", isIncomplete=false.',
              '2. Otherwise set hasQuestion=true, transcribe the exact question and visible choices ("A. ..."), set correctOption ("A"-"E" or "N/A"), concise answer, and 1-2 sentence explanation.',
              '3. Never invent missing text, options, numbers, or unseen diagrams. If cut off, blurry, or ambiguous, set isIncomplete=true, explain what is missing in ambiguity, and keep confidence<=0.55; otherwise isIncomplete=false, ambiguity="".',
            ].join('\n'),
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                hasQuestion: { type: Type.BOOLEAN },
                question: { type: Type.STRING },
                options: { type: Type.ARRAY, items: { type: Type.STRING } },
                correctOption: { type: Type.STRING },
                answer: { type: Type.STRING },
                explanation: { type: Type.STRING },
                confidence: { type: Type.NUMBER },
                ambiguity: { type: Type.STRING },
                isIncomplete: { type: Type.BOOLEAN },
              },
              required: [
                'hasQuestion',
                'question',
                'options',
                'correctOption',
                'answer',
                'explanation',
                'confidence',
                'ambiguity',
                'isIncomplete',
              ],
            },
          },
        })
      ),
      20000
    );

    const raw = (response.text ?? '').trim();
    if (!raw) {
      throw new GeminiServiceError('AI service returned an empty response.', 502, 'EMPTY_RESPONSE');
    }

    let parsed: Partial<AnalyzeResponsePayload>;
    try {
      parsed = JSON.parse(raw) as Partial<AnalyzeResponsePayload>;
    } catch {
      throw new GeminiServiceError(
        'AI service returned malformed JSON output.',
        502,
        'INVALID_JSON'
      );
    }

    const hasQuestion = parsed.hasQuestion !== false && Boolean(
      (typeof parsed.question === 'string' && parsed.question.trim().length > 0) ||
      (!hasImage && payload.question?.trim())
    );

    if (!hasQuestion) {
      return {
        hasQuestion: false,
        question: '',
        options: [],
        correctOption: 'N/A',
        answer: 'No question detected',
        explanation:
          typeof parsed.explanation === 'string' && parsed.explanation.trim()
            ? parsed.explanation.trim()
            : 'No readable objective question was detected in this frame.',
        confidence: 0,
        ambiguity: '',
        isIncomplete: false,
      };
    }

    const isIncomplete = Boolean(parsed.isIncomplete);
    const ambiguity =
      typeof parsed.ambiguity === 'string' ? parsed.ambiguity.trim().slice(0, 400) : '';

    let confidence =
      typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
        ? Math.max(0, Math.min(1, parsed.confidence))
        : 0.5;

    if (isIncomplete || ambiguity.length > 0) {
      confidence = Math.min(confidence, 0.55);
    }

    const correctOption =
      typeof parsed.correctOption === 'string' && parsed.correctOption.trim()
        ? parsed.correctOption.trim().slice(0, 12)
        : 'N/A';

    const answer =
      typeof parsed.answer === 'string' && parsed.answer.trim() ? parsed.answer.trim() : '';

    const explanation =
      typeof parsed.explanation === 'string' && parsed.explanation.trim()
        ? parsed.explanation.trim()
        : '';

    const fallbackOptions = payload.options ?? [];
    const cleanedOptions = Array.isArray(parsed.options)
      ? parsed.options
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => item.trim())
      : fallbackOptions;

    if (!answer || !explanation) {
      throw new GeminiServiceError(
        'AI response did not include required answer fields.',
        502,
        'INVALID_RESPONSE_SCHEMA'
      );
    }

    return {
      hasQuestion: true,
      question:
        typeof parsed.question === 'string' && parsed.question.trim()
          ? parsed.question.trim()
          : (payload.question ?? '').trim(),
      options: cleanedOptions.length > 0 ? cleanedOptions : fallbackOptions,
      correctOption,
      answer,
      explanation,
      confidence: Number(confidence.toFixed(2)),
      ambiguity,
      isIncomplete,
    };
  } catch (err: unknown) {
    throw mapGeminiError(err);
  }
}
