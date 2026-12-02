'use client';

import {
  blogCampaign,
  type BlogCtaBlock,
  type BlogCtaType,
  type BlogEndCta,
  type PublicBlogCouponDto,
  type PublicLandingDto,
} from '@storageos/shared';
import { ArrowRight, Check, Copy, MessageCircle, Phone, Tag } from 'lucide-react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

import { trackEvent } from '../google-analytics';
import { bookHref, bookHrefFor, legalHref, type PublicWebLocale } from '../i18n/messages';
import { formatPrice, grossPrice, pricedTypes } from '../price-format';
import { softAccent, type PromoTheme } from '../promo/promo-theme';
import { type SiteLinkContext } from '../site-links';

import { EmailTypoHint } from '@/components/email-typo-hint';
import {
  currentClickIds,
  currentTrafficSource,
  recordBlogOrigin,
  trackWebEvent,
} from '@/lib/attribution';
import { readTenantConsent, TENANT_CONSENT_EVENT } from '@/lib/tenant-consent';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

/** La entrada en la que están las llamadas a la acción (sin ella, la vista previa del panel). */
export interface BlogCtaPost {
  slug: string;
  title: string;
}

export interface BlogCtaContext {
  ctx: SiteLinkContext;
  theme: PromoTheme;
  landing: PublicLandingDto | null;
  post: BlogCtaPost | null;
  /** Cupones que se pueden usar; null en la vista previa del panel. */
  coupons: PublicBlogCouponDto[] | null;
  resolve: (href: string) => string;
  siteOrigin: string | null;
}

/** Destino de un clic sin datos personales (para GA4). */
function destinationOf(href: string): string {
  if (href.startsWith('tel:')) return 'phone';
  if (href.includes('wa.me/')) return 'whatsapp';
  if (/\/(book|reservar)\b/.test(href)) return href.includes('waitlist=1') ? 'waitlist' : 'booking';
  if (href.startsWith('web:')) return href.slice(4).split('/')[0] ?? 'web';
  return href.startsWith('http') ? 'external' : 'web';
}

/**
 * Clic en una llamada a la acción de una entrada: evento `blog_cta_click` en
 * GA4 (solo con consentimiento; lo decide `trackEvent`), el clic en la medición
 * propia de la entrada y, si la visita no traía origen, la entrada como origen
 * (así la reserva o el contacto que salgan de aquí se le atribuyen).
 */
export function trackBlogCta(
  c: BlogCtaContext,
  type: BlogCtaType | 'button' | 'end',
  dest: string,
) {
  if (!c.post) return;
  trackEvent('blog_cta_click', {
    post_slug: c.post.slug,
    cta_type: type,
    destination: destinationOf(dest),
  });
  trackWebEvent(c.ctx.tenantSlug, 'cta_click');
  recordBlogOrigin(c.ctx.tenantSlug, blogCampaign(c.post.slug));
}

function CtaLink({
  c,
  href,
  type,
  children,
  className,
  style,
}: {
  c: BlogCtaContext;
  href: string;
  type: BlogCtaType | 'button' | 'end';
  children: React.ReactNode;
  className: string;
  style?: React.CSSProperties;
}) {
  const url = c.resolve(href);
  const external =
    url.startsWith('http') &&
    !(c.siteOrigin && url.startsWith(c.siteOrigin)) &&
    !url.includes('/book/');
  return (
    <Link
      href={url}
      {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
      onClick={() => trackBlogCta(c, type, href.startsWith('web:') ? href : url)}
      className={className}
      style={style}
    >
      {children}
    </Link>
  );
}

const btn = (theme: PromoTheme) =>
  `inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold text-white shadow-sm transition-opacity hover:opacity-90 ${theme.button} ${theme.upper ? 'uppercase tracking-wide' : ''}`;

const outlineBtn = (theme: PromoTheme) =>
  `inline-flex items-center justify-center gap-2 border px-5 py-3 text-sm font-semibold transition-colors hover:bg-muted/50 ${theme.button}`;

/** Precio «desde» con IVA del trastero disponible más barato (de un local o de toda la web). */
function fromPrice(landing: PublicLandingDto | null, scope: string | null): number | null {
  if (!landing || !scope) return null;
  const facilities =
    scope === '*' ? landing.facilities : landing.facilities.filter((f) => f.publicSlug === scope);
  const prices = facilities.flatMap((f) =>
    pricedTypes(f.unitTypes, { onlyAvailable: true }).map((u) => grossPrice(u)),
  );
  return prices.length > 0 ? Math.min(...prices) : null;
}

/** El bloque que toque de los de llamada a la acción. */
export function BlogCtaBlockView({ block, c }: { block: BlogCtaBlock; c: BlogCtaContext }) {
  switch (block.type) {
    case 'cta_card':
      return <BlogCtaCard block={block} c={c} />;
    case 'book_size':
      return <BlogBookSize block={block} c={c} />;
    case 'coupon':
      return <BlogCoupon code={block.code} c={c} />;
    case 'contact':
      return <BlogContact facilitySlug={block.facilitySlug} c={c} />;
    case 'lead_form':
      return <BlogLeadForm title={block.title} c={c} />;
  }
}

function CardBox({ c, children }: { c: BlogCtaContext; children: React.ReactNode }) {
  return (
    <div
      className={`border p-5 sm:p-6 ${c.theme.radius}`}
      style={{ borderColor: c.theme.accent, backgroundColor: softAccent(c.theme, 0.06) }}
    >
      {children}
    </div>
  );
}

/** Tarjeta: título, frase, «desde X €/mes» opcional y un botón. */
export function BlogCtaCard({
  block,
  c,
  type = 'cta_card',
}: {
  block: { title: string; text: string | null; label: string; href: string; price: string | null };
  c: BlogCtaContext;
  type?: 'cta_card' | 'end';
}) {
  const t = useTranslations('publicWeb.blog');
  const locale: PublicWebLocale = c.ctx.locale;
  const price = fromPrice(c.landing, block.price);
  return (
    <CardBox c={c}>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p
            className={`text-lg font-semibold text-foreground ${c.theme.upper ? 'uppercase tracking-wide' : ''}`}
          >
            {block.title}
          </p>
          {block.text && <p className="mt-1 text-sm text-foreground/80">{block.text}</p>}
          {price !== null && (
            <p className="mt-2 text-sm text-muted-foreground">
              {t('ctaFrom')}{' '}
              <span className="text-base font-semibold text-foreground">
                {formatPrice(price, locale)}
              </span>{' '}
              {t('ctaPerMonth')}
            </p>
          )}
          {!c.landing && block.price && (
            <p className="mt-2 text-xs text-muted-foreground">{t('ctaPricePreview')}</p>
          )}
        </div>
        <CtaLink
          c={c}
          href={block.href}
          type={type}
          className={`${btn(c.theme)} shrink-0`}
          style={{ backgroundColor: c.theme.accent }}
        >
          {block.label}
          <ArrowRight className="h-4 w-4" aria-hidden />
        </CtaLink>
      </div>
    </CardBox>
  );
}

/** Reservar un tamaño concreto; agotado en ese local, «Avísame cuando haya». */
function BlogBookSize({
  block,
  c,
}: {
  block: Extract<BlogCtaBlock, { type: 'book_size' }>;
  c: BlogCtaContext;
}) {
  const t = useTranslations('publicWeb.blog');
  const locale: PublicWebLocale = c.ctx.locale;
  if (!c.landing) {
    return (
      <CardBox c={c}>
        <p className="text-sm font-semibold">{block.label}</p>
        <p className="mt-1 text-xs text-muted-foreground">{t('bookSizePreview')}</p>
      </CardBox>
    );
  }
  const candidates = c.landing.facilities
    .filter((f) => !block.facilitySlug || f.publicSlug === block.facilitySlug)
    .flatMap((f) => {
      const u = f.unitTypes.find((x) => x.id === block.unitTypeId);
      return u ? [{ f, u }] : [];
    });
  // El tamaño ya no existe (o el local): no se pinta nada.
  if (candidates.length === 0) return null;
  const found = candidates.find((x) => x.u.available > 0) ?? candidates[0]!;
  const soldOut = found.u.available === 0;
  const href = bookHrefFor(c.landing, locale, {
    facilityId: found.f.id,
    unitTypeId: found.u.id,
    ...(soldOut ? { waitlist: true } : {}),
  });
  const price = pricedTypes([found.u]).length > 0 ? grossPrice(found.u) : null;
  return (
    <CardBox c={c}>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="font-semibold text-foreground">{found.u.name}</p>
          <p className="mt-1 text-sm text-muted-foreground">
            {found.f.name}
            {soldOut ? (
              <span className="ml-2 font-medium text-destructive">· {t('soldOutHere')}</span>
            ) : price !== null ? (
              <>
                {' · '}
                {t('ctaFrom')} {formatPrice(price, locale)} {t('ctaPerMonth')}
              </>
            ) : null}
          </p>
        </div>
        <CtaLink
          c={c}
          href={href}
          type="book_size"
          className={soldOut ? `${outlineBtn(c.theme)} shrink-0` : `${btn(c.theme)} shrink-0`}
          style={
            soldOut
              ? { borderColor: c.theme.accent, color: c.theme.accent }
              : { backgroundColor: c.theme.accent }
          }
        >
          {soldOut ? t('notifyWhenAvailable') : block.label}
          {!soldOut && <ArrowRight className="h-4 w-4" aria-hidden />}
        </CtaLink>
      </div>
    </CardBox>
  );
}

/** Cupón con «Copiar» y «Reservar con este cupón»; si no se puede usar, no sale. */
function BlogCoupon({ code, c }: { code: string; c: BlogCtaContext }) {
  const t = useTranslations('publicWeb.blog');
  const locale: PublicWebLocale = c.ctx.locale;
  const [copied, setCopied] = useState(false);
  const coupon = c.coupons?.find((x) => x.code === code) ?? null;
  if (c.coupons && !coupon) return null;
  const href = c.landing
    ? bookHrefFor(c.landing, locale, { coupon: code })
    : bookHref(c.ctx.tenantSlug, locale, { coupon: code }, c.ctx.customDomain);
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* sin portapapeles: el código se ve igualmente */
    }
    trackBlogCta(c, 'coupon', 'copy');
  }
  return (
    <CardBox c={c}>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Tag className="h-4 w-4" style={{ color: c.theme.accent }} aria-hidden />
            {coupon ? t('couponTitle', { summary: coupon.summary }) : t('couponPreview')}
          </p>
          <p className="mt-2 flex flex-wrap items-center gap-2">
            <code
              className={`border border-dashed px-3 py-1.5 font-mono text-base font-bold tracking-wider ${c.theme.button}`}
              style={{ borderColor: c.theme.accent }}
            >
              {code}
            </code>
            <button
              type="button"
              onClick={() => void copy()}
              className="inline-flex items-center gap-1 text-sm font-medium underline-offset-2 hover:underline"
              aria-live="polite"
            >
              {copied ? (
                <Check className="h-4 w-4" aria-hidden />
              ) : (
                <Copy className="h-4 w-4" aria-hidden />
              )}
              {copied ? t('couponCopied') : t('couponCopy')}
            </button>
          </p>
        </div>
        <CtaLink
          c={c}
          href={href}
          type="coupon"
          className={`${btn(c.theme)} shrink-0`}
          style={{ backgroundColor: c.theme.accent }}
        >
          {t('couponBook')}
          <ArrowRight className="h-4 w-4" aria-hidden />
        </CtaLink>
      </div>
    </CardBox>
  );
}

/** Teléfono y WhatsApp del negocio (o del local); sin número, ese botón no sale. */
function BlogContact({ facilitySlug, c }: { facilitySlug: string | null; c: BlogCtaContext }) {
  const t = useTranslations('publicWeb.blog');
  if (!c.landing) {
    return (
      <CardBox c={c}>
        <p className="text-sm font-semibold">{t('contactTitle')}</p>
        <p className="mt-1 text-xs text-muted-foreground">{t('contactPreview')}</p>
      </CardBox>
    );
  }
  const facility = facilitySlug
    ? c.landing.facilities.find((f) => f.publicSlug === facilitySlug)
    : undefined;
  const phone =
    facility?.contactPhone ??
    c.landing.facilities.find((f) => f.contactPhone)?.contactPhone ??
    null;
  const message = t('whatsappFromPost', { title: c.post?.title ?? '' });
  const whatsapp = c.landing.whatsappNumber
    ? `https://wa.me/${c.landing.whatsappNumber}?text=${encodeURIComponent(message)}`
    : null;
  if (!phone && !whatsapp) return null;
  const tel = phone ? `tel:${phone.replace(/[^\d+]/g, '')}` : null;
  return (
    <CardBox c={c}>
      <p
        className={`font-semibold text-foreground ${c.theme.upper ? 'uppercase tracking-wide' : ''}`}
      >
        {t('contactTitle')}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        {whatsapp && (
          <a
            href={whatsapp}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => trackBlogCta(c, 'contact', whatsapp)}
            className={`${btn(c.theme)} bg-[#1f8f4e]`}
          >
            <MessageCircle className="h-4 w-4" aria-hidden />
            {t('contactWhatsapp')}
          </a>
        )}
        {tel && (
          <a
            href={tel}
            onClick={() => trackBlogCta(c, 'contact', tel)}
            className={outlineBtn(c.theme)}
            style={{ borderColor: c.theme.accent, color: c.theme.accent }}
          >
            <Phone className="h-4 w-4" aria-hidden />
            {t('contactCall')}
          </a>
        )}
      </div>
    </CardBox>
  );
}

/** Formulario corto: crea un contacto con la campaña de la entrada. */
function BlogLeadForm({ title, c }: { title: string | null; c: BlogCtaContext }) {
  const t = useTranslations('publicWeb.blog');
  const locale = useLocale();
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = `w-full border px-3 py-2.5 text-base sm:text-sm ${c.theme.button} border-input bg-background`;
  const ids = (name: string) => `blog-lead-${name}`;

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!c.post) {
      setError(t('formPreview'));
      return;
    }
    const fd = new FormData(e.currentTarget);
    const phone = String(fd.get('phone') ?? '').trim();
    if (!phone && !email.trim()) {
      setError(t('formNeedContact'));
      return;
    }
    setError(null);
    setLoading(true);
    const origin = currentTrafficSource(c.ctx.tenantSlug);
    const clickIds = currentClickIds(c.ctx.tenantSlug);
    try {
      const res = await fetch(
        `${API_URL}/public/landing/${encodeURIComponent(c.ctx.tenantSlug)}/blog/${encodeURIComponent(c.post.slug)}/lead`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: fd.get('name'),
            phone,
            email: email.trim(),
            acceptPrivacy: fd.get('privacy') === 'on',
            acceptsMarketing: fd.get('marketing') === 'on',
            hp: fd.get('hp') || '',
            ...(origin?.source ? { utmSource: origin.source } : {}),
            ...(origin?.medium ? { utmMedium: origin.medium } : {}),
            ...(clickIds ? { clickIds } : {}),
          }),
        },
      );
      if (!res.ok) {
        setError(res.status === 429 ? t('formTooMany') : t('formError'));
        return;
      }
      trackBlogCta(c, 'lead_form', 'form');
      trackEvent('generate_lead', { method: 'blog', post_slug: c.post.slug });
      setSent(true);
    } catch {
      setError(t('formError'));
    } finally {
      setLoading(false);
    }
  }

  return (
    <CardBox c={c}>
      <p
        className={`text-lg font-semibold text-foreground ${c.theme.upper ? 'uppercase tracking-wide' : ''}`}
      >
        {title ?? t('formTitle')}
      </p>
      {sent ? (
        <p role="status" className="mt-3 text-sm font-medium">
          {t('formSent')}
        </p>
      ) : (
        <form onSubmit={submit} className="mt-4 grid gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label htmlFor={ids('name')} className="mb-1 block text-sm font-medium">
              {t('formName')}
            </label>
            <input
              id={ids('name')}
              name="name"
              required
              minLength={2}
              maxLength={120}
              autoComplete="name"
              className={field}
            />
          </div>
          <div>
            <label htmlFor={ids('phone')} className="mb-1 block text-sm font-medium">
              {t('formPhone')}
            </label>
            <input
              id={ids('phone')}
              name="phone"
              type="tel"
              maxLength={30}
              autoComplete="tel"
              className={field}
            />
          </div>
          <div>
            <label htmlFor={ids('email')} className="mb-1 block text-sm font-medium">
              {t('formEmail')}
            </label>
            <input
              id={ids('email')}
              name="email"
              type="email"
              maxLength={200}
              autoComplete="email"
              className={field}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <EmailTypoHint value={email} locale={locale} onAccept={setEmail} className="mt-1" />
          </div>
          <p className="text-xs text-muted-foreground sm:col-span-2">{t('formOneRequired')}</p>
          {/* Campo trampa para robots: invisible para las personas. */}
          <div className="hidden" aria-hidden>
            <input name="hp" tabIndex={-1} autoComplete="off" />
          </div>
          <label className="flex items-start gap-2 text-sm sm:col-span-2">
            <input type="checkbox" name="privacy" required className="mt-1" />
            <span>
              {t('formPrivacyBefore')}{' '}
              <a
                href={legalHref(c.ctx.tenantSlug, 'privacidad', c.ctx.customDomain)}
                className="underline"
                target="_blank"
                rel="noopener noreferrer"
              >
                {t('formPrivacyLink')}
              </a>
              .
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm sm:col-span-2">
            <input type="checkbox" name="marketing" className="mt-1" />
            <span>{t('formMarketing')}</span>
          </label>
          {error && (
            <p role="alert" className="text-sm font-medium text-red-600 sm:col-span-2">
              {error}
            </p>
          )}
          <div className="sm:col-span-2">
            <button
              type="submit"
              disabled={loading}
              className={`${btn(c.theme)} disabled:opacity-60`}
              style={{ backgroundColor: c.theme.accent }}
            >
              {t('formSubmit')}
            </button>
          </div>
        </form>
      )}
    </CardBox>
  );
}

/** Llamada a la acción del final de todas las entradas (ajuste del blog). */
export function BlogEndCtaView({ cta, c }: { cta: BlogEndCta; c: BlogCtaContext }) {
  if (!cta.enabled) return null;
  return (
    <BlogCtaCard
      type="end"
      c={c}
      block={{
        title: cta.title,
        text: cta.text || null,
        label: cta.buttonLabel,
        href: cta.href,
        price: null,
      }}
    />
  );
}

/**
 * Barra fija del móvil («Reservar» y WhatsApp): aparece al pasar el 30 % de la
 * entrada y se esconde al llegar al final (no tapa lo último) y mientras está
 * el aviso de cookies.
 */
export function BlogMobileBar({
  c,
  articleId,
  cookieBanner,
}: {
  c: BlogCtaContext;
  articleId: string;
  /** La web pide consentimiento (GA4): mientras no se conteste, el aviso está abajo. */
  cookieBanner: boolean;
}) {
  const t = useTranslations('publicWeb.blog');
  const locale: PublicWebLocale = c.ctx.locale;
  const [visible, setVisible] = useState(false);
  const [consentPending, setConsentPending] = useState(cookieBanner);

  useEffect(() => {
    if (!cookieBanner) return;
    const check = () => setConsentPending(readTenantConsent(c.ctx.tenantSlug) === null);
    check();
    window.addEventListener(TENANT_CONSENT_EVENT, check);
    return () => window.removeEventListener(TENANT_CONSENT_EVENT, check);
  }, [cookieBanner, c.ctx.tenantSlug]);

  useEffect(() => {
    const onScroll = () => {
      const el = document.getElementById(articleId);
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const read = (window.innerHeight - rect.top) / Math.max(1, rect.height);
      // Pasado el 30 % y sin haber llegado al final de la entrada.
      setVisible(read > 0.3 && rect.bottom > window.innerHeight * 0.95);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, [articleId]);

  const book = c.landing
    ? bookHrefFor(c.landing, locale)
    : bookHref(c.ctx.tenantSlug, locale, undefined, c.ctx.customDomain);
  const whatsapp = c.landing?.whatsappNumber
    ? `https://wa.me/${c.landing.whatsappNumber}?text=${encodeURIComponent(
        t('whatsappFromPost', { title: c.post?.title ?? '' }),
      )}`
    : null;
  const show = visible && !consentPending;
  return (
    <div
      aria-hidden={!show}
      className={`fixed inset-x-0 bottom-0 z-40 border-t bg-background/95 p-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom))] shadow-[0_-4px_16px_rgba(0,0,0,0.08)] backdrop-blur transition-transform duration-200 md:hidden ${
        show ? 'translate-y-0' : 'pointer-events-none translate-y-full'
      }`}
    >
      <div className="flex gap-2">
        <Link
          href={book}
          tabIndex={show ? 0 : -1}
          onClick={() => trackBlogCta(c, 'end', book)}
          className={`${btn(c.theme)} flex-1`}
          style={{ backgroundColor: c.theme.accent }}
        >
          {t('mobileBarBook')}
        </Link>
        {whatsapp && (
          <a
            href={whatsapp}
            target="_blank"
            rel="noopener noreferrer"
            tabIndex={show ? 0 : -1}
            onClick={() => trackBlogCta(c, 'contact', whatsapp)}
            aria-label={t('contactWhatsapp')}
            className={`${btn(c.theme)} bg-[#1f8f4e]`}
          >
            <MessageCircle className="h-4 w-4" aria-hidden />
            <span className="sr-only sm:not-sr-only">{t('contactWhatsapp')}</span>
          </a>
        )}
      </div>
    </div>
  );
}
