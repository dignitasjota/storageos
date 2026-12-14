/**
 * Contenido de las entradas del blog: enlaces a secciones de la web del tenant
 * y bloques (botones y widgets) dentro del Markdown.
 *
 * - Enlace a la web: `[texto](web:precios)`, `web:local/<slug>`… Se guarda la
 *   sección y no la dirección, así vale en trasteros.pro y en el dominio propio.
 * - Bloque: una línea sola con `[[boton: Texto | web:reservar]]`,
 *   `[[calculadora]]`, `[[tamanos]]` o `[[locales]]`.
 * - Comparativa: entre `[[comparativa]]` y `[[/comparativa]]`, una línea por
 *   columna (de 2 a 4) con `imagen | título | subtítulo`.
 * - Vídeo: una línea sola con `[[video: https://youtu.be/…]]` (YouTube o Vimeo).
 * - Preguntas frecuentes: entre `[[preguntas]]` y `[[/preguntas]]`; cada
 *   pregunta empieza con `? ` en su línea y las líneas siguientes son su respuesta.
 * - Recuadro destacado: entre `[[destacado: consejo|aviso|oferta]]` y
 *   `[[/destacado]]`, con Markdown dentro.
 * - Llamadas a la acción (una línea cada una):
 *   `[[tarjeta: Título | Texto | Botón | destino | precio]]` (precio: `no`,
 *   `todos` o el slug de un local), `[[reservar: Botón | <id del tamaño> | <local|todos>]]`,
 *   `[[cupon: CODIGO]]`, `[[contactar]]` o `[[contactar: <local>]]` y
 *   `[[formulario]]` o `[[formulario: Título]]`.
 *
 * El blog de trasteros.pro (`site: 'platform'`) usa la misma sintaxis con sus
 * propios destinos y bloques: los enlaces son rutas de la web (`/precios`,
 * `/register`…) o externos; la tarjeta enseña el precio «desde» de los planes
 * (`todos` = el plan más barato o el slug de un plan); `[[alta: Botón | plan]]`
 * lleva al registro con ese plan; `[[planes]]` y `[[calculadora]]` (la de
 * rentabilidad) son sus widgets; no hay `reservar`, `contactar`, `tamanos` ni
 * `locales`.
 */

import { toEmbedVideoUrl } from '../web/embeds';

export const BLOG_WEB_SECTIONS = [
  'precios',
  'reservar',
  'contacto',
  'calculadora',
  'blog',
] as const;
export type BlogWebSection = (typeof BLOG_WEB_SECTIONS)[number];

export const BLOG_WEB_SECTION_LABELS: Record<BlogWebSection, string> = {
  precios: 'Trasteros, tamaños y precios',
  reservar: 'Reservar online',
  contacto: 'Contacto',
  calculadora: 'Calculadora de espacio',
  blog: 'Listado del blog',
};

/** Páginas con nombre: un local, una página de ciudad o zona, otra entrada, una landing. */
export const BLOG_WEB_PAGE_KINDS = ['local', 'pagina', 'post', 'promo'] as const;
export type BlogWebPageKind = (typeof BLOG_WEB_PAGE_KINDS)[number];

export type BlogWebLink =
  | { kind: 'section'; section: BlogWebSection }
  | { kind: BlogWebPageKind; slug: string };

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,119}$/;

/** `web:precios` / `web:local/centro` → destino; cualquier otra cosa → null. */
export function parseWebLink(href: string | null | undefined): BlogWebLink | null {
  if (!href || !href.startsWith('web:')) return null;
  const rest = href.slice(4).trim();
  if ((BLOG_WEB_SECTIONS as readonly string[]).includes(rest)) {
    return { kind: 'section', section: rest as BlogWebSection };
  }
  const [kind, slug, extra] = rest.split('/');
  if (extra !== undefined || !slug || !SLUG_RE.test(slug)) return null;
  if (!(BLOG_WEB_PAGE_KINDS as readonly string[]).includes(kind ?? '')) return null;
  return { kind: kind as BlogWebPageKind, slug };
}

export function webLinkHref(link: BlogWebLink): string {
  return link.kind === 'section' ? `web:${link.section}` : `web:${link.kind}/${link.slug}`;
}

/** Enlace externo aceptado: solo http(s). */
export function isExternalHref(href: string | null | undefined): boolean {
  return !!href && /^https?:\/\//i.test(href);
}

/** Blog del negocio (su web) o de trasteros.pro (la plataforma). */
export type BlogSite = 'tenant' | 'platform';

export interface BlogContentOptions {
  /** Por defecto, el blog del negocio. */
  site?: BlogSite;
}

/** Ruta de la propia web (`/precios`, `/#contacto`, `/funcionalidades/x`); nunca `//otra-web`. */
const SITE_PATH_RE = /^\/(?![/\\])[A-Za-z0-9\-._~/?#=&%+]*$/;

/** Ruta interna de trasteros.pro aceptada en un enlace, botón o tarjeta. */
export function isSitePathHref(href: string | null | undefined): boolean {
  return !!href && href.length <= 300 && SITE_PATH_RE.test(href);
}

/** Destino válido de un botón o una tarjeta según el blog. */
export function isBlogCtaHref(href: string | null | undefined, site: BlogSite = 'tenant'): boolean {
  if (isExternalHref(href)) return true;
  return site === 'platform' ? isSitePathHref(href) : !!parseWebLink(href);
}

export const BLOG_WIDGETS = ['calculadora', 'tamanos', 'locales'] as const;
export type BlogWidget = (typeof BLOG_WIDGETS)[number];

export const BLOG_WIDGET_LABELS: Record<BlogWidget, string> = {
  calculadora: 'Calculadora de espacio',
  tamanos: 'Tamaños y precios',
  locales: 'Locales',
};

/** Widgets del blog de trasteros.pro: la calculadora de rentabilidad y la tabla de planes. */
export const PLATFORM_BLOG_WIDGETS = ['calculadora', 'planes'] as const;
export type PlatformBlogWidget = (typeof PLATFORM_BLOG_WIDGETS)[number];

export const PLATFORM_BLOG_WIDGET_LABELS: Record<PlatformBlogWidget, string> = {
  calculadora: 'Calculadora de rentabilidad',
  planes: 'Planes y precios',
};

export type BlogContentBlock =
  | { type: 'markdown'; text: string }
  | { type: 'button'; label: string; href: string }
  | { type: 'widget'; widget: BlogWidget }
  | { type: 'platform_widget'; widget: PlatformBlogWidget }
  /** Alta en TrasterOS con un plan elegido (solo en el blog de trasteros.pro). */
  | { type: 'signup'; label: string; plan: string | null }
  | { type: 'comparison'; columns: BlogComparisonColumn[] }
  /** `url` es la que escribió el negocio; `embedUrl`, la única que va en el iframe. */
  | { type: 'video'; url: string; embedUrl: string }
  | { type: 'faq'; items: BlogFaqItem[] }
  | { type: 'callout'; kind: BlogCalloutKind; text: string }
  | BlogCtaBlock;

/** Bloques de llamada a la acción (no cuentan como texto: ni lectura ni resumen). */
export type BlogCtaBlock =
  | {
      type: 'cta_card';
      title: string;
      text: string | null;
      label: string;
      href: string;
      /** «Desde X €/mes»: null = no; `'*'` = toda la web; si no, el slug del local. */
      price: string | null;
    }
  | { type: 'book_size'; label: string; unitTypeId: string; facilitySlug: string | null }
  | { type: 'coupon'; code: string }
  | { type: 'contact'; facilitySlug: string | null }
  | { type: 'lead_form'; title: string | null };

export type BlogCtaType = BlogCtaBlock['type'];

/** Pregunta frecuente de una entrada: la respuesta admite Markdown. */
export interface BlogFaqItem {
  question: string;
  answer: string;
}

/** Preguntas por bloque: más no se leen bien en un acordeón (ni las quiere Google). */
export const BLOG_FAQ_MAX_ITEMS = 20;
export const BLOG_FAQ_QUESTION_MAX = 200;
export const BLOG_FAQ_ANSWER_MAX = 2000;

export const BLOG_CALLOUT_KINDS = ['consejo', 'aviso', 'oferta'] as const;
export type BlogCalloutKind = (typeof BLOG_CALLOUT_KINDS)[number];
export const BLOG_CALLOUT_LABELS: Record<BlogCalloutKind, string> = {
  consejo: 'Consejo',
  aviso: 'Aviso',
  oferta: 'Oferta',
};
export const BLOG_CALLOUT_TEXT_MAX = 3000;

/**
 * Líneas que puede ocupar un bloque con cierre (`[[/…]]`): su cierre se busca
 * como mucho hasta ahí, así un bloque sin cerrar no recorre todo el texto.
 */
const BLOCK_MAX_LINES = 400;

/** Columna de una comparativa: imagen (https o vacía), título y subtítulo. */
export interface BlogComparisonColumn {
  imageUrl: string | null;
  title: string;
  subtitle: string | null;
}

/** Columnas admitidas en una comparativa: más de 4 no caben en el ancho del post. */
export const BLOG_COMPARISON_MIN_COLUMNS = 2;
export const BLOG_COMPARISON_MAX_COLUMNS = 4;

const COMPARISON_OPEN_RE = /^\[\[\s*comparativa\s*\]\]$/i;
const COMPARISON_CLOSE_RE = /^\[\[\s*\/\s*comparativa\s*\]\]$/i;

/** Las líneas de dentro de `[[comparativa]]`; null si no forman una comparativa válida. */
function parseComparison(lines: string[]): BlogComparisonColumn[] | null {
  const columns: BlogComparisonColumn[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const [image = '', title = '', subtitle = ''] = line.split('|').map((x) => x.trim());
    if (!title || (image && !/^https:\/\//i.test(image))) return null;
    columns.push({
      imageUrl: image ? image.slice(0, 500) : null,
      title: title.slice(0, 120),
      subtitle: subtitle ? subtitle.slice(0, 200) : null,
    });
  }
  return columns.length >= BLOG_COMPARISON_MIN_COLUMNS &&
    columns.length <= BLOG_COMPARISON_MAX_COLUMNS
    ? columns
    : null;
}

const FAQ_OPEN_RE = /^\[\[\s*preguntas\s*\]\]$/i;
const FAQ_CLOSE_RE = /^\[\[\s*\/\s*preguntas\s*\]\]$/i;
const CALLOUT_OPEN_RE = /^\[\[\s*destacado\s*(?::\s*([a-z]+)\s*)?\]\]$/i;
const CALLOUT_CLOSE_RE = /^\[\[\s*\/\s*destacado\s*\]\]$/i;

/** Línea de cierre de un bloque abierto en `start` (dentro del límite), o -1. */
function findClose(lines: string[], start: number, close: RegExp): number {
  const last = Math.min(lines.length - 1, start + BLOCK_MAX_LINES);
  for (let j = start + 1; j <= last; j++) {
    if (close.test(lines[j]!.trim())) return j;
  }
  return -1;
}

/**
 * Las líneas de dentro de `[[preguntas]]`: cada `? pregunta` abre un par y lo
 * que sigue (hasta la siguiente) es su respuesta. Null si algo no encaja:
 * texto antes de la primera pregunta, una pregunta sin respuesta, ninguna
 * pregunta o más de las admitidas.
 */
export function parseBlogFaq(lines: string[]): BlogFaqItem[] | null {
  const items: { question: string; answer: string[] }[] = [];
  for (const line of lines) {
    const start = line.trimStart();
    if (start.startsWith('?')) {
      const question = start.slice(1).trim();
      if (!question || items.length >= BLOG_FAQ_MAX_ITEMS) return null;
      items.push({ question: question.slice(0, BLOG_FAQ_QUESTION_MAX), answer: [] });
      continue;
    }
    const current = items[items.length - 1];
    if (!current) {
      if (line.trim()) return null;
      continue;
    }
    current.answer.push(line);
  }
  const out: BlogFaqItem[] = [];
  for (const item of items) {
    const answer = item.answer.join('\n').trim();
    if (!answer) return null;
    out.push({ question: item.question, answer: answer.slice(0, BLOG_FAQ_ANSWER_MAX) });
  }
  return out.length > 0 ? out : null;
}

function calloutKind(raw: string | undefined): BlogCalloutKind | null {
  if (!raw) return 'consejo';
  const k = raw.toLowerCase();
  return (BLOG_CALLOUT_KINDS as readonly string[]).includes(k) ? (k as BlogCalloutKind) : null;
}

/**
 * `[[nombre]]` o `[[nombre: argumento]]` (la línea ya sin espacios alrededor).
 * Sin una sola expresión regular para toda la línea: la anterior tenía
 * retroceso cúbico y una línea con muchos espacios bloqueaba el servidor.
 */
function parseBlockLine(line: string): { name: string; arg: string } | null {
  if (line.length < 5 || !line.startsWith('[[') || !line.endsWith(']]')) return null;
  const inner = line.slice(2, -2).trim();
  const name = /^[a-zA-Zñáéíóú]+/.exec(inner)?.[0];
  if (!name) return null;
  const rest = inner.slice(name.length).trimStart();
  if (!rest) return { name, arg: '' };
  return rest.startsWith(':') ? { name, arg: rest.slice(1).trim() } : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Código de cupón que se puede escribir en una entrada. */
export const BLOG_COUPON_CODE_RE = /^[A-Za-z0-9_-]{2,40}$/;

/** `todos`/vacío → null (toda la web); un slug válido → él; otra cosa → undefined (no vale). */
function facilityArg(raw: string | undefined): string | null | undefined {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v || v === 'todos') return null;
  return SLUG_RE.test(v) ? v : undefined;
}

/** Una línea de llamada a la acción, o null si no lo es o está mal escrita. */
function parseCtaBlock(name: string, arg: string, site: BlogSite): BlogCtaBlock | null {
  const parts = arg.split('|').map((x) => x.trim());
  // En trasteros.pro no hay locales ni tamaños que reservar ni contacto del negocio.
  if (site === 'platform' && (name === 'reservar' || name === 'contactar')) return null;
  switch (name) {
    case 'tarjeta': {
      const [title = '', text = '', label = '', href = '', price = ''] = parts;
      if (!title || !label || !isBlogCtaHref(href, site)) return null;
      const p = price.toLowerCase();
      const priceScope =
        !p || p === 'no' ? null : p === 'todos' ? '*' : SLUG_RE.test(p) ? p : undefined;
      if (priceScope === undefined) return null;
      return {
        type: 'cta_card',
        title: title.slice(0, 120),
        text: text ? text.slice(0, 300) : null,
        label: label.slice(0, 60),
        href: href.slice(0, 500),
        price: priceScope,
      };
    }
    case 'reservar': {
      const [label = '', unitTypeId = '', facility] = parts;
      const facilitySlug = facilityArg(facility);
      if (!label || !UUID_RE.test(unitTypeId) || facilitySlug === undefined) return null;
      return {
        type: 'book_size',
        label: label.slice(0, 60),
        unitTypeId: unitTypeId.toLowerCase(),
        facilitySlug,
      };
    }
    case 'cupon':
    case 'cupón': {
      const code = arg.trim();
      return BLOG_COUPON_CODE_RE.test(code) ? { type: 'coupon', code: code.toUpperCase() } : null;
    }
    case 'contactar': {
      const facilitySlug = facilityArg(arg);
      return facilitySlug === undefined ? null : { type: 'contact', facilitySlug };
    }
    case 'formulario':
      return { type: 'lead_form', title: arg.trim() ? arg.trim().slice(0, 120) : null };
    default:
      return null;
  }
}

function widgetName(name: string): BlogWidget | null {
  const n = name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/gu, '');
  return (BLOG_WIDGETS as readonly string[]).includes(n) ? (n as BlogWidget) : null;
}

function platformWidgetName(name: string): PlatformBlogWidget | null {
  const n = name.toLowerCase();
  return (PLATFORM_BLOG_WIDGETS as readonly string[]).includes(n)
    ? (n as PlatformBlogWidget)
    : null;
}

/** `[[alta: Botón | plan]]` (plan vacío o `todos`: sin plan elegido). */
function parseSignupBlock(arg: string): BlogContentBlock | null {
  const [label = '', plan = ''] = arg.split('|').map((x) => x.trim());
  const p = plan.toLowerCase();
  if (!label) return null;
  if (p && p !== 'todos' && !SLUG_RE.test(p)) return null;
  return { type: 'signup', label: label.slice(0, 60), plan: p && p !== 'todos' ? p : null };
}

/**
 * Parte el Markdown en trozos de texto, botones y widgets. Un bloque solo
 * cuenta en una línea propia (fuera de bloques de código); si está mal
 * escrito se queda como texto.
 */
export function splitBlogContent(
  markdown: string,
  opts: BlogContentOptions = {},
): BlogContentBlock[] {
  const site: BlogSite = opts.site ?? 'tenant';
  const out: BlogContentBlock[] = [];
  let buffer: string[] = [];
  let inFence = false;
  const flush = () => {
    const text = buffer.join('\n');
    if (text.trim()) out.push({ type: 'markdown', text });
    buffer = [];
  };
  const lines = markdown.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (!inFence && COMPARISON_OPEN_RE.test(line.trim())) {
      const close = findClose(lines, i, COMPARISON_CLOSE_RE);
      const columns = close > i ? parseComparison(lines.slice(i + 1, close)) : null;
      if (columns) {
        flush();
        out.push({ type: 'comparison', columns });
        i = close;
        continue;
      }
    }
    if (!inFence && FAQ_OPEN_RE.test(line.trim())) {
      const close = findClose(lines, i, FAQ_CLOSE_RE);
      const items = close > i ? parseBlogFaq(lines.slice(i + 1, close)) : null;
      if (items) {
        flush();
        out.push({ type: 'faq', items });
        i = close;
        continue;
      }
    }
    const callout = inFence ? null : CALLOUT_OPEN_RE.exec(line.trim());
    if (callout) {
      const kind = calloutKind(callout[1]);
      const close = kind ? findClose(lines, i, CALLOUT_CLOSE_RE) : -1;
      const text =
        close > i
          ? lines
              .slice(i + 1, close)
              .join('\n')
              .trim()
          : '';
      if (kind && text && !text.includes('[[')) {
        flush();
        out.push({ type: 'callout', kind, text: text.slice(0, BLOG_CALLOUT_TEXT_MAX) });
        i = close;
        continue;
      }
    }
    const m = inFence ? null : parseBlockLine(line.trim());
    if (m) {
      const name = m.name.toLowerCase();
      const arg = m.arg;
      if (name === 'boton' || name === 'botón') {
        const [label, href] = arg.split('|').map((x) => x.trim());
        if (label && href && isBlogCtaHref(href, site)) {
          flush();
          out.push({ type: 'button', label: label.slice(0, 80), href });
          continue;
        }
      } else if (site === 'platform' && name === 'alta') {
        const signup = parseSignupBlock(arg);
        if (signup) {
          flush();
          out.push(signup);
          continue;
        }
      } else if (parseCtaBlock(name, arg, site)) {
        flush();
        out.push(parseCtaBlock(name, arg, site)!);
        continue;
      } else if (name === 'video' || name === 'vídeo') {
        const url = arg.trim();
        const embedUrl = toEmbedVideoUrl(url, { privacy: true });
        if (embedUrl) {
          flush();
          out.push({ type: 'video', url: url.slice(0, 500), embedUrl });
          continue;
        }
      } else if (site === 'platform') {
        const widget = platformWidgetName(name);
        if (widget && !arg) {
          flush();
          out.push({ type: 'platform_widget', widget });
          continue;
        }
      } else {
        const widget = widgetName(name);
        if (widget && !arg) {
          flush();
          out.push({ type: 'widget', widget });
          continue;
        }
      }
    }
    buffer.push(line);
  }
  flush();
  return out;
}

export function buttonBlock(label: string, href: string): string {
  return `[[boton: ${label.replace(/[|\]]/g, '').trim()} | ${href}]]`;
}

export function widgetBlock(widget: BlogWidget | PlatformBlogWidget): string {
  return `[[${widget}]]`;
}

/** Botón de alta en TrasterOS (blog de trasteros.pro), con un plan o sin él. */
export function signupBlock(label: string, plan: string | null): string {
  return `[[alta: ${label
    .replace(/[|\]\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()} | ${plan ?? 'todos'}]]`;
}

/** Texto de una comparativa para el Markdown (quita los `|` de los textos). */
export function comparisonBlock(columns: BlogComparisonColumn[]): string {
  const clean = (v: string | null) => (v ?? '').replace(/[|\s]+/g, ' ').trim();
  return [
    '[[comparativa]]',
    ...columns.map((c) => `${clean(c.imageUrl)} | ${clean(c.title)} | ${clean(c.subtitle)}`),
    '[[/comparativa]]',
  ].join('\n');
}

const ctaText = (v: string) =>
  v
    .replace(/[|\]\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Texto de una llamada a la acción para el Markdown (quita `|` y `]` de los textos). */
export function ctaBlock(block: BlogCtaBlock): string {
  switch (block.type) {
    case 'cta_card': {
      const price = block.price === null ? 'no' : block.price === '*' ? 'todos' : block.price;
      return `[[tarjeta: ${ctaText(block.title)} | ${ctaText(block.text ?? '')} | ${ctaText(block.label)} | ${block.href} | ${price}]]`;
    }
    case 'book_size':
      return `[[reservar: ${ctaText(block.label)} | ${block.unitTypeId} | ${block.facilitySlug ?? 'todos'}]]`;
    case 'coupon':
      return `[[cupon: ${block.code}]]`;
    case 'contact':
      return block.facilitySlug ? `[[contactar: ${block.facilitySlug}]]` : '[[contactar]]';
    case 'lead_form':
      return block.title ? `[[formulario: ${ctaText(block.title)}]]` : '[[formulario]]';
  }
}

/** Códigos de cupón que se anuncian en una entrada (para comprobar cuáles valen). */
export function blogCouponCodes(markdown: string, opts: BlogContentOptions = {}): string[] {
  const codes = splitBlogContent(markdown, opts).flatMap((b) =>
    b.type === 'coupon' ? [b.code] : [],
  );
  return [...new Set(codes)].slice(0, 10);
}

/** Campaña de lo que sale de una entrada del blog (`utm_campaign`). */
export function blogCampaign(postSlug: string): string {
  return `blog-${postSlug}`;
}

/** Bloque de vídeo para el Markdown. */
export function videoBlock(url: string): string {
  return `[[video: ${url.replace(/[\s\]]/g, '')}]]`;
}

/** Texto de un bloque de preguntas (una línea `? pregunta` y su respuesta debajo). */
export function faqBlock(items: BlogFaqItem[]): string {
  const oneLine = (v: string) => v.replace(/\s+/g, ' ').trim();
  return [
    '[[preguntas]]',
    ...items.flatMap((it, i) => [
      ...(i > 0 ? [''] : []),
      `? ${oneLine(it.question)}`,
      // Una línea de la respuesta que empezara por «?» se leería como otra pregunta.
      ...it.answer
        .trim()
        .split('\n')
        .map((l) => l.replace(/^(\s*)\?/, '$1¿')),
    ]),
    '[[/preguntas]]',
  ].join('\n');
}

/** Texto de un recuadro destacado. */
export function calloutBlock(kind: BlogCalloutKind, text: string): string {
  return `[[destacado: ${kind}]]\n${text.trim().replace(/\[\[/g, '[ [')}\n[[/destacado]]`;
}

/** Preguntas de todos los bloques `[[preguntas]]` de una entrada (para el `FAQPage`). */
export function blogFaqItems(markdown: string, opts: BlogContentOptions = {}): BlogFaqItem[] {
  return splitBlogContent(markdown, opts).flatMap((b) => (b.type === 'faq' ? b.items : []));
}

/** Nombre de fichero para Google: sin tildes, minúsculas y guiones, sin extensión. */
/**
 * Dirección de una entrada a partir de un texto (sin acentos, minúsculas y
 * guiones). La misma en el blog de los negocios y en el de TrasterOS.
 */
export function blogSlugify(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

export function blogImageFileName(name: string): string {
  return name
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}
