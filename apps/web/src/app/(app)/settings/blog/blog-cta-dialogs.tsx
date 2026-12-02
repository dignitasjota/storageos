'use client';

import { BLOG_COUPON_CODE_RE, ctaBlock, type BlogCtaBlock } from '@storageos/shared';
import { useState } from 'react';

import { TargetPicker } from './blog-insert-dialogs';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useCoupons } from '@/lib/coupons/hooks';
import { useFacilities, useUnitTypes } from '@/lib/facilities/hooks';

export type BlogCtaKind = BlogCtaBlock['type'];

export const BLOG_CTA_MENU: { kind: BlogCtaKind; label: string; hint: string }[] = [
  { kind: 'cta_card', label: 'Tarjeta con botón', hint: 'Título, frase, botón y precio «desde»' },
  { kind: 'book_size', label: 'Reservar un tamaño', hint: 'Con local y tamaño ya elegidos' },
  { kind: 'coupon', label: 'Cupón', hint: 'Código para copiar y reservar con él' },
  { kind: 'contact', label: 'Contactar', hint: 'WhatsApp y llamar' },
  { kind: 'lead_form', label: 'Formulario corto', hint: 'Nombre y teléfono o email' },
];

const TITLES: Record<BlogCtaKind, string> = {
  cta_card: 'Insertar tarjeta con botón',
  book_size: 'Insertar «Reservar un tamaño»',
  coupon: 'Insertar cupón',
  contact: 'Insertar «Contactar»',
  lead_form: 'Insertar formulario corto',
};

const ALL = '__todos__';

/** Diálogo de cada llamada a la acción: devuelve el bloque ya escrito. */
export function InsertCtaDialog({
  kind,
  open,
  onOpenChange,
  onInsert,
  currentPostId,
}: {
  kind: BlogCtaKind;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onInsert: (markdown: string) => void;
  currentPostId: string | undefined;
}) {
  const facilities = useFacilities();
  const unitTypes = useUnitTypes();
  const coupons = useCoupons();
  const localFacilities = (facilities.data ?? []).filter((f) => f.isActive && f.publicSlug);

  const [title, setTitle] = useState('¿Necesitas un trastero?');
  const [text, setText] = useState('');
  const [label, setLabel] = useState(kind === 'book_size' ? 'Reservar este tamaño' : 'Reservar');
  const [href, setHref] = useState('web:reservar');
  const [price, setPrice] = useState<string>('no');
  const [unitTypeId, setUnitTypeId] = useState('');
  const [facilitySlug, setFacilitySlug] = useState<string>(ALL);
  const [code, setCode] = useState('');
  const [withTitle, setWithTitle] = useState(false);

  const usableCoupons = (coupons.data ?? []).filter((c) => c.isActive && c.kind === 'standard');
  const facilityOf = (v: string) => (v === ALL ? null : v);

  let block: BlogCtaBlock | null = null;
  if (kind === 'cta_card' && title.trim() && label.trim() && href) {
    block = {
      type: 'cta_card',
      title: title.trim(),
      text: text.trim() || null,
      label: label.trim(),
      href,
      price: price === 'no' ? null : price === ALL ? '*' : price,
    };
  } else if (kind === 'book_size' && unitTypeId && label.trim()) {
    block = {
      type: 'book_size',
      label: label.trim(),
      unitTypeId,
      facilitySlug: facilityOf(facilitySlug),
    };
  } else if (kind === 'coupon' && BLOG_COUPON_CODE_RE.test(code.trim())) {
    block = { type: 'coupon', code: code.trim().toUpperCase() };
  } else if (kind === 'contact') {
    block = { type: 'contact', facilitySlug: facilityOf(facilitySlug) };
  } else if (kind === 'lead_form') {
    block = { type: 'lead_form', title: withTitle && title.trim() ? title.trim() : null };
  }

  const facilitySelect = (allLabel: string) => (
    <Select value={facilitySlug} onValueChange={setFacilitySlug}>
      <SelectTrigger id="blog-cta-facility">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL}>{allLabel}</SelectItem>
        {localFacilities.map((f) => (
          <SelectItem key={f.id} value={f.publicSlug!}>
            {f.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{TITLES[kind]}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          {kind === 'cta_card' && (
            <>
              <div className="space-y-1">
                <Label htmlFor="blog-cta-title">Título</Label>
                <Input
                  id="blog-cta-title"
                  value={title}
                  maxLength={120}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="blog-cta-text">Frase (opcional)</Label>
                <Input
                  id="blog-cta-text"
                  value={text}
                  maxLength={300}
                  placeholder="Sin permanencia y con acceso todos los días."
                  onChange={(e) => setText(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="blog-cta-label">Texto del botón</Label>
                <Input
                  id="blog-cta-label"
                  value={label}
                  maxLength={60}
                  onChange={(e) => setLabel(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label>El botón lleva a</Label>
                <TargetPicker currentPostId={currentPostId} value={href} onChange={setHref} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="blog-cta-price">Precio «desde X €/mes»</Label>
                <Select value={price} onValueChange={setPrice}>
                  <SelectTrigger id="blog-cta-price">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="no">No enseñar precio</SelectItem>
                    <SelectItem value={ALL}>El más barato de toda la web</SelectItem>
                    {localFacilities.map((f) => (
                      <SelectItem key={f.id} value={f.publicSlug!}>
                        El más barato de {f.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  Con IVA y del trastero disponible más barato, como en el resto de la web.
                </p>
              </div>
            </>
          )}

          {kind === 'book_size' && (
            <>
              <div className="space-y-1">
                <Label htmlFor="blog-cta-size">Tamaño</Label>
                <Select value={unitTypeId} onValueChange={setUnitTypeId}>
                  <SelectTrigger id="blog-cta-size">
                    <SelectValue placeholder="Elige el tamaño" />
                  </SelectTrigger>
                  <SelectContent>
                    {(unitTypes.data ?? [])
                      .filter((u) => u.isActive)
                      .map((u) => (
                        <SelectItem key={u.id} value={u.id}>
                          {u.name}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="blog-cta-facility">Local</Label>
                {facilitySelect('El primero que lo tenga libre')}
              </div>
              <div className="space-y-1">
                <Label htmlFor="blog-cta-label">Texto del botón</Label>
                <Input
                  id="blog-cta-label"
                  value={label}
                  maxLength={60}
                  onChange={(e) => setLabel(e.target.value)}
                />
              </div>
              <p className="text-xs text-muted-foreground">
                Si ese tamaño está agotado, el botón pasa solo a «Avísame cuando haya» (lista de
                espera).
              </p>
            </>
          )}

          {kind === 'coupon' && (
            <>
              {usableCoupons.length > 0 && (
                <div className="space-y-1">
                  <Label htmlFor="blog-cta-coupon">Tus cupones activos</Label>
                  <Select value={code} onValueChange={setCode}>
                    <SelectTrigger id="blog-cta-coupon">
                      <SelectValue placeholder="Elige un cupón" />
                    </SelectTrigger>
                    <SelectContent>
                      {usableCoupons.map((c) => (
                        <SelectItem key={c.id} value={c.code}>
                          {c.code} · {c.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
              <div className="space-y-1">
                <Label htmlFor="blog-cta-code">Código</Label>
                <Input
                  id="blog-cta-code"
                  value={code}
                  maxLength={40}
                  placeholder="VERANO25"
                  aria-invalid={code.trim().length > 0 && !BLOG_COUPON_CODE_RE.test(code.trim())}
                  onChange={(e) => setCode(e.target.value)}
                />
              </div>
              <p className="text-xs text-muted-foreground">
                En la web solo sale mientras el cupón esté activo, en fecha y con usos.
              </p>
            </>
          )}

          {kind === 'contact' && (
            <>
              <div className="space-y-1">
                <Label htmlFor="blog-cta-facility">Teléfono de</Label>
                {facilitySelect('El del negocio (primer local con teléfono)')}
              </div>
              <p className="text-xs text-muted-foreground">
                Sale WhatsApp (si tienes el número configurado) y «Llamar». Sin número, ese botón no
                se enseña.
              </p>
            </>
          )}

          {kind === 'lead_form' && (
            <>
              <p className="text-sm text-muted-foreground">
                Nombre y teléfono o email, con la casilla de privacidad. Llega a Contactos con el
                origen «Blog de la web» y la entrada como campaña, y el equipo recibe el aviso.
              </p>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={withTitle} onCheckedChange={(v) => setWithTitle(v === true)} />
                Título propio (si no, «¿Te llamamos?»)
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
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancelar
          </Button>
          <Button
            type="button"
            disabled={!block}
            onClick={() => {
              if (!block) return;
              onInsert(ctaBlock(block));
              onOpenChange(false);
            }}
          >
            Insertar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
