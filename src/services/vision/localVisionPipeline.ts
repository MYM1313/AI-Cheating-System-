import { createWorker, type Worker } from 'tesseract.js';
import type { ParsedMcqQuestion } from '../../types/study';
import { parseMcqFromOcr } from '../../utils/mcqParser';
import { devLog, devWarn } from '../../utils/devLogger';
import {
  extractAndPreprocessFrame,
  isVideoElementReady,
  type PreparedCanvasFrame,
} from './frameProcessor';

export interface FrameCaptureResult {
  imageDataUrl?: string;
  width: number;
  height: number;
  blankFrame: boolean;
  ocrConfidence: number;
  rawText: string;
  parsed: ParsedMcqQuestion;
  ocrDurationMs: number;
}

/**
 * Persistent local browser OCR pipeline using a single reused Tesseract.js
 * worker and offscreen canvas preprocessing. Video frames never leave the browser.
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
      this.initPromise = createWorker('eng', 1).then(async (w) => {
        if (this.disposed) {
          await w.terminate().catch(() => undefined);
          throw new Error('OCR worker disposed during initialization.');
        }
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
      includeSnapshotDataUrl?: boolean;
    }
  ): Promise<FrameCaptureResult | null> {
    if (this.isRecognizing || this.disposed) return null;
    if (!isVideoElementReady(video)) {
      return null;
    }

    const prepared = extractAndPreprocessFrame(video, video.videoWidth, video.videoHeight, {
      maxDimension: options.maxDimension,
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

      const result = await this.worker.recognize(prepared.canvas);
      const rawText = (result.data.text ?? '').trim();
      const ocrConfidence = Math.max(0, Math.min(1, (result.data.confidence ?? 0) / 100));
      const parsed = parseMcqFromOcr(rawText, ocrConfidence, minConfidence);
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
        ocrConfidence,
        rawText,
        parsed,
        ocrDurationMs,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Local OCR recognition failed.';
      devWarn('ocr-error', { message: msg });
      throw err instanceof Error ? err : new Error(msg);
    } finally {
      this.isRecognizing = false;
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
