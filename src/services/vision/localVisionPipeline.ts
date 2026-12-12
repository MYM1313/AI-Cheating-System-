import { createWorker, OEM, PSM, type Block, type Worker } from 'tesseract.js';
import type { ParsedMcqQuestion, ScanRegion } from '../../types/study';
import { parseMcqFromOcr } from '../../utils/mcqParser';
import { devLog, devWarn } from '../../utils/devLogger';
import {
  extractAndPreprocessFrame,
  isVideoElementReady,
  type PreparedCanvasFrame,
} from './frameProcessor';
import type { AdaptiveEnhanceMetrics } from './scanGeometry';

export interface FrameCaptureResult {
  imageDataUrl?: string;
  width: number;
  height: number;
  blankFrame: boolean;
  metrics: AdaptiveEnhanceMetrics;
  ocrConfidence: number;
  rawText: string;
  parsed: ParsedMcqQuestion;
  ocrDurationMs: number;
}

const OCR_TIMEOUT_MS = 12000;

/**
 * Reconstructs line text using Tesseract symbol metadata so mathematical
 * superscripts (e.g. x²) and subscripts (e.g. H₂O) are preserved cleanly.
 */
function extractMathAwareTextFromBlocks(blocks: Block[] | null | undefined, fallbackText: string): string {
  if (!blocks || blocks.length === 0) return fallbackText;

  const linesOut: string[] = [];
  for (const block of blocks) {
    for (const para of block.paragraphs ?? []) {
      for (const line of para.lines ?? []) {
        const wordStrings: string[] = [];
        for (const word of line.words ?? []) {
          const symbols = word.symbols ?? [];
          if (symbols.length === 0) {
            if (word.text) wordStrings.push(word.text);
            continue;
          }
          let rebuilt = '';
          let mode: 'normal' | 'sup' | 'sub' = 'normal';
          for (const sym of symbols) {
            const ch = sym.text ?? '';
            if (!ch) continue;
            const nextMode: 'normal' | 'sup' | 'sub' = sym.is_superscript
              ? 'sup'
              : sym.is_subscript
                ? 'sub'
                : 'normal';
            if (nextMode === 'sup' && mode !== 'sup' && /^[0-9a-zA-Z+\-()]+$/.test(ch)) {
              rebuilt += `^${ch}`;
            } else if (nextMode === 'sub' && mode !== 'sub' && /^[0-9a-zA-Z+\-]+$/.test(ch)) {
              rebuilt += `_${ch}`;
            } else {
              rebuilt += ch;
            }
            mode = nextMode;
          }
          if (rebuilt) wordStrings.push(rebuilt);
        }
        const joined = wordStrings.join(' ').trim();
        if (joined) linesOut.push(joined);
      }
    }
  }

  const reconstructed = linesOut.join('\n').trim();
  return reconstructed.length >= Math.max(4, fallbackText.trim().length * 0.65)
    ? reconstructed
    : fallbackText;
}

/**
 * Persistent local browser OCR pipeline using a single reused Tesseract.js
 * Web Worker and offscreen canvas preprocessing.
 */
export class LocalVisionPipeline {
  private worker: Worker | null = null;
  private initPromise: Promise<Worker> | null = null;
  private isRecognizing = false;
  private disposed = false;

  get isReady(): boolean {
    return this.worker !== null && !this.disposed;
  }

  get busy(): boolean {
    return this.isRecognizing;
  }

  async initialize(): Promise<void> {
    this.disposed = false;
    if (this.worker) return;

    if (!this.initPromise) {
      const start = performance.now();
      devLog('ocr-init-start');
      this.initPromise = createWorker('eng', OEM.LSTM_ONLY)
        .then(async (w) => {
          if (this.disposed) {
            await w.terminate().catch(() => undefined);
            throw new Error('OCR worker disposed during initialization.');
          }
          await w.setParameters({
            tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
            preserve_interword_spaces: '1',
            user_defined_dpi: '300',
          });
          this.worker = w;
          devLog('ocr-init-ready', { durationMs: Math.round(performance.now() - start) });
          return w;
        });
    }

    try {
      await this.initPromise;
    } catch (err) {
      this.initPromise = null;
      if (this.disposed) {
        return;
      }
      const message =
        err instanceof Error
          ? `Local OCR engine failed to load: ${err.message}`
          : 'Local OCR engine failed to initialize.';
      devWarn('ocr-init-failed', { message });
      throw new Error(message);
    }
  }

  async recognizeVideoFrame(
    video: HTMLVideoElement,
    options: {
      maxDimension: number;
      minConfidence: number;
      scanRegion?: ScanRegion;
      objectFit?: 'contain' | 'cover';
      includeSnapshotDataUrl?: boolean;
    }
  ): Promise<FrameCaptureResult | null> {
    if (this.isRecognizing || this.disposed) return null;
    if (!isVideoElementReady(video)) {
      return null;
    }

    const prepared = extractAndPreprocessFrame(video, video.videoWidth, video.videoHeight, {
      maxDimension: options.maxDimension,
      scanRegion: options.scanRegion,
      objectFit: options.objectFit,
      viewportWidth: video.clientWidth,
      viewportHeight: video.clientHeight,
      includeSnapshotDataUrl: options.includeSnapshotDataUrl,
    });

    return this.runOcrOnPreparedFrame(prepared, options.minConfidence);
  }

  async recognizeImageBlob(
    blob: Blob,
    options: {
      maxDimension: number;
      minConfidence: number;
      includeSnapshotDataUrl?: boolean;
    }
  ): Promise<FrameCaptureResult> {
    if (this.disposed) {
      throw new Error('OCR pipeline is not active.');
    }

    const objectUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Could not decode the selected image file.'));
        el.src = objectUrl;
      });

      if (img.naturalWidth <= 0 || img.naturalHeight <= 0) {
        throw new Error('Selected image has invalid dimensions.');
      }

      const prepared = extractAndPreprocessFrame(img, img.naturalWidth, img.naturalHeight, {
        maxDimension: options.maxDimension,
        includeSnapshotDataUrl: options.includeSnapshotDataUrl,
      });

      return await this.runOcrOnPreparedFrame(prepared, options.minConfidence);
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  private async runOcrOnPreparedFrame(
    prepared: PreparedCanvasFrame,
    minConfidence: number
  ): Promise<FrameCaptureResult> {
    if (prepared.isBlankFrame) {
      const emptyParsed = parseMcqFromOcr('', 0, minConfidence);
      return {
        imageDataUrl: prepared.snapshotDataUrl,
        width: prepared.width,
        height: prepared.height,
        blankFrame: true,
        metrics: prepared.metrics,
        ocrConfidence: 0,
        rawText: '',
        parsed: emptyParsed,
        ocrDurationMs: 0,
      };
    }

    this.isRecognizing = true;
    const start = performance.now();

    try {
      await this.initialize();
      if (!this.worker || this.disposed) {
        throw new Error('Local OCR worker is unavailable.');
      }

      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const recognizePromise = this.worker.recognize(
        prepared.canvas,
        {},
        { text: true, blocks: true }
      );
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new Error('OCR recognition timed out.'));
        }, OCR_TIMEOUT_MS);
      });

      let result;
      try {
        result = await Promise.race([recognizePromise, timeoutPromise]);
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }

      const fallbackRaw = (result.data.text ?? '').trim();
      const rawText = extractMathAwareTextFromBlocks(result.data.blocks, fallbackRaw);
      const ocrConfidence = Math.max(0, Math.min(1, (result.data.confidence ?? 0) / 100));
      const parsed = parseMcqFromOcr(rawText, ocrConfidence, minConfidence);

      if (prepared.metrics.isBlurry && !parsed.uncertaintyReasons.some((r) => r.includes('blur'))) {
        parsed.uncertaintyReasons.push(
          'Slight frame blur detected; verify numbers and math symbols before submitting.'
        );
        parsed.isUncertain = true;
      }

      const ocrDurationMs = Math.round(performance.now() - start);

      devLog('ocr-complete', {
        durationMs: ocrDurationMs,
        charCount: rawText.length,
        ocrConfidence: Number(ocrConfidence.toFixed(2)),
        validQuestion: parsed.isValidPracticeQuestion,
        optionCount: parsed.options.length,
      });

      return {
        imageDataUrl: prepared.snapshotDataUrl,
        width: prepared.width,
        height: prepared.height,
        blankFrame: false,
        metrics: prepared.metrics,
        ocrConfidence,
        rawText,
        parsed,
        ocrDurationMs,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Local OCR recognition failed.';
      devWarn('ocr-error', { message: msg });
      // Reset potentially wedged worker so next scan recovers cleanly
      await this.resetWorkerOnError();
      throw err instanceof Error ? err : new Error(msg);
    } finally {
      this.isRecognizing = false;
    }
  }

  private async resetWorkerOnError(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    this.initPromise = null;
    if (w) {
      await w.terminate().catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const w = this.worker;
    this.worker = null;
    this.initPromise = null;
    this.isRecognizing = false;
    if (w) {
      await w.terminate().catch(() => undefined);
    }
  }
}
