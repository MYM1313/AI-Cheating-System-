import type { ScanRegion } from '../../types/study';
import { devLog } from '../../utils/devLogger';
import {
  buildSignatureFromGrayscale,
  type FrameThumbSignature,
} from './sceneChangeDetector';
import {
  DEFAULT_SCAN_REGION,
  mapScanRegionToSourceRect,
  preprocessRgbaForOcr,
  type AdaptiveEnhanceMetrics,
} from './scanGeometry';

export interface PreparedCanvasFrame {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  isBlankFrame: boolean;
  metrics: AdaptiveEnhanceMetrics;
  meanLuminance: number;
  contrastStdDev: number;
  snapshotDataUrl?: string;
}

export interface VisionJpegCapture {
  base64: string;
  mimeType: 'image/jpeg';
  dataUrl: string;
  width: number;
  height: number;
  sizeKb: number;
  isBlankFrame: boolean;
}

export interface FramePreprocessOptions {
  maxDimension: number;
  scanRegion?: ScanRegion;
  objectFit?: 'contain' | 'cover';
  viewportWidth?: number;
  viewportHeight?: number;
  includeSnapshotDataUrl?: boolean;
}

const THUMB_W = 96;
const THUMB_H = 72;

let thumbCanvas: HTMLCanvasElement | null = null;
let thumbCtx: CanvasRenderingContext2D | null = null;
let ocrCanvas: HTMLCanvasElement | null = null;
let ocrCtx: CanvasRenderingContext2D | null = null;
let visionCanvas: HTMLCanvasElement | null = null;
let visionCtx: CanvasRenderingContext2D | null = null;
let snapCanvas: HTMLCanvasElement | null = null;
let snapCtx: CanvasRenderingContext2D | null = null;

/**
 * Releases cached offscreen canvas backing stores when ending a scanning session.
 */
export function releaseFrameProcessorBuffers(): void {
  for (const canvas of [thumbCanvas, ocrCanvas, visionCanvas, snapCanvas]) {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  thumbCanvas = null;
  thumbCtx = null;
  ocrCanvas = null;
  ocrCtx = null;
  visionCanvas = null;
  visionCtx = null;
  snapCanvas = null;
  snapCtx = null;
}

/**
 * Verifies video readiness before capturing an image frame.
 */
export function isVideoElementReady(video: HTMLVideoElement | null): video is HTMLVideoElement {
  if (!video) return false;
  return (
    video.readyState >= 2 &&
    video.videoWidth > 0 &&
    video.videoHeight > 0 &&
    !video.ended
  );
}

/**
 * Samples a 96x72 grayscale signature strictly inside the active scan region
 * for sub-millisecond local scene-change and motion-stability checks.
 */
export function sampleVideoSignature(
  video: HTMLVideoElement,
  scanRegion: ScanRegion = DEFAULT_SCAN_REGION,
  objectFit: 'contain' | 'cover' = 'contain'
): FrameThumbSignature | null {
  if (!isVideoElementReady(video)) return null;

  if (!thumbCanvas) {
    thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = THUMB_W;
    thumbCanvas.height = THUMB_H;
    thumbCtx = thumbCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!thumbCtx) return null;

  const rect = mapScanRegionToSourceRect({
    sourceWidth: video.videoWidth,
    sourceHeight: video.videoHeight,
    viewportWidth: video.clientWidth,
    viewportHeight: video.clientHeight,
    objectFit,
    region: scanRegion,
  });

  thumbCtx.drawImage(video, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, THUMB_W, THUMB_H);
  const { data } = thumbCtx.getImageData(0, 0, THUMB_W, THUMB_H);
  const gray = new Uint8Array(THUMB_W * THUMB_H);

  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    gray[p] = Math.round(0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]);
  }

  return buildSignatureFromGrayscale(gray, THUMB_W, THUMB_H);
}

/**
 * Captures a crisp, scan-region-cropped, size-bounded JPEG frame from a live video or image
 * for Gemini Vision fallback when local OCR uncertainty is high.
 */
export function captureJpegForVision(
  source: HTMLVideoElement | HTMLImageElement,
  srcWidth: number,
  srcHeight: number,
  maxDimension = 1024,
  quality = 0.85,
  cropOptions?: {
    scanRegion?: ScanRegion;
    objectFit?: 'contain' | 'cover';
    viewportWidth?: number;
    viewportHeight?: number;
  }
): VisionJpegCapture {
  if (srcWidth <= 0 || srcHeight <= 0) {
    throw new Error('Cannot capture frame from zero-dimension source.');
  }

  const rect = cropOptions?.scanRegion
    ? mapScanRegionToSourceRect({
        sourceWidth: srcWidth,
        sourceHeight: srcHeight,
        viewportWidth: cropOptions.viewportWidth,
        viewportHeight: cropOptions.viewportHeight,
        objectFit: cropOptions.objectFit ?? 'contain',
        region: cropOptions.scanRegion,
      })
    : { sx: 0, sy: 0, sw: srcWidth, sh: srcHeight };

  const maxDim = Math.max(480, Math.min(1600, maxDimension));
  const scale = Math.min(1.5, maxDim / Math.max(rect.sw, rect.sh));
  const targetScale = scale > 1 ? Math.min(1.35, scale) : scale;
  const width = Math.max(1, Math.round(rect.sw * targetScale));
  const height = Math.max(1, Math.round(rect.sh * targetScale));

  if (!visionCanvas) {
    visionCanvas = document.createElement('canvas');
    visionCtx = visionCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!visionCanvas || !visionCtx) {
    throw new Error('Canvas 2D context is unavailable.');
  }

  if (visionCanvas.width !== width) visionCanvas.width = width;
  if (visionCanvas.height !== height) visionCanvas.height = height;

  visionCtx.imageSmoothingEnabled = true;
  visionCtx.imageSmoothingQuality = 'high';
  visionCtx.drawImage(source, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, width, height);

  // Sampled luminance/contrast check
  const { data } = visionCtx.getImageData(0, 0, width, height);
  const sampleStep = 16;
  let sum = 0;
  let count = 0;
  const lumSamples: number[] = [];
  for (let i = 0; i < data.length; i += 4 * sampleStep) {
    const y = Math.round(0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]);
    lumSamples.push(y);
    sum += y;
    count++;
  }
  const mean = sum / Math.max(1, count);
  let sqDiff = 0;
  for (const y of lumSamples) {
    const d = y - mean;
    sqDiff += d * d;
  }
  const stdDev = Math.sqrt(sqDiff / Math.max(1, count));
  const isBlankFrame = stdDev < 4.5 || mean < 6 || (mean > 252 && stdDev < 7);

  const dataUrl = visionCanvas.toDataURL('image/jpeg', quality);
  const base64 = dataUrl.split(',')[1] ?? '';
  const sizeKb = Math.round((base64.length * 3) / 4 / 1024);

  devLog('vision-jpeg-capture', {
    width,
    height,
    sizeKb,
    isBlankFrame,
  });

  return {
    base64,
    mimeType: 'image/jpeg',
    dataUrl,
    width,
    height,
    sizeKb,
    isBlankFrame,
  };
}

/**
 * Decodes an uploaded image Blob/File and converts it to a size-bounded JPEG capture.
 */
export async function captureImageBlobForVision(
  blob: Blob,
  maxDimension = 1024
): Promise<VisionJpegCapture> {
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

    return captureJpegForVision(img, img.naturalWidth, img.naturalHeight, maxDimension);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Crops the scan region onto a reusable offscreen canvas, upscales small crops
 * cleanly when needed, and applies edge-preserving denoise + adaptive illumination
 * normalization for high-accuracy OCR on small text, math symbols, and uneven lighting.
 */
export function extractAndPreprocessFrame(
  source: HTMLVideoElement | HTMLImageElement,
  srcWidth: number,
  srcHeight: number,
  options: FramePreprocessOptions
): PreparedCanvasFrame {
  if (srcWidth <= 0 || srcHeight <= 0) {
    throw new Error('Cannot extract frame from a source with zero dimensions.');
  }

  const rect = options.scanRegion
    ? mapScanRegionToSourceRect({
        sourceWidth: srcWidth,
        sourceHeight: srcHeight,
        viewportWidth: options.viewportWidth,
        viewportHeight: options.viewportHeight,
        objectFit: options.objectFit ?? 'contain',
        region: options.scanRegion,
      })
    : { sx: 0, sy: 0, sw: srcWidth, sh: srcHeight };

  const maxDim = Math.max(640, Math.min(1800, options.maxDimension));
  // Gently upscale smaller crops (up to 1.6x) so 8pt-10pt text & superscripts gain OCR pixel height
  const desiredMax = Math.max(960, maxDim);
  const rawScale = desiredMax / Math.max(rect.sw, rect.sh);
  const scale = rect.sw < 720 ? Math.min(1.6, Math.max(1, rawScale)) : Math.min(1, rawScale);
  const width = Math.max(1, Math.round(rect.sw * scale));
  const height = Math.max(1, Math.round(rect.sh * scale));

  let snapshotDataUrl: string | undefined;
  if (options.includeSnapshotDataUrl) {
    if (!snapCanvas) {
      snapCanvas = document.createElement('canvas');
      snapCtx = snapCanvas.getContext('2d');
    }
    if (snapCanvas && snapCtx) {
      if (snapCanvas.width !== width) snapCanvas.width = width;
      if (snapCanvas.height !== height) snapCanvas.height = height;
      snapCtx.drawImage(source, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, width, height);
      snapshotDataUrl = snapCanvas.toDataURL('image/jpeg', 0.8);
    }
  }

  if (!ocrCanvas) {
    ocrCanvas = document.createElement('canvas');
    ocrCtx = ocrCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!ocrCanvas || !ocrCtx) {
    throw new Error('Canvas 2D context is unavailable.');
  }

  if (ocrCanvas.width !== width) ocrCanvas.width = width;
  if (ocrCanvas.height !== height) ocrCanvas.height = height;

  ocrCtx.imageSmoothingEnabled = true;
  ocrCtx.imageSmoothingQuality = 'high';
  ocrCtx.drawImage(source, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, width, height);

  const imageData = ocrCtx.getImageData(0, 0, width, height);
  const metrics = preprocessRgbaForOcr(imageData.data, width, height);

  if (!metrics.isBlankFrame) {
    ocrCtx.putImageData(imageData, 0, 0);
  }

  return {
    canvas: ocrCanvas,
    width,
    height,
    isBlankFrame: metrics.isBlankFrame,
    metrics,
    meanLuminance: metrics.meanLuminance,
    contrastStdDev: metrics.contrastStdDev,
    snapshotDataUrl,
  };
}
