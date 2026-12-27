import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import * as ts from 'typescript';

/**
 * Toda ruta del API dice quién puede usarla. Se admite por sí sola si:
 *   - pide un permiso (`@RequirePermission` / `@RequireAnyPermission`);
 *   - es del panel de administración (`AdminGuard`);
 *   - va con clave de API y ámbito (`ApiKeyGuard` + `@RequireScope`);
 *   - la llama un gateway de accesos (`GatewayGuard` / `GatewayEnrolGuard`);
 *   - es del área de clientes y comprueba la sesión del inquilino.
 * El resto tiene que estar en una de las listas de abajo, con su motivo.
 *
 * Si esta prueba falla al añadir una ruta, ponle su permiso o su guard. Apúntala
 * aquí solo si de verdad no lo necesita.
 */
const SRC = join(__dirname, '../..');

type Exemptions = Record<string, string[]>;

/**
 * Piden sesión del panel, pero ningún permiso concreto: valen para cualquier
 * usuario del negocio (lo suyo propio o lo común a todo el equipo).
 */
const SESSION_ONLY: Record<string, Exemptions> = {
  'La propia sesión, cuenta y seguridad de quien llama': {
    AuthController: ['logout', 'logoutAll', 'me'],
    ImpersonationExitController: ['end'],
    TwoFactorController: ['status', 'setup', 'verify', 'disable', 'regenerate'],
    AppLockController: [
      'status',
      'arm',
      'setPin',
      'removePin',
      'registrationOptions',
      'register',
      'removePasskey',
      'unlockOptions',
      'unlockWithPasskey',
      'unlockWithPin',
    ],
    UsersController: [
      'updateProfile',
      'getEmailChange',
      'requestEmailChange',
      'cancelEmailChange',
      'listSessions',
      'revokeSession',
      'revokeOtherSessions',
      'changePassword',
    ],
  },
  'Preferencias, avisos y dispositivos propios': {
    DashboardController: [
      'getDashboardLayout',
      'setDashboardLayout',
      'dailySummaryPrefs',
      'setDailySummaryPrefs',
    ],
    MyEmailNoticesController: ['get', 'update', 'setPlatformNews'],
    NoticePrefsController: ['get', 'update'],
    PushStaffController: ['status', 'subscribe', 'devices', 'removeDevice', 'test', 'unsubscribe'],
    TelegramMeController: ['get', 'link', 'test', 'unlink'],
  },
  'Lo que la plataforma enseña a cualquier usuario (novedades, guías, banners)': {
    FeatureInterestController: ['record'],
    HelpTopicsController: ['reportMiss', 'list'],
    PlatformBannerPublicController: ['get', 'list', 'dismiss', 'seen', 'click'],
    ProductUpdatesController: [
      'list',
      'page',
      'highlighted',
      'unread',
      'setReaction',
      'highlightSeen',
      'event',
      'seen',
      'detail',
    ],
    TenantSalesRepController: ['get'],
  },
  'Soporte: lo usa todo el equipo': {
    SupportExtrasTenantController: ['serviceStatus', 'responseTimes', 'teammates'],
    SupportTicketsTenantController: [
      'list',
      'page',
      'waitingCount',
      'detail',
      'uploadUrl',
      'create',
      'addMessage',
      'update',
      'reopen',
      'setWatchers',
      'close',
      'rate',
    ],
  },
  'Estado de la cuenta (banner de pago) y aviso en vivo sin contenido': {
    BillingStatusController: ['status'],
    RealtimeController: ['stream'],
  },
  'El propio código decide: permiso por tipo de dato': {
    CalendarController: ['events'],
    FollowupsController: ['inbox', 'dueCount'],
  },
  'El propio código decide: solo el propietario acepta las condiciones': {
    PlatformLegalPendingController: ['list', 'version', 'accept'],
  },
  'Plantillas vacías de importación (sin datos del negocio)': {
    ImportsController: [
      'customersTemplate',
      'unitsTemplate',
      'contractsTemplate',
      'sepaMandatesTemplate',
      'expensesTemplate',
      'leadsTemplate',
      'blogPostsTemplate',
      'legacyBalancesTemplate',
      'legacyBalancesFields',
    ],
    LegacyInvoicesImportController: ['template'],
  },
};

/** Sin sesión del panel. */
const PUBLIC: Record<string, Exemptions> = {
  'Alta, entrada y recuperación de la cuenta': {
    AuthController: [
      'register',
      'login',
      'refresh',
      'verifyEmail',
      'resendVerification',
      'forgotTenant',
      'forgotPassword',
      'resetPassword',
    ],
    TwoFactorController: ['challenge', 'enrolRequiredSetup', 'enrolRequiredVerify'],
    UsersController: ['confirmEmailChange'],
    InvitationsController: ['findByToken', 'accept'],
    SuperAdminAuthController: [
      'login',
      'refresh',
      'forgotPassword',
      'resetPassword',
      'confirmEmailChange',
      'twoFactorChallenge',
    ],
    PortalController: [
      'requestLink',
      'consume',
      'loginPassword',
      'confirmEmailChange',
      'logout',
      'forgotPassword',
      'resetPassword',
    ],
  },
  'Avisos de terceros y equipos: comprueban firma o secreto propio': {
    AccessVerifyController: ['verify', 'heartbeat', 'verifyGet'],
    CameraIngestController: ['ingest'],
    EmailEventsController: ['brevo', 'resend'],
    EmailInboundController: ['receive'],
    WhatsAppInboundController: ['verify', 'receive'],
    TelegramWebhookController: ['receive'],
    GoCardlessWebhookController: ['handle'],
    RedsysWebhookController: ['handle'],
    PlatformRedsysWebhookController: ['handle'],
    StripeWebhookController: ['handle'],
    StripeConnectWebhookController: ['handle'],
    GatewayMaintenanceInternalController: ['peers'],
    GatewayReleasesController: ['create', 'complete'],
  },
  'Enlaces que llevan su propio token o firma': {
    PlatformNpsPublicController: ['get', 'submit'],
    PublicSupportRatingController: ['context', 'rate'],
    QuoteOfferOpenController: ['open'],
    SocialController: ['oauthCallback'],
    SistrixCallbackController: ['callback'],
    InvoiceDownloadController: ['download'],
    AccountantReportDownloadController: ['download'],
    OwnerStatementDownloadController: ['download'],
    ReportFileDownloadController: ['download'],
    BusinessRemindersCalendarController: ['feed'],
    CampaignClickPublicController: ['click'],
    UnsubscribePublicController: ['info', 'unsubscribe'],
    ProductUpdatesDigestPublicController: ['info', 'unsubscribe'],
    ReviewsPublicController: ['context', 'submit'],
    SepaMandatePublicController: ['view', 'sign'],
    AnnexPublicController: ['view', 'sign'],
    MoveInPublicController: [
      'signView',
      'sign',
      'setDepositMethod',
      'payment',
      'acceptGeneralTerms',
    ],
    WaitlistPublicController: ['interest', 'answerInterest'],
  },
  'Webs públicas, reserva online, widget y chat': {
    LandingController: [
      'sitemap',
      'resolveDomain',
      'resolveSubdomain',
      'brand',
      'brandLogo',
      'get',
      'contact',
      'externalSite',
      'blogList',
      'blogPost',
      'legalDoc',
      'promo',
      'promoLead',
      'blogLead',
      'promoVisit',
      'facility',
    ],
    MoveInPublicController: ['availability', 'book', 'quote', 'captureLead'],
    WaitlistPublicController: ['options', 'join'],
    WidgetController: ['listFacilities', 'submitLead'],
    WebChatPublicController: [
      'answer',
      'history',
      'updates',
      'answerStream',
      'handoff',
      'contact',
      'book',
      'newConversation',
      'feedback',
    ],
    WebAnalyticsPublicController: ['event'],
    MarketingPublicController: ['resolve'],
  },
  'Web de la plataforma y datos abiertos': {
    HealthController: ['check', 'ready', 'worker'],
    PlatformStatusController: ['get'],
    SalesPublicController: ['check'],
    SubscriptionPlansController: ['list', 'listAddons'],
    VerifactuDeclarationController: ['pdf'],
    GatewayReleasesController: ['latest'],
    PlatformLegalPublicController: ['version', 'get'],
    PlatformFounderOfferPublicController: ['get'],
    PlatformWebsitePublicController: ['get'],
    PlatformBlogPublicController: ['list', 'preview', 'get', 'ctaClick', 'redirect'],
    PlatformContactPublicController: ['token', 'submit'],
    PlatformSuccessStoriesPublicController: [
      'list',
      'preview',
      'featured',
      'featureUses',
      'event',
      'get',
      'redirect',
    ],
  },
};

/** Sin permiso y pendientes de decidir si lo necesitan. No añadir más. */
const PENDING: Exemptions = {
  WhatsappConversationsController: ['unreadCount'],
};

interface Route {
  id: string;
  protectedBy: 'permiso' | 'admin' | 'clave' | 'gateway' | 'portal' | null;
  isPublic: boolean;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return e.name === '__tests__' ? [] : sources(join(dir, e.name));
    return e.name.endsWith('.ts') ? [join(dir, e.name)] : [];
  });
}

function scan(file: string, text: string): { routes: Route[]; inherited: string[] } {
  const routes: Route[] = [];
  const inherited: string[] = [];
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const decorators = (node: ts.HasDecorators) =>
    (ts.getDecorators(node) ?? []).map((d) => d.expression.getText(sf));
  sf.forEachChild((node) => {
    if (!ts.isClassDeclaration(node) || !node.name) return;
    const own = decorators(node);
    if (!own.some((d) => d.startsWith('Controller('))) return;
    if (node.heritageClauses?.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword)) {
      inherited.push(node.name.text);
    }
    for (const member of node.members) {
      if (!ts.isMethodDeclaration(member)) continue;
      const list = decorators(member);
      if (!list.some((d) => /^(Get|Post|Put|Patch|Delete|All|Head|Options|Sse|Search)\(/.test(d))) {
        continue;
      }
      const all = [...own, ...list];
      const has = (pattern: RegExp) => all.some((d) => pattern.test(d));
      const isPublic = has(/^Public\(/);
      const guardedBy = (name: string) => has(new RegExp(`^UseGuards\\([^)]*\\b${name}\\b`));
      const body = member.body?.getText(sf) ?? '';
      let protectedBy: Route['protectedBy'] = null;
      // Sin paréntesis vacíos: `@RequirePermission()` deja pasar a cualquiera.
      if (!isPublic && has(/^Require(Any)?Permission\(\s*[^\s)]/)) protectedBy = 'permiso';
      else if (guardedBy('AdminGuard')) protectedBy = 'admin';
      else if (guardedBy('ApiKeyGuard') && has(/^RequireScope\(/)) protectedBy = 'clave';
      else if (guardedBy('GatewayGuard') || guardedBy('GatewayEnrolGuard')) protectedBy = 'gateway';
      else if (/await this\.requirePortalSession\(|\bverifyPortalToken\(/.test(body)) {
        protectedBy = 'portal';
      }
      routes.push({ id: `${node.name.text}.${member.name.getText(sf)}`, protectedBy, isPublic });
    }
  });
  return { routes, inherited };
}

const ids = (list: Exemptions) =>
  Object.entries(list).flatMap(([controller, handlers]) =>
    handlers.map((h) => `${controller}.${h}`),
  );

describe('cada ruta del API dice quién puede usarla', () => {
  const scanned = sources(SRC)
    .map((path) => ({ file: relative(SRC, path), text: readFileSync(path, 'utf8') }))
    .filter((f) => f.text.includes('@Controller'))
    .map((f) => scan(f.file, f.text));
  const routes = scanned.flatMap((s) => s.routes);

  const sessionOnly = Object.values(SESSION_ONLY).flatMap(ids);
  const open = Object.values(PUBLIC).flatMap(ids);
  const pending = ids(PENDING);
  const listed = [...sessionOnly, ...open, ...pending];

  it('encuentra las rutas', () => {
    expect(routes.length).toBeGreaterThan(2500);
  });

  it('ninguna se queda sin permiso, guard ni exención', () => {
    const known = new Set(listed);
    expect(routes.filter((r) => !r.protectedBy && !known.has(r.id)).map((r) => r.id)).toEqual([]);
  });

  it('las listas solo nombran rutas que existen y lo necesitan', () => {
    const unprotected = new Set(routes.filter((r) => !r.protectedBy).map((r) => r.id));
    expect(listed.filter((id) => !unprotected.has(id))).toEqual([]);
  });

  it('cada ruta está en la lista que le toca y una sola vez', () => {
    const publicRoutes = new Set(routes.filter((r) => r.isPublic).map((r) => r.id));
    expect(listed.filter((id, i) => listed.indexOf(id) !== i)).toEqual([]);
    expect(sessionOnly.filter((id) => publicRoutes.has(id))).toEqual([]);
    expect(open.filter((id) => !publicRoutes.has(id))).toEqual([]);
  });

  it('las rutas se identifican por controlador y método', () => {
    // Dos controladores con el mismo nombre compartirían exención, y las rutas
    // heredadas de otra clase no las vería esta prueba.
    const all = routes.map((r) => r.id);
    expect(all.filter((id, i) => all.indexOf(id) !== i)).toEqual([]);
    expect(scanned.flatMap((s) => s.inherited)).toEqual([]);
  });

  it('detecta una ruta nueva sin protección', () => {
    const probe = scan(
      'probe.ts',
      `@Controller('x')
       class ProbeController {
         @Get() open() {}
         @RequirePermission() @Get('empty') empty() {}
         @Public() @Post() anonymous() {}
         @RequirePermission('units:read') @Get('ok') ok() {}
       }`,
    );
    expect(probe.routes.map((r) => r.protectedBy)).toEqual([null, null, null, 'permiso']);
  });
});
