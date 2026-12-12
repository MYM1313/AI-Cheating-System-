import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  analyzePracticeQuestion,
  GeminiServiceError,
  type AnalyzeResponsePayload,
} from './geminiService.ts';
import {
  createSlidingWindowLimiter,
  extractClientIpFromHeaders,
} from './rateLimit.ts';

export const MAX_QUESTION_CHARS = 4000;
export const MAX_OPTIONS = 10;
export const MAX_OPTION_CHARS = 500;
export const MAX_IMAGE_BASE64_CHARS = 3_000_000; // ~2.2 MB decoded JPEG/PNG
export const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MB (within Vercel 4.5 MB limit)

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const checkPracticeRateLimit = createSlidingWindowLimiter({ windowMs: 60_000, maxRequests: 30 });

export interface HandlerOutcome {
  status: number;
  headers?: Record<string, string>;
  body: Record<string, unknown> | AnalyzeResponsePayload;
}

export function setStandardApiHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cache-Control', 'no-store');
}

export function sendJsonResponse(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>
): void {
  setStandardApiHeaders(res);
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value);
    }
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

export function getHealthPayload(): {
  ok: true;
  aiConfigured: boolean;
  model: string;
} {
  const key = process.env.GEMINI_API_KEY?.trim();
  const aiConfigured = Boolean(key && key !== 'MY_GEMINI_API_KEY');
  return {
    ok: true,
    aiConfigured,
    model: 'gemini-3.5-flash-lite',
  };
}

export async function readJsonBodyFromNodeRequest(
  req: IncomingMessage & { body?: unknown }
): Promise<
  | { ok: true; body: unknown }
  | { ok: false; status: number; error: string; code: string }
> {
  const contentLengthHeader = req.headers['content-length'];
  const contentLength =
    typeof contentLengthHeader === 'string' ? Number(contentLengthHeader) : NaN;
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return {
      ok: false,
      status: 413,
      error: 'Request payload exceeds the 4 MB limit.',
      code: 'PAYLOAD_TOO_LARGE',
    };
  }

  // Vercel's Node runtime may expose req.body via a lazy getter that throws on invalid JSON.
  try {
    if ('body' in req && req.body !== undefined) {
      if (typeof req.body === 'string') {
        return { ok: true, body: req.body.trim() ? JSON.parse(req.body) : {} };
      }
      if (Buffer.isBuffer(req.body)) {
        const text = req.body.toString('utf8').trim();
        return { ok: true, body: text ? JSON.parse(text) : {} };
      }
      return { ok: true, body: req.body };
    }
  } catch {
    return {
      ok: false,
      status: 400,
      error: 'Malformed JSON request body.',
      code: 'INVALID_JSON_BODY',
    };
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        settled = true;
        resolve({
          ok: false,
          status: 413,
          error: 'Request payload exceeds the 4 MB limit.',
          code: 'PAYLOAD_TOO_LARGE',
        });
        req.destroy();
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({ ok: true, body: {} });
        return;
      }
      try {
        resolve({ ok: true, body: JSON.parse(raw) });
      } catch {
        resolve({
          ok: false,
          status: 400,
          error: 'Malformed JSON request body.',
          code: 'INVALID_JSON_BODY',
        });
      }
    });

    req.on('error', () => {
      if (settled) return;
      settled = true;
      resolve({
        ok: false,
        status: 400,
        error: 'Unable to read request body.',
        code: 'BAD_REQUEST',
      });
    });
  });
}

export async function executeAnalyzePracticeRequest(
  rawBody: unknown,
  clientIp?: string
): Promise<HandlerOutcome> {
  if (clientIp) {
    const limit = checkPracticeRateLimit(clientIp);
    if (!limit.allowed) {
      const retryAfterSec = limit.retryAfterSec ?? 1;
      return {
        status: 429,
        headers: { 'Retry-After': String(retryAfterSec) },
        body: {
          error: `Too many requests. Please wait ${retryAfterSec} seconds before trying again.`,
          code: 'RATE_LIMITED',
        },
      };
    }
  }

  const start = performance.now();
  const body = rawBody as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      status: 400,
      body: { error: 'Invalid JSON request body.', code: 'BAD_REQUEST' },
    };
  }

  const rawImageBase64 =
    typeof body.imageBase64 === 'string' ? body.imageBase64.trim() : '';
  const rawMimeType =
    typeof body.mimeType === 'string' ? body.mimeType.trim().toLowerCase() : 'image/jpeg';
  const question = typeof body.question === 'string' ? body.question.trim() : '';

  if (rawImageBase64) {
    if (!ALLOWED_MIME_TYPES.has(rawMimeType)) {
      return {
        status: 400,
        body: {
          error: 'Unsupported image mimeType. Expected image/jpeg, image/png, or image/webp.',
          code: 'INVALID_MIME_TYPE',
        },
      };
    }
    if (rawImageBase64.length > MAX_IMAGE_BASE64_CHARS) {
      return {
        status: 400,
        body: {
          error: 'Captured frame image exceeds maximum allowed size.',
          code: 'IMAGE_TOO_LARGE',
        },
      };
    }
    if (!/^[A-Za-z0-9+/=]+$/.test(rawImageBase64)) {
      return {
        status: 400,
        body: {
          error: 'Invalid base64 image payload.',
          code: 'INVALID_IMAGE_DATA',
        },
      };
    }
  } else {
    if (!question || question.length < 6) {
      return {
        status: 400,
        body: {
          error:
            'Please provide a captured image or a practice question with at least 6 characters.',
          code: 'INVALID_QUESTION',
        },
      };
    }
    if (question.length > MAX_QUESTION_CHARS) {
      return {
        status: 400,
        body: {
          error: `Question exceeds maximum length of ${MAX_QUESTION_CHARS} characters.`,
          code: 'QUESTION_TOO_LONG',
        },
      };
    }
  }

  const rawOptions = body.options ?? body.choices;
  let options: string[] = [];
  if (rawOptions !== undefined) {
    if (!Array.isArray(rawOptions)) {
      return {
        status: 400,
        body: {
          error: 'Options must be an array of strings.',
          code: 'INVALID_OPTIONS',
        },
      };
    }
    options = rawOptions
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim().slice(0, MAX_OPTION_CHARS))
      .filter((item) => item.length > 0)
      .slice(0, MAX_OPTIONS);
  }

  const rawRecognized =
    typeof body.recognizedText === 'string'
      ? body.recognizedText.trim().slice(0, MAX_QUESTION_CHARS)
      : undefined;

  const rawMaxTokens =
    typeof body.maxOutputTokens === 'number' && Number.isFinite(body.maxOutputTokens)
      ? Math.max(220, Math.min(700, Math.round(body.maxOutputTokens)))
      : undefined;

  try {
    const result = await analyzePracticeQuestion({
      question: question || undefined,
      options,
      recognizedText: rawRecognized,
      imageBase64: rawImageBase64 || undefined,
      mimeType: rawImageBase64
        ? (rawMimeType as 'image/jpeg' | 'image/png' | 'image/webp')
        : undefined,
      maxOutputTokens: rawMaxTokens,
    });

    const durationMs = Math.round(performance.now() - start);
    return {
      status: 200,
      headers: { 'X-Processing-Duration-Ms': String(durationMs) },
      body: result,
    };
  } catch (err: unknown) {
    if (err instanceof GeminiServiceError) {
      return {
        status: err.status,
        headers: err.retryAfterSec ? { 'Retry-After': String(err.retryAfterSec) } : undefined,
        body: { error: err.message, code: err.code },
      };
    }
    console.error('Analyze route failure:', err);
    return {
      status: 500,
      body: { error: 'Internal server error during analysis.', code: 'INTERNAL_ERROR' },
    };
  }
}

export function getClientIpForNodeRequest(
  req: IncomingMessage & { socket?: { remoteAddress?: string } }
): string {
  return extractClientIpFromHeaders(req.headers, req.socket?.remoteAddress);
}
