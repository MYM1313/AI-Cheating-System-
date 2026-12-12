import { devLog } from '../../utils/devLogger';
import {
  buildSignatureFromGrayscale,
  type FrameThumbSignature,
} from './sceneChangeDetector';

export interface PreparedCanvasFrame {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  isBlankFrame: boolean;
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
  includeSnapshotDataUrl?: boolean;
}

const THUMB_W = 96;
const THUMB_H = 72;
let thumbCanvas: HTMLCanvasElement | null = null;
let thumbCtx: CanvasRenderingContext2D | null = null;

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
 * Samples a 96x72 grayscale signature from the central scanning-frame region
 * for sub-millisecond local scene-change and motion-stability checks.
 */
export function sampleVideoSignature(video: HTMLVideoElement): FrameThumbSignature | null {
  if (!isVideoElementReady(video)) return null;

  if (!thumbCanvas) {
    thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = THUMB_W;
    thumbCanvas.height = THUMB_H;
    thumbCtx = thumbCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!thumbCtx) return null;

  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const sx = Math.round(vw * 0.07);
  const sy = Math.round(vh * 0.1);
  const sw = Math.max(1, Math.round(vw * 0.86));
  const sh = Math.max(1, Math.round(vh * 0.8));

  thumbCtx.drawImage(video, sx, sy, sw, sh, 0, 0, THUMB_W, THUMB_H);
  const { data } = thumbCtx.getImageData(0, 0, THUMB_W, THUMB_H);
  const gray = new Uint8Array(THUMB_W * THUMB_H);

  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    gray[p] = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
  }

  return buildSignatureFromGrayscale(gray, THUMB_W, THUMB_H);
}

/**
 * Captures a crisp, size-bounded JPEG frame from a live video or decoded image
 * for direct multimodal Gemini Vision question recognition.
 */
export function captureJpegForVision(
  source: HTMLVideoElement | HTMLImageElement,
  srcWidth: number,
  srcHeight: number,
  maxDimension = 1024,
  quality = 0.84
): VisionJpegCapture {
  if (srcWidth <= 0 || srcHeight <= 0) {
    throw new Error('Cannot capture frame from zero-dimension source.');
  }

  const maxDim = Math.max(480, Math.min(1600, maxDimension));
  const scale = Math.min(1, maxDim / Math.max(srcWidth, srcHeight));
  const width = Math.max(1, Math.round(srcWidth * scale));
  const height = Math.max(1, Math.round(srcHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('Canvas 2D context is unavailable.');
  }

  ctx.drawImage(source, 0, 0, width, height);

  // Quick sampled blank-frame check before encoding
  const { data } = ctx.getImageData(0, 0, width, height);
  const sampleStep = 16;
  let sum = 0;
  let count = 0;
  const lumSamples: number[] = [];
  for (let i = 0; i < data.length; i += 4 * sampleStep) {
    const y = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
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
  const isBlankFrame = stdDev < 5.5 || mean < 6 || (mean > 252 && stdDev < 8);

  const dataUrl = canvas.toDataURL('image/jpeg', quality);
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
 * Draws a video frame or image element onto an offscreen canvas, applies
 * cross-browser grayscale + percentile contrast normalization, and checks for blank frames.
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

  const maxDim = Math.max(320, Math.min(2048, options.maxDimension));
  const scale = Math.min(1, maxDim / Math.max(srcWidth, srcHeight));
  const width = Math.max(1, Math.round(srcWidth * scale));
  const height = Math.max(1, Math.round(srcHeight * scale));

  let snapshotDataUrl: string | undefined;
  if (options.includeSnapshotDataUrl) {
    const snapCanvas = document.createElement('canvas');
    snapCanvas.width = width;
    snapCanvas.height = height;
    const snapCtx = snapCanvas.getContext('2d');
    if (snapCtx) {
      snapCtx.drawImage(source, 0, 0, width, height);
      snapshotDataUrl = snapCanvas.toDataURL('image/jpeg', 0.78);
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('Canvas 2D context is unavailable.');
  }

  ctx.drawImage(source, 0, 0, width, height);

  const imageData = ctx.getImageData(0, 0, width, height);
  const data = imageData.data;
  const pixelCount = width * height;
  const lum = new Uint8Array(pixelCount);

  let sum = 0;
  let minVal = 255;
  let maxVal = 0;

  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const y = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
    lum[p] = y;
    sum += y;
    if (y < minVal) minVal = y;
    if (y > maxVal) maxVal = y;
  }

  const meanLuminance = sum / pixelCount;
  let sqDiffSum = 0;
  let sampled = 0;
  for (let p = 0; p < pixelCount; p += 4) {
    const diff = lum[p] - meanLuminance;
    sqDiffSum += diff * diff;
    sampled++;
  }
  const contrastStdDev = Math.sqrt(sqDiffSum / Math.max(1, sampled));

  const isBlankFrame =
    contrastStdDev < 5.5 || meanLuminance < 5 || (meanLuminance > 253 && contrastStdDev < 8);

  if (!isBlankFrame) {
    const effectiveMin = Math.max(0, minVal + Math.round((maxVal - minVal) * 0.04));
    const effectiveMax = Math.min(255, maxVal - Math.round((maxVal - minVal) * 0.02));
    const range = Math.max(24, effectiveMax - effectiveMin);

    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      const stretched = Math.max(
        0,
        Math.min(255, Math.round(((lum[p] - effectiveMin) * 255) / range))
      );
      data[i] = stretched;
      data[i + 1] = stretched;
      data[i + 2] = stretched;
      data[i + 3] = 255;
    }
    ctx.putImageData(imageData, 0, 0);
  }

  return {
    canvas,
    width,
    height,
    isBlankFrame,
    meanLuminance,
    contrastStdDev,
    snapshotDataUrl,
  };
}
