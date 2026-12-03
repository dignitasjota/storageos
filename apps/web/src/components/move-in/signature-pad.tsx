'use client';

import { SIGNATURE_IMAGE_TARGET_CHARS } from '@storageos/shared';
import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';

interface Props {
  /** Llamado con el data URL (PNG, o JPEG si hace falta) cuando hay trazo, o null al limpiar. */
  onChange: (dataUrl: string | null) => void;
  /**
   * Textos del pad. Por defecto en español (uso desde el panel staff, que
   * siempre está en `es-ES`); la web pública del tenant (`/sign/[token]`)
   * los pasa traducidos vía `next-intl` — el propio componente NO usa
   * `useTranslations` porque se reutiliza en dos árboles de i18n distintos
   * (el global del panel y el aislado de la web pública) y podría montarse
   * sin el namespace `publicWeb` cargado.
   */
  emptyLabel?: string;
  filledLabel?: string;
  clearLabel?: string;
  /** Aviso si, aun reducida, la firma ocupa demasiado para enviarla. */
  tooLargeLabel?: string;
}

/** Ancho máximo de la imagen que se envía (px): de sobra para el PDF. */
const MAX_EXPORT_WIDTH = 600;
/** Calidades del JPEG que se prueban si el PNG ocupa demasiado. */
const JPEG_QUALITIES = [0.85, 0.7, 0.55];

/**
 * Imagen de la firma lista para enviar: a la resolución de la pantalla (sin la
 * densidad de píxeles del móvil o del portátil, que la multiplicaba por 4 o 9),
 * con un ancho máximo, y en PNG; si aun así pasa de `SIGNATURE_IMAGE_TARGET_CHARS`,
 * en JPEG sobre blanco y, si hace falta, más pequeña. Devuelve null si no cabe
 * de ninguna forma (no debería pasar con un trazo de una persona).
 */
export function exportSignature(
  source: HTMLCanvasElement,
  logicalWidth: number,
  logicalHeight: number,
  limit = SIGNATURE_IMAGE_TARGET_CHARS,
): string | null {
  if (logicalWidth <= 0 || logicalHeight <= 0) return null;
  let scale = Math.min(1, MAX_EXPORT_WIDTH / logicalWidth);
  for (let attempt = 0; attempt < 4; attempt++) {
    const width = Math.max(1, Math.round(logicalWidth * scale));
    const height = Math.max(1, Math.round(logicalHeight * scale));
    const target = document.createElement('canvas');
    target.width = width;
    target.height = height;
    const ctx = target.getContext('2d');
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, width, height);
    const png = target.toDataURL('image/png');
    if (png.length <= limit) return png;

    // El JPEG no tiene transparencia: fondo blanco, como el recuadro.
    const opaque = document.createElement('canvas');
    opaque.width = width;
    opaque.height = height;
    const octx = opaque.getContext('2d');
    if (!octx) return null;
    octx.fillStyle = '#ffffff';
    octx.fillRect(0, 0, width, height);
    octx.drawImage(target, 0, 0);
    for (const quality of JPEG_QUALITIES) {
      const jpeg = opaque.toDataURL('image/jpeg', quality);
      if (jpeg.startsWith('data:image/jpeg') && jpeg.length <= limit) return jpeg;
    }
    scale *= 0.7;
  }
  return null;
}

/** Pad de firma sobre canvas (puntero/táctil), sin dependencias externas. */
export function SignaturePad({
  onChange,
  emptyLabel = 'Dibuja tu firma en el recuadro',
  filledLabel = 'Firma capturada',
  clearLabel = 'Limpiar',
  tooLargeLabel = 'Tu firma ocupa demasiado para enviarla: bórrala y vuelve a firmar con un trazo más sencillo.',
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const hasDrawn = useRef(false);
  const ratioRef = useRef(1);
  const [empty, setEmpty] = useState(true);
  const [tooLarge, setTooLarge] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    // Resolución física para que el trazo no salga pixelado en pantalla; al
    // enviarla se reduce (`exportSignature`).
    const ratio = window.devicePixelRatio || 1;
    ratioRef.current = ratio;
    const rect = canvas.getBoundingClientRect();
    canvas.width = rect.width * ratio;
    canvas.height = rect.height * ratio;
    ctx.scale(ratio, ratio);
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#111';
  }, []);

  function pos(e: React.PointerEvent<HTMLCanvasElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function start(e: React.PointerEvent<HTMLCanvasElement>) {
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return;
    drawing.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = pos(e);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
  }

  function move(e: React.PointerEvent<HTMLCanvasElement>) {
    if (!drawing.current) return;
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return;
    const p = pos(e);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    if (!hasDrawn.current) {
      hasDrawn.current = true;
      setEmpty(false);
    }
  }

  function end() {
    if (!drawing.current) return;
    drawing.current = false;
    const canvas = canvasRef.current;
    if (!hasDrawn.current || !canvas) return;
    const ratio = ratioRef.current;
    const image = exportSignature(canvas, canvas.width / ratio, canvas.height / ratio);
    setTooLarge(image === null);
    onChange(image);
  }

  function clear() {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    hasDrawn.current = false;
    setEmpty(true);
    setTooLarge(false);
    onChange(null);
  }

  return (
    <div className="space-y-2">
      <canvas
        ref={canvasRef}
        className="h-40 w-full touch-none rounded-md border bg-white"
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={end}
        onPointerLeave={end}
      />
      <div className="flex items-center justify-between gap-2">
        <span
          className={tooLarge ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}
          role={tooLarge ? 'alert' : undefined}
        >
          {tooLarge ? tooLargeLabel : empty ? emptyLabel : filledLabel}
        </span>
        <Button type="button" variant="ghost" size="sm" onClick={clear}>
          {clearLabel}
        </Button>
      </div>
    </div>
  );
}
