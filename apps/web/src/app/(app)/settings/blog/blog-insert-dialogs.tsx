'use client';

import { BLOG_WEB_SECTIONS, BLOG_WEB_SECTION_LABELS, citySlug } from '@storageos/shared';
import { useMemo } from 'react';

import {
  BlogTargetPicker,
  InsertTargetDialog as SharedInsertTargetDialog,
  type BlogTargetGroup as TargetGroup,
} from '@/components/blog/blog-insert-dialogs';
import { useBlogPosts } from '@/lib/blog/hooks';
import { useFacilities } from '@/lib/facilities/hooks';
import { usePromoLandings } from '@/lib/promo-landings/hooks';

export {
  InsertCalloutDialog,
  InsertComparisonDialog,
  InsertFaqDialog,
  InsertImageDialog,
  InsertVideoDialog,
  imageMarkdown,
} from '@/components/blog/blog-insert-dialogs';

/** Destinos de la propia web: secciones, locales, ciudades, entradas y landings. */
function useWebTargets(currentPostId: string | undefined): TargetGroup[] {
  const facilities = useFacilities();
  const posts = useBlogPosts();
  const promos = usePromoLandings();
  return useMemo(() => {
    const groups: TargetGroup[] = [
      {
        label: 'Secciones de tu web',
        options: BLOG_WEB_SECTIONS.map((s) => ({
          value: `web:${s}`,
          label: BLOG_WEB_SECTION_LABELS[s],
        })),
      },
    ];
    const active = (facilities.data ?? []).filter((f) => f.isActive && f.publicSlug);
    if (active.length > 0) {
      groups.push({
        label: 'Locales',
        options: active.map((f) => ({ value: `web:local/${f.publicSlug}`, label: f.name })),
      });
    }
    const cities = [...new Set(active.map((f) => f.city).filter(Boolean))] as string[];
    if (cities.length > 0) {
      groups.push({
        label: 'Páginas de ciudad',
        options: cities.map((c) => ({
          value: `web:pagina/trasteros-en-${citySlug(c)}`,
          label: `Trasteros en ${c}`,
        })),
      });
    }
    const others = (posts.data ?? []).filter((p) => p.id !== currentPostId);
    if (others.length > 0) {
      groups.push({
        label: 'Entradas del blog',
        options: others.map((p) => ({
          value: `web:post/${p.slug}`,
          label: p.isPublished ? p.title : `${p.title} (borrador)`,
        })),
      });
    }
    const landings = promos.data ?? [];
    if (landings.length > 0) {
      groups.push({
        label: 'Landings de promoción',
        options: landings.map((l) => ({ value: `web:promo/${l.slug}`, label: l.name })),
      });
    }
    return groups;
  }, [facilities.data, posts.data, promos.data, currentPostId]);
}

const isWebHref = (href: string) => href.startsWith('web:');

/** Destino de un enlace o botón: una página de tu web o una dirección externa. */
export function TargetPicker({
  currentPostId,
  value,
  onChange,
}: {
  currentPostId: string | undefined;
  value: string;
  onChange: (href: string) => void;
}) {
  const groups = useWebTargets(currentPostId);
  return (
    <BlogTargetPicker groups={groups} value={value} onChange={onChange} isInternal={isWebHref} />
  );
}

/** «Insertar enlace» o «Insertar botón»: texto + destino de la web del negocio. */
export function InsertTargetDialog({
  kind,
  open,
  onOpenChange,
  initialText,
  currentPostId,
  onInsert,
}: {
  kind: 'link' | 'button';
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialText: string;
  currentPostId: string | undefined;
  onInsert: (text: string, href: string) => void;
}) {
  return (
    <SharedInsertTargetDialog
      kind={kind}
      open={open}
      onOpenChange={onOpenChange}
      initialText={initialText}
      onInsert={onInsert}
      isInternal={isWebHref}
      renderPicker={(value, onChange) => (
        <TargetPicker currentPostId={currentPostId} value={value} onChange={onChange} />
      )}
    />
  );
}
