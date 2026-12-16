/**
 * DTOs de la landing pública por tenant (`/s/[slug]`). Datos públicos del
 * negocio y de cada local + disponibilidad, para una página SEO indexable.
 */
import type { PromotionDiscountTypeValue } from '../billing';
import type { BlogSettingsDto, PublicBlogCouponDto } from '../blog/cta';
import type { OpeningException, OpeningHours } from '../facilities';
import type { WebContent, WebSeo } from '../web';
import type { PublicAggregateRatingDto } from '../web/aggregate-rating';
import type { AreaPageLinkDto, PublicAreaPageContentDto } from '../web/area-pages';
import type { PublicWebAnalyticsDto } from '../web/tag-manager';
export interface PublicLandingUnitTypeDto {
  id: string;
  name: string;
  available: number;
  /**
   * Sin IVA: el del trastero más barato disponible de ese tamaño en el local
   * (el que se asigna al reservar); agotado, el más barato que tenga.
   */
  priceMonthly: number;
  /** % de IVA del alquiler (21; 0 en viviendas, exentas). */
  taxRate: number;
  /**
   * m² reales de este tamaño. Un tipo con trasteros de distintos m² sale como
   * varias entradas (una por m²), con el mismo `id` de tipo: la clave única es
   * `unitSizeKey`.
   */
  areaM2: number | null;
  /**
   * Fianza por defecto del tamaño (sin IVA; 0 = sin fianza). Solo la manda la
   * portada (la usa `/precios`); el resto de respuestas no la traen.
   */
  depositAmount?: number;
}

export interface PublicLandingFacilityDto {
  id: string;
  /** Slug público del local para su página SEO (`/s/<tenant>/<slug>`). */
  publicSlug: string | null;
  name: string;
  address: string | null;
  city: string | null;
  postalCode: string | null;
  contactPhone: string | null;
  contactEmail: string | null;
  openingHours: OpeningHours;
  /** Festivos y días con otro horario. */
  openingExceptions: OpeningException[];
  /** Zona horaria del local (para calcular "abierto ahora" en la web pública). */
  timezone: string;
  /** Coordenadas (para el mapa embebido); null si no están configuradas. */
  latitude: number | null;
  longitude: number | null;
  /** URLs públicas de las imágenes del local. */
  imageUrls: string[];
  /** Texto alternativo de cada imagen (mismo orden), o null para usar el nombre del local. */
  imageAlts: (string | null)[];
  /** Características (24 h, climatizado…): claves de `CompetitorFeatureEnum`. */
  features: string[];
  /** Cómo llegar: indicaciones y enlace de Google Maps. */
  directions: string | null;
  mapsUrl: string | null;
  /** Vídeo (YouTube/Vimeo) del local, o null. */
  videoUrl: string | null;
  unitTypes: PublicLandingUnitTypeDto[];
  /** Local en «próxima apertura»: se reserva por adelantado. */
  preOpening: boolean;
  /** Fecha de apertura prevista, o null si aún no está fijada. */
  openingDate: string | null;
  /**
   * Título y descripción para Google de la ficha del local (Web Premium; null
   * = generados). Pueden llevar variables de dato real (`{precio_desde}`…).
   */
  seoTitle?: string | null;
  seoDescription?: string | null;
}

export interface PublicLandingDto {
  tenantName: string;
  tenantSlug: string;
  /** Marca del operador (white-label): color hex y logo, o null. */
  brandColor: string | null;
  logoUrl: string | null;
  /** Dominio propio activo (verificado), o null → canonical al dominio custom. */
  customDomain: string | null;
  /**
   * El subdominio `<slug>.<plataforma>` del negocio responde («Hecho» en el panel
   * o subdominios comodín): sin dominio propio, su web vive ahí (`tenantWebAddress`).
   */
  subdomainReady?: boolean;
  /** Enlace a las reseñas de Google del negocio (insignia de confianza), o null. */
  googleReviewUrl: string | null;
  /** Contenido de la meta tag de verificación de Google Search Console, o null. */
  googleSiteVerification: string | null;
  /** Measurement ID de Google Analytics 4 (`G-XXXXXXXXXX`), o null. */
  googleAnalyticsId: string | null;
  /**
   * Devuelve los contratos a Google Ads o a Meta: la web pide permiso para
   * guardar el clic en el anuncio (aviso de cookies aunque no haya Analytics).
   */
  adConversions?: boolean;
  /**
   * Web Premium: plantilla de diseño (`default`/`modern`/`industrial`) + textos
   * personalizados. Sin la feature `web_premium`, el backend fuerza `default` y
   * `headline`/`about` a null y las secciones vacías.
   */
  webTemplate: string;
  /** Cabecera con el color de la marca (y el botón «Reservar» en blanco). */
  webHeaderBranded: boolean;
  webHeadline: string | null;
  webAbout: string | null;
  /**
   * Copy editable de las secciones de las plantillas multisección
   * (`onepage`/`escaparate`). Vacío → cada plantilla usa sus textos por defecto.
   * `null` sin la feature `web_premium`.
   */
  webContent: WebContent | null;
  /** Títulos y descripciones para Google (vacío = generados). `null` sin `web_premium`. */
  webSeo: WebSeo | null;
  /** Foto de la entrada para la portada (Web Premium), o null. */
  webHeroImageUrl: string | null;
  /** Foto del interior para el fondo difuminado de la portada (Web Premium), o null. */
  webHeroBackgroundUrl: string | null;
  /**
   * Imagen para redes (Open Graph) que subió el negocio, o null: entonces se usa
   * la generada con su nombre, color y logo (SEO web F9).
   */
  ogImageUrl?: string | null;
  /**
   * SEO web D1: con un solo local, la página `/trasteros-en-<ciudad>` es la
   * página con reserva (la ficha del local redirige a ella). Lo activa el super admin.
   */
  cityPageForSingleFacility?: boolean;
  /** Texto propio de las páginas de zona (`/trasteros-en-<zona>`). Vacío sin `web_premium`. */
  areaPages: PublicAreaPageContentDto[];
  /** Enlaces a las páginas de zona para el pie de la web. */
  areaLinks: AreaPageLinkDto[];
  /**
   * Número de WhatsApp Business del tenant para el botón de la web (solo con el
   * extra, el número activo y el botón activado). Cifras con prefijo, listo para `wa.me`.
   */
  whatsappNumber: string | null;
  /** Chat con IA para visitantes (con el asistente IA y sin apagar). */
  webChatEnabled: boolean;
  /**
   * Nota de estrellas del negocio (todas las valoraciones con estrellas), o null
   * si hay menos de 5. Va al JSON-LD (`aggregateRating`).
   */
  aggregateRating: PublicAggregateRatingDto | null;
  /** Testimonios (reseñas NPS ≥ 9). Vacío si la sección está desactivada. */
  testimonials: PublicTestimonialDto[];
  /** Preguntas frecuentes publicadas. Vacío si la sección está desactivada. */
  faqs: PublicFaqDto[];
  /**
   * Se muestran preguntas frecuentes (las propias o, sin ninguna, las de por
   * defecto). false si el negocio tiene Web Premium y apagó la sección.
   */
  faqEnabled: boolean;
  /** Muestra el formulario de contacto (crea un lead). */
  contactEnabled: boolean;
  facilities: PublicLandingFacilityDto[];
  /**
   * Condiciones del contrato de trastero del negocio que se pueden publicar
   * (las mismas de sus condiciones generales): baja a final de mes y plazo de
   * devolución de la fianza. Las usa `/precios`.
   */
  rentalConditions?: { moveOutEndOfMonth: boolean; depositReturnDays: number };
  /** Promoción activa y usable ahora mismo (la más reciente), o null. */
  activePromotion: PublicActivePromotionDto | null;
  /** ¿Tiene al menos una entrada de blog publicada? Controla el enlace "Blog" del nav. */
  hasBlog: boolean;
  /** Las 4 últimas entradas publicadas (plantillas con sección de blog). */
  latestBlogPosts: PublicBlogPostSummaryDto[];
}

/** Promoción destacable en el banner de la web pública (datos mínimos, no sensibles). */
export interface PublicActivePromotionDto {
  code: string;
  name: string;
  discountType: PromotionDiscountTypeValue;
  discountValue: number;
  /** `coupon`: descuenta solo el primer pago. Sin valor, una promoción. */
  kind?: 'promotion' | 'coupon';
  /** Cupón: meses que hay que pagar por adelantado para usarlo. */
  minMonths?: number;
  /** Promoción: meses que dura el descuento (sin valor, todo el contrato). */
  durationMonths?: number | null;
}

export interface PublicTestimonialDto {
  author: string;
  comment: string;
  /** Estrellas (1-5) si el inquilino las dejó. */
  rating: number | null;
}

export interface PublicFaqDto {
  question: string;
  answer: string;
  /** Versión en inglés (la web en inglés la usa si está completa; si no, la española). */
  questionEn?: string | null;
  answerEn?: string | null;
}

/** Landing de un único local (`/s/<tenant>/<facilitySlug>`). */
export interface PublicFacilityLandingDto {
  tenantName: string;
  tenantSlug: string;
  brandColor: string | null;
  logoUrl: string | null;
  customDomain: string | null;
  /**
   * El subdominio `<slug>.<plataforma>` del negocio responde («Hecho» en el panel
   * o subdominios comodín): sin dominio propio, su web vive ahí (`tenantWebAddress`).
   */
  subdomainReady?: boolean;
  /** Plantilla de la web (las subpáginas toman su aspecto). */
  webTemplate: string;
  /** Cabecera con el color de la marca (y el botón «Reservar» en blanco). */
  webHeaderBranded: boolean;
  hasBlog: boolean;
  /** Measurement ID de Google Analytics 4 (`G-XXXXXXXXXX`), o null. */
  googleAnalyticsId: string | null;
  adConversions?: boolean;
  /** Igual que en `PublicLandingDto`. */
  whatsappNumber: string | null;
  webChatEnabled: boolean;
  facility: PublicLandingFacilityDto;
  /** Página de la ciudad del local (`/trasteros-en-<ciudad>`) cuando tiene varios locales. */
  cityPage: { name: string; slug: string } | null;
  /**
   * El local es el único de su ciudad: la página de la ciudad muestra esta
   * ficha con su texto propio y la dirección de la ficha redirige a ella.
   */
  areaPage: { name: string; slug: string; content: PublicAreaPageContentDto | null } | null;
  /** El negocio tiene un solo local: la portada es la página principal. */
  singleFacility: boolean;
  /** Enlaces a las páginas de zona para el pie de la web. */
  areaLinks: AreaPageLinkDto[];
  /** Nota de estrellas del negocio (igual que en la portada), o null. */
  aggregateRating: PublicAggregateRatingDto | null;
  /** Enlace a las reseñas de Google del negocio (junto a la nota), o null. */
  googleReviewUrl?: string | null;
}

/** Entrada del blog en el listado público (`/s/<slug>/blog`). */
export interface PublicBlogPostSummaryDto {
  slug: string;
  title: string;
  excerpt: string | null;
  coverImageUrl: string | null;
  /** Texto alternativo de la portada (si no, el título). */
  coverImageAlt: string;
  publishedAt: string;
  /** Categorías (hasta 3) que se muestran junto a la entrada. */
  categories: string[];
  /** Minutos de lectura (falta si el API es anterior). */
  readingMinutes?: number;
}

/**
 * Enlazado interno del blog hacia las páginas de local (SEO: pasa autoridad
 * de las entradas — que suelen atraer tráfico de búsquedas long-tail — a las
 * páginas que convierten). Solo locales con `publicSlug` (enlazables).
 */
export interface PublicBlogFacilityLinkDto {
  publicSlug: string;
  /**
   * Dirección pública del local relativa a la portada: su ficha, la página de
   * su ciudad si la sustituye o `''` (la portada) con un solo local. Falta si
   * el API es anterior (entonces, la ficha).
   */
  pagePath?: string;
  name: string;
  city: string | null;
  /** Precio más bajo disponible ahora mismo (IVA incl.), o null si no hay stock. */
  fromPriceMonthly: number | null;
}

/** Listado de entradas publicadas del blog de un tenant (feature `web_premium`). */
export interface PublicBlogListDto {
  tenantName: string;
  tenantSlug: string;
  brandColor: string | null;
  logoUrl: string | null;
  customDomain: string | null;
  /**
   * El subdominio `<slug>.<plataforma>` del negocio responde («Hecho» en el panel
   * o subdominios comodín): sin dominio propio, su web vive ahí (`tenantWebAddress`).
   */
  subdomainReady?: boolean;
  /** Plantilla de la web (las subpáginas toman su aspecto). */
  webTemplate: string;
  /** Cabecera con el color de la marca (y el botón «Reservar» en blanco). */
  webHeaderBranded: boolean;
  /** Measurement ID de Google Analytics 4 (`G-XXXXXXXXXX`), o null. */
  googleAnalyticsId: string | null;
  posts: PublicBlogPostSummaryDto[];
  facilities: PublicBlogFacilityLinkDto[];
  /** Zona horaria del negocio: las fechas de las entradas se muestran en ella. */
  timezone: string;
}

/** Contenido completo de una entrada de blog (`/s/<slug>/blog/<postSlug>`). */
export interface PublicBlogPostContentDto {
  slug: string;
  title: string;
  excerpt: string | null;
  contentMarkdown: string;
  coverImageUrl: string | null;
  /** Texto alternativo de la portada (si no, el título). */
  coverImageAlt: string;
  seoTitle: string | null;
  seoDescription: string | null;
  /** Autor visible, o null (no se enseña y no va en los datos estructurados). */
  authorName: string | null;
  categories: string[];
  /** Índice de subtítulos al principio (falta si el API es anterior: se enseña). */
  showToc?: boolean;
  publishedAt: string;
  updatedAt: string;
}

export interface PublicBlogPostDto {
  tenantName: string;
  tenantSlug: string;
  brandColor: string | null;
  logoUrl: string | null;
  customDomain: string | null;
  /**
   * El subdominio `<slug>.<plataforma>` del negocio responde («Hecho» en el panel
   * o subdominios comodín): sin dominio propio, su web vive ahí (`tenantWebAddress`).
   */
  subdomainReady?: boolean;
  /** Plantilla de la web (las subpáginas toman su aspecto). */
  webTemplate: string;
  /** Cabecera con el color de la marca (y el botón «Reservar» en blanco). */
  webHeaderBranded: boolean;
  /** Measurement ID de Google Analytics 4 (`G-XXXXXXXXXX`), o null. */
  googleAnalyticsId: string | null;
  post: PublicBlogPostContentDto;
  /** Zona horaria del negocio (fechas de la entrada). */
  timezone: string;
  /** «Te puede interesar»: las elegidas a mano o, sin ninguna, las últimas. */
  related: PublicBlogPostSummaryDto[];
  /** Llamada a la acción final y barra del móvil (faltan si el API es anterior). */
  blogSettings?: BlogSettingsDto;
  /** Cupones de la entrada que se pueden usar ahora (los demás no se enseñan). */
  coupons?: PublicBlogCouponDto[];
  facilities: PublicBlogFacilityLinkDto[];
}

/** Entradas del sitemap público (para `app/sitemap.ts`). */
export interface PublicSitemapEntryDto {
  tenantSlug: string;
  updatedAt: string;
  facilitySlugs: string[];
  /** Slugs de las entradas de blog publicadas (`/s/<slug>/blog/<postSlug>`). */
  blogPostSlugs: string[];
  /** Entradas publicadas con su última modificación (para el `lastmod`). */
  blogPosts: { slug: string; updatedAt: string }[];
  /** Landings de promoción en vigor marcadas como indexables (`/promo/<slug>`). */
  promoSlugs: string[];
  /** De esas, las que usan la dirección corta `/<slug>` en el dominio propio. */
  promoShortSlugs: string[];
  /** Ciudades con página propia (`/trasteros-en-<ciudad>`). */
  citySlugs: string[];
  /**
   * `lastmod` real de cada página (SEO web M11): la fecha en que cambió lo que
   * enseña (ajustes y textos de la web, locales, trasteros, tamaños, preguntas
   * frecuentes, zonas), nunca la de la petición. Falta si el API es anterior.
   */
  lastmods?: {
    /** Portada y `/precios`. */
    site: string;
    /** `/contacto`. */
    contact: string;
    /** Ficha de cada local, por su `publicSlug`. */
    facilities: Record<string, string>;
    /** Página de cada ciudad o zona, por su slug. */
    cities: Record<string, string>;
    /** Landing de promoción, por su slug. */
    promos: Record<string, string>;
  };
  /**
   * Dominio propio verificado, o null. Con dominio, la web va en el sitemap de
   * su dominio (`https://<dominio>/sitemap.xml`), no en el de la plataforma.
   */
  customDomain: string | null;
}
export interface PublicSitemapDto {
  entries: PublicSitemapEntryDto[];
}

/**
 * URL base de la web externa del tenant (plantilla `external`). La consume la
 * ruta de proxy `/tenant-site/<slug>` del web — endpoint ligero, sin datos de
 * facilities/testimonios.
 */
export interface ExternalSiteDto {
  baseUrl: string;
}

/** Resolución dominio propio → tenant (la usa el middleware del web). */
export interface ResolveDomainDto {
  tenantSlug: string;
  /**
   * ¿Sirve una web externa (proxy inverso hacia una URL que el tenant aloja
   * fuera de la plataforma)? El middleware lo usa para enrutar TODO el
   * dominio propio hacia `/tenant-site/<slug>` en vez de nuestras plantillas.
   */
  hasExternalSite: boolean;
  /**
   * El dominio guardado (el principal). Si se pidió su forma con o sin `www.`,
   * el middleware redirige a este con un 308.
   */
  canonicalHost: string;
}

/**
 * Marca del operador por slug (ligero). La usa el login del inquilino
 * (`/portal/login?slug=`) para verse con el aspecto white-label del tenant.
 */
export interface PublicTenantBrandDto {
  /** Web sin publicar: el propietario no ha activado la cuenta o no hay ningún local. */
  webPending: boolean;
  /** No acepta reservas online: faltan datos fiscales o una forma de cobro. */
  bookingPending: boolean;
  tenantName: string;
  tenantSlug: string;
  brandColor: string | null;
  logoUrl: string | null;
  /** El logo es un fichero subido: se puede usar en el icono de las apps. */
  logoUploaded: boolean;
  /** Favicon de su web, o null (se usa el de TrasterOS). */
  faviconUrl: string | null;
  /** Cuenta suspendida: ni reserva online ni área de clientes. */
  portalUnavailable: boolean;
  /** Suspendida desde hace 15 días o más: su web pública deja de verse. */
  webUnavailable: boolean;
  /** Contacto del negocio para el aviso (del primer local que lo tenga). */
  contactPhone: string | null;
  contactEmail: string | null;
  /** Cuenta de demostración: su web no se indexa ni entra en el sitemap. */
  noindex: boolean;
  /**
   * Google Analytics 4 de su web (`G-…`), o null. Lo usa la vuelta del pago
   * con Redsys para medir el pago completado (solo con el permiso del visitante).
   */
  googleAnalyticsId: string | null;
  /**
   * El primer pago se manda desde el servidor (Measurement Protocol): la
   * vuelta del pago no lo manda desde el navegador (no se cuenta dos veces).
   */
  serverConversion?: boolean;
  /** Dominio propio verificado, o null (enlace a su política de cookies). */
  customDomain: string | null;
  /**
   * El subdominio `<slug>.<plataforma>` del negocio responde («Hecho» en el panel
   * o subdominios comodín): sin dominio propio, su web vive ahí (`tenantWebAddress`).
   */
  subdomainReady?: boolean;
  /** Google Tag Manager y opciones de medición de su web. */
  webAnalytics?: PublicWebAnalyticsDto;
}
