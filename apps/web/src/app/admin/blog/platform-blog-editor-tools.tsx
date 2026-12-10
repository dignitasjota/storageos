'use client';

import {
  BLOG_COUPON_CODE_RE,
  PLATFORM_BLOG_WIDGETS,
  PLATFORM_BLOG_WIDGET_LABELS,
  REGISTER_PLAN_SLUGS,
  ctaBlock,
  isSitePathHref,
  signupBlock,
  widgetBlock,
  type BlogCtaBlock,
  type PlatformBlogPostListItemDto,
} from '@storageos/shared';
import { Megaphone, Puzzle } from 'lucide-react';
import { useMemo, useState } from 'react';

import {
  BlogTargetPicker,
  InsertTargetDialog,
  type BlogTargetGroup,
} from '@/components/blog/blog-insert-dialogs';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  useAdminCoupons,
  useAdminPlatformBlogPosts,
  useAdminSubscriptionPlans,
} from '@/lib/admin/hooks';
import { FEATURE_PAGES, SOLUTION_PAGES, marketingPageHref } from '@/lib/marketing/pages';

/**
 * Lo propio del editor del blog de trasteros.pro: a qué páginas de la web se
 * enlaza, sus llamadas a la acción (tarjeta, alta con un plan, cupón de la
 * plataforma y formulario) y sus widgets (planes y calculadora de rentabilidad).
 */

/** Páginas de trasteros.pro a las que puede llevar un enlace, un botón o una tarjeta. */
function usePlatformTargets(currentPostId: string | undefined): BlogTargetGroup[] {
  const posts = useAdminPlatformBlogPosts();
  return useMemo(() => {
    const groups: BlogTargetGroup[] = [
      {
        label: 'TrasterOS',
        options: [
          { value: '/register', label: 'Probar gratis (crear cuenta)' },
          { value: '/precios', label: 'Precios' },
          { value: '/#demo', label: 'Pedir una demo (portada)' },
          { value: '/#contacto', label: 'Contacto (portada)' },
          { value: '/calculadora-rentabilidad-trasteros', label: 'Calculadora de rentabilidad' },
          { value: '/blog', label: 'Blog' },
          { value: '/', label: 'Portada' },
        ],
      },
      {
        label: 'Funcionalidades',
        options: FEATURE_PAGES.map((p) => ({ value: marketingPageHref(p), label: p.navTitle })),
      },
      {
        label: 'Soluciones',
        options: SOLUTION_PAGES.map((p) => ({ value: marketingPageHref(p), label: p.navTitle })),
      },
    ];
    const others = (posts.data ?? []).filter((p) => p.id !== currentPostId);
    if (others.length > 0) {
      groups.push({
        label: 'Entradas del blog',
        options: others.map((p: PlatformBlogPostListItemDto) => ({
          value: `/blog/${p.slug}`,
          label: p.isPublished ? p.title : `${p.title} (borrador)`,
        })),
      });
    }
    return groups;
  }, [posts.data, currentPostId]);
}

export function PlatformTargetPicker({
  currentPostId,
  value,
  onChange,
}: {
  currentPostId: string | undefined;
  value: string;
  onChange: (href: string) => void;
}) {
  const groups = usePlatformTargets(currentPostId);
  return (
    <BlogTargetPicker
      groups={groups}
      value={value}
      onChange={onChange}
      isInternal={isSitePathHref}
      internalLabel="Una página de trasteros.pro"
    />
  );
}

export function PlatformInsertTargetDialog({
  kind,
  initialText,
  currentPostId,
  onClose,
  onInsert,
}: {
  kind: 'link' | 'button';
  initialText: string;
  currentPostId: string | undefined;
  onClose: () => void;
  onInsert: (text: string, href: string) => void;
}) {
  return (
    <InsertTargetDialog
      kind={kind}
      open
      onOpenChange={(o) => !o && onClose()}
      initialText={initialText}
      onInsert={onInsert}
      isInternal={isSitePathHref}
      buttonPlaceholder="Prueba TrasterOS gratis"
      renderPicker={(value, onChange) => (
        <PlatformTargetPicker currentPostId={currentPostId} value={value} onChange={onChange} />
      )}
    />
  );
}

export type PlatformCtaKind = 'cta_card' | 'signup' | 'coupon' | 'lead_form';

const MENU: { kind: PlatformCtaKind; label: string; hint: string }[] = [
  { kind: 'cta_card', label: 'Tarjeta con botón', hint: 'Título, frase, botón y precio «desde»' },
  { kind: 'signup', label: 'Alta con un plan', hint: 'Al registro con el plan ya elegido' },
  { kind: 'coupon', label: 'Cupón', hint: 'Un cupón activo de la plataforma para copiar' },
  { kind: 'lead_form', label: 'Formulario corto', hint: 'Nombre, email, empresa y trasteros' },
];

const TITLES: Record<PlatformCtaKind, string> = {
  cta_card: 'Insertar tarjeta con botón',
  signup: 'Insertar «Alta con un plan»',
  coupon: 'Insertar cupón',
  lead_form: 'Insertar formulario corto',
};

const ALL = '__todos__';

/** «Basic», «Pro»… con el nombre del catálogo si está; si no, el slug. */
function usePlanNames(): Record<string, string> {
  const plans = useAdminSubscriptionPlans();
  return useMemo(() => {
    const names: Record<string, string> = {};
    for (const slug of REGISTER_PLAN_SLUGS) {
      names[slug] =
        plans.data?.find((p) => p.slug === slug)?.name ??
        slug.charAt(0).toUpperCase() + slug.slice(1);
    }
    return names;
  }, [plans.data]);
}

function PlatformInsertCtaDialog({
  kind,
  currentPostId,
  onClose,
  onInsert,
}: {
  kind: PlatformCtaKind;
  currentPostId: string | undefined;
  onClose: () => void;
  onInsert: (markdown: string) => void;
}) {
  const coupons = useAdminCoupons();
  const planNames = usePlanNames();
  const [title, setTitle] = useState('Prueba TrasterOS 30 días gratis');
  const [text, setText] = useState('');
  const [label, setLabel] = useState(kind === 'signup' ? 'Empezar con este plan' : 'Probar gratis');
  const [href, setHref] = useState('/register');
  const [price, setPrice] = useState<string>('no');
  const [plan, setPlan] = useState<string>(ALL);
  const [code, setCode] = useState('');
  const [withTitle, setWithTitle] = useState(false);
  const now = Date.now();
  // Solo los que se pueden usar hoy: activos, en fecha y con usos.
  const usable = (coupons.data ?? []).filter(
    (c) =>
      c.isActive &&
      (!c.validFrom || new Date(c.validFrom).getTime() <= now) &&
      (!c.validUntil || new Date(c.validUntil).getTime() > now) &&
      (c.maxUses === null || c.usedCount < c.maxUses),
  );

  let markdown: string | null = null;
  if (kind === 'cta_card' && title.trim() && label.trim() && href) {
    const block: BlogCtaBlock = {
      type: 'cta_card',
      title: title.trim(),
      text: text.trim() || null,
      label: label.trim(),
      href,
      price: price === 'no' ? null : price === ALL ? '*' : price,
    };
    markdown = ctaBlock(block);
  } else if (kind === 'signup' && label.trim()) {
    markdown = signupBlock(label.trim(), plan === ALL ? null : plan);
  } else if (kind === 'coupon' && BLOG_COUPON_CODE_RE.test(code.trim())) {
    markdown = ctaBlock({ type: 'coupon', code: code.trim().toUpperCase() });
  } else if (kind === 'lead_form') {
    markdown = ctaBlock({
      type: 'lead_form',
      title: withTitle && title.trim() ? title.trim() : null,
    });
  }

  const labelField = (
    <div className="space-y-1">
      <Label htmlFor="pb-cta-label">Texto del botón</Label>
      <Input
        id="pb-cta-label"
        value={label}
        maxLength={60}
        onChange={(e) => setLabel(e.target.value)}
      />
    </div>
  );

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{TITLES[kind]}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          {kind === 'cta_card' && (
            <>
              <div className="space-y-1">
                <Label htmlFor="pb-cta-title">Título</Label>
                <Input
                  id="pb-cta-title"
                  value={title}
                  maxLength={120}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="pb-cta-text">Frase (opcional)</Label>
                <Input
                  id="pb-cta-text"
                  value={text}
                  maxLength={300}
                  placeholder="Sin tarjeta ni permanencia."
                  onChange={(e) => setText(e.target.value)}
                />
              </div>
              {labelField}
              <div className="space-y-1">
                <Label>El botón lleva a</Label>
                <PlatformTargetPicker
                  currentPostId={currentPostId}
                  value={href}
                  onChange={setHref}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="pb-cta-price">Precio «desde X € al mes»</Label>
                <Select value={price} onValueChange={setPrice}>
                  <SelectTrigger id="pb-cta-price">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="no">No enseñar precio</SelectItem>
                    <SelectItem value={ALL}>El del plan más barato</SelectItem>
                    {REGISTER_PLAN_SLUGS.map((slug) => (
                      <SelectItem key={slug} value={slug}>
                        El del plan {planNames[slug]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  Sale el precio de hoy del catálogo, con o sin IVA como en /precios.
                </p>
              </div>
            </>
          )}

          {kind === 'signup' && (
            <>
              <div className="space-y-1">
                <Label htmlFor="pb-cta-plan">Plan</Label>
                <Select value={plan} onValueChange={setPlan}>
                  <SelectTrigger id="pb-cta-plan">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ALL}>Sin elegir (lo elige al registrarse)</SelectItem>
                    {REGISTER_PLAN_SLUGS.map((slug) => (
                      <SelectItem key={slug} value={slug}>
                        {planNames[slug]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {labelField}
              <p className="text-xs text-muted-foreground">
                Lleva al registro con ese plan ya elegido (30 días de prueba).
              </p>
            </>
          )}

          {kind === 'coupon' && (
            <>
              {usable.length > 0 && (
                <div className="space-y-1">
                  <Label htmlFor="pb-cta-coupon">Cupones de la plataforma que valen hoy</Label>
                  <Select value={code} onValueChange={setCode}>
                    <SelectTrigger id="pb-cta-coupon">
                      <SelectValue placeholder="Elige un cupón" />
                    </SelectTrigger>
                    <SelectContent>
                      {usable.map((c) => (
                        <SelectItem key={c.id} value={c.code}>
                          {c.code}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
              <div className="space-y-1">
                <Label htmlFor="pb-cta-code">Código</Label>
                <Input
                  id="pb-cta-code"
                  value={code}
                  maxLength={40}
                  placeholder="BIENVENIDA"
                  aria-invalid={code.trim().length > 0 && !BLOG_COUPON_CODE_RE.test(code.trim())}
                  onChange={(e) => setCode(e.target.value)}
                />
              </div>
              <p className="text-xs text-muted-foreground">
                En la web solo sale mientras el cupón esté activo, en fecha y con usos. El registro
                no admite cupones: el lector lo copia y lo aplica al contratar el plan.
              </p>
            </>
          )}

          {kind === 'lead_form' && (
            <>
              <p className="text-sm text-muted-foreground">
                Nombre, email, teléfono, empresa y trasteros, con privacidad y ofertas. Llega a
                Leads con el origen «Blog de TrasterOS» y la entrada como campaña.
              </p>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={withTitle} onCheckedChange={(v) => setWithTitle(v === true)} />
                Título propio (si no, «¿Te ayudamos a ponerlo en marcha?»)
              </label>
              {withTitle && (
                <Input
                  aria-label="Título del formulario"
                  value={title}
                  maxLength={120}
                  onChange={(e) => setTitle(e.target.value)}
                />
              )}
            </>
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            type="button"
            disabled={!markdown}
            onClick={() => {
              if (!markdown) return;
              onInsert(markdown);
              onClose();
            }}
          >
            Insertar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Menús «Llamada a la acción» y «Widget» del editor del blog de trasteros.pro. */
export function PlatformBlogExtraTools({
  insertText,
  currentPostId,
}: {
  insertText: (text: string, asBlock: boolean) => void;
  currentPostId: string | undefined;
}) {
  const [ctaKind, setCtaKind] = useState<PlatformCtaKind | null>(null);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline" size="sm">
            <Megaphone className="mr-1 h-4 w-4" /> Llamada a la acción
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {MENU.map((item) => (
            <DropdownMenuItem
              key={item.kind}
              onSelect={() => setCtaKind(item.kind)}
              className="flex-col items-start gap-0"
            >
              <span>{item.label}</span>
              <span className="text-xs text-muted-foreground">{item.hint}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline" size="sm">
            <Puzzle className="mr-1 h-4 w-4" /> Widget
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {PLATFORM_BLOG_WIDGETS.map((w) => (
            <DropdownMenuItem key={w} onSelect={() => insertText(widgetBlock(w), true)}>
              {PLATFORM_BLOG_WIDGET_LABELS[w]}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {ctaKind && (
        <PlatformInsertCtaDialog
          key={ctaKind}
          kind={ctaKind}
          currentPostId={currentPostId}
          onClose={() => setCtaKind(null)}
          onInsert={(markdown) => insertText(markdown, true)}
        />
      )}
    </>
  );
}
