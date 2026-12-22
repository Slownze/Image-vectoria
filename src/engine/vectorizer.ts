export type VectorMode = 'photo' | 'drawing';
export type OutputStyle = 'color' | 'color-ink' | 'lineart';
export type PipelineStage = 'svg' | 'original' | 'filtered' | 'quantized' | 'edges';

export interface VectorizeParams {
  mode: VectorMode;
  outputStyle: OutputStyle;
  /** Maximum width or height for working TOP texture (px) */
  resolution: number;
  /** Number of K-Means++ palette clusters */
  colors: number;
  /** Edge-preserving bilateral filter strength (0..100) */
  smoothness: number;
  /** Painterly Kuwahara radius (0..3), optional stylized effect */
  kuwaharaRadius: number;
  /** Contrast boost before quantization (0..100) */
  contrast: number;
  /** XDoG ink threshold sensitivity (0..100) */
  edgeThreshold: number;
  /** XDoG sharpness / ink weight (0..100) */
  edgeStrength: number;
  /** Base RDP polygon simplification tolerance (0.3..3.5) */
  simplify: number;
  /** Minimum closed contour area in px² (Clean SOP equivalent) */
  minArea: number;
  /** Curve smoothing factor (0..1) — Smooth Shapes in Trace SOP */
  curveSmooth: number;
  /** Preserve sharp corners above this turn angle (deg, 30..150) */
  cornerAngle: number;
  /** Seal hairline gaps between adjacent vector shapes */
  gapSeal: boolean;
  /** Color of extracted XDoG ink layer */
  inkColor: string;
}

export interface VectorizeResult {
  svg: string;
  wireframeSvg: string;
  width: number;
  height: number;
  pathCount: number;
  nodeCount: number;
  byteSize: number;
  durationMs: number;
  palette: string[];
  stages: {
    original: string;
    filtered: string;
    quantized: string;
    edges: string;
  };
}

export const PRESET_PARAMS: Record<VectorMode, VectorizeParams> = {
  photo: {
    mode: 'photo',
    outputStyle: 'color-ink',
    resolution: 520,
    colors: 20,
    smoothness: 38,
    kuwaharaRadius: 0,
    contrast: 14,
    edgeThreshold: 54,
    edgeStrength: 42,
    simplify: 0.8,
    minArea: 8,
    curveSmooth: 0.68,
    cornerAngle: 95,
    gapSeal: true,
    inkColor: '#181615',
  },
  drawing: {
    mode: 'drawing',
    outputStyle: 'color-ink',
    resolution: 600,
    colors: 14,
    smoothness: 18,
    kuwaharaRadius: 0,
    contrast: 22,
    edgeThreshold: 62,
    edgeStrength: 82,
    simplify: 0.65,
    minArea: 4,
    curveSmooth: 0.62,
    cornerAngle: 68,
    gapSeal: true,
    inkColor: '#131419',
  },
};

interface Point {
  x: number;
  y: number;
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

function rgbToHex(r: number, g: number, b: number): string {
  const rr = Math.round(clampByte(r)).toString(16).padStart(2, '0');
  const gg = Math.round(clampByte(g)).toString(16).padStart(2, '0');
  const bb = Math.round(clampByte(b)).toString(16).padStart(2, '0');
  return `#${rr}${gg}${bb}`;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/** Deterministic PRNG (Mulberry32) so slider tweaks never cause flickering palettes */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fast sRGB -> linear lookup table (0..255 -> 0..1) */
const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/**
 * Exact sRGB (0..255) -> OKLab (L, a, b) conversion (Björn Ottosson).
 * Perceptually uniform Euclidean distance keeps skin, clothing, shadows,
 * and backgrounds cleanly separated during quantization.
 */
function rgbBytesToOklab(r: number, g: number, b: number): [number, number, number] {
  const lr = SRGB_TO_LINEAR[r];
  const lg = SRGB_TO_LINEAR[g];
  const lb = SRGB_TO_LINEAR[b];

  const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
  const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
  const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;

  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);

  return [
    0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_,
  ];
}

function oklabToRgbBytes(L: number, a: number, b: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;

  const toSrgb = (c: number) => {
    const v = c <= 0 ? 0 : c >= 1 ? 1 : c;
    return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  };

  return [
    clampByte(Math.round(toSrgb(lr) * 255)),
    clampByte(Math.round(toSrgb(lg) * 255)),
    clampByte(Math.round(toSrgb(lb) * 255)),
  ];
}

/**
 * Compute working canvas dimensions preserving aspect ratio
 * (equivalent to TouchDesigner Fit TOP)
 */
function getWorkingSize(imgW: number, imgH: number, maxDim: number): { w: number; h: number } {
  const scale = Math.min(1, maxDim / Math.max(imgW, imgH));
  return {
    w: Math.max(32, Math.round(imgW * scale)),
    h: Math.max(32, Math.round(imgH * scale)),
  };
}

/**
 * Level TOP equivalent: contrast + subtle saturation separation
 */
function applyLevelAndSaturation(src: Uint8ClampedArray, contrastAmount: number, saturationBoost: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(src.length);
  const cFactor = 1 + (contrastAmount / 100) * 0.65;
  const sFactor = 1 + saturationBoost;

  for (let i = 0; i < src.length; i += 4) {
    let r = (src[i] - 128) * cFactor + 128;
    let g = (src[i + 1] - 128) * cFactor + 128;
    let b = (src[i + 2] - 128) * cFactor + 128;

    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    r = luma + (r - luma) * sFactor;
    g = luma + (g - luma) * sFactor;
    b = luma + (b - luma) * sFactor;

    out[i] = clampByte(r);
    out[i + 1] = clampByte(g);
    out[i + 2] = clampByte(b);
    out[i + 3] = 255;
  }
  return out;
}

/**
 * Fast GLSL-style Kuwahara Filter TOP (optional painterly effect):
 * Splits pixel neighborhood into 4 quadrants, picks lowest variance quadrant.
 */
function applyKuwahara(src: Uint8ClampedArray, w: number, h: number, radius: number): Uint8ClampedArray {
  if (radius <= 0) return src;
  const r = Math.min(3, Math.round(radius));
  const out = new Uint8ClampedArray(src.length);

  const luma = new Float32Array(w * h);
  for (let i = 0, p = 0; i < src.length; i += 4, p++) {
    luma[p] = 0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2];
  }

  const qOffsets: Array<[number, number, number, number]> = [
    [-r, 0, -r, 0],
    [0, r, -r, 0],
    [-r, 0, 0, r],
    [0, r, 0, r],
  ];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let bestVar = Infinity;
      let bestR = 0;
      let bestG = 0;
      let bestB = 0;

      for (let q = 0; q < 4; q++) {
        const [dx0, dx1, dy0, dy1] = qOffsets[q];
        const xStart = Math.max(0, x + dx0);
        const xEnd = Math.min(w - 1, x + dx1);
        const yStart = Math.max(0, y + dy0);
        const yEnd = Math.min(h - 1, y + dy1);

        let sumL = 0;
        let sumL2 = 0;
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let count = 0;

        for (let yy = yStart; yy <= yEnd; yy++) {
          const rowOffset = yy * w;
          for (let xx = xStart; xx <= xEnd; xx++) {
            const p = rowOffset + xx;
            const i = p * 4;
            const l = luma[p];
            sumL += l;
            sumL2 += l * l;
            sumR += src[i];
            sumG += src[i + 1];
            sumB += src[i + 2];
            count++;
          }
        }

        const meanL = sumL / count;
        const variance = sumL2 / count - meanL * meanL;
        if (variance < bestVar) {
          bestVar = variance;
          bestR = sumR / count;
          bestG = sumG / count;
          bestB = sumB / count;
        }
      }

      const idx = (y * w + x) * 4;
      out[idx] = clampByte(bestR);
      out[idx + 1] = clampByte(bestG);
      out[idx + 2] = clampByte(bestB);
      out[idx + 3] = 255;
    }
  }
  return out;
}

/**
 * Edge-preserving Bilateral Filter with color-range LUT.
 * Smooths skin, noise, and JPEG artifacts without melting silhouettes or lineart.
 */
function applyBilateral(src: Uint8ClampedArray, w: number, h: number, strength: number): Uint8ClampedArray {
  if (strength <= 0) return src;
  const radius = strength > 65 ? 2 : 1;
  const sigmaColor = 10 + (strength / 100) * 34;
  const inv2SigmaC2 = 1 / (2 * sigmaColor * sigmaColor);

  const maxSqDist = 3 * 255 * 255;
  const lutLen = Math.ceil(maxSqDist / 16) + 1;
  const rangeLut = new Float32Array(lutLen);
  for (let i = 0; i < lutLen; i++) {
    rangeLut[i] = Math.exp(-(i * 16) * inv2SigmaC2);
  }

  const sigmaSpace = radius * 1.15;
  const inv2SigmaS2 = 1 / (2 * sigmaSpace * sigmaSpace);
  const spatialWeights: number[] = [];
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      spatialWeights.push(Math.exp(-(dx * dx + dy * dy) * inv2SigmaS2));
    }
  }

  const out = new Uint8ClampedArray(src.length);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const cIdx = (y * w + x) * 4;
      const cr = src[cIdx];
      const cg = src[cIdx + 1];
      const cb = src[cIdx + 2];

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumW = 0;
      let k = 0;

      for (let dy = -radius; dy <= radius; dy++) {
        const yy = Math.max(0, Math.min(h - 1, y + dy));
        const row = yy * w;
        for (let dx = -radius; dx <= radius; dx++) {
          const xx = Math.max(0, Math.min(w - 1, x + dx));
          const nIdx = (row + xx) * 4;
          const dr = src[nIdx] - cr;
          const dg = src[nIdx + 1] - cg;
          const db = src[nIdx + 2] - cb;
          const sq = dr * dr + dg * dg + db * db;
          const weight = spatialWeights[k++] * rangeLut[sq >> 4];
          sumR += src[nIdx] * weight;
          sumG += src[nIdx + 1] * weight;
          sumB += src[nIdx + 2] * weight;
          sumW += weight;
        }
      }

      out[cIdx] = clampByte(sumR / sumW);
      out[cIdx + 1] = clampByte(sumG / sumW);
      out[cIdx + 2] = clampByte(sumB / sumW);
      out[cIdx + 3] = 255;
    }
  }
  return out;
}

/**
 * Separable Gaussian blur for float scalar field (used by XDoG).
 */
function gaussianBlur1D(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  const radius = Math.max(1, Math.ceil(sigma * 2.2));
  const kernel = new Float32Array(radius * 2 + 1);
  const inv2s2 = 1 / (2 * sigma * sigma);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const val = Math.exp(-i * i * inv2s2);
    kernel[i + radius] = val;
    sum += val;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;

  const tmp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        const xx = Math.max(0, Math.min(w - 1, x + k));
        acc += src[row + xx] * kernel[k + radius];
      }
      tmp[row + x] = acc;
    }
  }

  const dst = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        const yy = Math.max(0, Math.min(h - 1, y + k));
        acc += tmp[yy * w + x] * kernel[k + radius];
      }
      dst[y * w + x] = acc;
    }
  }
  return dst;
}

/**
 * Compute structural gradient magnitude across RGB channels (0..~1)
 * so equal-luminance color silhouettes (e.g. red scarf on blue sky) are preserved.
 */
function computeColorGradient(rgba: Uint8ClampedArray, w: number, h: number): Float32Array {
  const grad = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idxL = (y * w + x - 1) * 4;
      const idxR = (y * w + x + 1) * 4;
      const idxU = ((y - 1) * w + x) * 4;
      const idxD = ((y + 1) * w + x) * 4;

      const drx = (rgba[idxR] - rgba[idxL]) / 255;
      const dgx = (rgba[idxR + 1] - rgba[idxL + 1]) / 255;
      const dbx = (rgba[idxR + 2] - rgba[idxL + 2]) / 255;

      const dry = (rgba[idxD] - rgba[idxU]) / 255;
      const dgy = (rgba[idxD + 1] - rgba[idxU + 1]) / 255;
      const dby = (rgba[idxD + 2] - rgba[idxU + 2]) / 255;

      const gR = Math.hypot(drx, dry);
      const gG = Math.hypot(dgx, dgy);
      const gB = Math.hypot(dbx, dby);
      grad[y * w + x] = Math.max(gR, gG, gB);
    }
  }
  return grad;
}

/**
 * Subtle directional gap-bridging for thin lineart without thickening solid blobs.
 * Fills a pixel only if ink appears on opposite sides along an axis.
 */
function bridgeThinInkGaps(mask: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(mask);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = row + x;
      if (mask[idx] === 1) continue;
      const n = mask[idx - w];
      const s = mask[idx + w];
      const l = mask[idx - 1];
      const r = mask[idx + 1];
      const nw = mask[idx - w - 1];
      const ne = mask[idx - w + 1];
      const sw = mask[idx + w - 1];
      const se = mask[idx + w + 1];

      // Only bridge 1-pixel breaks directly connecting two endpoints
      if (
        (n && s && !l && !r) ||
        (l && r && !n && !s) ||
        (nw && se && !ne && !sw && !n && !s && !l && !r) ||
        (ne && sw && !nw && !se && !n && !s && !l && !r)
      ) {
        out[idx] = 1;
      }
    }
  }
  return out;
}

/**
 * Zero-centered XDoG (Difference of Gaussians) + RGB Chroma Sobel ink extractor.
 *
 * Key structural fixes vs naive Edge TOP / old formula:
 * - Runs on the sharp pre-Kuwahara luminance & RGB so hands, eyes, and limbs survive.
 * - Zero-centered: diff = g1 - g2 (flat gray/black/white areas ALWAYS yield diff = 0 -> no false blobs).
 * - Multi-channel Sobel catches colored silhouettes even when luminance is identical.
 */
export function extractInkMask(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  threshold: number,
  strength: number,
  mode: VectorMode,
  colorGrad?: Float32Array,
): { mask: Uint8Array; preview: Uint8ClampedArray } {
  const n = w * h;
  const luma = new Float32Array(n);
  for (let i = 0, p = 0; i < rgba.length; i += 4, p++) {
    luma[p] = (0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]) / 255;
  }

  const sigma = mode === 'drawing' ? 0.72 : 0.95;
  const g1 = gaussianBlur1D(luma, w, h, sigma);
  const g2 = gaussianBlur1D(luma, w, h, sigma * 1.65);

  // Zero-centered dark-ridge threshold: higher slider `threshold` => more sensitive lines
  const sens = Math.max(0, Math.min(100, threshold)) / 100;
  const strengthNorm = Math.max(0, Math.min(100, strength)) / 100;

  // On flat surfaces diff === 0, so negative epsilon guarantees ZERO false fill on flat regions
  const dogEpsilon =
    mode === 'drawing'
      ? 0.008 + (1 - sens) * 0.036 - strengthNorm * 0.003
      : 0.014 + (1 - sens) * 0.044 - strengthNorm * 0.004;
  const clampedEps = Math.max(0.004, dogEpsilon);

  // Chroma Sobel threshold catches color-only silhouette transitions
  const chromaLimit =
    mode === 'drawing'
      ? 0.22 + (1 - sens) * 0.34
      : 0.24 + (1 - sens) * 0.36;

  // Luma Sobel threshold catches sharp light-to-dark silhouette edges
  const lumaSobelLimit =
    mode === 'drawing'
      ? 0.36 + (1 - sens) * 0.55
      : 0.42 + (1 - sens) * 0.58;

  const grad = colorGrad || computeColorGradient(rgba, w, h);
  let mask: Uint8Array = new Uint8Array(n);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      // Dark ridge detector: positive when neighborhood is brighter than center
      const diff = g1[idx] - g2[idx];
      let isInk = diff < -clampedEps;

      // Reinforce sharp structural silhouettes with Luma + RGB Chroma gradients
      if (!isInk && x > 0 && x < w - 1 && y > 0 && y < h - 1) {
        if (grad[idx] > chromaLimit) {
          isInk = true;
        } else {
          const gx =
            -g1[(y - 1) * w + (x - 1)] +
            g1[(y - 1) * w + (x + 1)] -
            2 * g1[y * w + (x - 1)] +
            2 * g1[y * w + (x + 1)] -
            g1[(y + 1) * w + (x - 1)] +
            g1[(y + 1) * w + (x + 1)];
          const gy =
            -g1[(y - 1) * w + (x - 1)] -
            2 * g1[(y - 1) * w + x] -
            g1[(y - 1) * w + (x + 1)] +
            g1[(y + 1) * w + (x - 1)] +
            2 * g1[(y + 1) * w + x] +
            g1[(y + 1) * w + (x + 1)];
          if (Math.hypot(gx, gy) > lumaSobelLimit) {
            isInk = true;
          }
        }
      }

      mask[idx] = isInk ? 1 : 0;
    }
  }

  // Reconnect tiny 1px broken line segments in Drawing/Anime mode
  if (mode === 'drawing' && strength > 25) {
    mask = bridgeThinInkGaps(mask, w, h);
  }

  const preview = new Uint8ClampedArray(n * 4);
  for (let idx = 0; idx < n; idx++) {
    const pv = mask[idx] === 1 ? 20 : 244;
    const pi = idx * 4;
    preview[pi] = pv;
    preview[pi + 1] = pv;
    preview[pi + 2] = pv;
    preview[pi + 3] = 255;
  }

  return { mask, preview };
}

/**
 * Edge-Aware OKLab K-Means++ Color Quantization.
 * - Uses perceptually uniform OKLab Euclidean distance (faster & far more accurate than RGB).
 * - True deterministic D²-weighted K-Means++ seeding prevents 1 noisy highlight pixel
 *   from stealing a palette slot away from skin, clothing, or hair.
 * - Edge-aware sampling gives structural boundary regions higher representation.
 * - Cleans isolated flat-area speckles while protecting thin high-gradient details.
 */
export function quantizeColors(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  kTarget: number,
  colorGrad?: Float32Array,
): { labels: Uint8Array; palette: Array<[number, number, number]>; preview: Uint8ClampedArray } {
  const totalPixels = w * h;
  const k = Math.max(2, Math.min(36, kTarget));
  const grad = colorGrad || computeColorGradient(rgba, w, h);

  // Convert full image to OKLab once (fast, 3 floats per pixel)
  const labL = new Float32Array(totalPixels);
  const labA = new Float32Array(totalPixels);
  const labB = new Float32Array(totalPixels);
  for (let p = 0; p < totalPixels; p++) {
    const i = p * 4;
    const [L, a, b] = rgbBytesToOklab(rgba[i], rgba[i + 1], rgba[i + 2]);
    labL[p] = L;
    labA[p] = a;
    labB[p] = b;
  }

  // Build uniform + edge-aware sample set (~14k max samples)
  const stride = Math.max(1, Math.floor(totalPixels / 12000));
  const sampleIndices: number[] = [];
  for (let p = 0; p < totalPixels; p += stride) {
    sampleIndices.push(p);
  }
  // Oversample subtle structural boundaries so thin features (scarves, skin edges, hair) survive
  const edgeStride = Math.max(1, Math.floor(stride * 0.6));
  for (let p = 0; p < totalPixels; p += edgeStride) {
    if (grad[p] > 0.14 && sampleIndices.length < 16500) {
      sampleIndices.push(p);
    }
  }

  const sc = sampleIndices.length;
  const sL = new Float32Array(sc);
  const sA = new Float32Array(sc);
  const sB = new Float32Array(sc);
  for (let i = 0; i < sc; i++) {
    const p = sampleIndices[i];
    sL[i] = labL[p];
    sA[i] = labA[p];
    sB[i] = labB[p];
  }

  // True deterministic D²-weighted K-Means++ initialization
  const rand = mulberry32(421337 + k * 97);
  const cL: number[] = [];
  const cA: number[] = [];
  const cB: number[] = [];

  const firstIdx = Math.min(sc - 1, Math.floor(rand() * sc));
  cL.push(sL[firstIdx]);
  cA.push(sA[firstIdx]);
  cB.push(sB[firstIdx]);

  const minDists = new Float32Array(sc).fill(Infinity);
  for (let c = 1; c < k; c++) {
    const lastL = cL[c - 1];
    const lastA = cA[c - 1];
    const lastB = cB[c - 1];
    let totalDist = 0;

    for (let i = 0; i < sc; i++) {
      const dL = sL[i] - lastL;
      const dA = sA[i] - lastA;
      const dB = sB[i] - lastB;
      const d = dL * dL + dA * dA + dB * dB;
      if (d < minDists[i]) minDists[i] = d;
      totalDist += minDists[i];
    }

    if (totalDist <= 1e-6) break;

    let target = rand() * totalDist;
    let chosen = 0;
    for (let i = 0; i < sc; i++) {
      target -= minDists[i];
      if (target <= 0) {
        chosen = i;
        break;
      }
    }
    cL.push(sL[chosen]);
    cA.push(sA[chosen]);
    cB.push(sB[chosen]);
  }

  const realK = cL.length;
  const sumL = new Float64Array(realK);
  const sumA = new Float64Array(realK);
  const sumB = new Float64Array(realK);
  const counts = new Int32Array(realK);

  // Lloyd refinement in OKLab (16 max iterations for tight convergence)
  const maxIter = 16;
  for (let iter = 0; iter < maxIter; iter++) {
    sumL.fill(0);
    sumA.fill(0);
    sumB.fill(0);
    counts.fill(0);

    for (let i = 0; i < sc; i++) {
      const L = sL[i];
      const a = sA[i];
      const b = sB[i];
      let bestC = 0;
      let bestD = Infinity;
      for (let c = 0; c < realK; c++) {
        const dL = L - cL[c];
        const dA = a - cA[c];
        const dB = b - cB[c];
        const d = dL * dL + dA * dA + dB * dB;
        if (d < bestD) {
          bestD = d;
          bestC = c;
        }
      }
      sumL[bestC] += L;
      sumA[bestC] += a;
      sumB[bestC] += b;
      counts[bestC]++;
    }

    let maxShift = 0;
    for (let c = 0; c < realK; c++) {
      if (counts[c] > 0) {
        const nL = sumL[c] / counts[c];
        const nA = sumA[c] / counts[c];
        const nB = sumB[c] / counts[c];
        const shift = Math.abs(nL - cL[c]) + Math.abs(nA - cA[c]) + Math.abs(nB - cB[c]);
        if (shift > maxShift) maxShift = shift;
        cL[c] = nL;
        cA[c] = nA;
        cB[c] = nB;
      }
    }
    if (maxShift < 0.0025) break;
  }

  // Convert final centroids back to sRGB bytes
  const palette: Array<[number, number, number]> = [];
  for (let c = 0; c < realK; c++) {
    palette.push(oklabToRgbBytes(cL[c], cA[c], cB[c]));
  }

  // Assign every pixel in OKLab
  const labels = new Uint8Array(totalPixels);
  for (let p = 0; p < totalPixels; p++) {
    const L = labL[p];
    const a = labA[p];
    const b = labB[p];
    let bestC = 0;
    let bestD = Infinity;
    for (let c = 0; c < realK; c++) {
      const dL = L - cL[c];
      const dA = a - cA[c];
      const dB = b - cB[c];
      const d = dL * dL + dA * dA + dB * dB;
      if (d < bestD) {
        bestD = d;
        bestC = c;
      }
    }
    labels[p] = bestC;
  }

  // 2-pass edge-aware speckle cleanup: eliminates flat-area noise without erasing thin eyes/fingers/lines
  let curr = labels;
  for (let pass = 0; pass < 2; pass++) {
    const next = new Uint8Array(curr);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const idx = row + x;
        const center = curr[idx];
        const n0 = curr[idx - w];
        const n1 = curr[idx + w];
        const n2 = curr[idx - 1];
        const n3 = curr[idx + 1];

        let sameCount = 0;
        if (n0 === center) sameCount++;
        if (n1 === center) sameCount++;
        if (n2 === center) sameCount++;
        if (n3 === center) sameCount++;

        // Isolated pixel (0 cardinal neighbors) or flat-region speckle (1 neighbor & low structural edge)
        const isNoise = sameCount === 0 || (sameCount === 1 && pass === 0 && grad[idx] < 0.16);
        if (isNoise) {
          // Pick dominant cardinal neighbor
          if (n0 === n1 || n0 === n2 || n0 === n3) next[idx] = n0;
          else if (n1 === n2 || n1 === n3) next[idx] = n1;
          else if (n2 === n3) next[idx] = n2;
          else if (sameCount === 0) next[idx] = n0;
        }
      }
    }
    curr = next;
  }

  // Build preview image
  const preview = new Uint8ClampedArray(rgba.length);
  for (let p = 0; p < totalPixels; p++) {
    const c = palette[curr[p]];
    const i = p * 4;
    preview[i] = c[0];
    preview[i + 1] = c[1];
    preview[i + 2] = c[2];
    preview[i + 3] = 255;
  }

  return { labels: curr, palette, preview };
}

/**
 * Exact closed-loop Marching Squares contour extractor on a 1px zero-padded binary mask.
 * Uses doubled integer coordinates for edge midpoints so chaining has zero floating-point gaps.
 */
export function traceContours(mask: Uint8Array, w: number, h: number): Point[][] {
  const pw = w + 2;
  const ph = h + 2;
  const padded = new Uint8Array(pw * ph);
  for (let y = 0; y < h; y++) {
    const srcRow = y * w;
    const dstRow = (y + 1) * pw + 1;
    for (let x = 0; x < w; x++) {
      padded[dstRow + x] = mask[srcRow + x];
    }
  }

  const stride = pw * 2 + 2;
  const edges = new Map<number, number[]>();

  const addSeg = (x1: number, y1: number, x2: number, y2: number) => {
    const k1 = y1 * stride + x1;
    const k2 = y2 * stride + x2;
    const list = edges.get(k1);
    if (list) list.push(k2);
    else edges.set(k1, [k2]);
  };

  for (let y = 0; y < ph - 1; y++) {
    const r0 = y * pw;
    const r1 = (y + 1) * pw;
    for (let x = 0; x < pw - 1; x++) {
      const tl = padded[r0 + x];
      const tr = padded[r0 + x + 1];
      const br = padded[r1 + x + 1];
      const bl = padded[r1 + x];
      const code = (tl << 3) | (tr << 2) | (br << 1) | bl;
      if (code === 0 || code === 15) continue;

      const tx = 2 * x + 1;
      const ty = 2 * y;
      const rx = 2 * x + 2;
      const ry = 2 * y + 1;
      const bx = 2 * x + 1;
      const by = 2 * y + 2;
      const lx = 2 * x;
      const ly = 2 * y + 1;

      switch (code) {
        case 1:
          addSeg(bx, by, lx, ly);
          break;
        case 2:
          addSeg(rx, ry, bx, by);
          break;
        case 3:
          addSeg(rx, ry, lx, ly);
          break;
        case 4:
          addSeg(tx, ty, rx, ry);
          break;
        case 5:
          addSeg(tx, ty, lx, ly);
          addSeg(bx, by, rx, ry);
          break;
        case 6:
          addSeg(tx, ty, bx, by);
          break;
        case 7:
          addSeg(tx, ty, lx, ly);
          break;
        case 8:
          addSeg(lx, ly, tx, ty);
          break;
        case 9:
          addSeg(bx, by, tx, ty);
          break;
        case 10:
          addSeg(rx, ry, tx, ty);
          addSeg(lx, ly, bx, by);
          break;
        case 11:
          addSeg(rx, ry, tx, ty);
          break;
        case 12:
          addSeg(lx, ly, rx, ry);
          break;
        case 13:
          addSeg(bx, by, rx, ry);
          break;
        case 14:
          addSeg(lx, ly, bx, by);
          break;
      }
    }
  }

  const loops: Point[][] = [];
  for (const [startKey, startTargets] of edges) {
    while (startTargets.length > 0) {
      const loop: Point[] = [];
      let curr = startKey;
      let next = startTargets.pop()!;

      loop.push({
        x: (curr % stride) / 2 - 0.5,
        y: Math.floor(curr / stride) / 2 - 0.5,
      });

      let guard = 0;
      const maxSteps = pw * ph;
      while (next !== startKey && guard++ < maxSteps) {
        loop.push({
          x: (next % stride) / 2 - 0.5,
          y: Math.floor(next / stride) / 2 - 0.5,
        });
        const targets = edges.get(next);
        if (!targets || targets.length === 0) break;
        curr = next;
        next = targets.pop()!;
      }

      if (loop.length >= 4 && next === startKey) {
        loops.push(loop);
      }
    }
  }

  return loops;
}

/**
 * Signed area via Shoelace formula (magnitude = region area in px²)
 */
function polygonArea(pts: Point[]): number {
  let sum = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) * 0.5;
}

/**
 * Curvature-adaptive Ramer-Douglas-Peucker simplification for closed polygons.
 * Uses stricter tolerance at sharp bends/articulations (wrists, elbows, chin, hands, eyes)
 * and fuller simplification along straight/flat stretches.
 */
export function simplifyClosedPolygon(pts: Point[], epsilon: number): Point[] {
  const n = pts.length;
  if (n <= 5 || epsilon <= 0.05) return pts;

  // Measure local curvature on a 2-step chord to ignore 1px staircase jitter
  const highCurv = new Uint8Array(n);
  const step = Math.min(3, Math.max(1, Math.floor(n / 12)));
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - step + n) % n];
    const curr = pts[i];
    const next = pts[(i + step) % n];
    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 > 0 && l2 > 0) {
      const dot = (v1x * v2x + v1y * v2y) / (l1 * l2);
      // Turn > ~38 degrees marks a structurally important bend/joint
      if (dot < 0.78) {
        highCurv[i] = 1;
      }
    }
  }

  // Split closed loop at farthest point from index 0
  let maxDist = -1;
  let splitIdx = 0;
  const p0 = pts[0];
  for (let i = 1; i < n; i++) {
    const d = (pts[i].x - p0.x) ** 2 + (pts[i].y - p0.y) ** 2;
    if (d > maxDist) {
      maxDist = d;
      splitIdx = i;
    }
  }

  const rdp = (start: number, end: number, isWrapped: boolean): number[] => {
    const count = isWrapped ? n - start + end + 1 : end - start + 1;
    if (count <= 2) {
      return isWrapped ? [start, end] : [start, end];
    }

    const a = pts[start];
    const b = pts[end];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;

    let dMax = 0;
    let maxIdx = -1;
    let maxEffRatio = 0;

    for (let offset = 1; offset < count - 1; offset++) {
      const idx = (start + offset) % n;
      const p = pts[idx];
      let dist = 0;
      if (lenSq === 0) {
        dist = Math.hypot(p.x - a.x, p.y - a.y);
      } else {
        const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
        dist = Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
      }

      // Reduce effective tolerance by 55% at high-curvature bends/joints
      const localEps = highCurv[idx] ? epsilon * 0.45 : epsilon;
      const ratio = dist / localEps;
      if (ratio > maxEffRatio) {
        maxEffRatio = ratio;
        dMax = dist;
        maxIdx = idx;
      }
    }

    if (maxEffRatio > 1 && maxIdx !== -1 && dMax > 0.05) {
      const leftWrapped = isWrapped && maxIdx < start;
      const rightWrapped = isWrapped && maxIdx >= start;
      const left = rdp(start, maxIdx, leftWrapped);
      const right = rdp(maxIdx, end, rightWrapped);
      return left.slice(0, -1).concat(right);
    }

    return [start, end];
  };

  const part1 = rdp(0, splitIdx, false);
  const part2 = rdp(splitIdx, 0, true);
  const mergedIdx = part1.slice(0, -1).concat(part2.slice(0, -1));
  return mergedIdx.length >= 3 ? mergedIdx.map((i) => pts[i]) : pts;
}

/**
 * Corner-preserving smooth closed Bézier path builder
 * (mirrors TouchDesigner Trace SOP "Smooth Shapes" + "Corner Delta")
 */
function buildSmoothClosedPath(pts: Point[], smoothFactor: number, cornerDeg: number): { d: string; nodes: number } {
  const n = pts.length;
  if (n < 3) return { d: '', nodes: 0 };

  if (smoothFactor <= 0.05) {
    let d = `M${round1(pts[0].x)},${round1(pts[0].y)}`;
    for (let i = 1; i < n; i++) {
      d += `L${round1(pts[i].x)},${round1(pts[i].y)}`;
    }
    return { d: d + 'Z', nodes: n };
  }

  const cornerCos = Math.cos(((180 - cornerDeg) * Math.PI) / 180);
  const isCorner: boolean[] = new Array(n).fill(false);

  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n];
    const curr = pts[i];
    const next = pts[(i + 1) % n];
    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 > 0 && l2 > 0) {
      const dot = (v1x * v2x + v1y * v2y) / (l1 * l2);
      if (dot < cornerCos) {
        isCorner[i] = true;
      }
    }
  }

  const startPrev = pts[n - 1];
  const startCurr = pts[0];
  const startMidX = isCorner[0] ? startCurr.x : (startPrev.x + startCurr.x) * 0.5;
  const startMidY = isCorner[0] ? startCurr.y : (startPrev.y + startCurr.y) * 0.5;

  let d = `M${round1(startMidX)},${round1(startMidY)}`;
  const pull = Math.max(0.25, Math.min(1, smoothFactor));

  for (let i = 0; i < n; i++) {
    const curr = pts[i];
    const next = pts[(i + 1) % n];
    const midX = (curr.x + next.x) * 0.5;
    const midY = (curr.y + next.y) * 0.5;

    if (isCorner[i]) {
      d += `L${round1(curr.x)},${round1(curr.y)}`;
      if (!isCorner[(i + 1) % n]) {
        d += `L${round1(midX)},${round1(midY)}`;
      }
    } else {
      const cx = midX + (curr.x - midX) * pull;
      const cy = midY + (curr.y - midY) * pull;
      const tx = isCorner[(i + 1) % n] ? next.x : midX;
      const ty = isCorner[(i + 1) % n] ? next.y : midY;
      d += `Q${round1(cx)},${round1(cy)} ${round1(tx)},${round1(ty)}`;
    }
  }

  return { d: d + 'Z', nodes: n };
}

export interface VectorizeRawOutput {
  svg: string;
  wireframeSvg: string;
  width: number;
  height: number;
  pathCount: number;
  nodeCount: number;
  byteSize: number;
  durationMs: number;
  palette: string[];
  hasTransparency: boolean;
  filteredRgba: Uint8ClampedArray;
  quantizedRgba: Uint8ClampedArray;
  edgesRgba: Uint8ClampedArray;
}

export function rgbaToDataUrl(rgba: Uint8ClampedArray, w: number, h: number): string {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  const safeCopy = new Uint8ClampedArray(rgba);
  const imgData = new ImageData(safeCopy, w, h);
  ctx.putImageData(imgData, 0, 0);
  return canvas.toDataURL('image/png');
}

/**
 * Draw source image to working size while keeping its real alpha channel intact.
 */
export function extractImagePixels(
  image: HTMLImageElement,
  maxDim: number,
): { raw: Uint8ClampedArray; w: number; h: number } {
  const { w, h } = getWorkingSize(
    image.naturalWidth || image.width,
    image.naturalHeight || image.height,
    maxDim,
  );
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('Canvas 2D context unavailable');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(image, 0, 0, w, h);
  return { raw: ctx.getImageData(0, 0, w, h).data, w, h };
}

/**
 * Pure, DOM-free vectorization pipeline safe to run inside a Web Worker.
 *
 * Structural order:
 * 1. Detect real transparency (alpha) and composite RGB over white for clean edge math.
 * 2. Compute structural gradient + zero-centered XDoG ink directly on sharp pre-Kuwahara input.
 * 3. Smooth colors with Bilateral (+ optional Kuwahara) for clean regions.
 * 4. Quantize in perceptual OKLab with edge-aware D²-weighted K-Means++.
 * 5. Trace closed loops with curvature-adaptive RDP and corner-preserving Bézier curves.
 */
export function vectorizePixelData(
  raw: Uint8ClampedArray,
  w: number,
  h: number,
  params: VectorizeParams,
): VectorizeRawOutput {
  const t0 = performance.now();
  const totalPixels = w * h;

  // Detect real transparency and build a clean RGB-over-white buffer so halos don't turn black
  let hasTransparency = false;
  const opaqueMask = new Uint8Array(totalPixels);
  const rgbOnWhite = new Uint8ClampedArray(raw.length);
  for (let p = 0; p < totalPixels; p++) {
    const i = p * 4;
    const a = raw[i + 3];
    if (a < 245) hasTransparency = true;
    opaqueMask[p] = a >= 24 ? 1 : 0;

    if (a >= 255) {
      rgbOnWhite[i] = raw[i];
      rgbOnWhite[i + 1] = raw[i + 1];
      rgbOnWhite[i + 2] = raw[i + 2];
    } else {
      const alpha = a / 255;
      rgbOnWhite[i] = Math.round(raw[i] * alpha + 255 * (1 - alpha));
      rgbOnWhite[i + 1] = Math.round(raw[i + 1] * alpha + 255 * (1 - alpha));
      rgbOnWhite[i + 2] = Math.round(raw[i + 2] * alpha + 255 * (1 - alpha));
    }
    rgbOnWhite[i + 3] = 255;
  }

  // Stage 0: Compute color gradient & extract structural ink BEFORE destructive smoothing (Kuwahara)
  const rawGrad = computeColorGradient(rgbOnWhite, w, h);
  const inkInput =
    params.mode === 'drawing' ? applyBilateral(rgbOnWhite, w, h, Math.min(20, params.smoothness)) : rgbOnWhite;
  const { mask: inkMask, preview: edgesPreview } = extractInkMask(
    inkInput,
    w,
    h,
    params.edgeThreshold,
    params.edgeStrength,
    params.mode,
    rawGrad,
  );

  // Clip ink outside transparent cutouts
  if (hasTransparency) {
    for (let p = 0; p < totalPixels; p++) {
      if (opaqueMask[p] === 0) {
        inkMask[p] = 0;
        const pi = p * 4;
        edgesPreview[pi] = 244;
        edgesPreview[pi + 1] = 244;
        edgesPreview[pi + 2] = 244;
        edgesPreview[pi + 3] = 0;
      }
    }
  }

  // Stage 1: Level + Pre-Filter (Bilateral + optional Kuwahara TOP)
  const satBoost = params.mode === 'drawing' ? 0.12 : 0.06;
  let filtered = applyLevelAndSaturation(rgbOnWhite, params.contrast, satBoost);
  if (params.smoothness > 0) {
    filtered = applyBilateral(filtered, w, h, params.smoothness);
  }
  if (params.kuwaharaRadius > 0 && params.outputStyle !== 'lineart') {
    filtered = applyKuwahara(filtered, w, h, params.kuwaharaRadius);
  }

  // Stage 2: Edge-Aware OKLab K-Means++ Quantization
  const { labels, palette, preview: quantizedPreview } = quantizeColors(
    filtered,
    w,
    h,
    params.colors,
    rawGrad,
  );

  // Preserve real alpha channel in stage previews
  if (hasTransparency) {
    for (let p = 0; p < totalPixels; p++) {
      if (opaqueMask[p] === 0) {
        const i = p * 4;
        filtered[i + 3] = 0;
        quantizedPreview[i + 3] = 0;
      }
    }
  }

  // Stage 3: Hierarchical Trace SOP -> SVG
  const pathElements: string[] = [];
  const wireframeElements: string[] = [];
  let pathCount = 0;
  let nodeCount = 0;

  const layerCounts = new Int32Array(palette.length);
  for (let p = 0; p < totalPixels; p++) {
    if (!hasTransparency || opaqueMask[p] === 1) {
      layerCounts[labels[p]]++;
    }
  }

  const orderedLayers = palette
    .map((rgb, idx) => ({ idx, hex: rgbToHex(rgb[0], rgb[1], rgb[2]), area: layerCounts[idx] }))
    .filter((l) => l.area > 0)
    .sort((a, b) => b.area - a.area);

  const exportPalette = orderedLayers.map((l) => l.hex);

  if (params.outputStyle !== 'lineart') {
    // Only emit an opaque background rect when the image itself is opaque
    const useBgRect = orderedLayers.length > 0 && params.gapSeal && !hasTransparency;
    if (useBgRect) {
      pathElements.push(`<rect width="${w}" height="${h}" fill="${orderedLayers[0].hex}" />`);
    }

    const maskBuf = new Uint8Array(totalPixels);
    for (let li = 0; li < orderedLayers.length; li++) {
      const layer = orderedLayers[li];
      if (li === 0 && useBgRect) continue;

      const targetIdx = layer.idx;
      if (hasTransparency) {
        for (let p = 0; p < totalPixels; p++) {
          maskBuf[p] = opaqueMask[p] === 1 && labels[p] === targetIdx ? 1 : 0;
        }
      } else {
        for (let p = 0; p < totalPixels; p++) {
          maskBuf[p] = labels[p] === targetIdx ? 1 : 0;
        }
      }

      const rawLoops = traceContours(maskBuf, w, h);
      const dParts: string[] = [];

      for (let i = 0; i < rawLoops.length; i++) {
        const area = polygonArea(rawLoops[i]);
        if (area < params.minArea) continue;

        const simplified = simplifyClosedPolygon(rawLoops[i], params.simplify);
        const { d, nodes } = buildSmoothClosedPath(simplified, params.curveSmooth, params.cornerAngle);
        if (d) {
          dParts.push(d);
          nodeCount += nodes;
        }
      }

      if (dParts.length > 0) {
        const combinedD = dParts.join(' ');
        const strokeAttr = params.gapSeal
          ? ` stroke="${layer.hex}" stroke-width="0.6" stroke-linejoin="round"`
          : '';
        pathElements.push(`<path d="${combinedD}" fill="${layer.hex}" fill-rule="evenodd"${strokeAttr} />`);
        wireframeElements.push(
          `<path d="${combinedD}" fill="none" stroke="${layer.hex}" stroke-width="0.9" stroke-linejoin="round" stroke-opacity="0.95" />`,
        );
        pathCount += dParts.length;
      }
    }
  }

  // Structural XDoG / Sobel Contour Overlay
  if (params.outputStyle === 'lineart' || (params.outputStyle === 'color-ink' && params.edgeStrength > 0)) {
    const inkLoops = traceContours(inkMask, w, h);
    const inkParts: string[] = [];
    const inkMinArea =
      params.outputStyle === 'lineart'
        ? Math.max(1.5, params.minArea * 0.35)
        : Math.max(2, params.minArea * 0.45);
    const inkSimplify = Math.max(0.32, params.simplify * 0.68);
    const inkOpacity =
      params.outputStyle === 'lineart'
        ? 1
        : Math.min(0.95, 0.22 + (params.edgeStrength / 100) * 0.73);

    for (let i = 0; i < inkLoops.length; i++) {
      if (polygonArea(inkLoops[i]) < inkMinArea) continue;
      const simplified = simplifyClosedPolygon(inkLoops[i], inkSimplify);
      const { d, nodes } = buildSmoothClosedPath(simplified, params.curveSmooth, params.cornerAngle);
      if (d) {
        inkParts.push(d);
        nodeCount += nodes;
      }
    }

    if (inkParts.length > 0) {
      const dInk = inkParts.join(' ');
      if (params.outputStyle === 'lineart' && !hasTransparency) {
        pathElements.push(`<rect width="${w}" height="${h}" fill="#F6F5F2" />`);
      }
      pathElements.push(
        `<path d="${dInk}" fill="${params.inkColor}" fill-rule="evenodd" fill-opacity="${inkOpacity.toFixed(2)}" />`,
      );
      wireframeElements.push(
        `<path d="${dInk}" fill="none" stroke="#E05A2B" stroke-width="0.85" stroke-linejoin="round" />`,
      );
      pathCount += inkParts.length;
    }
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" shape-rendering="geometricPrecision">\n  ${pathElements.join('\n  ')}\n</svg>`;
  const wireframeSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">\n  <rect width="${w}" height="${h}" fill="#0D0E11" />\n  ${wireframeElements.join('\n  ')}\n</svg>`;

  const byteSize = typeof Blob !== 'undefined' ? new Blob([svg]).size : svg.length;
  const durationMs = Math.round(performance.now() - t0);

  return {
    svg,
    wireframeSvg,
    width: w,
    height: h,
    pathCount,
    nodeCount,
    byteSize,
    durationMs,
    palette: exportPalette,
    hasTransparency,
    filteredRgba: filtered,
    quantizedRgba: quantizedPreview,
    edgesRgba: edgesPreview,
  };
}

/**
 * Synchronous convenience wrapper (fallback when Web Worker is unavailable).
 */
export function vectorizeImage(image: HTMLImageElement, params: VectorizeParams): VectorizeResult {
  const { raw, w, h } = extractImagePixels(image, params.resolution);
  const out = vectorizePixelData(raw, w, h, params);
  return {
    svg: out.svg,
    wireframeSvg: out.wireframeSvg,
    width: out.width,
    height: out.height,
    pathCount: out.pathCount,
    nodeCount: out.nodeCount,
    byteSize: out.byteSize,
    durationMs: out.durationMs,
    palette: out.palette,
    stages: {
      original: rgbaToDataUrl(raw, w, h),
      filtered: rgbaToDataUrl(out.filteredRgba, w, h),
      quantized: rgbaToDataUrl(out.quantizedRgba, w, h),
      edges: rgbaToDataUrl(out.edgesRgba, w, h),
    },
  };
}
