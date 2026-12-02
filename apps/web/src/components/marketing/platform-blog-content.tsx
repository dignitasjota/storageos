'use client';

import {
  BLOG_TOC_MIN_H2,
  PLATFORM_BLOG_WIDGET_LABELS,
  REGISTER_PLAN_SLUGS,
  blogHeadingsByBlock,
  demoteBlogH1,
  splitBlogContent,
  type PlatformBlogEndCta,
  type PublicBlogCouponDto,
} from '@storageos/shared';
import { ArrowRight } from 'lucide-react';
import Link from 'next/link';

import { PlatformBlogLeadForm } from './platform-blog-lead-form';
import { trackPlatformBlogCta } from './platform-blog-track';
import { PricingCards, type PricingPlanView } from './pricing-cards';
import { ProfitabilityCalculator } from './profitability-calculator';

import type { ReactNode } from 'react';

import {
  BLOG_BLOCK_LABELS_ES,
  BlogCallout,
  BlogComparison,
  BlogFaq,
  BlogToc,
  BlogVideo,
} from '@/components/blog/blog-blocks';
import {
  BlogCouponView,
  BlogCtaBox,
  BlogCtaCardView,
  blogCtaButtonClass,
  type BlogCtaTheme,
} from '@/components/blog/blog-cta-ui';
import { ArticleMarkdown } from '@/components/marketing/article-markdown';

/** Colores y formas de la web de TrasterOS (el azul de la marca). */
export const PLATFORM_BLOG_THEME: BlogCtaTheme = {
  accent: '#2563EB',
  radius: 'rounded-xl',
  upper: false,
  button: 'rounded-md',
};

/** Las opciones del analizador para el blog de trasteros.pro. */
export const PLATFORM_BLOG = { site: 'platform' } as const;

/** Los planes de `/precios` (null en la vista previa del panel: no hay catálogo a mano). */
export interface PlatformBlogPlans {
  plans: PricingPlanView[];
  vatNote: string;
  mostPopular: string;
}

const eur = (n: number) =>
  `${n.toLocaleString('es-ES', {
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  })} €`;

/** Precio «desde» de la tarjeta: el plan más barato (`*`) o el de ese slug. */
function planFromPrice(plans: PlatformBlogPlans | null, scope: string | null): number | null {
  if (!plans || !scope) return null;
  const paid = plans.plans.filter((p) => p.monthly > 0);
  const chosen = scope === '*' ? paid : paid.filter((p) => p.slug === scope);
  return chosen.length > 0 ? Math.min(...chosen.map((p) => p.monthly)) : null;
}

/** Enlace de una llamada a la acción: por el router si es de la web; fuera, en otra pestaña. */
function CtaLink({
  postSlug,
  href,
  type,
  className,
  children,
}: {
  postSlug: string | null;
  href: string;
  type: string;
  className: string;
  children: ReactNode;
}) {
  const external = href.startsWith('http');
  return (
    <Link
      href={href}
      onClick={() => trackPlatformBlogCta(postSlug, type, href)}
      {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
      className={className}
      style={{ backgroundColor: PLATFORM_BLOG_THEME.accent }}
    >
      {children}
    </Link>
  );
}

function signupHref(plan: string | null): string {
  return plan && (REGISTER_PLAN_SLUGS as readonly string[]).includes(plan)
    ? `/register?plan=${plan}`
    : '/register';
}

/** Recuadro con el nombre del bloque (vista previa del panel, sin datos de la web). */
function PreviewBox({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-md border border-dashed bg-muted/40 p-4 text-sm text-muted-foreground">
      {children}
    </div>
  );
}

/**
 * Cuerpo de una entrada del blog de trasteros.pro: el Markdown con sus
 * subtítulos para el índice, los bloques comunes con el blog de los negocios
 * (vídeo, preguntas, recuadro, comparativa) y las llamadas a la acción del
 * SaaS (tarjeta, alta con un plan, cupón, formulario, planes y calculadora).
 * Sin `postSlug` es la vista previa del panel: no mide ni envía nada.
 */
export function PlatformBlogContent({
  markdown,
  postSlug = null,
  showToc = false,
  coupons = null,
  endCta = null,
  plans = null,
}: {
  markdown: string;
  postSlug?: string | null;
  showToc?: boolean;
  /** Cupones que se pueden usar (los demás no salen); null en la vista previa. */
  coupons?: PublicBlogCouponDto[] | null;
  /** Tarjeta del final (ajuste del blog); no sale si la entrada ya acaba en una tarjeta. */
  endCta?: PlatformBlogEndCta | null;
  plans?: PlatformBlogPlans | null;
}) {
  const theme = PLATFORM_BLOG_THEME;
  const labels = BLOG_BLOCK_LABELS_ES;
  const preview = !postSlug;
  const blocks = splitBlogContent(markdown, PLATFORM_BLOG);
  // Los `id` de los subtítulos son los mismos en el texto y en el índice.
  const headings = blogHeadingsByBlock(markdown, PLATFORM_BLOG);
  const toc = headings.flat();
  const withToc = showToc && toc.filter((h) => h.level === 2).length >= BLOG_TOC_MIN_H2;
  const renderMarkdown = (text: string) => <ArticleMarkdown content={text} />;
  const btn = `${blogCtaButtonClass(theme)} shrink-0`;
  const endsWithCard = blocks[blocks.length - 1]?.type === 'cta_card';

  const card = (
    block: {
      title: string;
      text: string | null;
      label: string;
      href: string;
      price: string | null;
    },
    type: string,
  ) => {
    const price = planFromPrice(plans, block.price);
    return (
      <BlogCtaCardView
        theme={theme}
        title={block.title}
        text={block.text}
        extra={
          price !== null ? (
            <p className="mt-2 text-sm text-muted-foreground">
              Desde <span className="text-base font-semibold text-foreground">{eur(price)}</span> al
              mes{plans?.vatNote ? ` · ${plans.vatNote}` : ''}
            </p>
          ) : preview && block.price ? (
            <p className="mt-2 text-xs text-muted-foreground">
              En la web sale «Desde X € al mes» con el precio de hoy de los planes.
            </p>
          ) : null
        }
        action={
          <CtaLink postSlug={postSlug} href={block.href} type={type} className={btn}>
            {block.label}
            <ArrowRight className="h-4 w-4" aria-hidden />
          </CtaLink>
        }
      />
    );
  };

  return (
    <div className="space-y-8">
      {withToc && <BlogToc headings={toc} theme={theme} labels={labels} />}
      {blocks.map((block, i) => {
        switch (block.type) {
          case 'markdown':
            return (
              <ArticleMarkdown
                key={i}
                // El `#` se pinta como H2: la página ya tiene su H1 (el título).
                content={demoteBlogH1(block.text)}
                headings={headings[i] ?? []}
              />
            );
          case 'video':
            return <BlogVideo key={i} embedUrl={block.embedUrl} theme={theme} labels={labels} />;
          case 'faq':
            return (
              <BlogFaq key={i} items={block.items} theme={theme} renderMarkdown={renderMarkdown} />
            );
          case 'callout':
            return (
              <BlogCallout
                key={i}
                kind={block.kind}
                text={block.text}
                theme={theme}
                labels={labels}
                renderMarkdown={renderMarkdown}
              />
            );
          case 'comparison':
            return <BlogComparison key={i} columns={block.columns} />;
          case 'button':
            return (
              <div key={i}>
                <CtaLink postSlug={postSlug} href={block.href} type="button" className={btn}>
                  {block.label}
                  <ArrowRight className="h-4 w-4" aria-hidden />
                </CtaLink>
              </div>
            );
          case 'cta_card':
            return <div key={i}>{card(block, 'cta_card')}</div>;
          case 'signup': {
            const href = signupHref(block.plan);
            return (
              <div key={i}>
                <CtaLink postSlug={postSlug} href={href} type="signup" className={btn}>
                  {block.label}
                  <ArrowRight className="h-4 w-4" aria-hidden />
                </CtaLink>
              </div>
            );
          }
          case 'coupon': {
            const coupon = coupons?.find((c) => c.code === block.code) ?? null;
            // Fuera de la vista previa, un cupón que ya no vale no sale.
            if (coupons && !coupon) return null;
            return (
              <BlogCouponView
                key={i}
                theme={theme}
                code={block.code}
                title={
                  coupon
                    ? `Cupón: ${coupon.summary}`
                    : 'Cupón (en la web solo sale si está activo, en fecha y con usos)'
                }
                copyLabel="Copiar"
                copiedLabel="Copiado"
                onCopy={() => trackPlatformBlogCta(postSlug, 'coupon', 'copy')}
                note={
                  <p className="mt-2 text-xs text-muted-foreground">
                    Pruébalo 30 días gratis y aplica el código al contratar tu plan (Configuración →
                    Suscripción).
                  </p>
                }
                action={
                  <CtaLink postSlug={postSlug} href="/register" type="coupon" className={btn}>
                    Probar gratis
                    <ArrowRight className="h-4 w-4" aria-hidden />
                  </CtaLink>
                }
              />
            );
          }
          case 'lead_form':
            return (
              <BlogCtaBox key={i} theme={theme}>
                <PlatformBlogLeadForm title={block.title} postSlug={postSlug} />
              </BlogCtaBox>
            );
          case 'platform_widget':
            if (block.widget === 'calculadora') {
              return preview ? (
                <PreviewBox key={i}>
                  {PLATFORM_BLOG_WIDGET_LABELS.calculadora}: en la web se ve la calculadora entera.
                </PreviewBox>
              ) : (
                <div key={i} className="rounded-2xl border bg-card p-4 sm:p-6">
                  <ProfitabilityCalculator />
                </div>
              );
            }
            return plans ? (
              <PricingCards
                key={i}
                plans={plans.plans}
                vatNote={plans.vatNote}
                mostPopular={plans.mostPopular}
                compact
                onCta={(href) => trackPlatformBlogCta(postSlug, 'plans', href)}
              />
            ) : (
              <PreviewBox key={i}>
                {PLATFORM_BLOG_WIDGET_LABELS.planes}: en la web salen los planes con sus precios de
                hoy.
              </PreviewBox>
            );
          // Los bloques del blog de los negocios no existen aquí (el analizador no los da).
          default:
            return null;
        }
      })}
      {endCta?.enabled &&
        !endsWithCard &&
        card(
          {
            title: endCta.title,
            text: endCta.text || null,
            label: endCta.buttonLabel,
            href: endCta.href,
            price: null,
          },
          'end',
        )}
    </div>
  );
}
