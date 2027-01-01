import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { SUPER_ADMIN_AUDIT_GROUPS } from '@storageos/shared';
import * as ts from 'typescript';

/**
 * Dos garantías sobre el registro de acciones del super admin:
 *   1. toda acción que el código registra tiene nombre en el catálogo;
 *   2. toda ruta del panel admin que cambia algo deja rastro, o está en la lista
 *      de las que a propósito no lo dejan.
 */
const SRC = join(__dirname, '../../..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return e.name === '__tests__' ? [] : sources(join(dir, e.name));
    return e.name.endsWith('.ts') ? [join(dir, e.name)] : [];
  });
}

const FILES = sources(SRC).map((path) => ({
  path: relative(SRC, path),
  text: readFileSync(path, 'utf8'),
}));
const CATALOG = new Set(Object.values(SUPER_ADMIN_AUDIT_GROUPS).flatMap((g) => Object.keys(g)));

/** Prefijos que se usan para buscar, no acciones. */
const PREFIXES = new Set(['admin.2fa', 'admin.login', 'admin.tenant.custom_domain']);

/** Acciones que se componen con una plantilla, con todos sus valores posibles. */
const TEMPLATES: Record<string, string[]> = {
  'admin.approval.${decision}': ['approved', 'rejected'].map((v) => `admin.approval.${v}`),
  'admin.sales.direction_${action}': [
    'note',
    'reassigned',
    'profile_updated',
    'moved',
    'archived',
    'recovered',
  ].map((v) => `admin.sales.direction_${v}`),
  'admin.platform_lead.${action}': [
    'updated',
    'bulk',
    'merged',
    'moved',
    'lost',
    'reopened',
    'discarded',
    'restored',
    'activity_deleted',
    'followup_created',
    'followup_updated',
    'followup_deleted',
    'email_sent',
    'sequence_started',
    'sequence_stopped',
  ].map((v) => `admin.platform_lead.${v}`),
};

describe('catálogo del registro de acciones', () => {
  it('toda acción escrita en el código tiene nombre', () => {
    const missing: string[] = [];
    for (const file of FILES) {
      for (const m of file.text.matchAll(/(['"`])(admin\.[a-z0-9_]+(?:\.[a-z0-9_]+)*)\1/g)) {
        const action = m[2]!;
        if (!CATALOG.has(action) && !PREFIXES.has(action)) {
          missing.push(`${action} (${file.path})`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('las acciones compuestas con plantilla están declaradas y tienen nombre', () => {
    const unknown: string[] = [];
    for (const file of FILES) {
      for (const m of file.text.matchAll(/`(admin\.[a-z0-9_.]*\$\{[A-Za-z]+\})`/g)) {
        if (!TEMPLATES[m[1]!]) unknown.push(`${m[1]} (${file.path})`);
      }
    }
    expect(unknown).toEqual([]);
    expect(
      Object.values(TEMPLATES)
        .flat()
        .filter((a) => !CATALOG.has(a)),
    ).toEqual([]);
  });

  it('ninguna acción está en dos grupos', () => {
    const all = Object.values(SUPER_ADMIN_AUDIT_GROUPS).flatMap((g) => Object.keys(g));
    expect(all.filter((a, i) => all.indexOf(a) !== i)).toEqual([]);
  });
});

/** Rutas sin decorador porque su servicio (o el controlador) anota la acción. */
const AUDITED_IN_CODE = [
  'AdminApprovalsController.create',
  'AdminApprovalsController.approve',
  'AdminApprovalsController.reject',
  'AdminBillingOpsHealthController.retry',
  'AdminBillingOpsHealthController.resend',
  'AdminBillingOpsHealthController.batch',
  'AdminBillingOpsHealthController.sendNotice',
  'AdminCommsController.emailTenant',
  'AdminCommsController.retentionPlaybook',
  'AdminCommsController.broadcast',
  'AdminDomainsOpsController.checkAll',
  'AdminDomainsOpsController.cleanupDone',
  'AdminDomainsOpsController.settings',
  'AdminDomainsOpsController.checklist',
  'AdminEmailSettingsController.updateSenders',
  'AdminEmailSettingsController.removeSuppression',
  'AdminEmailSettingsController.deleteBrevoDomain',
  'AdminEmailSettingsController.update',
  'AdminFollowupsController.update',
  'AdminFollowupsController.remove',
  'AdminHealthInsightsController.bulkFollowups',
  'AdminImpersonationAuditController.revoke',
  'AdminImpersonationAuditController.revokeAll',
  'AdminOpportunitiesController.propose',
  'AdminPaymentSettingsController.update',
  'AdminPaymentSettingsController.setTenantFee',
  'AdminQuoteController.send',
  'AdminQuoteController.setStatus',
  'AdminSubdomainsController.setWildcard',
  'AdminSubdomainsController.setReady',
  'AdminSuperAdminsController.create',
  'AdminSuperAdminsController.setActive',
  'AdminSuperAdminsController.setRole',
  'AdminSuperAdminsController.update',
  'AdminSuperAdminsController.remove',
  'AdminSuperAdminsController.resendInvitation',
  'AdminSuperAdminsController.resetTwoFactor',
  'AdminSuperAdminsController.cancelEmailChange',
  'AdminSuperAdminsController.setOwner',
  'AdminSuperAdminsController.closeSession',
  'AdminSuperAdminsController.revokeSessions',
  'AdminTenantLifecycleController.cancel',
  'AdminTenantLifecycleController.undoCancel',
  'AdminTenantLifecycleController.anonymize',
  'AdminTenantLifecycleController.cancelAnonymize',
  'AdminTenantLifecycleController.fixConsistency',
  'AdminTenantLifecycleController.voidPayment',
  'AdminTenantLifecycleController.updateAddon',
  'AdminTenantLifecycleController.chargeAddonNow',
  'AdminTenantLifecycleController.changeEmail',
  'AdminTenantLifecycleController.makeOwner',
  'AdminTenantLifecycleController.dataExport',
  'AdminFollowupsInboxController.create',
  'AdminFollowupsInboxController.bulk',
  'AdminFollowupsInboxController.update',
  'AdminOpportunitiesOpsController.dismiss',
  'AdminOpportunitiesOpsController.undismiss',
  'AdminOpportunitiesOpsController.bulkPropose',
  'AdminOpportunitiesOpsController.handOff',
  'AdminTenantToolsController.createTenant',
  'AdminTenantToolsController.snooze',
  'AdminTenantToolsController.unsnooze',
  'AdminTenantToolsController.refreshAeat',
  'AdminTenantToolsController.resendAeat',
  'AdminTenantToolsController.revokeSession',
  'AdminTenantsController.update',
  'AdminTenantsController.setPlatformNews',
  'AdminTenantsController.resendVerification',
  'AdminTenantsController.verifyEmail',
  'AdminTenantsController.passwordReset',
  'AdminTenantsController.revokeSessions',
  'AdminTenantsController.disableTwoFactor',
  'AdminTenantsController.deactivateUser',
  'AdminTenantsController.reactivateUser',
  'AdminTenantsController.updateNotes',
  'AdminTenantsController.createFollowup',
  'AdminTenantsController.createInteraction',
  'AdminTenantsController.removeInteraction',
  'AdminTenantsController.createManualSaasPayment',
  'AdminTenantsController.switchToManual',
  'AdminTenantsController.setBillingMode',
  'AdminTenantsController.cancelSepaMandate',
  'AdminTenantsController.bulkTags',
  'AdminTenantsController.extendTrialsBatch',
  'AdminTenantsController.verifyCustomDomain',
  'AdminTenantsController.revokeCustomDomain',
  'AdminTenantsController.suspend',
  'AdminTenantsController.reactivate',
  'AdminTenantsController.reopen',
  'AdminTenantsController.endTrial',
  'AdminTenantsController.setBillingExempt',
  'AdminTenantsController.extendTrial',
  'AdminTenantsController.setFeatures',
  'AdminTenantsController.changePlan',
  'AdminTenantsController.resetOperationalData',
  'AdminTenantsController.impersonate',
  'AdminTodayController.retryJobs',
  'AdminTodayController.reviewJobs',
  'AdminTodayController.chargeAddon',
  'PlatformLeadsController.bulk',
  'PlatformLeadsController.updateSettings',
  'PlatformLeadsController.importPreview',
  'PlatformLeadsController.importCommit',
  'PlatformLeadsController.capture',
  'PlatformLeadsController.updateFollowup',
  'PlatformLeadsController.deleteFollowup',
  'PlatformLeadsController.create',
  'PlatformLeadsController.update',
  'PlatformLeadsController.move',
  'PlatformLeadsController.lose',
  'PlatformLeadsController.reopen',
  'PlatformLeadsController.discard',
  'PlatformLeadsController.merge',
  'PlatformLeadsController.setSequence',
  'PlatformLeadsController.restore',
  'PlatformLeadsController.remove',
  'PlatformLeadsController.deleteActivity',
  'PlatformLeadsController.createFollowup',
  'PlatformLeadsController.sendEmail',
  'PlatformLeadsController.link',
  'PlatformLeadsController.createTenant',
  'PlatformLeadsController.sendQuote',
  'PlatformAnnouncementsController.testSend',
  'PlatformAnnouncementsController.create',
  'PlatformAnnouncementsController.resume',
  'PlatformAnnouncementsController.update',
  'PlatformAnnouncementsController.remove',
  'PlatformAnnouncementsController.duplicate',
  'PlatformAnnouncementsController.send',
  'PlatformAnnouncementsController.cancel',
  'PlatformAnnouncementsController.unschedule',
  'PlatformAnnouncementsController.resendMissing',
  'PlatformEmailTemplatesController.restore',
  'PlatformEmailTemplatesController.update',
  'PlatformEmailTemplatesController.reset',
  'SalesTeamController.portfolioNote',
  'SalesTeamController.portfolioReassign',
  'SalesTeamController.portfolioProfile',
  'SalesTeamController.portfolioMove',
  'SalesTeamController.portfolioArchive',
  'SalesTeamController.portfolioRecover',
  'SalesTeamController.createAppointment',
  'SalesTeamController.createRep',
  'SalesTeamController.updateRep',
  'SalesTeamController.reassign',
  'SalesTeamController.plan',
  'SalesTeamController.createConcept',
  'SalesTeamController.updateConcept',
  'SalesTeamController.deleteConcept',
  'SalesTeamController.target',
  'SalesTeamController.assign',
  'SalesTeamController.distributeImport',
  'SalesTeamController.distributeLeads',
  'SalesTeamController.approveClaim',
  'SalesTeamController.rejectClaim',
  'SalesTeamController.createItem',
  'SalesTeamController.approveItem',
  'SalesTeamController.rejectItem',
  'SalesTeamController.createSettlement',
  'SalesTeamController.settlementPaid',
  'SalesTeamController.updateSettings',
  'SalesTeamController.createDemo',
  'SalesTeamController.resetDemo',
  'SalesTeamController.openDemo',
  'SalesTeamController.openDemoPortal',
  'SalesTeamController.createMaterial',
  'SalesTeamController.updateMaterial',
  'SalesTeamController.deleteMaterial',
  'SalesTeamController.createTemplate',
  'SalesTeamController.updateTemplate',
  'SalesTeamController.deleteTemplate',
  'SalesTeamController.createCadence',
  'SalesTeamController.updateCadence',
  'SalesTeamController.deleteCadence',
  'SalesController.bulk',
  'SalesController.createProspect',
  'SalesController.importProspects',
  'SalesController.move',
  'SalesController.lose',
  'SalesController.recover',
  'SalesController.updateArchive',
  'SalesController.reopen',
  'SalesController.outcome',
  'SalesController.followup',
  'SalesController.email',
  'SalesController.registrationLink',
  'SalesController.createTenant',
  'SalesController.quote',
  'SalesController.addonOffer',
  'SalesController.extendTrial',
  'SalesController.requestApproval',
  'SalesController.openDemo',
  'SalesController.openDemoPortal',
  'SuperAdminAuthController.changePassword',
  'SuperAdminAuthController.twoFactorVerify',
  'SuperAdminAuthController.twoFactorDisable',
  'SuperAdminAuthController.twoFactorRegenerate',
  'AiAdminController.update',
  'AiAdminController.test',
  'AiAdminController.setLimit',
  'AdminSubscriptionCouponController.assign',
  'AdminSubscriptionCouponController.remove',
  'CatalogPriceChangesController.schedule',
  'CatalogPriceChangesController.cancel',
  'CatalogPriceChangesController.retryStripe',
  'PlatformCouponsController.create',
  'PlatformCouponsController.update',
  'PlatformCouponsController.resyncStripe',
  'PlatformCouponsController.remove',
  'PlatformRedsysController.updateSettings',
  'PlatformRedsysController.test',
  'PlatformRedsysController.updateCardNotices',
  'PlatformRedsysController.resolveCharge',
  'PlatformRedsysController.refund',
  'PlatformSepaRemittanceController.bankResponse',
  'PlatformSepaRemittanceController.create',
  'PlatformSepaRemittanceController.cancel',
  'PlatformSepaRemittanceController.retryPrenotices',
  'PlatformSepaRemittanceController.confirm',
  'PlatformSepaRemittanceItemController.bounce',
  'PlatformSepaRemittanceItemController.remove',
  'PlatformSepaController.updateSettings',
  'PlatformSepaController.requestNewAccount',
  'PlatformSepaController.reinclude',
  'SaasAddonsController.createAddon',
  'SaasAddonsController.updateAddon',
  'SaasAddonsController.assign',
  'SaasAddonsController.remove',
  'SaasAddonsController.startTrial',
  'SaasAddonsController.suspend',
  'SaasAddonsController.setBillingMode',
  'SaasAddonsController.keep',
  'SaasAddonsController.reactivate',
  'SubscriptionPlansController.create',
  'SubscriptionPlansController.update',
  'SubscriptionPlansController.restoreDefaults',
  'SubscriptionPlansController.deactivate',
  'AdminHelpTopicsController.create',
  'AdminHelpTopicsController.update',
  'AdminHelpTopicsController.remove',
  'WhatsappAiAdminController.update',
  'WhatsappAiAdminController.test',
  'WhatsappAiAdminController.updateTenant',
];

/** Vistas previas, simulaciones y comprobaciones: no cambian nada que haya que anotar. */
const PREVIEWS = [
  'AdminBillingOpsHealthController.previewNotice',
  'AdminCommsController.retentionPlaybookPreview',
  'AdminDomainsOpsController.check',
  'AdminOpportunitiesOpsController.bulkPreview',
  'AdminPlanImpactController.impact',
  'AdminQuoteController.quote',
  'AdminSubdomainsController.checkWildcard',
  'AdminTenantToolsController.checkDomain',
  'PlatformLeadsController.duplicates',
  'PlatformAnnouncementsController.preview',
  'PlatformAnnouncementsController.audience',
  'PlatformEmailTemplatesController.preview',
  'PlatformNpsAdminController.preview',
  'TenantLifecycleEmailsController.preview',
  'CatalogPriceChangesController.preview',
  'PlatformDunningController.previewTemplate',
  'PlatformSepaRemittanceController.preview',
  'PlatformSepaRemittanceController.bankResponsePreview',
  'PlatformAdminController.bannerReach',
  'SalesController.simulate',
  'AdminSeoController.previewImport',
  'AdminSeoDiagnosticsController.importPreview',
  'AdminSeoImprovementsController.previewImport',
  'AdminSeoMasterImportController.preview',
  'PlatformBlogAdminController.preview',
  // Vista previa de la importación: lee el fichero, no cambia nada.
  'PlatformBlogAdminController.importPreview',
  'PlatformSuccessStoriesAdminController.preview',
  // Soporte: presencia, borrador de IA y contador de uso no cambian nada del cliente.
  'SupportTicketsAdminController.presence',
  'SupportTicketsAdminController.suggest',
  'SupportAgilityController.used',
  // El resumen de «Hoy» de cada uno: solo le afecta a él.
  'AdminTodayController.saveSummarySettings',
  'AdminTodayController.testSummary',
];

/** Piden permiso para subir un fichero: lo que se guarda después sí se anota. */
const UPLOAD_PERMITS = [
  'PlatformAnnouncementsController.uploadUrl',
  'SupportTicketsAdminController.uploadUrl',
  'PlatformLeadsController.capturePhotoUrl',
  'PlatformLeadsController.attachmentUploadUrl',
  'SalesTeamController.materialUploadUrl',
  'AdminHelpTopicsController.requestImageUpload',
  'PlatformAdminController.requestLogoUpload',
  'PlatformAdminController.requestOgImageUpload',
  'PlatformBlogAdminController.imageUploadUrl',
  'PlatformBlogAdminController.coverUploadUrl',
  'PlatformSuccessStoriesAdminController.imageUploadUrl',
  'AdminProductUpdatesController.imageUpload',
];

/** Preferencias propias de quien usa el panel (vistas, avisos leídos…). */
const OWN_PREFERENCES = [
  'AdminPushController.subscribe',
  'AdminPushController.unsubscribe',
  'AdminTenantToolsController.saveView',
  'AdminTenantToolsController.deleteView',
  'AdminTodayController.visit',
  'PlatformAdminController.markRead',
  'PlatformAdminController.markAllRead',
  'SalesController.markRead',
  'SalesController.markAllRead',
];

interface Route {
  handler: string;
  audited: boolean;
}

/** Las rutas que cambian algo, de todos los controladores con `AdminGuard`. */
function mutatingAdminRoutes(): Route[] {
  const routes: Route[] = [];
  for (const file of FILES) {
    if (!file.text.includes('AdminGuard') || !file.text.includes('@Controller')) continue;
    const sf = ts.createSourceFile(file.path, file.text, ts.ScriptTarget.Latest, true);
    const decorators = (node: ts.HasDecorators) =>
      (ts.getDecorators(node) ?? []).map((d) => d.expression.getText(sf));
    const guarded = (list: string[]) => list.some((d) => /^UseGuards\([^)]*AdminGuard/.test(d));
    sf.forEachChild((node) => {
      if (!ts.isClassDeclaration(node) || !node.name) return;
      const own = decorators(node);
      if (!own.some((d) => d.startsWith('Controller('))) return;
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member)) continue;
        const list = decorators(member);
        if (!guarded(own) && !guarded(list)) continue;
        if (!list.some((d) => /^(Post|Put|Patch|Delete|All)\(/.test(d))) continue;
        routes.push({
          handler: `${node.name.text}.${member.name.getText(sf)}`,
          audited: list.some((d) => d.startsWith('AdminAudit(')),
        });
      }
    });
  }
  return routes;
}

describe('rastro de las acciones del panel admin', () => {
  const routes = mutatingAdminRoutes();
  const listed = [...AUDITED_IN_CODE, ...PREVIEWS, ...UPLOAD_PERMITS, ...OWN_PREFERENCES];

  it('toda ruta que cambia algo deja rastro o está exenta a propósito', () => {
    // Una ruta nueva: ponle `@AdminAudit(...)`, o añádela a una de las listas.
    const silent = routes.filter((r) => !r.audited && !listed.includes(r.handler));
    expect(silent.map((r) => r.handler)).toEqual([]);
  });

  it('las listas no nombran rutas que ya no existen o que ya llevan decorador', () => {
    const plain = new Set(routes.filter((r) => !r.audited).map((r) => r.handler));
    expect(listed.filter((h) => !plain.has(h))).toEqual([]);
  });
});
