import React from 'react';
import { Check, Copy, X } from 'lucide-react';

interface GuideModalProps {
  open: boolean;
  mode: 'pipeline' | 'code';
  svgMarkup: string;
  onClose: () => void;
  onCopySvg: () => void;
  copied: boolean;
}

const ROWS = [
  {
    stage: '1. Entrada e escala',
    td: 'Movie File In → Fit TOP',
    upgrade: 'Redimensionamento preservando proporção para manter curvas limpas e processamento rápido no navegador.',
  },
  {
    stage: '2. Pré-filtro de ruído',
    td: 'GLSL Kuwahara / Blur TOP',
    upgrade: 'Kuwahara (efeito pintura em Modo Foto) + filtro bilateral que suaviza textura sem derreter bordas.',
  },
  {
    stage: '3. Quantização de cor',
    td: 'Lookup TOP / Ramp discreto',
    upgrade: 'K-Means++ adaptativo em espaço perceptual — extrai a paleta ideal automaticamente em vez de limiar P&B fixo.',
  },
  {
    stage: '4. Extração de contorno',
    td: 'Edge TOP / Threshold TOP',
    upgrade: 'XDoG + Sobel gera linhas únicas de tinta (corrige o contorno duplo típico do Edge TOP) para anime e arte digital.',
  },
  {
    stage: '5. Traçado e limpeza',
    td: 'Trace SOP → Resample / Clean SOP',
    upgrade: 'Marching Squares com laços fechados, buracos reais (evenodd), filtro de área mínima e simplificação RDP.',
  },
  {
    stage: '6. Curvas e empilhamento',
    td: 'Smooth Shapes + Layer Mix TOP',
    upgrade: 'Bézier quadrática que preserva cantos agudos (Corner Delta) e ordena camadas da maior para a menor sem frestas brancas.',
  },
];

export const GuideModal: React.FC<GuideModalProps> = ({
  open,
  mode,
  svgMarkup,
  onClose,
  onCopySvg,
  copied,
}) => {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl max-h-[84vh] flex flex-col rounded-xl bg-[#15171D] border border-white/10 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={mode === 'pipeline' ? 'Comparativo TouchDesigner TOPs para SVG' : 'Código SVG gerado'}
      >
        <div className="flex items-center justify-between gap-4 px-6 py-4 border-b border-white/8">
          <h2 className="text-base font-semibold text-white">
            {mode === 'pipeline' ? 'Como o pipeline adapta os TOPs do TouchDesigner' : 'Código SVG gerado'}
          </h2>
          <div className="flex items-center gap-2 shrink-0">
            {mode === 'code' && (
              <button
                type="button"
                onClick={onCopySvg}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-[#E05A2B] text-white hover:bg-[#c94e23] transition-colors whitespace-nowrap shrink-0"
              >
                {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                {copied ? 'Copiado' : 'Copiar código'}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-md text-[#A3A7B3] hover:text-white hover:bg-white/10 transition-colors"
              aria-label="Fechar janela"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-6 overflow-y-auto">
          {mode === 'pipeline' ? (
            <div className="space-y-4">
              <p className="text-sm text-[#B5BAC7] leading-relaxed">
                No TouchDesigner, vetorizar uma imagem exige ligar TOPs de suavização e contraste em um{' '}
                <span className="text-white font-medium">Trace SOP</span> e exportar os polígonos via Python.
                Este estúdio reproduz essa cadeia direto no navegador e corrige três limites comuns: linhas duplas do Edge TOP, frestas entre cores e falta de paleta automática.
              </p>

              <div className="border border-white/8 rounded-lg overflow-hidden">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-white/[0.03] text-[#9EA4B3] border-b border-white/8">
                      <th className="py-2.5 px-3.5 font-medium">Etapa</th>
                      <th className="py-2.5 px-3.5 font-medium">Equivalente TouchDesigner</th>
                      <th className="py-2.5 px-3.5 font-medium">Adição aplicada neste app</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/6">
                    {ROWS.map((row) => (
                      <tr key={row.stage} className="align-top">
                        <td className="py-3 px-3.5 font-medium text-white whitespace-nowrap">{row.stage}</td>
                        <td className="py-3 px-3.5 font-mono-num text-[#E05A2B] whitespace-nowrap">{row.td}</td>
                        <td className="py-3 px-3.5 text-[#C4C8D4] leading-relaxed">{row.upgrade}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="grid sm:grid-cols-2 gap-4 pt-2">
                <div className="p-4 rounded-lg bg-white/[0.025] border border-white/8">
                  <h3 className="text-xs font-semibold text-white mb-1.5">Quando usar Modo Foto</h3>
                  <p className="text-xs text-[#A3A7B3] leading-relaxed">
                    Ativa Kuwahara + Bilateral mais forte e ângulo de canto suave (115°) para agrupar gradientes naturais, pele e arquitetura sem explodir o tamanho do arquivo.
                  </p>
                </div>
                <div className="p-4 rounded-lg bg-white/[0.025] border border-white/8">
                  <h3 className="text-xs font-semibold text-white mb-1.5">Quando usar Modo Desenho</h3>
                  <p className="text-xs text-[#A3A7B3] leading-relaxed">
                    Prioriza contraste cel-shaded, contorno de tinta via XDoG + Sobel e cantos firmes (72°) para preservar traços de anime, HQ e ilustração digital.
                  </p>
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-xs text-[#A3A7B3]">
                SVG vetorial puro pronto para Illustrator, Figma, Inkscape, plotters ou código web.
              </p>
              <pre className="p-4 rounded-lg bg-[#0D0E11] border border-white/8 text-[11px] font-mono-num text-[#D2D6E0] overflow-x-auto max-h-[54vh] leading-relaxed whitespace-pre-wrap break-all">
                {svgMarkup.length > 24000
                  ? `${svgMarkup.slice(0, 24000)}\n\n… (${svgMarkup.length.toLocaleString('pt-BR')} caracteres no arquivo completo — use Copiar código ou Baixar SVG)`
                  : svgMarkup}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
