import { z } from 'zod';

// ============================================================================
// Domiciliación SEPA por tramos de clientes domiciliados (2026-12-05)
//
// La domiciliación SEPA de la plataforma no se cobra por remesa ni por recibo:
// se cobra por TRAMOS de domiciliaciones activas (mandatos SEPA firmados o
// externos, no cancelados ni caducados, de inquilinos no borrados ni de prueba).
//
//  - Planes sin SEPA (Basic, Starter: la tienen con el extra «Domiciliación
//    SEPA»): hasta 150, el precio del extra (9 €); de 151 a 200, 15 € en total
//    (un suplemento de 6 €). Más de 200 no tiene tramo: sigue el último y se le
//    recomienda el Pro (no se bloquea ni se suspende nada).
//  - Planes con SEPA (Pro, Administrador): hasta 500, incluido; de 501 a 1.000,
//    +15 €; de 1.001 a 1.500, +25 €. Más, «a medida»: sigue el último tramo y se
//    avisa al super admin.
//
// Los importes son SUPLEMENTOS al mes sobre lo que ya paga (el extra SEPA o el
// plan), guardados en el catálogo (extra interno «Domiciliaciones
// adicionales», `amount_bands`) y editables en el panel admin. Cada suscripción
// congela los tramos con los que empezó (decisión 6 del catálogo).
// ============================================================================

/** El extra «Domiciliación SEPA» (planes que no la incluyen). */
export const SEPA_ADDON_SLUG = 'addon-sepa';
/** Extra interno con el suplemento del tramo de domiciliaciones. */
export const SEPA_MANDATES_ADDON_SLUG = 'addon-sepa-mandates';
/** Aviso antes de cambiar de tramo: al llegar a este porcentaje del tramo. */
export const SEPA_TIER_WARN_RATIO = 0.9;

export const SepaMandateBandSchema = z.object({
  /** Hasta cuántas domiciliaciones (incluidas) llega el tramo. */
  upTo: z.number().int().min(1).max(1_000_000),
  /** Suplemento al mes (€, precio de lista) sobre lo que ya paga. */
  amount: z.number().min(0).max(100_000),
});
export type SepaMandateBand = z.infer<typeof SepaMandateBandSchema>;

const bandList = z
  .array(SepaMandateBandSchema)
  .min(1)
  .max(10)
  .refine((list) => list.every((b, i) => i === 0 || b.upTo > list[i - 1]!.upTo), {
    message: 'Cada tramo tiene que llegar más lejos que el anterior',
  });

export const SepaMandateBandsSchema = z.object({
  /** Planes que no incluyen SEPA (la tienen con el extra). */
  addonPlans: bandList,
  /** Planes que incluyen SEPA. */
  includedPlans: bandList,
});
export type SepaMandateBands = z.infer<typeof SepaMandateBandsSchema>;

export const DEFAULT_SEPA_MANDATE_BANDS: SepaMandateBands = {
  addonPlans: [
    { upTo: 150, amount: 0 },
    { upTo: 200, amount: 6 },
  ],
  includedPlans: [
    { upTo: 500, amount: 0 },
    { upTo: 1000, amount: 15 },
    { upTo: 1500, amount: 25 },
  ],
};

/** Lee los tramos guardados (jsonb); si no valen, los de serie. */
export function parseSepaMandateBands(value: unknown): SepaMandateBands {
  const parsed = SepaMandateBandsSchema.safeParse(value);
  if (!parsed.success) return DEFAULT_SEPA_MANDATE_BANDS;
  return parsed.data;
}

/** Mismos tramos (para saber si una suscripción tiene los del catálogo). */
export function sameSepaMandateBands(a: SepaMandateBands, b: SepaMandateBands): boolean {
  const eq = (x: SepaMandateBand[], y: SepaMandateBand[]) =>
    x.length === y.length && x.every((v, i) => v.upTo === y[i]!.upTo && v.amount === y[i]!.amount);
  return eq(a.addonPlans, b.addonPlans) && eq(a.includedPlans, b.includedPlans);
}

/** `addon`: el plan no incluye SEPA (va con el extra). `included`: el plan la incluye. */
export type SepaTierGroup = 'addon' | 'included';

/** Grupo de tramos según las funciones del plan. */
export function sepaTierGroupFor(planFeatures: readonly string[]): SepaTierGroup {
  return planFeatures.includes('sepa') ? 'included' : 'addon';
}

export interface SepaMandateTier {
  group: SepaTierGroup;
  /** Domiciliaciones contadas. */
  count: number;
  /** Tramo (0, 1, …). Pasado el último, el último. */
  index: number;
  /** Primer número del tramo (0 en el primero: «hasta N»). */
  from: number;
  /** Último número del tramo. */
  upTo: number;
  /** Suplemento al mes de este tramo (precio de lista). */
  amount: number;
  /** Pasa del último tramo (Basic/Starter: el Pro; Pro/Administrador: a medida). */
  over: boolean;
  /** Desde cuántas cambia (null si ya está por encima del último). */
  nextFrom: number | null;
  /** Suplemento del tramo siguiente (null si no hay más tramos). */
  nextAmount: number | null;
  /** A partir de cuántas se avisa (90 % del tramo). */
  warnAt: number;
  /** Ya está al 90 % o más del tramo (y no lo ha pasado). */
  nearLimit: boolean;
  /** Último tramo de la lista (el siguiente paso es el Pro o «a medida»). */
  lastBand: boolean;
}

/** El tramo en el que cae un número de domiciliaciones. */
export function sepaMandateTier(
  count: number,
  bands: SepaMandateBands,
  group: SepaTierGroup,
): SepaMandateTier {
  const list = group === 'addon' ? bands.addonPlans : bands.includedPlans;
  const n = Math.max(0, Math.floor(count));
  let index = list.findIndex((b) => n <= b.upTo);
  const over = index < 0;
  if (over) index = list.length - 1;
  const band = list[index]!;
  const from = index === 0 ? 0 : list[index - 1]!.upTo + 1;
  const lastBand = index === list.length - 1;
  const warnAt = Math.ceil(band.upTo * SEPA_TIER_WARN_RATIO);
  return {
    group,
    count: n,
    index,
    from,
    upTo: band.upTo,
    amount: band.amount,
    over,
    nextFrom: over ? null : band.upTo + 1,
    nextAmount: !over && !lastBand ? list[index + 1]!.amount : null,
    warnAt,
    nearLimit: !over && n >= warnAt,
    lastBand,
  };
}

/**
 * Clave del aviso que toca (uno por tramo y suscripción): al 90 % de un tramo,
 * `grupo:hasta`; por encima del último, `grupo:over`. null si no toca ninguno.
 */
export function sepaTierNoticeKey(tier: SepaMandateTier): string | null {
  if (tier.over) return `${tier.group}:over`;
  if (tier.nearLimit) return `${tier.group}:${tier.upTo}`;
  return null;
}

/** «1.000» (los miles siempre con punto, también con cuatro cifras). */
export function groupThousands(n: number): string {
  const s = String(Math.round(n));
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

/** «9 €», «9,50 €». */
function eur(n: number): string {
  const r = Math.round(n * 100) / 100;
  if (Number.isInteger(r)) return `${groupThousands(r)} €`;
  const [i, d] = r.toFixed(2).split('.');
  return `${groupThousands(Number(i))},${d} €`;
}

/** «de 151 a 200» o «hasta 150». */
function rangeText(from: number, upTo: number): string {
  return from <= 1
    ? `hasta ${groupThousands(upTo)}`
    : `de ${groupThousands(from)} a ${groupThousands(upTo)}`;
}

export const SEPA_NO_PER_DEBIT_FEE = 'No cobramos nada por remesa ni por recibo.';

/**
 * La nota al pie de los planes (con el asterisco). En los que no incluyen SEPA
 * (`addon`), el precio total del extra en cada tramo (`sepaPrice` + suplemento);
 * en los que la incluyen, lo incluido y el suplemento de cada tramo.
 */
export function sepaTiersNote(args: {
  group: SepaTierGroup;
  bands: SepaMandateBands;
  /** Precio del extra «Domiciliación SEPA» (planes que no la incluyen). */
  sepaPrice: number;
  /** Sin el asterisco del principio. */
  bare?: boolean;
}): string {
  const list = args.group === 'addon' ? args.bands.addonPlans : args.bands.includedPlans;
  const parts = list.map((b, i) => {
    const from = i === 0 ? 0 : list[i - 1]!.upTo + 1;
    if (args.group === 'addon') {
      const range = rangeText(from, b.upTo);
      return `${eur(args.sepaPrice + b.amount)}/mes ${range}${i === 0 ? ' clientes domiciliados' : ''}`;
    }
    if (b.amount === 0) {
      return `incluida ${rangeText(from, b.upTo)}${i === 0 ? ' clientes domiciliados' : ''}`;
    }
    return `+${eur(b.amount)}/mes ${rangeText(from, b.upTo)}`;
  });
  const head = args.group === 'addon' ? 'Domiciliación SEPA: ' : 'Domiciliación SEPA ';
  const tail = args.group === 'included' ? '; más, a medida' : '';
  return `${args.bare ? '' : '* '}${head}${parts.join('; ')}${tail}. ${SEPA_NO_PER_DEBIT_FEE}`;
}

/** La línea de la tarjeta del plan con el asterisco. */
export function sepaPlanFeatureLine(group: SepaTierGroup, bands: SepaMandateBands): string {
  if (group === 'addon') return 'Domiciliación SEPA como extra*';
  const free = bands.includedPlans.filter((b) => b.amount === 0).pop();
  return free
    ? `Domiciliación SEPA incluida hasta ${groupThousands(free.upTo)} clientes domiciliados*`
    : 'Domiciliación SEPA incluida*';
}

/** «X clientes domiciliados · tramo hasta N · próximo cambio a partir de N+1». */
export function sepaTierSummary(tier: SepaMandateTier): string {
  const count = `${groupThousands(tier.count)} ${tier.count === 1 ? 'cliente domiciliado' : 'clientes domiciliados'}`;
  if (tier.over) {
    return tier.group === 'addon'
      ? `${count} · más de ${groupThousands(tier.upTo)}: con el plan Pro la domiciliación va incluida`
      : `${count} · más de ${groupThousands(tier.upTo)}: precio a medida`;
  }
  const range = `tramo ${rangeText(tier.from, tier.upTo)}`;
  return `${count} · ${range} · próximo cambio a partir de ${groupThousands(tier.upTo + 1)}`;
}

/** Lo que cuesta el tramo: «9 €/mes» (con el extra) o «incluida» / «+15 €/mes». */
export function sepaTierPriceText(tier: SepaMandateTier, sepaPrice: number): string {
  if (tier.group === 'addon') return `${eur(sepaPrice + tier.amount)}/mes`;
  return tier.amount === 0 ? 'incluida en tu plan' : `+${eur(tier.amount)}/mes`;
}

/**
 * ¿Le sale mejor el Pro? Cuando lo que pagaría con el Pro (su cuota y el tramo
 * de domiciliaciones del Pro) es menor que lo que paga, o casi lo mismo: hasta
 * un 10 % o 10 € más.
 */
export function sepaProIsBetter(current: number, pro: number): boolean {
  if (!(current > 0) || !(pro > 0)) return false;
  return pro <= current + Math.max(10, current * 0.1);
}

/** Estado de las domiciliaciones de un tenant (Suscripción, ficha del admin). */
export interface SepaMandateTierStatusDto {
  /** El plan incluye SEPA (`included`) o la tiene con el extra (`addon`). */
  group: SepaTierGroup;
  /** Domiciliaciones activas contadas. */
  count: number;
  /** Cuándo se contaron (ISO; null = ahora). */
  countedAt: string | null;
  tier: SepaMandateTier;
  /** Texto de una línea (la de Suscripción y Remesas). */
  summary: string;
  /** Suplemento que paga ahora al mes (0 si aún no se le aplican los tramos). */
  supplementMonthly: number;
  /** Se le aplican los tramos (cuentas nuevas o con el cambio programado ya en vigor). */
  applies: boolean;
  /** Desde cuándo se le aplican (ISO) o cuándo empezarán (cambio programado). */
  appliesFrom: string | null;
  /** Precio del extra SEPA que paga (grupo `addon`). */
  sepaPrice: number;
  /** Nota con los tramos (la del asterisco). */
  note: string;
  /** Con su volumen le sale mejor el Pro (grupo `addon`). */
  proSuggestion: { planName: string; monthly: number; currentMonthly: number } | null;
}

/** Los tramos tal como los ve la web pública y el autoservicio. */
export interface SepaTiersCatalogDto {
  bands: SepaMandateBands;
  /** Precio del extra «Domiciliación SEPA». */
  sepaPrice: number;
  noteAddon: string;
  noteIncluded: string;
}

/** Los tramos del catálogo para la web (con las notas ya escritas). */
export function sepaTiersCatalog(bands: SepaMandateBands, sepaPrice: number): SepaTiersCatalogDto {
  return {
    bands,
    sepaPrice,
    noteAddon: sepaTiersNote({ group: 'addon', bands, sepaPrice }),
    noteIncluded: sepaTiersNote({ group: 'included', bands, sepaPrice }),
  };
}
