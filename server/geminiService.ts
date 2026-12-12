import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const MODEL_NAME = 'gemini-3.5-flash-lite';

export interface AnalyzeRequestPayload {
  question?: string;
  options?: string[];
  recognizedText?: string;
  imageBase64?: string;
  mimeType?: 'image/jpeg' | 'image/png' | 'image/webp';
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

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = 'GeminiServiceError';
    this.status = status;
    this.code = code;
  }
}

function sanitizeUpstreamMessage(raw: string): string {
  return raw
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]')
    .replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]');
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
      const retryable = status === 429 || (status >= 500 && status < 600);
      if (!retryable || attempt === maxAttempts) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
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
    return new GeminiServiceError(
      'Gemini API quota or rate limit reached. Wait briefly or review your quota.',
      429,
      'RESOURCE_EXHAUSTED'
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
    'AI_UPSTREAM_ERROR'
  );
}

export async function analyzePracticeQuestion(
  payload: AnalyzeRequestPayload
): Promise<AnalyzeResponsePayload> {
  const ai = getAiClient();
  const hasImage = Boolean(payload.imageBase64 && payload.mimeType);

  let contents: string | { parts: Array<{ inlineData: { mimeType: string; data: string } } | { text: string }> };
  if (hasImage && payload.imageBase64 && payload.mimeType) {
    const hintText = payload.question?.trim()
      ? `\nOptional user context: ${payload.question.trim()}`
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
            'Inspect this camera frame for an objective/multiple-choice or practice question centered or most prominent in view. ' +
            'Read the question and its options directly from the image, identify the correct answer, and explain briefly.' +
            hintText,
        },
      ],
    };
  } else {
    const cleanQuestion = payload.question?.trim() ?? '';
    const options = payload.options ?? [];
    const optionsBlock =
      options.length > 0 ? `\nOptions:\n${options.join('\n')}` : '\nOptions: None provided.';
    const rawBlock =
      payload.recognizedText && payload.recognizedText.trim() !== cleanQuestion
        ? `\nTranscript:\n${payload.recognizedText.trim().slice(0, 1500)}`
        : '';
    contents = `Practice Question:\n${cleanQuestion}${optionsBlock}${rawBlock}`;
  }

  try {
    const response = await withTimeout(
      withRetries(() =>
        ai.models.generateContent({
          model: MODEL_NAME,
          contents,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
            systemInstruction: [
              'You are a precise academic practice assistant analyzing live study questions.',
              'Rules:',
              '1. If an image contains NO readable practice or objective question (e.g., blank page, blurry motion, keyboard, desk, unrelated scenery), set "hasQuestion" to false, "question" to "", "options" to [], "correctOption" to "N/A", "answer" to "No question in view", "explanation" to "No readable objective question was found in this frame.", and "confidence" to 0.',
              '2. When a question IS present, set "hasQuestion" to true. Focus on the main/centered objective question if multiple appear on the page.',
              '3. Transcribe the clean question in "question" and preserve visible choices in "options" (formatted like "A. ...", "B. ...").',
              '4. Identify the correct option letter (e.g., "A", "B", "C", "D") in "correctOption" when options are provided; otherwise use "N/A".',
              '5. Put the concise answer text in "answer" and a clear 1-3 sentence explanation in "explanation".',
              '6. Never invent missing options, numbers, or unseen diagram values. If part of the question or a referenced diagram is missing/cut off/blurry, set "isIncomplete" to true, explain what is missing in "ambiguity", and keep "confidence" <= 0.55.',
              '7. If the question is complete and clear, set "isIncomplete" to false and "ambiguity" to "".',
            ].join('\n'),
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                hasQuestion: {
                  type: Type.BOOLEAN,
                  description: 'True if a readable practice or objective question is present; false otherwise.',
                },
                question: {
                  type: Type.STRING,
                  description: 'Clean recognized practice question text, or empty string if none.',
                },
                options: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description: 'Visible answer choices formatted clearly, or empty array.',
                },
                correctOption: {
                  type: Type.STRING,
                  description: 'Single option letter like A, B, C, or D (or N/A if open-ended or none).',
                },
                answer: {
                  type: Type.STRING,
                  description: 'Concise text of the correct answer.',
                },
                explanation: {
                  type: Type.STRING,
                  description: 'Short factual explanation for why the answer is correct.',
                },
                confidence: {
                  type: Type.NUMBER,
                  description: 'Confidence score between 0.0 and 1.0.',
                },
                ambiguity: {
                  type: Type.STRING,
                  description: 'Any ambiguity, cut-off text, or missing diagram note; empty string if clear.',
                },
                isIncomplete: {
                  type: Type.BOOLEAN,
                  description: 'True if the question or options appear cut off or incomplete.',
                },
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
