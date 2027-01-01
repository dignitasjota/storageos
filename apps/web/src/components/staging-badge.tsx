/** Para no confundir staging con producción. No tapa nada: deja pasar los clics. */
export function StagingBadge() {
  return (
    <div
      aria-hidden
      className="pointer-events-none fixed bottom-2 left-2 z-[100] rounded bg-amber-500 px-2 py-0.5 text-xs font-semibold text-black shadow"
    >
      STAGING · datos de prueba
    </div>
  );
}
