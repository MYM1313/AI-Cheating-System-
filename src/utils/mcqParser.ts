import type { ParsedMcqQuestion } from '../types/study';

/**
 * Normalizes OCR text so minor whitespace, punctuation, or smart-quote
 * variance produces identical normalized output while preserving math symbols.
 */
export function normalizePracticeText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/\s+([?.!,;:])/g, '$1')
    .trim()
    .toLowerCase();
}

/**
 * Computes a stable 64-bit hex fingerprint from normalized question stem and options.
 */
export function computeContentFingerprint(question: string, options: string[] = []): string {
  const normQ = normalizePracticeText(question);
  const normOpts = options
    .map((opt) => normalizePracticeText(opt.replace(/^[(\[]?[a-e0-9][)\].:\s-]+/i, '')))
    .filter(Boolean);

  const canonical = JSON.stringify({ q: normQ, o: normOpts });

  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < canonical.length; i++) {
    const c = canonical.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x01000193);
  }

  return `fp_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Splits inline MCQ options (e.g., "What is 2+2? A. 3 B. 4 C. 5 D. 6")
 * onto separate lines before structured extraction.
 */
function expandInlineOptions(lines: string[]): string[] {
  const expanded: string[] = [];
  // Match option labels preceded by whitespace or start of string: " A. ", " B) ", " (C) "
  const inlineOptionSplit = /(?:^|\s+)(\(?[A-E][).:\]]\s+)/g;

  for (const line of lines) {
    const matches = Array.from(line.matchAll(inlineOptionSplit));
    if (matches.length >= 2 || (matches.length === 1 && (matches[0].index ?? 0) > 8)) {
      const firstIdx = matches[0].index ?? 0;
      const prefix = line.slice(0, firstIdx).trim();
      if (prefix) {
        expanded.push(prefix);
      }
      for (let i = 0; i < matches.length; i++) {
        const start = matches[i].index ?? 0;
        const end = i + 1 < matches.length ? (matches[i + 1].index ?? line.length) : line.length;
        const segment = line.slice(start, end).trim();
        if (segment) {
          expanded.push(segment);
        }
      }
    } else {
      expanded.push(line);
    }
  }

  return expanded;
}

/**
 * Filters standalone page numbers / running headers so they do not pollute question stems.
 */
function isNoiseHeaderOrPageNumber(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^(?:page|pg\.?|p\.?)\s*\d+(?:\s*(?:of|\/)\s*\d+)?$/i.test(trimmed)) return true;
  if (/^[-–—]?\s*\d{1,4}\s*[-–—]?$/.test(trimmed)) return true;
  if (/^(?:chapter|section|unit|module)\s+\d+(?:\s*[-:]\s*.*)?$/i.test(trimmed) && !/\?/.test(trimmed)) {
    return trimmed.length < 40;
  }
  return false;
}

/**
 * Parses raw OCR text into a structured MCQ question and validates whether
 * it represents a legitimate practice question without fabricating missing options.
 */
export function parseMcqFromOcr(
  rawText: string,
  ocrConfidence: number,
  minConfidence = 0.58
): ParsedMcqQuestion {
  const confidence = Number(
    Math.max(0, Math.min(1, Number.isFinite(ocrConfidence) ? ocrConfidence : 0)).toFixed(2)
  );

  const initialLines = rawText
    .normalize('NFKC')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0 && !isNoiseHeaderOrPageNumber(line));

  if (initialLines.length === 0) {
    return {
      rawText: '',
      normalizedText: '',
      question: '',
      options: [],
      confidence,
      isValidPracticeQuestion: false,
      isUncertain: false,
      isIncomplete: false,
      uncertaintyReasons: [],
      validationError: 'No readable text detected in the frame.',
      fingerprint: '',
    };
  }

  const lines = expandInlineOptions(initialLines);
  const optionRegex = /^(?:[A-Ea-e][).:\]]\s+|[(][A-Ea-e][)]\s+|[1-5][).]\s+)(.+)$/;
  const questionLines: string[] = [];
  const options: string[] = [];
  let inOptions = false;

  for (const line of lines) {
    const optMatch = line.match(optionRegex);
    if (optMatch && (inOptions || /^[A-Ea-e][).:\]]|[(][A-Ea-e][)]/.test(line))) {
      inOptions = true;
      options.push(line);
    } else if (inOptions && options.length > 0) {
      options[options.length - 1] = `${options[options.length - 1]} ${line}`.trim();
    } else {
      questionLines.push(line);
    }
  }

  const question = questionLines
    .join(' ')
    .replace(/^(?:question\s*\d*[:.]?\s*)/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  const uncertaintyReasons: string[] = [];
  const alphaCount = (question.match(/[a-zA-Z0-9]/g) ?? []).length;
  const nonSpaceCount = question.replace(/\s/g, '').length;
  const alphaRatio = nonSpaceCount > 0 ? alphaCount / nonSpaceCount : 0;

  const hasQuestionPrompt =
    /\?$/.test(question) ||
    /^(?:what|which|who|when|where|why|how|solve|calculate|find|determine|identify|select|choose|explain|evaluate|simplify|compute|if)\b/i.test(
      question
    ) ||
    /\b(?:is equal to|equals|stands for|represents|defined as|referred to as|closest to|True or False)\b/i.test(
      question
    );

  const hasMultipleOptions = options.length >= 2;
  const hasEnoughWords = question.split(/\s+/).filter(Boolean).length >= 3;

  // Reject arbitrary desk labels, short fragments, or random non-question text
  const isPracticeCandidate =
    question.length >= 10 &&
    alphaCount >= 7 &&
    alphaRatio >= 0.45 &&
    hasEnoughWords &&
    (hasMultipleOptions || hasQuestionPrompt);

  if (!isPracticeCandidate) {
    return {
      rawText: initialLines.join('\n'),
      normalizedText: normalizePracticeText(initialLines.join(' ')),
      question,
      options,
      confidence,
      isValidPracticeQuestion: false,
      isUncertain: false,
      isIncomplete: true,
      uncertaintyReasons: [],
      validationError:
        'Recognized text does not look like a complete practice question. Review or edit the text to submit.',
      fingerprint: '',
    };
  }

  let isIncomplete = false;

  if (confidence < minConfidence) {
    uncertaintyReasons.push(`Low OCR confidence (${Math.round(confidence * 100)}%). Review text or hold steady.`);
  }

  if (/\.\.\.$/.test(question) || /\[illegible\]|\?\?\?/i.test(question)) {
    isIncomplete = true;
    uncertaintyReasons.push('Question appears truncated or partially obscured.');
  }

  if (/which of the following|select the best|choose the correct/i.test(question) && options.length < 2) {
    isIncomplete = true;
    uncertaintyReasons.push('Multiple-choice prompt detected without readable options.');
  }

  if (options.length === 1) {
    isIncomplete = true;
    uncertaintyReasons.push('Only one answer option detected; full options may be out of frame.');
  }

  const normalizedText = normalizePracticeText([question, ...options].join(' '));
  const fingerprint = computeContentFingerprint(question, options);
  const isUncertain = uncertaintyReasons.length > 0;

  return {
    rawText: initialLines.join('\n'),
    normalizedText,
    question,
    options,
    confidence,
    isValidPracticeQuestion: true,
    isUncertain,
    isIncomplete,
    uncertaintyReasons,
    fingerprint,
  };
}

/**
 * Computes token-level Jaccard similarity between two normalized strings
 * to ignore minor 1-2 character OCR flicker on static camera frames.
 */
export function computeTokenSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const tokenize = (s: string) =>
    new Set(
      s
        .split(/\s+/)
        .map((t) => t.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, ''))
        .filter(Boolean)
    );
  const tokensA = tokenize(a);
  const tokensB = tokenize(b);
  if (tokensA.size === 0 || tokensB.size === 0) return 0;

  let intersection = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) intersection++;
  }
  const union = tokensA.size + tokensB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Determines whether newly extracted practice content has materially changed
 * compared to the last processed question.
 */
export function hasMateriallyChanged(
  prevNormalized: string,
  nextNormalized: string,
  similarityThreshold = 0.88
): boolean {
  if (!prevNormalized) return true;
  if (prevNormalized === nextNormalized) return false;
  return computeTokenSimilarity(prevNormalized, nextNormalized) < similarityThreshold;
}

/**
 * Evaluates AI request throttling and session quota limits.
 */
export function canTriggerAiAnalysis(params: {
  nowMs: number;
  lastRequestMs: number;
  cooldownMs: number;
  sessionUsed: number;
  maxSessionRequests: number;
}): { allowed: boolean; reason?: 'limit-reached' | 'throttled'; waitMs?: number } {
  if (params.sessionUsed >= params.maxSessionRequests) {
    return { allowed: false, reason: 'limit-reached' };
  }
  const elapsed = params.nowMs - params.lastRequestMs;
  if (params.lastRequestMs > 0 && elapsed < params.cooldownMs) {
    return {
      allowed: false,
      reason: 'throttled',
      waitMs: params.cooldownMs - elapsed,
    };
  }
  return { allowed: true };
}
