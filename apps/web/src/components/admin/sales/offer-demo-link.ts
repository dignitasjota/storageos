import { toast } from 'sonner';

/** El navegador no dejó abrir la pestaña de la demo: se ofrece abrirla a mano. */
export function offerDemoLink(url: string): void {
  toast.info('El navegador no ha dejado abrir la demo.', {
    duration: 60_000,
    action: { label: 'Abrir', onClick: () => window.open(url, '_blank', 'noopener') },
  });
}
