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
  /** Painterly Kuwahara radius (0..3), ideal for Photo posterization */
  kuwaharaRadius: number;
  /** Contrast boost before quantization (0..100) */
  contrast: number;
  /** XDoG ink threshold sensitivity (0..100) */
  edgeThreshold: number;
  /** XDoG sharpness / ink weight (0..100) */
  edgeStrength: number;
  /** RDP polygon simplification tolerance (0.3..3.5) */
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
    outputStyle: 'color',
    resolution: 480,
    colors: 16,
    smoothness: 60,
    kuwaharaRadius: 2,
    contrast: 16,
    edgeThreshold: 48,
    edgeStrength: 35,
    simplify: 1.0,
    minArea: 14,
    curveSmooth: 0.72,
    cornerAngle: 115,
    gapSeal: true,
    inkColor: '#171514',
  },
  drawing: {
    mode: 'drawing',
    outputStyle: 'color-ink',
    resolution: 560,
    colors: 12,
    smoothness: 28,
    kuwaharaRadius: 0,
    contrast: 26,
    edgeThreshold: 56,
    edgeStrength: 78,
    simplify: 0.75,
    minArea: 5,
    curveSmooth: 0.65,
    cornerAngle: 72,
    gapSeal: true,
    inkColor: '#14151A',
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
  const cFactor = 1 + (contrastAmount / 100) * 0.75;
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
 * Fast GLSL-style Kuwahara Filter TOP:
 * Splits pixel neighborhood into 4 quadrants, picks lowest variance quadrant
 * so gradients become painterly flat regions while preserving crisp borders.
 */
function applyKuwahara(src: Uint8ClampedArray, w: number, h: number, radius: number): Uint8ClampedArray {
  if (radius <= 0) return src;
  const r = Math.min(3, Math.round(radius));
  const out = new Uint8ClampedArray(src.length);

  // Precompute luminance once for variance speed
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
 * Smooths skin, noise, and JPEG artifacts without melting cel-shaded outlines.
 */
function applyBilateral(src: Uint8ClampedArray, w: number, h: number, strength: number): Uint8ClampedArray {
  if (strength <= 0) return src;
  const radius = strength > 55 ? 2 : 1;
  const sigmaColor = 14 + (strength / 100) * 42;
  const inv2SigmaC2 = 1 / (2 * sigmaColor * sigmaColor);

  // Precompute range weight LUT for summed squared RGB delta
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
 * Separable Gaussian blur for float luminance field (used by XDoG).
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
 * XDoG (eXtended Difference of Gaussians) + Sobel ink detector:
 * Produces clean single-line ink contours instead of Edge TOP's double outlines.
 */
function extractInkMask(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  threshold: number,
  strength: number,
  mode: VectorMode,
): { mask: Uint8Array; preview: Uint8ClampedArray } {
  const n = w * h;
  const luma = new Float32Array(n);
  for (let i = 0, p = 0; i < rgba.length; i += 4, p++) {
    luma[p] = (0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]) / 255;
  }

  const sigma = mode === 'drawing' ? 0.8 : 1.0;
  const g1 = gaussianBlur1D(luma, w, h, sigma);
  const g2 = gaussianBlur1D(luma, w, h, sigma * 1.65);

  const pGain = mode === 'drawing' ? 18 + (strength / 100) * 28 : 10 + (strength / 100) * 22;
  const epsilon = 0.015 + ((100 - threshold) / 100) * 0.085;
  const sobelLimit = 0.16 + ((100 - threshold) / 100) * 0.42;

  const mask = new Uint8Array(n);
  const preview = new Uint8ClampedArray(n * 4);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const dog = (1 + pGain) * g1[idx] - pGain * g2[idx];
      let isInk = dog < 1 - epsilon;

      // Reinforce crisp boundaries with Sobel magnitude in Drawing mode
      if (!isInk && x > 0 && x < w - 1 && y > 0 && y < h - 1) {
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
        const mag = Math.hypot(gx, gy);
        if (mag > sobelLimit) {
          isInk = true;
        }
      }

      // Guard against solid dark fill swallowing shadows in Photo mode
      if (isInk && mode === 'photo' && luma[idx] < 0.08) {
        isInk = false;
      }

      const v = isInk ? 1 : 0;
      mask[idx] = v;

      const pv = isInk ? 20 : 244;
      const pi = idx * 4;
      preview[pi] = pv;
      preview[pi + 1] = pv;
      preview[pi + 2] = pv;
      preview[pi + 3] = 255;
    }
  }

  return { mask, preview };
}

/**
 * Perceptual color distance squared (emphasizes luminance + strong chroma shifts)
 */
function colorDistSq(
  r1: number,
  g1: number,
  b1: number,
  r2: number,
  g2: number,
  b2: number,
): number {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  const rMean = 0.5 * (r1 + r2);
  return (2 + rMean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rMean) / 256) * db * db;
}

/**
 * Deterministic K-Means++ Color Quantization (Lookup TOP equivalent upgraded to adaptive palette)
 */
function quantizeColors(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  kTarget: number,
): { labels: Uint8Array; palette: Array<[number, number, number]>; preview: Uint8ClampedArray } {
  const totalPixels = w * h;
  const k = Math.max(2, Math.min(36, kTarget));

  // Subsample evenly for fast deterministic centroid clustering
  const stride = Math.max(1, Math.floor(totalPixels / 11000));
  const sampleCount = Math.ceil(totalPixels / stride);
  const sR = new Float32Array(sampleCount);
  const sG = new Float32Array(sampleCount);
  const sB = new Float32Array(sampleCount);
  let sc = 0;
  for (let p = 0; p < totalPixels; p += stride) {
    const i = p * 4;
    sR[sc] = rgba[i];
    sG[sc] = rgba[i + 1];
    sB[sc] = rgba[i + 2];
    sc++;
  }

  // Deterministic farthest-point K-Means++ initialization
  const centroids: Array<[number, number, number]> = [];
  // Seed with median-ish bright/dark average sample
  let startIdx = Math.floor(sc / 2);
  centroids.push([sR[startIdx], sG[startIdx], sB[startIdx]]);

  const minDists = new Float32Array(sc).fill(Infinity);
  for (let c = 1; c < k; c++) {
    const last = centroids[c - 1];
    let bestIdx = 0;
    let bestScore = -1;

    for (let i = 0; i < sc; i++) {
      const d = colorDistSq(sR[i], sG[i], sB[i], last[0], last[1], last[2]);
      if (d < minDists[i]) minDists[i] = d;
      if (minDists[i] > bestScore) {
        bestScore = minDists[i];
        bestIdx = i;
      }
    }
    if (bestScore <= 1) break;
    centroids.push([sR[bestIdx], sG[bestIdx], sB[bestIdx]]);
  }

  const realK = centroids.length;
  const sumR = new Float64Array(realK);
  const sumG = new Float64Array(realK);
  const sumB = new Float64Array(realK);
  const counts = new Int32Array(realK);

  // Lloyd refinement iterations on samples
  const maxIter = 9;
  for (let iter = 0; iter < maxIter; iter++) {
    sumR.fill(0);
    sumG.fill(0);
    sumB.fill(0);
    counts.fill(0);

    for (let i = 0; i < sc; i++) {
      const r = sR[i];
      const g = sG[i];
      const b = sB[i];
      let bestC = 0;
      let bestD = Infinity;
      for (let c = 0; c < realK; c++) {
        const d = colorDistSq(r, g, b, centroids[c][0], centroids[c][1], centroids[c][2]);
        if (d < bestD) {
          bestD = d;
          bestC = c;
        }
      }
      sumR[bestC] += r;
      sumG[bestC] += g;
      sumB[bestC] += b;
      counts[bestC]++;
    }

    let maxShift = 0;
    for (let c = 0; c < realK; c++) {
      if (counts[c] > 0) {
        const nr = sumR[c] / counts[c];
        const ng = sumG[c] / counts[c];
        const nb = sumB[c] / counts[c];
        const shift = Math.abs(nr - centroids[c][0]) + Math.abs(ng - centroids[c][1]) + Math.abs(nb - centroids[c][2]);
        if (shift > maxShift) maxShift = shift;
        centroids[c] = [nr, ng, nb];
      }
    }
    if (maxShift < 1.2) break;
  }

  // Assign every pixel to nearest centroid
  const labels = new Uint8Array(totalPixels);
  for (let p = 0; p < totalPixels; p++) {
    const i = p * 4;
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    let bestC = 0;
    let bestD = Infinity;
    for (let c = 0; c < realK; c++) {
      const d = colorDistSq(r, g, b, centroids[c][0], centroids[c][1], centroids[c][2]);
      if (d < bestD) {
        bestD = d;
        bestC = c;
      }
    }
    labels[p] = bestC;
  }

  // Light 3x3 majority-vote speckle cleanup (Clean SOP equivalent)
  const cleaned = new Uint8Array(labels);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const center = labels[row + x];
      const n0 = labels[row - w + x];
      const n1 = labels[row + w + x];
      const n2 = labels[row + x - 1];
      const n3 = labels[row + x + 1];
      if (n0 !== center && n1 !== center && n2 !== center && n3 !== center) {
        // Isolated 1-pixel noise speck: replace with dominant neighbor
        if (n0 === n1 || n0 === n2 || n0 === n3) cleaned[row + x] = n0;
        else if (n1 === n2 || n1 === n3) cleaned[row + x] = n1;
        else if (n2 === n3) cleaned[row + x] = n2;
        else cleaned[row + x] = n0;
      }
    }
  }

  // Build preview image
  const preview = new Uint8ClampedArray(rgba.length);
  for (let p = 0; p < totalPixels; p++) {
    const c = centroids[cleaned[p]];
    const i = p * 4;
    preview[i] = Math.round(c[0]);
    preview[i + 1] = Math.round(c[1]);
    preview[i + 2] = Math.round(c[2]);
    preview[i + 3] = 255;
  }

  return { labels: cleaned, palette: centroids, preview };
}

/**
 * Exact closed-loop Marching Squares contour extractor on a 1px zero-padded binary mask.
 * Uses doubled integer coordinates for edge midpoints so chaining has zero floating-point gaps.
 */
function traceContours(mask: Uint8Array, w: number, h: number): Point[][] {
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
  // Adjacency map: startKey -> list of endKeys
  const edges = new Map<number, number[]>();

  const addSeg = (x1: number, y1: number, x2: number, y2: number) => {
    const k1 = y1 * stride + x1;
    const k2 = y2 * stride + x2;
    const list = edges.get(k1);
    if (list) list.push(k2);
    else edges.set(k1, [k2]);
  };

  // Consistent winding keeping foreground on the right of each directed segment:
  // Edges in doubled cell coordinates:
  // Top = (2x+1, 2y), Right = (2x+2, 2y+1), Bottom = (2x+1, 2y+2), Left = (2x, 2y+1)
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
 * Ramer-Douglas-Peucker simplification for closed polygons
 */
function simplifyClosedPolygon(pts: Point[], epsilon: number): Point[] {
  if (pts.length <= 5 || epsilon <= 0.05) return pts;

  // Split closed loop at farthest point from index 0
  let maxDist = -1;
  let splitIdx = 0;
  const p0 = pts[0];
  for (let i = 1; i < pts.length; i++) {
    const d = (pts[i].x - p0.x) ** 2 + (pts[i].y - p0.y) ** 2;
    if (d > maxDist) {
      maxDist = d;
      splitIdx = i;
    }
  }

  const rdp = (arr: Point[], eps: number): Point[] => {
    if (arr.length <= 2) return arr;
    let dMax = 0;
    let idx = 0;
    const a = arr[0];
    const b = arr[arr.length - 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;

    for (let i = 1; i < arr.length - 1; i++) {
      let dist = 0;
      if (lenSq === 0) {
        dist = Math.hypot(arr[i].x - a.x, arr[i].y - a.y);
      } else {
        const t = Math.max(0, Math.min(1, ((arr[i].x - a.x) * dx + (arr[i].y - a.y) * dy) / lenSq));
        dist = Math.hypot(arr[i].x - (a.x + t * dx), arr[i].y - (a.y + t * dy));
      }
      if (dist > dMax) {
        dMax = dist;
        idx = i;
      }
    }

    if (dMax > eps) {
      const left = rdp(arr.slice(0, idx + 1), eps);
      const right = rdp(arr.slice(idx), eps);
      return left.slice(0, -1).concat(right);
    }
    return [a, b];
  };

  const part1 = rdp(pts.slice(0, splitIdx + 1), epsilon);
  const part2 = rdp(pts.slice(splitIdx).concat([pts[0]]), epsilon);
  const merged = part1.slice(0, -1).concat(part2.slice(0, -1));
  return merged.length >= 3 ? merged : pts;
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
      // Small dot or negative dot means sharper corner turn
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

function rgbaToDataUrl(rgba: Uint8ClampedArray, w: number, h: number): string {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  const imgData = new ImageData(new Uint8ClampedArray(rgba), w, h);
  ctx.putImageData(imgData, 0, 0);
  return canvas.toDataURL('image/png');
}

/**
 * Main vectorization pipeline executing the TouchDesigner-inspired TOP -> Trace SOP -> SVG chain.
 */
export function vectorizeImage(image: HTMLImageElement, params: VectorizeParams): VectorizeResult {
  const t0 = performance.now();
  const { w, h } = getWorkingSize(image.naturalWidth || image.width, image.naturalHeight || image.height, params.resolution);

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('Canvas 2D context unavailable');
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(image, 0, 0, w, h);
  const raw = ctx.getImageData(0, 0, w, h).data;
  const originalUrl = rgbaToDataUrl(raw, w, h);

  // Stage 1: Level + Pre-Filter (Kuwahara + Bilateral TOP)
  const satBoost = params.mode === 'drawing' ? 0.14 : 0.08;
  let filtered = applyLevelAndSaturation(raw, params.contrast, satBoost);
  if (params.kuwaharaRadius > 0 && params.outputStyle !== 'lineart') {
    filtered = applyKuwahara(filtered, w, h, params.kuwaharaRadius);
  }
  if (params.smoothness > 0) {
    filtered = applyBilateral(filtered, w, h, params.smoothness);
  }
  const filteredUrl = rgbaToDataUrl(filtered, w, h);

  // Stage 2: Adaptive K-Means++ Quantization
  const { labels, palette, preview: quantizedPreview } = quantizeColors(filtered, w, h, params.colors);
  const quantizedUrl = rgbaToDataUrl(quantizedPreview, w, h);

  // Stage 3: XDoG + Sobel Ink Extraction
  const { mask: inkMask, preview: edgesPreview } = extractInkMask(
    filtered,
    w,
    h,
    params.edgeThreshold,
    params.edgeStrength,
    params.mode,
  );
  const edgesUrl = rgbaToDataUrl(edgesPreview, w, h);

  // Stage 4: Hierarchical Trace SOP -> SVG
  const pathElements: string[] = [];
  const wireframeElements: string[] = [];
  let pathCount = 0;
  let nodeCount = 0;

  // Determine layer areas for largest-first back-to-front stacking (Layer Mix TOP style)
  const layerCounts = new Int32Array(palette.length);
  for (let p = 0; p < labels.length; p++) {
    layerCounts[labels[p]]++;
  }

  const orderedLayers = palette
    .map((rgb, idx) => ({ idx, hex: rgbToHex(rgb[0], rgb[1], rgb[2]), area: layerCounts[idx] }))
    .filter((l) => l.area > 0)
    .sort((a, b) => b.area - a.area);

  const exportPalette = orderedLayers.map((l) => l.hex);

  if (params.outputStyle !== 'lineart') {
    // Dominant background rect prevents empty transparent corners when gap-sealing
    if (orderedLayers.length > 0 && params.gapSeal) {
      const bg = orderedLayers[0].hex;
      pathElements.push(`<rect width="${w}" height="${h}" fill="${bg}" />`);
    }

    const maskBuf = new Uint8Array(w * h);
    for (let li = 0; li < orderedLayers.length; li++) {
      const layer = orderedLayers[li];
      if (li === 0 && params.gapSeal) continue; // Covered by full background rect

      const targetIdx = layer.idx;
      for (let p = 0; p < labels.length; p++) {
        maskBuf[p] = labels[p] === targetIdx ? 1 : 0;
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
          ? ` stroke="${layer.hex}" stroke-width="0.65" stroke-linejoin="round"`
          : '';
        pathElements.push(`<path d="${combinedD}" fill="${layer.hex}" fill-rule="evenodd"${strokeAttr} />`);
        wireframeElements.push(
          `<path d="${combinedD}" fill="none" stroke="${layer.hex}" stroke-width="0.9" stroke-linejoin="round" stroke-opacity="0.95" />`,
        );
        pathCount += dParts.length;
      }
    }
  }

  // Ink / XDoG Contour Overlay
  if (params.outputStyle === 'lineart' || (params.outputStyle === 'color-ink' && params.edgeStrength > 0)) {
    const inkLoops = traceContours(inkMask, w, h);
    const inkParts: string[] = [];
    const inkMinArea = params.outputStyle === 'lineart' ? Math.max(1.5, params.minArea * 0.4) : Math.max(2, params.minArea * 0.5);
    const inkSimplify = Math.max(0.35, params.simplify * 0.72);
    const inkOpacity = params.outputStyle === 'lineart' ? 1 : Math.min(0.95, 0.25 + (params.edgeStrength / 100) * 0.7);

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
      if (params.outputStyle === 'lineart') {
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

  const byteSize = new Blob([svg]).size;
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
    stages: {
      original: originalUrl,
      filtered: filteredUrl,
      quantized: quantizedUrl,
      edges: edgesUrl,
    },
  };
}
