import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Download, RotateCcw, Upload } from 'lucide-react';
import {
  extractImagePixels,
  PRESET_PARAMS,
  rgbaToDataUrl,
  vectorizeImage,
  type OutputStyle,
  type PipelineStage,
  type VectorizeParams,
  type VectorizeResult,
  type VectorMode,
} from './engine/vectorizer';
import type { WorkerFailure, WorkerRequest, WorkerSuccess } from './engine/vectorizer.worker';
import { CanvasStage } from './components/CanvasStage';
import { PipelineStrip } from './components/PipelineStrip';
import { GuideModal } from './components/GuideModal';

const SAMPLES = [
  {
    id: 'photo',
    label: 'Foto Editorial',
    mode: 'photo' as VectorMode,
    src: '/src/assets/images/sample_photo_editorial_1797965733540.jpg',
  },
  {
    id: 'drawing',
    label: 'Anime / Arte',
    mode: 'drawing' as VectorMode,
    src: '/src/assets/images/sample_anime_illustration_1797965733562.jpg',
  },
];

interface SliderControlProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  suffix?: string;
  hint?: string;
  onChange: (v: number) => void;
}

const SliderControl: React.FC<SliderControlProps> = ({
  label,
  value,
  min,
  max,
  step = 1,
  suffix = '',
  hint,
  onChange,
}) => (
  <div className="space-y-1.5">
    <div className="flex items-center justify-between gap-2 text-xs">
      <label className="text-[#D4D8E2] font-medium truncate" title={hint}>
        {label}
      </label>
      <span className="font-mono-num text-[#9DA3B2] shrink-0">
        {Number.isInteger(step) ? value : value.toFixed(2)}
        {suffix}
      </span>
    </div>
    <input
      type="range"
      className="studio-slider"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(e) => onChange(parseFloat(e.target.value))}
    />
  </div>
);

export default function App() {
  const [sourceUrl, setSourceUrl] = useState<string>(SAMPLES[0].src);
  const [sourceName, setSourceName] = useState<string>('foto-editorial');
  const [loadedImage, setLoadedImage] = useState<HTMLImageElement | null>(null);
  const [params, setParams] = useState<VectorizeParams>(PRESET_PARAMS.photo);
  const [result, setResult] = useState<VectorizeResult | null>(null);
  const [activeStage, setActiveStage] = useState<PipelineStage>('svg');
  const [wireframe, setWireframe] = useState(false);
  const [compareSplit, setCompareSplit] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [modal, setModal] = useState<'pipeline' | 'code' | null>(null);
  const [copied, setCopied] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const objectUrlRef = useRef<string | null>(null);
  const debounceRef = useRef<number | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const requestIdRef = useRef(0);
  const pendingOriginalRef = useRef<Map<number, string>>(new Map());

  // Load HTMLImageElement whenever sourceUrl changes
  useEffect(() => {
    if (!sourceUrl) return;
    let cancelled = false;
    setErrorMsg(null);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (!cancelled) {
        setLoadedImage(img);
      }
    };
    img.onerror = () => {
      if (!cancelled) {
        setErrorMsg('Não foi possível carregar esta imagem. Tente PNG, JPG ou WebP.');
        setLoadedImage(null);
      }
    };
    img.src = sourceUrl;
    return () => {
      cancelled = true;
    };
  }, [sourceUrl]);

  // Clean up object URL on unmount
  useEffect(() => {
    return () => {
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    };
  }, []);

  // Initialize dedicated Web Worker once so heavy filters/tracing never freeze the UI
  useEffect(() => {
    if (typeof Worker === 'undefined') return;
    let worker: Worker;
    try {
      worker = new Worker(new URL('./engine/vectorizer.worker.ts', import.meta.url), {
        type: 'module',
      });
    } catch {
      return;
    }

    worker.onmessage = (event: MessageEvent<WorkerSuccess | WorkerFailure>) => {
      const data = event.data;
      const origUrl = pendingOriginalRef.current.get(data.id) || '';
      pendingOriginalRef.current.delete(data.id);

      // Ignore stale responses superseded by a newer slider drag
      if (data.id !== requestIdRef.current) return;

      if ('error' in data) {
        setErrorMsg(data.error);
        setIsProcessing(false);
        return;
      }

      setResult({
        svg: data.svg,
        wireframeSvg: data.wireframeSvg,
        width: data.width,
        height: data.height,
        pathCount: data.pathCount,
        nodeCount: data.nodeCount,
        byteSize: data.byteSize,
        durationMs: data.durationMs,
        palette: data.palette,
        stages: {
          original: origUrl,
          filtered: rgbaToDataUrl(new Uint8ClampedArray(data.filteredBuffer), data.width, data.height),
          quantized: rgbaToDataUrl(new Uint8ClampedArray(data.quantizedBuffer), data.width, data.height),
          edges: rgbaToDataUrl(new Uint8ClampedArray(data.edgesBuffer), data.width, data.height),
        },
      });
      setErrorMsg(null);
      setIsProcessing(false);
    };

    worker.onerror = () => {
      setErrorMsg('Erro inesperado no worker de vetorização.');
      setIsProcessing(false);
    };

    workerRef.current = worker;
    return () => {
      worker.terminate();
      workerRef.current = null;
      pendingOriginalRef.current.clear();
    };
  }, []);

  // Run vectorization debounced off the main thread so slider drags stay fluid
  useEffect(() => {
    if (!loadedImage) return;
    setIsProcessing(true);
    if (debounceRef.current) window.clearTimeout(debounceRef.current);

    debounceRef.current = window.setTimeout(() => {
      const reqId = ++requestIdRef.current;
      const worker = workerRef.current;

      if (worker) {
        try {
          const { raw, w, h } = extractImagePixels(loadedImage, params.resolution);
          const origUrl = rgbaToDataUrl(raw, w, h);
          pendingOriginalRef.current.set(reqId, origUrl);

          const rawBuffer = raw.slice().buffer as ArrayBuffer;
          const payload: WorkerRequest = {
            id: reqId,
            rawBuffer,
            w,
            h,
            params,
          };
          worker.postMessage(payload, [rawBuffer]);
        } catch (err) {
          pendingOriginalRef.current.delete(reqId);
          setErrorMsg(err instanceof Error ? err.message : 'Erro ao enviar imagem para vetorização.');
          setIsProcessing(false);
        }
        return;
      }

      // Synchronous fallback if Web Worker is unavailable
      try {
        const out = vectorizeImage(loadedImage, params);
        if (reqId === requestIdRef.current) {
          setResult(out);
          setErrorMsg(null);
        }
      } catch (err) {
        if (reqId === requestIdRef.current) {
          setErrorMsg(err instanceof Error ? err.message : 'Erro ao processar a vetorização.');
        }
      } finally {
        if (reqId === requestIdRef.current) {
          setIsProcessing(false);
        }
      }
    }, 140);

    return () => {
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
    };
  }, [loadedImage, params]);

  const updateParam = useCallback(<K extends keyof VectorizeParams>(key: K, value: VectorizeParams[K]) => {
    setParams((prev) => ({ ...prev, [key]: value }));
  }, []);

  const handleModeSwitch = (mode: VectorMode) => {
    setParams(PRESET_PARAMS[mode]);
    setWireframe(false);
  };

  const handleSelectSample = (sample: (typeof SAMPLES)[number]) => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    setSourceUrl(sample.src);
    setSourceName(sample.id === 'photo' ? 'foto-editorial' : 'anime-ilustracao');
    setParams(PRESET_PARAMS[sample.mode]);
    setActiveStage('svg');
    setWireframe(false);
  };

  const handleFile = (file: File) => {
    if (!file.type.startsWith('image/')) {
      setErrorMsg('Envie um arquivo de imagem válido (PNG, JPG ou WebP).');
      return;
    }
    if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    const url = URL.createObjectURL(file);
    objectUrlRef.current = url;
    const baseName = file.name.replace(/\.[^/.]+$/, '').trim() || 'vetor';
    setSourceName(baseName);
    setSourceUrl(url);
    setActiveStage('svg');
  };

  const handleDownloadSvg = () => {
    if (!result) return;
    const blob = new Blob([result.svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${sourceName}-${params.mode}.svg`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadPng = () => {
    if (!result) return;
    const scale = 2;
    const canvas = document.createElement('canvas');
    canvas.width = result.width * scale;
    canvas.height = result.height * scale;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const svgBlob = new Blob([result.svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    const img = new Image();
    img.onload = () => {
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      canvas.toBlob((blob) => {
        if (!blob) return;
        const pUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = pUrl;
        a.download = `${sourceName}-${params.mode}-2x.png`;
        a.click();
        URL.revokeObjectURL(pUrl);
      }, 'image/png');
    };
    img.src = url;
  };

  const handleCopySvg = async () => {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.svg);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setErrorMsg('Não foi possível copiar automaticamente. Use Baixar SVG.');
    }
  };

  const outputStyles: Array<{ id: OutputStyle; label: string }> = [
    { id: 'color', label: 'Cores' },
    { id: 'color-ink', label: 'Cor + Traço' },
    { id: 'lineart', label: 'Só Traço' },
  ];

  return (
    <div className="min-h-screen md:h-screen flex flex-col bg-[#0D0E11] text-[#F1F2F4]">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleFile(f);
          e.target.value = '';
        }}
      />

      {/* Strict 3-Zone Top Bar */}
      <header className="flex items-center justify-between gap-6 px-5 h-13 border-b border-white/8 bg-[#101216] shrink-0">
        <a
          href="#top"
          onClick={(e) => {
            e.preventDefault();
            setActiveStage('svg');
          }}
          className="text-base font-bold tracking-tight text-white whitespace-nowrap shrink-0"
        >
          Traço
        </a>

        <nav className="hidden md:flex items-center gap-6 text-xs font-medium text-[#A3A7B3]">
          <button
            type="button"
            onClick={() => setModal(null)}
            className="hover:text-white transition-colors whitespace-nowrap shrink-0"
          >
            Estúdio
          </button>
          <button
            type="button"
            onClick={() => setModal('pipeline')}
            className="hover:text-white transition-colors whitespace-nowrap shrink-0"
          >
            Pipeline TouchDesigner
          </button>
          <button
            type="button"
            onClick={() => setModal('code')}
            disabled={!result}
            className="hover:text-white transition-colors whitespace-nowrap shrink-0 disabled:opacity-40"
          >
            Código SVG
          </button>
        </nav>

        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={handleDownloadSvg}
            disabled={!result || isProcessing}
            className="inline-flex items-center gap-2 px-4 py-1.5 rounded-lg text-xs font-semibold bg-[#E05A2B] text-white hover:bg-[#c94e23] transition-colors whitespace-nowrap shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Download className="w-3.5 h-3.5" />
            Baixar SVG
          </button>
        </div>
      </header>

      {/* Main Studio Workspace: Preview fixed on left, adjustments directly beside it on right */}
      <main className="flex-1 flex flex-col md:flex-row min-h-0 md:overflow-hidden">
        {/* Left Preview Canvas + TouchDesigner Pipeline Node Strip */}
        <section className="sticky top-0 z-20 h-[44vh] min-h-[280px] md:static md:h-auto md:flex-1 flex flex-col min-w-0 md:min-h-0 border-b border-white/8 md:border-b-0 bg-[#0D0E11]">
          <CanvasStage
            result={result}
            sourceUrl={sourceUrl}
            activeStage={activeStage}
            wireframe={wireframe}
            compareSplit={compareSplit}
            isProcessing={isProcessing}
            onToggleWireframe={() => setWireframe((w) => !w)}
            onToggleCompare={() => setCompareSplit((c) => !c)}
            onFileDrop={handleFile}
            onTriggerUpload={() => fileInputRef.current?.click()}
          />
          <PipelineStrip
            result={result}
            activeStage={activeStage}
            onSelectStage={(stage) => {
              setActiveStage(stage);
              if (stage !== 'svg') setWireframe(false);
            }}
          />
        </section>

        {/* Right Adjustments Inspector (always beside the image on md+) */}
        <aside className="w-full md:w-[290px] lg:w-[320px] shrink-0 md:border-l border-white/8 bg-[#13151B] flex flex-col md:min-h-0 md:overflow-y-auto">
          <div className="p-4 space-y-4">
            {/* Compact Source Picker */}
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-xs font-semibold text-[#F1F2F4]">Imagem</h2>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1 text-xs font-medium text-[#E05A2B] hover:text-[#f17145] transition-colors whitespace-nowrap shrink-0"
                >
                  <Upload className="w-3.5 h-3.5" />
                  Enviar
                </button>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                {SAMPLES.map((s) => {
                  const selected = sourceUrl === s.src;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => handleSelectSample(s)}
                      className={`group flex items-center gap-2 p-1 rounded-lg border text-left transition-colors min-w-0 ${
                        selected
                          ? 'border-[#E05A2B] bg-[#1D2028]'
                          : 'border-white/8 bg-[#171921] hover:border-white/25'
                      }`}
                    >
                      <div className="w-9 h-7 rounded overflow-hidden bg-[#0D0E11] shrink-0">
                        <img
                          src={s.src}
                          alt={s.label}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      </div>
                      <span className="text-[11px] font-medium text-[#E3E6EE] truncate">
                        {s.id === 'photo' ? 'Foto' : 'Anime'}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Primary Mode Selector */}
            <section className="space-y-2 pt-3 border-t border-white/8">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-semibold text-[#F1F2F4]">Modo</h2>
                <button
                  type="button"
                  onClick={() => setParams(PRESET_PARAMS[params.mode])}
                  className="inline-flex items-center gap-1 text-[11px] text-[#9DA3B2] hover:text-white transition-colors"
                  title="Restaurar ajuste padrão do modo"
                >
                  <RotateCcw className="w-3 h-3" />
                  Resetar
                </button>
              </div>

              <div className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-[#0D0E11] border border-white/6">
                <button
                  type="button"
                  onClick={() => handleModeSwitch('photo')}
                  className={`py-1.5 px-2 rounded-md text-xs font-semibold transition-colors whitespace-nowrap ${
                    params.mode === 'photo'
                      ? 'bg-[#222630] text-white shadow-sm'
                      : 'text-[#9DA3B2] hover:text-white'
                  }`}
                >
                  Foto
                </button>
                <button
                  type="button"
                  onClick={() => handleModeSwitch('drawing')}
                  className={`py-1.5 px-2 rounded-md text-xs font-semibold transition-colors whitespace-nowrap ${
                    params.mode === 'drawing'
                      ? 'bg-[#222630] text-white shadow-sm'
                      : 'text-[#9DA3B2] hover:text-white'
                  }`}
                >
                  Desenho / Anime
                </button>
              </div>

              <div className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-[#0D0E11] border border-white/6">
                {outputStyles.map((st) => (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() => updateParam('outputStyle', st.id)}
                    className={`py-1.5 px-1.5 rounded-md text-[11px] font-medium transition-colors whitespace-nowrap ${
                      params.outputStyle === st.id
                        ? 'bg-[#E05A2B] text-white'
                        : 'text-[#9DA3B2] hover:text-white'
                    }`}
                  >
                    {st.label}
                  </button>
                ))}
              </div>
            </section>

            {/* Core Sliders */}
            <section className="space-y-3.5 pt-3 border-t border-white/8">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-xs font-semibold text-[#F1F2F4]">Ajustes</h2>
                {result && (
                  <span className="font-mono-num text-[10px] text-[#8D92A1] whitespace-nowrap">
                    {result.pathCount} curvas · {(result.byteSize / 1024).toFixed(1)} KB
                  </span>
                )}
              </div>

              {params.outputStyle !== 'lineart' && (
                <SliderControl
                  label="Cores da paleta"
                  value={params.colors}
                  min={3}
                  max={32}
                  onChange={(v) => updateParam('colors', v)}
                  hint="Quantidade de clusters K-Means++"
                />
              )}

              <SliderControl
                label="Suavização bilateral"
                value={params.smoothness}
                min={0}
                max={100}
                suffix="%"
                onChange={(v) => updateParam('smoothness', v)}
                hint="Reduz ruído preservando bordas"
              />

              {params.outputStyle !== 'lineart' && (
                <SliderControl
                  label="Filtro Kuwahara"
                  value={params.kuwaharaRadius}
                  min={0}
                  max={3}
                  step={1}
                  onChange={(v) => updateParam('kuwaharaRadius', v)}
                  hint="Agrupa gradientes em manchas limpas estilo pintura"
                />
              )}

              {params.outputStyle !== 'color' && (
                <>
                  <SliderControl
                    label="Limiar do traço (XDoG)"
                    value={params.edgeThreshold}
                    min={15}
                    max={90}
                    suffix="%"
                    onChange={(v) => updateParam('edgeThreshold', v)}
                  />
                  <SliderControl
                    label="Peso da tinta"
                    value={params.edgeStrength}
                    min={10}
                    max={100}
                    suffix="%"
                    onChange={(v) => updateParam('edgeStrength', v)}
                  />
                </>
              )}

              <SliderControl
                label="Simplificação de nós"
                value={params.simplify}
                min={0.3}
                max={3.0}
                step={0.1}
                suffix=" px"
                onChange={(v) => updateParam('simplify', v)}
                hint="Ramer-Douglas-Peucker — reduz tamanho do SVG"
              />
            </section>

            {/* Progressive Disclosure: Fine Trace SOP Parameters */}
            <section className="pt-3 border-t border-white/8 space-y-3">
              <button
                type="button"
                onClick={() => setShowAdvanced((v) => !v)}
                className="w-full flex items-center justify-between text-xs font-semibold text-[#C4C8D4] hover:text-white transition-colors"
              >
                <span>Curva e limpeza</span>
                <span className="font-mono-num text-[#8D92A1]">{showAdvanced ? '−' : '+'}</span>
              </button>

              {showAdvanced && (
                <div className="space-y-3.5 pt-0.5">
                  <SliderControl
                    label="Resolução de trabalho"
                    value={params.resolution}
                    min={280}
                    max={720}
                    step={40}
                    suffix=" px"
                    onChange={(v) => updateParam('resolution', v)}
                  />
                  <SliderControl
                    label="Contraste (Level)"
                    value={params.contrast}
                    min={0}
                    max={80}
                    suffix="%"
                    onChange={(v) => updateParam('contrast', v)}
                  />
                  <SliderControl
                    label="Curvatura Bézier"
                    value={params.curveSmooth}
                    min={0}
                    max={1}
                    step={0.05}
                    onChange={(v) => updateParam('curveSmooth', v)}
                  />
                  <SliderControl
                    label="Preservar cantos"
                    value={params.cornerAngle}
                    min={35}
                    max={145}
                    suffix="°"
                    onChange={(v) => updateParam('cornerAngle', v)}
                    hint="Corner Delta do Trace SOP — valores menores mantêm pontas firmes"
                  />
                  <SliderControl
                    label="Área mínima (Clean)"
                    value={params.minArea}
                    min={1}
                    max={60}
                    suffix=" px²"
                    onChange={(v) => updateParam('minArea', v)}
                  />

                  <label className="flex items-center justify-between gap-3 text-xs text-[#D4D8E2] cursor-pointer pt-1">
                    <span>Selar frestas entre cores</span>
                    <input
                      type="checkbox"
                      checked={params.gapSeal}
                      onChange={(e) => updateParam('gapSeal', e.target.checked)}
                      className="accent-[#E05A2B] w-4 h-4 rounded"
                    />
                  </label>
                </div>
              )}
            </section>

            {/* Extracted Palette + Export Actions */}
            {result && params.outputStyle !== 'lineart' && result.palette.length > 0 && (
              <section className="pt-3 border-t border-white/8 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-[#F1F2F4]">Paleta extraída</span>
                  <span className="font-mono-num text-[#8D92A1]">{result.palette.length} cores</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {result.palette.map((hex, i) => (
                    <span
                      key={`${hex}-${i}`}
                      title={hex.toUpperCase()}
                      className="w-4 h-4 rounded border border-white/15"
                      style={{ backgroundColor: hex }}
                    />
                  ))}
                </div>
              </section>
            )}

            <section className="pt-3 border-t border-white/8 space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={handleDownloadPng}
                  disabled={!result || isProcessing}
                  className="py-2 px-2.5 rounded-lg text-xs font-medium bg-white/6 hover:bg-white/12 text-[#E5E7EE] border border-white/8 transition-colors whitespace-nowrap disabled:opacity-40"
                >
                  PNG 2×
                </button>
                <button
                  type="button"
                  onClick={() => setModal('code')}
                  disabled={!result}
                  className="py-2 px-2.5 rounded-lg text-xs font-medium bg-white/6 hover:bg-white/12 text-[#E5E7EE] border border-white/8 transition-colors whitespace-nowrap disabled:opacity-40"
                >
                  Código SVG
                </button>
              </div>
              {result && (
                <p className="text-[11px] text-[#8D92A1] font-mono-num text-center">
                  {result.nodeCount.toLocaleString('pt-BR')} nós · {result.durationMs} ms
                </p>
              )}
              {errorMsg && (
                <p className="text-xs text-[#F87171] pt-1" role="alert">
                  {errorMsg}
                </p>
              )}
            </section>
          </div>
        </aside>
      </main>

      <GuideModal
        open={modal !== null}
        mode={modal || 'pipeline'}
        svgMarkup={result?.svg || ''}
        onClose={() => setModal(null)}
        onCopySvg={handleCopySvg}
        copied={copied}
      />
    </div>
  );
}
