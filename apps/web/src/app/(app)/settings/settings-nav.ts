import {
  Building2,
  Globe,
  Mail,
  Plug,
  Receipt,
  Sparkles,
  UserRound,
  type LucideIcon,
} from 'lucide-react';

import type { Permission } from '@storageos/shared';

/** Una página de Configuración. */
export interface SettingsNavItem {
  href: string;
  label: string;
  /** Qué hay dentro (página de inicio de Configuración). */
  description: string;
  /** Sin permiso no se muestra (el backend rechaza igualmente). */
  permission?: Permission;
  /** Otras rutas que marcan esta entrada como activa (p. ej. el detalle de un webhook). */
  alsoMatches?: string[];
}

export interface SettingsNavGroup {
  label: string;
  icon: LucideIcon;
  items: SettingsNavItem[];
}

/**
 * Configuración agrupada por tema. Las direcciones antiguas se conservan (los
 * correos, avisos y banners enlazan a ellas); solo cambia cómo se agrupan.
 */
export const SETTINGS_NAV: SettingsNavGroup[] = [
  {
    label: 'Tu cuenta',
    icon: UserRound,
    items: [
      {
        href: '/settings/profile',
        label: 'Perfil',
        description: 'Tus datos, contraseña, verificación en dos pasos y avisos por correo.',
      },
    ],
  },
  {
    label: 'Empresa',
    icon: Building2,
    items: [
      {
        href: '/settings/getting-started',
        label: 'Puesta en marcha',
        description: 'Lo que hay que configurar para operar y lo recomendado, con su estado.',
        permission: 'facilities:manage',
      },
      {
        href: '/settings/migration',
        label: 'Migrar desde otro programa',
        description:
          'Trae trasteros, inquilinos, contratos, mandatos, saldos e histórico de tu programa anterior, en orden.',
        permission: 'imports:manage',
      },
      {
        href: '/settings/company',
        label: 'Datos de tu empresa',
        description:
          'Nombre comercial, zona horaria, y razón social, NIF y domicilio fiscal de tus facturas.',
        permission: 'billing:configure',
      },
      {
        href: '/settings/users',
        label: 'Usuarios',
        description: 'Tu equipo: invitar, editar, locales asignados y desactivar.',
        permission: 'users:read',
      },
      {
        href: '/settings/roles',
        label: 'Roles y permisos',
        description: 'Roles a medida con los permisos que elijas.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/access',
        label: 'Accesos del inquilino',
        description: 'Accesos adicionales y pase nocturno que se da desde su área de clientes.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/security',
        label: 'Seguridad',
        description: 'Exigir la verificación en dos pasos a propietarios y gestores.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/audit',
        label: 'Registro de actividad',
        description: 'Quién hizo qué y cuándo en tu cuenta.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/support-access',
        label: 'Accesos del soporte',
        description: 'Cuándo ha entrado el soporte de TrasterOS en tu cuenta y qué ha cambiado.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/rgpd',
        label: 'Protección de datos',
        description:
          'Peticiones de tus inquilinos sobre sus datos: acceso, portabilidad o borrado.',
        permission: 'rgpd:manage',
      },
      {
        href: '/settings/data-export',
        label: 'Exportar tus datos',
        description: 'Todo lo de tu cuenta en un Excel (por ejemplo, si te das de baja).',
        permission: 'rgpd:manage',
      },
    ],
  },
  {
    label: 'Facturación y cobros',
    icon: Receipt,
    items: [
      {
        href: '/settings/billing',
        label: 'Facturación',
        description:
          'Dónde se emiten tus facturas, series, emisión automática de recurrentes y recargo por mora.',
        permission: 'billing:configure',
      },
      {
        href: '/settings/payments',
        label: 'Cobros',
        description:
          'Cobro automático, reintentos, IBAN para transferencias, Redsys/Bizum, GoCardless y remesas SEPA.',
        permission: 'billing:configure',
      },
      {
        href: '/settings/dunning',
        label: 'Escalado de impagos',
        description:
          'Cuándo salen los recordatorios, el recargo por mora, el corte del acceso y el aviso legal.',
        permission: 'settings:read',
      },
      {
        href: '/settings/billing/verifactu',
        label: 'Veri*Factu',
        description: 'Tu certificado y el registro de tus facturas en la AEAT.',
        permission: 'invoices:manage',
      },
      {
        href: '/settings/accounting',
        label: 'Contabilidad',
        description: 'Conexión con Holded.',
        permission: 'billing:configure',
      },
      {
        href: '/settings/contract-template',
        label: 'Plantilla de contrato',
        description: 'Tus cláusulas particulares en el contrato que firman tus inquilinos.',
        permission: 'settings:manage',
      },
    ],
  },
  {
    label: 'Web pública y portal',
    icon: Globe,
    items: [
      {
        href: '/settings/web',
        label: 'Web',
        description: 'Plantilla, secciones, textos y rendimiento de tu web pública.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/legal',
        label: 'Textos legales',
        description:
          'Aviso legal, privacidad, cookies y condiciones de contratación de tu web (se generan con tus datos).',
        permission: 'settings:manage',
      },
      {
        href: '/settings/branding',
        label: 'Marca y SEO',
        description: 'Logo y color (web, portal y correos) y Google Search Console.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/domain',
        label: 'Dominio propio',
        description: 'Tu web, la reserva y el área de clientes bajo tu dominio.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/blog',
        label: 'Blog',
        description: 'Entradas para atraer visitas desde Google.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/area-pages',
        label: 'Páginas de zona',
        description:
          'Las páginas «trasteros en <ciudad>» para Google, con tu texto y zonas cercanas.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/promo-landings',
        label: 'Landings de promoción',
        description:
          'Páginas propias para cada promoción, con su dirección y el botón de reservar.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/faq',
        label: 'Preguntas frecuentes',
        description: 'Salen en el área de clientes y, con Web Premium, en tu web.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/widget',
        label: 'Widget para tu web',
        description: 'Formulario con precios para incrustar en otra web.',
      },
    ],
  },
  {
    label: 'Comunicación',
    icon: Mail,
    items: [
      {
        href: '/settings/email',
        label: 'Correo',
        description:
          'Remitente, tu dominio de correo, correos automáticos, avisos al equipo e informe mensual.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/messages',
        label: 'Mensajes',
        description:
          'Respuestas guardadas, horario de atención y respuesta automática fuera de horas.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/whatsapp',
        label: 'WhatsApp',
        description:
          'Conecta el WhatsApp de tu negocio: botón en tu web y conversaciones en el panel.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/telegram',
        label: 'Avisos por Telegram',
        description:
          'Reservas, mensajes, bajas e impagos al momento en Telegram, para cada persona y para el grupo del equipo.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/ai',
        label: 'Asistente IA',
        description:
          'Consultas del mes y tu propia clave de IA para seguir cuando se gasten las del plan.',
        permission: 'settings:manage',
      },
    ],
  },
  {
    label: 'Suscripción a TrasterOS',
    icon: Sparkles,
    items: [
      {
        href: '/settings/saas-billing',
        label: 'Plan y facturas',
        description: 'Tu plan, extras, datos fiscales y las facturas que te emitimos.',
        permission: 'billing:configure',
      },
    ],
  },
  {
    label: 'Integraciones',
    icon: Plug,
    items: [
      {
        href: '/settings/analytics',
        label: 'Analítica y publicidad',
        description:
          'Google Analytics, Google Tag Manager y Google Ads en tu web: qué se mide y cómo.',
        permission: 'settings:manage',
      },
      {
        href: '/settings/integrations',
        label: 'API keys y webhooks',
        description: 'Avisos a otros sistemas cuando pasa algo (webhooks) y claves de API.',
        permission: 'integrations:manage',
        alsoMatches: ['/settings/webhooks'],
      },
    ],
  },
];

/** Ajustes que viven junto a la función que configuran (enlazados desde el inicio). */
export const MODULE_SETTINGS: SettingsNavItem[] = [
  {
    href: '/reservations?settings=1',
    label: 'Reservas y lista de espera',
    description:
      'Qué pasa con la señal, cuánto se guarda un trastero, cuándo limpiar la cola y el plazo para pagar un trastero contratado desde el área de clientes.',
    permission: 'settings:manage',
  },
  {
    href: '/facilities',
    label: 'Tipos de trastero',
    description: 'Precio y fianza por defecto de cada tipo (en la ficha de cada local).',
    permission: 'units:read',
  },
  {
    href: '/analytics?tab=pricing',
    label: 'Estrategia de precios',
    description:
      'Ocupación objetivo, cambio máximo, precio mínimo/máximo por tipo y posicionamiento por local.',
    permission: 'analytics:read',
  },
  {
    href: '/access/credentials',
    label: 'Accesos',
    description: 'Credenciales de acceso (PIN, QR, tarjeta) y dispositivos de cada puerta.',
    permission: 'access:read',
  },
  {
    href: '/reviews',
    label: 'Valoraciones',
    description: 'Solicitud automática y enlace a tus reseñas de Google.',
    permission: 'reviews:read',
  },
  {
    href: '/referrals',
    label: 'Programa de referidos',
    description: 'Recompensa por cada cliente recomendado.',
    permission: 'referrals:read',
  },
  {
    href: '/campaigns',
    label: 'Win-back de bajas',
    description: 'Oferta automática a quien se dio de baja.',
    permission: 'communications:read',
  },
  {
    href: '/insurance-plans',
    label: 'Seguros',
    description: 'Planes de protección que ofreces a tus inquilinos y su precio.',
    permission: 'insurance:read',
  },
  {
    href: '/message-templates',
    label: 'Plantillas de mensajes',
    description: 'Textos de los correos y WhatsApp que envías.',
    permission: 'templates:read',
  },
  {
    href: '/automations',
    label: 'Automatizaciones',
    description: 'Mensajes que salen solos ante cada evento.',
    permission: 'automations:read',
  },
  {
    href: '/rent-increases',
    label: 'Política de subidas',
    description: 'Tope anual y tiempo mínimo entre subidas de precio.',
    permission: 'contracts:read',
  },
  {
    href: '/collections',
    label: 'Impagos',
    description: 'Plazos del procedimiento de impago (candado, requerimiento y custodia).',
    permission: 'collections:read',
  },
  {
    href: '/bank-reconciliation',
    label: 'Conciliación bancaria',
    description: 'Conciliar solos los ingresos del extracto que casan con una factura.',
    permission: 'payments:read',
  },
  {
    href: '/marketing/channels',
    label: 'Google y Meta Ads',
    description: 'Conexiones para importar el gasto de tus campañas.',
    permission: 'marketing:read',
  },
];

/** La entrada que corresponde a la URL: la de ruta más larga que coincide. */
export function settingsItemFor(pathname: string): SettingsNavItem | null {
  let best: { item: SettingsNavItem; len: number } | null = null;
  for (const group of SETTINGS_NAV) {
    for (const item of group.items) {
      for (const prefix of [item.href, ...(item.alsoMatches ?? [])]) {
        if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
          if (!best || prefix.length > best.len) best = { item, len: prefix.length };
        }
      }
    }
  }
  return best?.item ?? null;
}

/** La entrada activa: la de ruta más larga que coincide con la URL. */
export function activeSettingsHref(pathname: string): string | null {
  return settingsItemFor(pathname)?.href ?? null;
}
