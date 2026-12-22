import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Columns2, Eye, Maximize2, Upload, ZoomIn, ZoomOut } from 'lucide-react';
import type { PipelineStage, VectorizeResult } from '../engine/vectorizer';

interface CanvasStageProps {
  result: VectorizeResult | null;
  sourceUrl: string;
  activeStage: PipelineStage;
  wireframe: boolean;
  compareSplit: boolean;
  isProcessing: boolean;
  onToggleWireframe: () => void;
  onToggleCompare: () => void;
  onFileDrop: (file: File) => void;
  onTriggerUpload: () => void;
}

const STAGE_LABEL: Record<PipelineStage, string> = {
  svg: 'Vetor Final (SVG)',
  original: 'Original (Movie File In)',
  filtered: 'Pré-filtro (Kuwahara / Bilateral)',
  quantized: 'Paleta (K-Means++)',
  edges: 'Contorno (XDoG + Sobel)',
};

export const CanvasStage: React.FC<CanvasStageProps> = ({
  result,
  sourceUrl,
  activeStage,
  wireframe,
  compareSplit,
  isProcessing,
  onToggleWireframe,
  onToggleCompare,
  onFileDrop,
  onTriggerUpload,
}) => {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [splitPos, setSplitPos] = useState(50);
  const [isDraggingPan, setIsDraggingPan] = useState(false);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const panStart = useRef({ x: 0, y: 0, ox: 0, oy: 0 });
  const containerRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);

  const svgDataUrl = useMemo(() => {
    if (!result) return '';
    const markup = wireframe ? result.wireframeSvg : result.svg;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
  }, [result, wireframe]);

  const activeImageUrl = useMemo(() => {
    if (!result) return sourceUrl;
    if (activeStage === 'svg') return svgDataUrl;
    return result.stages[activeStage];
  }, [activeStage, result, sourceUrl, svgDataUrl]);

  const resetView = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('[data-split-handle]')) return;
    if (zoom <= 1) return;
    setIsDraggingPan(true);
    panStart.current = { x: e.clientX, y: e.clientY, ox: pan.x, oy: pan.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingPan) return;
    setPan({
      x: panStart.current.ox + (e.clientX - panStart.current.x),
      y: panStart.current.oy + (e.clientY - panStart.current.y),
    });
  };

  const handlePointerUp = () => {
    setIsDraggingPan(false);
  };

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onNativeWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const delta = e.deltaY > 0 ? -0.2 : 0.2;
      setZoom((z) => {
        const next = Math.max(0.5, Math.min(6, +(z + delta).toFixed(2)));
        if (next <= 1) setPan({ x: 0, y: 0 });
        return next;
      });
    };
    el.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => el.removeEventListener('wheel', onNativeWheel);
  }, []);

  const handleSplitMove = (clientX: number) => {
    if (!frameRef.current) return;
    const rect = frameRef.current.getBoundingClientRect();
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSplitPos(Math.max(2, Math.min(98, pct)));
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (!isDraggingFile) setIsDraggingFile(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      setIsDraggingFile(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDraggingFile(false);
    const file = e.dataTransfer.files?.[0];
    if (file && file.type.startsWith('image/')) {
      onFileDrop(file);
    }
  };

  const aspectStyle = result ? { aspectRatio: `${result.width} / ${result.height}` } : undefined;

  return (
    <div
      ref={containerRef}
      className="relative flex flex-1 flex-col min-h-0 canvas-grid-bg overflow-hidden select-none"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Canvas Toolbar */}
      <div className="flex items-center justify-between gap-3 px-4 py-2 border-b border-white/8 bg-[#121419]/90 backdrop-blur-sm z-10">
        <div className="flex items-center gap-2 text-xs text-[#A3A7B3] min-w-0">
          <span className="text-[#F1F2F4] font-medium truncate">{STAGE_LABEL[activeStage]}</span>
          {result && (
            <>
              <span aria-hidden="true" className="text-white/20 hidden lg:inline">·</span>
              <span className="font-mono-num whitespace-nowrap shrink-0 hidden lg:inline">
                {result.width} × {result.height}
              </span>
              <span aria-hidden="true" className="text-white/20 hidden xl:inline">·</span>
              <span className="font-mono-num whitespace-nowrap shrink-0 hidden xl:inline">
                {result.pathCount} caminhos
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onToggleCompare}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              compareSplit
                ? 'bg-[#E05A2B] text-white'
                : 'text-[#C4C8D4] hover:text-white hover:bg-white/8'
            }`}
            title="Comparar original e resultado lado a lado"
          >
            <Columns2 className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Comparar</span>
          </button>

          <button
            type="button"
            onClick={onToggleWireframe}
            disabled={activeStage !== 'svg'}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 disabled:opacity-40 disabled:cursor-not-allowed ${
              wireframe && activeStage === 'svg'
                ? 'bg-white text-[#0D0E11]'
                : 'text-[#C4C8D4] hover:text-white hover:bg-white/8'
            }`}
            title="Inspecionar linhas vetoriais (Wireframe SOP)"
          >
            <Eye className="w-3.5 h-3.5" />
            <span className="hidden lg:inline">Wireframe</span>
          </button>

          <div className="w-px h-4 bg-white/10 mx-1 hidden sm:block" aria-hidden="true" />

          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.5).toFixed(1)))}
            className="p-1.5 rounded-md text-[#C4C8D4] hover:text-white hover:bg-white/8 transition-colors hidden sm:inline-flex"
            aria-label="Reduzir zoom"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="font-mono-num text-[11px] text-[#A3A7B3] w-9 text-center hidden sm:inline">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(6, +(z + 0.5).toFixed(1)))}
            className="p-1.5 rounded-md text-[#C4C8D4] hover:text-white hover:bg-white/8 transition-colors hidden sm:inline-flex"
            aria-label="Aumentar zoom"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={resetView}
            className="p-1.5 rounded-md text-[#C4C8D4] hover:text-white hover:bg-white/8 transition-colors hidden sm:inline-flex"
            aria-label="Ajustar à tela"
            title="Resetar zoom"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Main Preview Area */}
      <div
        className={`relative flex-1 flex items-center justify-center p-3 md:p-6 min-h-0 overflow-hidden ${
          zoom > 1 ? (isDraggingPan ? 'cursor-grabbing' : 'cursor-grab') : ''
        }`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      >
        {sourceUrl ? (
          <div
            ref={frameRef}
            style={{
              ...aspectStyle,
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transition: isDraggingPan ? 'none' : 'transform 160ms cubic-bezier(0.16, 1, 0.3, 1)',
            }}
            className="relative max-w-full max-h-full w-auto h-full rounded-lg overflow-hidden shadow-[0_24px_60px_rgba(0,0,0,0.55)] ring-1 ring-white/10 bg-[#16181D]"
          >
            {/* Primary Output Layer */}
            {activeImageUrl && (
              <img
                src={activeImageUrl}
                alt={STAGE_LABEL[activeStage]}
                referrerPolicy="no-referrer"
                draggable={false}
                className="w-full h-full object-contain block"
              />
            )}

            {/* Split Original Comparison Curtain */}
            {compareSplit && (result?.stages.original || sourceUrl) && (
              <>
                <div
                  className="absolute inset-0 overflow-hidden pointer-events-none"
                  style={{ clipPath: `inset(0 ${100 - splitPos}% 0 0)` }}
                >
                  <img
                    src={result?.stages.original || sourceUrl}
                    alt="Imagem original"
                    referrerPolicy="no-referrer"
                    draggable={false}
                    className="w-full h-full object-contain block"
                  />
                </div>

                {/* Split Line & Drag Handle */}
                <div
                  data-split-handle
                  role="slider"
                  tabIndex={0}
                  aria-label="Divisor de comparação antes e depois"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(splitPos)}
                  style={{ left: `${splitPos}%` }}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowLeft') setSplitPos((p) => Math.max(2, p - 4));
                    if (e.key === 'ArrowRight') setSplitPos((p) => Math.min(98, p + 4));
                  }}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    const el = e.currentTarget;
                    el.setPointerCapture(e.pointerId);
                    const onMove = (ev: PointerEvent) => handleSplitMove(ev.clientX);
                    const onUp = () => {
                      el.removeEventListener('pointermove', onMove);
                      el.removeEventListener('pointerup', onUp);
                    };
                    el.addEventListener('pointermove', onMove);
                    el.addEventListener('pointerup', onUp);
                  }}
                  className="absolute top-0 bottom-0 -translate-x-1/2 w-6 flex items-center justify-center cursor-ew-resize group z-20"
                >
                  <div className="w-[1.5px] h-full bg-white/90 shadow-[0_0_8px_rgba(0,0,0,0.65)]" />
                  <div className="absolute w-7 h-7 rounded-full bg-[#0D0E11] border border-white/80 text-white flex items-center justify-center shadow-lg group-hover:bg-[#E05A2B] group-hover:border-[#E05A2B] transition-colors">
                    <Columns2 className="w-3.5 h-3.5" />
                  </div>
                </div>

                <span className="pointer-events-none absolute top-3 left-3 text-[11px] font-medium px-2 py-0.5 rounded bg-black/65 text-white/95 backdrop-blur-sm">
                  Original
                </span>
                <span className="pointer-events-none absolute top-3 right-3 text-[11px] font-medium px-2 py-0.5 rounded bg-black/65 text-white/95 backdrop-blur-sm">
                  {activeStage === 'svg' ? (wireframe ? 'Wireframe' : 'SVG') : STAGE_LABEL[activeStage].split(' ')[0]}
                </span>
              </>
            )}

            {/* Subtle Processing Veil */}
            {isProcessing && (
              <div className="absolute inset-0 bg-[#0D0E11]/45 backdrop-blur-[1px] flex items-center justify-center pointer-events-none z-30">
                <div className="px-3.5 py-2 rounded-md bg-[#16181D]/95 border border-white/12 text-xs text-[#F1F2F4] flex items-center gap-2 shadow-xl">
                  <span className="w-3.5 h-3.5 rounded-full border-2 border-white/25 border-t-[#E05A2B] animate-spin" />
                  Processando vetorização…
                </div>
              </div>
            )}
          </div>
        ) : (
          <button
            type="button"
            onClick={onTriggerUpload}
            className="flex flex-col items-center justify-center gap-3 p-12 rounded-xl border border-dashed border-white/20 hover:border-[#E05A2B] bg-white/[0.02] hover:bg-white/[0.04] transition-colors text-center max-w-md"
          >
            <Upload className="w-8 h-8 text-[#A3A7B3]" />
            <div className="text-sm font-medium text-[#F1F2F4]">Envie uma foto ou ilustração</div>
            <div className="text-xs text-[#8D92A1]">Arraste PNG, JPG ou WebP aqui para gerar o SVG</div>
          </button>
        )}

        {/* Drag-and-Drop Overlay */}
        {isDraggingFile && (
          <div className="absolute inset-4 rounded-xl border-2 border-dashed border-[#E05A2B] bg-[#0D0E11]/85 flex flex-col items-center justify-center gap-2 z-40 pointer-events-none">
            <Upload className="w-8 h-8 text-[#E05A2B]" />
            <span className="text-sm font-medium text-white">Solte a imagem para vetorizar</span>
          </div>
        )}
      </div>
    </div>
  );
};
