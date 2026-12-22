import React from 'react';
import { ChevronRight } from 'lucide-react';
import type { PipelineStage, VectorizeResult } from '../engine/vectorizer';

interface PipelineStripProps {
  result: VectorizeResult | null;
  activeStage: PipelineStage;
  onSelectStage: (stage: PipelineStage) => void;
}

const NODES: Array<{ id: PipelineStage; name: string; tdRef: string }> = [
  { id: 'original', name: 'Entrada', tdRef: 'Movie File In' },
  { id: 'filtered', name: 'Pré-filtro', tdRef: 'Kuwahara / Bilateral' },
  { id: 'quantized', name: 'Paleta', tdRef: 'K-Means++' },
  { id: 'edges', name: 'Contorno', tdRef: 'XDoG + Sobel' },
  { id: 'svg', name: 'Vetor Final', tdRef: 'Trace SOP → SVG' },
];

export const PipelineStrip: React.FC<PipelineStripProps> = ({
  result,
  activeStage,
  onSelectStage,
}) => {
  const getThumb = (id: PipelineStage): string => {
    if (!result) return '';
    if (id === 'svg') {
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(result.svg)}`;
    }
    return result.stages[id];
  };

  return (
    <div className="border-t border-white/8 bg-[#121419] px-3 md:px-4 py-2 md:py-2.5 overflow-x-auto shrink-0">
      <div className="flex items-center gap-1.5 md:gap-2 min-w-max mx-auto justify-start lg:justify-center">
        {NODES.map((node, i) => {
          const active = activeStage === node.id;
          const thumb = getThumb(node.id);
          return (
            <React.Fragment key={node.id}>
              <button
                type="button"
                onClick={() => onSelectStage(node.id)}
                className={`group flex items-center gap-2 pl-1 pr-2.5 py-1 md:py-1.5 rounded-lg border text-left transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-[#1D2028] border-[#E05A2B] text-white'
                    : 'bg-[#15171D] border-white/8 text-[#B5BAC7] hover:border-white/22 hover:text-white'
                }`}
              >
                <div className="w-9 h-6 md:w-11 md:h-8 rounded overflow-hidden bg-[#0D0E11] shrink-0 ring-1 ring-white/10">
                  {thumb ? (
                    <img
                      src={thumb}
                      alt={node.name}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover block"
                    />
                  ) : (
                    <div className="w-full h-full bg-white/5" />
                  )}
                </div>
                <div className="flex flex-col leading-tight">
                  <span className="text-[11px] font-semibold">{node.name}</span>
                  <span className="hidden md:inline text-[10px] text-[#838998] font-mono-num">{node.tdRef}</span>
                </div>
              </button>
              {i < NODES.length - 1 && (
                <ChevronRight className="w-3.5 h-3.5 text-white/20 shrink-0" aria-hidden="true" />
              )}
            </React.Fragment>
          );
        })}
      </div>
    </div>
  );
};
