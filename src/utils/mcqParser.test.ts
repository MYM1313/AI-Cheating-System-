import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePracticeText,
  computeContentFingerprint,
  parseMcqFromOcr,
  hasMateriallyChanged,
  canTriggerAiAnalysis,
} from './mcqParser';

test('parseMcqFromOcr extracts conventional A-D MCQ questions cleanly', () => {
  const sample = [
    '1. Which planet is closest to the Sun?',
    'A. Venus',
    'B. Mercury',
    'C. Mars',
    'D. Earth',
  ].join('\n');

  const parsed = parseMcqFromOcr(sample, 0.89);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.equal(parsed.isUncertain, false);
  assert.equal(parsed.isIncomplete, false);
  assert.equal(parsed.question, '1. Which planet is closest to the Sun?');
  assert.deepEqual(parsed.options, ['A. Venus', 'B. Mercury', 'C. Mars', 'D. Earth']);
  assert.match(parsed.fingerprint, /^fp_[0-9a-f]{16}$/);
});

test('parseMcqFromOcr extracts inline single-line MCQ options and strips page numbers', () => {
  const sample = [
    'Page 12',
    'What is 2 + 2? A. 3 B. 4 C. 5 D. 6',
    '- 12 -',
  ].join('\n');

  const parsed = parseMcqFromOcr(sample, 0.84);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.equal(parsed.question, 'What is 2 + 2?');
  assert.deepEqual(parsed.options, ['A. 3', 'B. 4', 'C. 5', 'D. 6']);
});

test('parseMcqFromOcr rejects empty text and arbitrary non-question text with validationError', () => {
  const empty = parseMcqFromOcr('   \n  ', 0.5);
  assert.equal(empty.isValidPracticeQuestion, false);
  assert.match(empty.validationError ?? '', /No readable text/i);

  const randomNote = 'Chapter 4\nBiology Department Lab Room 204';
  const parsed = parseMcqFromOcr(randomNote, 0.92);
  assert.equal(parsed.isValidPracticeQuestion, false);
  assert.equal(parsed.fingerprint, '');
  assert.ok(parsed.rawText.includes('Biology Department Lab Room 204'));
  assert.match(parsed.validationError ?? '', /does not look like a complete practice question/i);
});

test('parseMcqFromOcr flags uncertainty and incomplete state when OCR confidence is low or options are missing', () => {
  const incomplete = 'Which of the following elements is a noble gas?\nA. Helium';
  const parsed = parseMcqFromOcr(incomplete, 0.45, 0.6);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.equal(parsed.isUncertain, true);
  assert.equal(parsed.isIncomplete, true);
  assert.equal(parsed.options.length, 1);
  assert.ok(parsed.uncertaintyReasons.some((r) => r.includes('Low OCR confidence')));
  assert.ok(parsed.uncertaintyReasons.some((r) => r.includes('Only one answer option')));
});

test('hasMateriallyChanged ignores minor OCR flicker but detects new questions', () => {
  const q1 = normalizePracticeText('What is the derivative of sin(x)? A. cos(x) B. -cos(x)');
  const q1Flicker = normalizePracticeText('What is the derivative of sin(x)? A. cos(x) B. -cos(x).');
  const q2 = normalizePracticeText('What is the integral of 2x dx? A. x^2 + C B. 2x^2');

  assert.equal(hasMateriallyChanged(q1, q1Flicker), false);
  assert.equal(hasMateriallyChanged(q1, q2), true);
});

test('computeContentFingerprint is stable across whitespace and option prefix variations', () => {
  const fpA = computeContentFingerprint('Solve 2x = 10', ['A. 3', 'B. 5']);
  const fpB = computeContentFingerprint('  solve   2x = 10 ', ['a) 3', 'b) 5']);
  assert.equal(fpA, fpB);
});

test('canTriggerAiAnalysis enforces cooldown throttling and session quota caps', () => {
  const ok = canTriggerAiAnalysis({
    nowMs: 10_000,
    lastRequestMs: 4_000,
    cooldownMs: 4_000,
    sessionUsed: 2,
    maxSessionRequests: 15,
  });
  assert.equal(ok.allowed, true);

  const throttled = canTriggerAiAnalysis({
    nowMs: 6_000,
    lastRequestMs: 4_000,
    cooldownMs: 4_000,
    sessionUsed: 2,
    maxSessionRequests: 15,
  });
  assert.equal(throttled.allowed, false);
  assert.equal(throttled.reason, 'throttled');

  const capped = canTriggerAiAnalysis({
    nowMs: 20_000,
    lastRequestMs: 4_000,
    cooldownMs: 4_000,
    sessionUsed: 15,
    maxSessionRequests: 15,
  });
  assert.equal(capped.allowed, false);
  assert.equal(capped.reason, 'limit-reached');
});

test('parseMcqFromOcr preserves math symbols, superscripts, subscripts, and flags unbalanced expressions', () => {
  const mathSample = [
    'Q3. Solve x² + 2x₁ - 5 = 0 for x ≥ 0?',
    'A. √6 - 1',
    'B. π / 2',
  ].join('\n');

  const parsed = parseMcqFromOcr(mathSample, 0.88);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.ok(parsed.question.includes('x²'));
  assert.ok(parsed.question.includes('≥'));
  assert.deepEqual(parsed.options, ['A. √6 - 1', 'B. π / 2']);

  // Superscript unicode and caret notation yield the same normalized cache fingerprint
  const fpUnicode = computeContentFingerprint('Solve x² + H₂O = 5', ['A. 1', 'B. 2']);
  const fpAscii = computeContentFingerprint('Solve x^2 + H_2O = 5', ['A. 1', 'B. 2']);
  assert.equal(fpUnicode, fpAscii);

  const cutOffMath = 'Evaluate ∫ (x² + 1 dx\nA. x³/3 + x';
  const uncertain = parseMcqFromOcr(cutOffMath, 0.72);
  assert.equal(uncertain.isIncomplete, true);
  assert.equal(uncertain.isUncertain, true);
  assert.ok(uncertain.uncertaintyReasons.some((r) => r.includes('Unmatched parentheses')));
});

