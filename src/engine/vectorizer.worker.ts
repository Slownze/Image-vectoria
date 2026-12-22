import { vectorizePixelData, type VectorizeParams } from './vectorizer';

export interface WorkerRequest {
  id: number;
  rawBuffer: ArrayBuffer;
  w: number;
  h: number;
  params: VectorizeParams;
}

export interface WorkerSuccess {
  id: number;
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
  filteredBuffer: ArrayBuffer;
  quantizedBuffer: ArrayBuffer;
  edgesBuffer: ArrayBuffer;
}

export interface WorkerFailure {
  id: number;
  error: string;
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: WorkerSuccess | WorkerFailure, transfer?: Transferable[]) => void;
}

const ctx = self as unknown as WorkerScope;

ctx.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const { id, rawBuffer, w, h, params } = event.data;
  try {
    const raw = new Uint8ClampedArray(rawBuffer);
    const out = vectorizePixelData(raw, w, h, params);

    const filteredBuffer = out.filteredRgba.buffer as ArrayBuffer;
    const quantizedBuffer = out.quantizedRgba.buffer as ArrayBuffer;
    const edgesBuffer = out.edgesRgba.buffer as ArrayBuffer;

    const payload: WorkerSuccess = {
      id,
      svg: out.svg,
      wireframeSvg: out.wireframeSvg,
      width: out.width,
      height: out.height,
      pathCount: out.pathCount,
      nodeCount: out.nodeCount,
      byteSize: out.byteSize,
      durationMs: out.durationMs,
      palette: out.palette,
      hasTransparency: out.hasTransparency,
      filteredBuffer,
      quantizedBuffer,
      edgesBuffer,
    };

    ctx.postMessage(payload, [filteredBuffer, quantizedBuffer, edgesBuffer]);
  } catch (err) {
    const fail: WorkerFailure = {
      id,
      error: err instanceof Error ? err.message : 'Erro ao processar vetorização no worker.',
    };
    ctx.postMessage(fail);
  }
};
