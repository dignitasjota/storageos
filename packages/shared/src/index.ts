/**
 * @storageos/shared — tipos, DTOs y schemas Zod compartidos entre apps.
 *
 * Subpaths:
 *   - `@storageos/shared` (este barrel) -> re-exporta todo lo publico.
 *   - `@storageos/shared/auth` (subpath estable, ver index del modulo) ->
 *     enums, schemas y DTOs de autenticacion.
 */
export * from './auth';
export * from './users';
export * from './facilities';
export * from './customers';
export * from './unit-ops';
export * from './unit-cessions';
export * from './contracts';
export * from './expenses';
export * from './business-reminders';
export * from './billing';
export * from './cash';
export * from './communications';
export * from './operations';
export * from './maintenance';
export * from './reports';
export * from './access';
export * from './cameras';
export * from './audit';
export * from './calendar';
export * from './dashboard';
export * from './search';
export * from './admin';
export * from './integrations';
export * from './imports';
export * from './move-in';
export * from './landing';
export * from './web';
export * from './web/calculator';
export * from './web/embeds';
export * from './web/attribution';
export * from './web/web-analytics';
export * from './web/ga4';
export * from './web/sitemap-xml';
export * from './web/indexing';
export * from './web/subdomain';
export * from './web/city-pages';
export * from './web/unit-type-sizes';
export * from './web/area-pages';
export * from './web/search-console';
export * from './web/secret-paths';
export * from './web/legal';
export * from './web/noindex';
export * from './web/tenant-url';
export * from './web/commercial';
export * from './accounting';
export * from './notifications';
export * from './reviews';
export * from './referrals';
export * from './campaigns';
export * from './crm';
export * from './rent-increases';
export * from './portfolio';
export * from './insurance';
export * from './portal';
export * from './faq';
export * from './blog';
export * from './sepa';
export * from './platform-sepa';
export * from './stripe-connect';
export * from './customer-emails';
export * from './email-domains';
export * from './bank-reconciliation';
export * from './ai';
export * from './push';
export * from './unit-changes';
export * from './retention';
export * from './inventory';
export * from './unit-requests';
export * from './waitlist';
export * from './competitors';
export * from './features';
export * from './fiscal';

export const SHARED_PACKAGE_VERSION = '0.0.0' as const;
export * from './legal';
export * from './routing';
export * from './collections';
export * from './security';
export * from './marketing';
export * from './product-updates';
export * from './owners';
export * from './whatsapp';
export * from './coupons';
export * from './promo-landings';
export * from './pagination';
export * from './messages';
export * from './app-lock';
export * from './common/calendar-date';
export * from './sales';
export * from './help';
export * from './seo';
