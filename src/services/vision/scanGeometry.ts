import type { ScanRegion } from '../../types/study';

export const DEFAULT_SCAN_REGION: ScanRegion = {
  x: 0,
  y: 0,
  width: 1,
  height: 1,
};

export interface SourceCropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

export interface AdaptiveEnhanceMetrics {
  meanLuminance: number;
  contrastStdDev: number;
  sharpnessScore: number;
  isBlankFrame: boolean;
  isLowContrast: boolean;
  isUnevenLighting: boolean;
  isBlurry: boolean;
}

/**
 * Clamps a scan region safely within [0..1] bounds supporting full-frame scanning.
 */
export function clampScanRegion(region: ScanRegion): ScanRegion {
  const minW = 0.1;
  const minH = 0.1;
  const width = Math.max(minW, Math.min(1, Number.isFinite(region.width) ? region.width : 1));
  const height = Math.max(minH, Math.min(1, Number.isFinite(region.height) ? region.height : 1));
  const x = Math.max(0, Math.min(1 - width, Number.isFinite(region.x) ? region.x : 0));
  const y = Math.max(0, Math.min(1 - height, Number.isFinite(region.y) ? region.y : 0));

  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    width: Number(width.toFixed(4)),
    height: Number(height.toFixed(4)),
  };
}

/**
 * Maps a normalized ScanRegion over the video frame box (rendered with object-contain
 * or object-cover inside a viewport) onto exact source pixels in the raw video/image.
 */
export function mapScanRegionToSourceRect(params: {
  sourceWidth: number;
  sourceHeight: number;
  viewportWidth?: number;
  viewportHeight?: number;
  objectFit?: 'contain' | 'cover';
  region: ScanRegion;
}): SourceCropRect {
  const srcW = Math.max(1, Math.round(params.sourceWidth));
  const srcH = Math.max(1, Math.round(params.sourceHeight));
  const reg = clampScanRegion(params.region);

  const vw = params.viewportWidth ?? 0;
  const vh = params.viewportHeight ?? 0;

  if (vw <= 0 || vh <= 0 || params.objectFit !== 'cover') {
    // With object-contain, if the overlay sits directly on the fitted media box
    // (or directly spans the natural source proportions), map 1:1 to source coordinates.
    const sx = Math.max(0, Math.min(srcW - 1, Math.round(reg.x * srcW)));
    const sy = Math.max(0, Math.min(srcH - 1, Math.round(reg.y * srcH)));
    const sw = Math.max(1, Math.min(srcW - sx, Math.round(reg.width * srcW)));
    const sh = Math.max(1, Math.min(srcH - sy, Math.round(reg.height * srcH)));
    return { sx, sy, sw, sh };
  }

  // With object-cover, compute the visible source slice inside the viewport first
  const srcAspect = srcW / srcH;
  const viewAspect = vw / vh;

  let visX = 0;
  let visY = 0;
  let visW = srcW;
  let visH = srcH;

  if (srcAspect > viewAspect) {
    // Video is wider than viewport: left & right edges cropped
    visW = Math.round(srcH * viewAspect);
    visX = Math.round((srcW - visW) / 2);
  } else if (srcAspect < viewAspect) {
    // Video is taller than viewport: top & bottom edges cropped
    visH = Math.round(srcW / viewAspect);
    visY = Math.round((srcH - visH) / 2);
  }

  const sx = Math.max(0, Math.min(srcW - 1, visX + Math.round(reg.x * visW)));
  const sy = Math.max(0, Math.min(srcH - 1, visY + Math.round(reg.y * visH)));
  const sw = Math.max(1, Math.min(srcW - sx, Math.round(reg.width * visW)));
  const sh = Math.max(1, Math.min(srcH - sy, Math.round(reg.height * visH)));

  return { sx, sy, sw, sh };
}

/**
 * Applies careful 3x3 edge-preserving noise smoothing, local illumination normalization
 * (via integral image), and soft adaptive contrast enhancement to an RGBA buffer in-place.
 * Designed for OCR legibility on small text, math symbols, uneven lighting, and slight blur
 * without producing harsh haloing or broken thin strokes.
 */
export function preprocessRgbaForOcr(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): AdaptiveEnhanceMetrics {
  const pixelCount = width * height;
  if (pixelCount <= 0 || rgba.length < pixelCount * 4) {
    return {
      meanLuminance: 0,
      contrastStdDev: 0,
      sharpnessScore: 0,
      isBlankFrame: true,
      isLowContrast: true,
      isUnevenLighting: false,
      isBlurry: true,
    };
  }

  // 1. Perceptual BT.709 grayscale conversion
  const gray = new Float32Array(pixelCount);
  let sum = 0;
  let minVal = 255;
  let maxVal = 0;

  for (let i = 0, p = 0; p < pixelCount; i += 4, p++) {
    const y = 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
    gray[p] = y;
    sum += y;
    if (y < minVal) minVal = y;
    if (y > maxVal) maxVal = y;
  }

  const meanLuminance = sum / pixelCount;

  // Compute global contrast & Laplacian edge sharpness (sampled stride for speed)
  let sqDiffSum = 0;
  let lapSum = 0;
  let lapCount = 0;
  const stride = Math.max(1, Math.floor(Math.min(width, height) / 140));

  for (let y = 1; y < height - 1; y += stride) {
    const row = y * width;
    for (let x = 1; x < width - 1; x += stride) {
      const idx = row + x;
      const diff = gray[idx] - meanLuminance;
      sqDiffSum += diff * diff;

      const lap = Math.abs(
        4 * gray[idx] - gray[idx - 1] - gray[idx + 1] - gray[idx - width] - gray[idx + width]
      );
      lapSum += lap;
      lapCount++;
    }
  }

  const contrastStdDev = Math.sqrt(sqDiffSum / Math.max(1, lapCount));
  const sharpnessScore = lapSum / Math.max(1, lapCount);

  const isBlankFrame =
    contrastStdDev < 4.5 || meanLuminance < 5 || (meanLuminance > 253 && contrastStdDev < 7);
  const isLowContrast = contrastStdDev < 22;
  const isBlurry = sharpnessScore < 6.5;

  if (isBlankFrame) {
    return {
      meanLuminance,
      contrastStdDev,
      sharpnessScore,
      isBlankFrame: true,
      isLowContrast,
      isUnevenLighting: false,
      isBlurry,
    };
  }

  // 2. Gentle 3x3 edge-preserving noise suppression (preserves thin math strokes)
  const denoised = new Float32Array(pixelCount);
  denoised.set(gray);
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      const c = gray[idx];
      const nAvg =
        (gray[idx - 1] + gray[idx + 1] + gray[idx - width] + gray[idx + width]) * 0.25;
      // Only blend high-frequency isolated grain; keep crisp glyph edges intact
      const edgeDelta = Math.abs(c - nAvg);
      if (edgeDelta > 4 && edgeDelta < 22) {
        denoised[idx] = 0.72 * c + 0.28 * nAvg;
      }
    }
  }

  // 3. Fast summed-area table (integral image) to measure uneven lighting & local background
  const integral = new Float64Array((width + 1) * (height + 1));
  const iw = width + 1;
  for (let y = 1; y <= height; y++) {
    let rowSum = 0;
    const srcRow = (y - 1) * width;
    const dstRow = y * iw;
    const prevRow = (y - 1) * iw;
    for (let x = 1; x <= width; x++) {
      rowSum += denoised[srcRow + (x - 1)];
      integral[dstRow + x] = integral[prevRow + x] + rowSum;
    }
  }

  // Check lighting uniformity across quadrants
  const qW = Math.max(1, Math.floor(width / 2));
  const qH = Math.max(1, Math.floor(height / 2));
  const boxMean = (x0: number, y0: number, x1: number, y1: number) => {
    const area = Math.max(1, (x1 - x0) * (y1 - y0));
    const s =
      integral[y1 * iw + x1] -
      integral[y0 * iw + x1] -
      integral[y1 * iw + x0] +
      integral[y0 * iw + x0];
    return s / area;
  };
  const quadrantMeans = [
    boxMean(0, 0, qW, qH),
    boxMean(qW, 0, width, qH),
    boxMean(0, qH, qW, height),
    boxMean(qW, qH, width, height),
  ];
  const lightingSpread = Math.max(...quadrantMeans) - Math.min(...quadrantMeans);
  const isUnevenLighting = lightingSpread > 24;

  // 4. Local adaptive contrast normalization + soft Sauvola thresholding
  const radius = Math.max(10, Math.min(28, Math.round(Math.min(width, height) * 0.032)));
  const effectiveMin = Math.max(0, minVal + (maxVal - minVal) * 0.03);
  const effectiveMax = Math.min(255, maxVal - (maxVal - minVal) * 0.02);
  const globalRange = Math.max(24, effectiveMax - effectiveMin);

  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    const row = y * width;

    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      const localMean = boxMean(x0, y0, x1, y1);
      const val = denoised[row + x];

      let enhanced: number;
      if (isUnevenLighting || isLowContrast) {
        // Illumination-normalized soft contrast: brightens shadowed background while keeping
        // anti-aliased thin strokes (superscripts, subscripts, +, =, fractions) readable.
        const ratio = (val + 16) / (localMean + 16);
        const normVal = Math.max(0, Math.min(255, ratio * 212));
        // Soft S-curve around 165 to separate ink from paper without jagged 1-bit artifacts
        enhanced =
          normVal < 155
            ? Math.max(0, normVal * 0.72)
            : Math.min(255, 112 + ((normVal - 155) / 100) * 143);
      } else {
        // Clean global percentile contrast stretch + mild local background lift
        const stretched = ((val - effectiveMin) * 255) / globalRange;
        const localLift = val - localMean > 8 ? 10 : 0;
        enhanced = Math.max(0, Math.min(255, stretched + localLift));
      }

      const outByte = Math.round(enhanced);
      const outIdx = (row + x) * 4;
      rgba[outIdx] = outByte;
      rgba[outIdx + 1] = outByte;
      rgba[outIdx + 2] = outByte;
      rgba[outIdx + 3] = 255;
    }
  }

  return {
    meanLuminance,
    contrastStdDev,
    sharpnessScore,
    isBlankFrame: false,
    isLowContrast,
    isUnevenLighting,
    isBlurry,
  };
}
