import type { ParsedMcqQuestion } from '../types/study';

const SUPERSCRIPT_MAP: Record<string, string> = {
  '⁰': '^0',
  '¹': '^1',
  '²': '^2',
  '³': '^3',
  '⁴': '^4',
  '⁵': '^5',
  '⁶': '^6',
  '⁷': '^7',
  '⁸': '^8',
  '⁹': '^9',
  '⁺': '^+',
  '⁻': '^-',
  'ⁿ': '^n',
};

const SUBSCRIPT_MAP: Record<string, string> = {
  '₀': '_0',
  '₁': '_1',
  '₂': '_2',
  '₃': '_3',
  '₄': '_4',
  '₅': '_5',
  '₆': '_6',
  '₇': '_7',
  '₈': '_8',
  '₉': '_9',
  '₊': '_+',
  '₋': '_-',
};

/**
 * Normalizes OCR text for canonical deduplication/caching while preserving
 * mathematical operators, superscripts/subscripts, and Greek symbols.
 */
export function normalizePracticeText(text: string): string {
  let out = text;
  for (const [glyph, ascii] of Object.entries(SUPERSCRIPT_MAP)) {
    out = out.split(glyph).join(ascii);
  }
  for (const [glyph, ascii] of Object.entries(SUBSCRIPT_MAP)) {
    out = out.split(glyph).join(ascii);
  }

  return out
    .normalize('NFKC')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2212/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/\s+([?.!,;:])/g, '$1')
    .trim()
    .toLowerCase();
}

/**
 * Preserves readable Unicode math glyphs in displayed text while normalizing
 * stray OCR spacing and smart quotes.
 */
function cleanDisplayLine(line: string): string {
  return line
    .normalize('NFC')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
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
  const inlineOptionSplit = /(?:^|\s+)(\(?[A-Ea-e][).:\]]\s+)/g;

  for (const line of lines) {
    const matches = Array.from(line.matchAll(inlineOptionSplit));
    // Require uppercase option markers when splitting mid-line, or >=2 markers,
    // so prose like "e.g." or "(a) variable" inside math isn't split accidentally.
    const validMarkers = matches.filter((m) => {
      const tok = m[1]?.trim() ?? '';
      return /^[(\[]?[A-E][).:\]]/.test(tok) || matches.length >= 2;
    });

    if (
      validMarkers.length >= 2 ||
      (validMarkers.length === 1 && (validMarkers[0].index ?? 0) > 8)
    ) {
      const firstIdx = validMarkers[0].index ?? 0;
      const prefix = line.slice(0, firstIdx).trim();
      if (prefix) {
        expanded.push(prefix);
      }
      for (let i = 0; i < validMarkers.length; i++) {
        const start = validMarkers[i].index ?? 0;
        const end =
          i + 1 < validMarkers.length
            ? (validMarkers[i + 1].index ?? line.length)
            : line.length;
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
  if (
    /^(?:chapter|section|unit|module)\s+\d+(?:\s*[-:]\s*.*)?$/i.test(trimmed) &&
    !/\?/.test(trimmed)
  ) {
    return trimmed.length < 40;
  }
  return false;
}

function hasUnbalancedDelimiters(text: string): boolean {
  let parens = 0;
  let brackets = 0;
  for (const ch of text) {
    if (ch === '(') parens++;
    else if (ch === ')') parens--;
    else if (ch === '[') brackets++;
    else if (ch === ']') brackets--;
    if (parens < 0 || brackets < 0) return true;
  }
  return parens !== 0 || brackets !== 0;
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
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(cleanDisplayLine)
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
      validationError: 'No readable text detected in the scan region.',
      fingerprint: '',
    };
  }

  const lines = expandInlineOptions(initialLines);
  const optionRegex = /^(?:[A-Ea-e][).:\]]\s+|[(][A-Ea-e][)]\s+|[1-5][).]\s+)(.+)$/;
  const letterOptionStart = /^(?:[A-Ea-e][).:\]]|[(][A-Ea-e][)])\s+/;
  const questionLines: string[] = [];
  const options: string[] = [];
  let inOptions = false;

  for (const line of lines) {
    const optMatch = line.match(optionRegex);
    if (optMatch && (inOptions || letterOptionStart.test(line))) {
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
  const symbolAwareCount = (
    question.match(/[a-zA-Z0-9+\-*/=^_<>±×÷≤≥≠≈√∑∫πθαβγΔ∞₀-₉⁰-⁹]/g) ?? []
  ).length;
  const alphaNumCount = (question.match(/[a-zA-Z0-9]/g) ?? []).length;
  const nonSpaceCount = question.replace(/\s/g, '').length;
  const validDensity = nonSpaceCount > 0 ? symbolAwareCount / nonSpaceCount : 0;

  const hasMathExpression =
    /[=+\-*/^_√∑∫±×÷≤≥≠≈]/.test(question) && /\d|[xyzabcn]/i.test(question);

  const hasQuestionPrompt =
    /\?$/.test(question) ||
    /^(?:q\.?\s*\d+|\(\d+\)|\d+[).])\s+/i.test(question) ||
    /^(?:what|which|who|when|where|why|how|solve|calculate|find|determine|identify|select|choose|explain|evaluate|simplify|compute|if|prove|state|true or false)\b/i.test(
      question
    ) ||
    /\b(?:is equal to|equals|stands for|represents|defined as|referred to as|closest to|True or False|derivative of|integral of|value of)\b/i.test(
      question
    ) ||
    hasMathExpression;

  const hasMultipleOptions = options.length >= 2;
  const hasEnoughTokens = question.split(/\s+/).filter(Boolean).length >= 2;

  // Reject arbitrary desk labels, short fragments, or random non-question text
  const isPracticeCandidate =
    question.length >= 8 &&
    alphaNumCount >= 4 &&
    validDensity >= 0.42 &&
    hasEnoughTokens &&
    (hasMultipleOptions || hasQuestionPrompt);

  if (!isPracticeCandidate) {
    return {
      rawText: initialLines.join('\n'),
      normalizedText: normalizePracticeText(initialLines.join(' ')),
      question,
      options,
      confidence,
      isValidPracticeQuestion: false,
      isUncertain: confidence < minConfidence,
      isIncomplete: true,
      uncertaintyReasons:
        confidence < minConfidence
          ? [`Low OCR confidence (${Math.round(confidence * 100)}%). Hold steady or use Review / Edit.`]
          : [],
      validationError:
        'Recognized text does not look like a complete practice question. Adjust the scan box or edit below.',
      fingerprint: '',
    };
  }

  let isIncomplete = false;

  if (confidence < minConfidence) {
    uncertaintyReasons.push(
      `Low OCR confidence (${Math.round(confidence * 100)}%). Check math symbols or wording before trusting.`
    );
  }

  if (/\.\.\.$/.test(question) || /\[illegible\]|\?\?\?/i.test(question)) {
    isIncomplete = true;
    uncertaintyReasons.push('Question appears truncated or partially obscured.');
  }

  if (hasUnbalancedDelimiters(question)) {
    isIncomplete = true;
    uncertaintyReasons.push('Unmatched parentheses or brackets detected; part of the expression may be cut off.');
  }

  if (
    /which of the following|select the best|choose the correct/i.test(question) &&
    options.length < 2
  ) {
    isIncomplete = true;
    uncertaintyReasons.push('Multiple-choice prompt detected without readable options.');
  }

  if (options.length === 1) {
    isIncomplete = true;
    uncertaintyReasons.push('Only one answer option detected; remaining options may be outside the scan region.');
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
