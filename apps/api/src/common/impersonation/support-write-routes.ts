/**
 * Qué puede hacer el soporte de TrasterOS con cada ruta del panel de un negocio
 * que cambia algo. Es una lista cerrada: una ruta que no esté aquí se rechaza en
 * cualquier sesión de soporte, y `support-write-routes.spec.ts` falla hasta que
 * se clasifique. Se identifica por controlador y método.
 *
 *   - `allow`: se puede con una sesión «con cambios».
 *   - `noop`: durante una impersonación el controlador no hace nada (o es
 *     salir de la sesión): se admite también en solo lectura.
 *   - `account`: datos de acceso de la persona y accesos que duran más que la
 *     sesión (usuarios, claves de API, webhooks, área de clientes). Nunca.
 *   - `payment`: pagar, contratar, firmar o aceptar condiciones en nombre del
 *     negocio. Nunca. (Los datos fiscales sí se pueden corregir.)
 *   - `cessionCode`: el código de un trastero cedido lo da el propietario en
 *     mano. Nunca.
 *   - `access`: crea un acceso o una clave, abre una puerta o genera un enlace
 *     de firma o de pago. No en cuentas reales; sí en la demostración.
 *   - `deadline`: como `access` salvo que no avise al inquilino.
 *   - `signature`: firma en nombre de las partes. No en cuentas reales.
 *   - `payout`: cambia a dónde va el dinero (cuentas y pasarelas de cobro).
 *     No en cuentas reales.
 *   - `payoutIban`: como `payout` solo si la petición trae un IBAN.
 *   - `tagManager`: no pone un contenedor de Google Tag Manager, que ejecuta
 *     código en la web del negocio también después de la sesión. Quitarlo y el
 *     resto de la pantalla, sí. No en cuentas reales.
 *   - `certificate`: sube, cambia o revoca un certificado de la AEAT. No en
 *     cuentas reales.
 *   - `dataExport`: descarga todos los datos. No en cuentas reales.
 *   - `erase`: borra datos de un inquilino sin vuelta atrás. No en cuentas
 *     reales.
 *
 * Las cinco últimas, como `access`, sí se admiten en la demostración.
 *   - `personal`: lo que es de la persona (su asistente, su opinión). No en
 *     cuentas reales; sí en la demostración.
 */
export type SupportRouteRule =
  | 'allow'
  | 'noop'
  | 'account'
  | 'payment'
  | 'cessionCode'
  | 'access'
  | 'deadline'
  | 'personal'
  | 'signature'
  | 'payout'
  | 'payoutIban'
  | 'tagManager'
  | 'certificate'
  | 'dataExport'
  | 'erase';

export const SUPPORT_WRITE_ROUTES: Record<
  string,
  Partial<Record<SupportRouteRule, readonly string[]>>
> = {
  AccessCredentialsController: {
    allow: ['resume', 'revoke', 'suspend', 'update'],
    access: ['create', 'rotate'],
  },
  GatewayCommissioningController: {
    // Abre una puerta de verdad y da de alta un código de prueba.
    access: ['complete', 'confirmEntry', 'runStep', 'start'],
  },
  AccessDevicesController: {
    allow: ['close', 'ping', 'remove', 'update'],
    access: ['create', 'open', 'regenerateApiKey'],
  },
  AccessDoorController: {
    access: ['visitorPin'],
  },
  AccessRevocationsController: {
    allow: ['retry'],
    // Deja volver a alquilar aunque el acceso pudiera seguir en el terminal.
    access: ['resolve'],
  },
  AccessToolsController: {
    allow: [
      'debtCut',
      'debtCutAll',
      'debtCutSkip',
      'removeUnknownRef',
      'resumeAll',
      'resyncController',
      'retryGateway',
      'setControllerClock',
      'suspendAll',
      'testConnection',
      'useFoundAddress',
    ],
    access: ['createTemporary', 'resend', 'unlockCredential'],
  },
  AdCampaignDraftController: {
    allow: ['suggest'],
  },
  AiController: {
    allow: [
      'confirmAction',
      'createScheduled',
      'discardAction',
      'remove',
      'removeScheduled',
      'sendScheduled',
      'suggestReply',
      'testSettings',
      'updateScheduled',
      'updateSettings',
    ],
    personal: ['chat', 'chatStream'],
  },
  AnalyticsController: {
    allow: ['applyPricing', 'applyUnitPricing', 'applyUnitPricingMany', 'updatePricingStrategy'],
  },
  AnniversaryUpdatesController: {
    allow: ['apply', 'updateSettings'],
  },
  AppLockController: {
    account: [
      'arm',
      'register',
      'registrationOptions',
      'removePasskey',
      'removePin',
      'setPin',
      'unlockOptions',
      'unlockWithPasskey',
      'unlockWithPin',
    ],
  },
  AreaPagesController: {
    allow: ['create', 'draft', 'remove', 'update'],
  },
  AuthController: {
    allow: ['logout'],
    account: ['logoutAll'],
  },
  AutomationsController: {
    allow: ['create', 'remove', 'update'],
  },
  BankReconciliationController: {
    allow: [
      'classifyExpense',
      'createRule',
      'deleteRule',
      'ignore',
      'import',
      'importCsv',
      'markReturn',
      'match',
      'matchRemittance',
      'remove',
      'undo',
      'updateSettings',
    ],
  },
  BillingSaasController: {
    allow: ['updateBillingDetails'],
    payment: [
      'addonRedsysRedirect',
      'applyCoupon',
      'cancelAddon',
      'cancelScheduledPlanChange',
      'cancelSepaMandate',
      'changePlan',
      'checkout',
      'contractAddon',
      'createSepaMandate',
      'keepAddon',
      'portal',
      'redsysDisableAutoCharge',
      'redsysRedirect',
      'requestCancel',
      'startAddonTrial',
      'withdrawCancel',
    ],
  },
  BlogController: {
    allow: [
      'confirmImage',
      'create',
      'draft',
      'remove',
      'requestCoverUploadUrl',
      'requestImageUploadUrl',
      'setCover',
      'update',
      'updateSettings',
    ],
  },
  BusinessRemindersController: {
    allow: [
      'addAttachment',
      'applyTemplate',
      'attachmentUploadUrl',
      'complete',
      'create',
      'receiptUploadUrl',
      'remove',
      'removeAttachment',
      'revokeCalendar',
      'snooze',
      'undo',
      'update',
      'updateSettings',
    ],
    access: ['regenerateCalendar'],
  },
  CamerasController: {
    allow: [
      'arm',
      'createIncident',
      'disarm',
      'linkIncident',
      'removeDevice',
      'snapshot',
      'unlinkIncident',
      'updateDevice',
    ],
    access: ['createDevice', 'regenerateToken'],
  },
  CampaignsController: {
    allow: [
      'cancelCampaign',
      'create',
      'createTemplate',
      'duplicate',
      'preview',
      'previewEmail',
      'remove',
      'removeSegment',
      'removeTemplate',
      'runWinback',
      'saveSegment',
      'sendCampaign',
      'testSend',
      'update',
      'updateAutomation',
      'updateTemplate',
      'updateWinback',
    ],
  },
  CashController: {
    allow: ['addMovement', 'close', 'deleteMovement', 'reopen'],
  },
  CollectionsController: {
    allow: [
      'cancel',
      'charge',
      'completeDisposal',
      'custodyActPdf',
      'disposal',
      'dossierPdf',
      'monitorioPdf',
      'moveGoods',
      'note',
      'notice',
      'noticeReceived',
      'open',
      'overlock',
      'pickupDone',
      'registerFile',
      'rejectPickup',
      'removeOverlock',
      'requirementPdfGen',
      'resolutionPending',
      'resolveContract',
      'surplusReturned',
      'updateSettings',
      'uploadUrl',
    ],
    access: ['approvePickup'],
  },
  CollectionsOpsController: {
    allow: ['cancelPlan', 'createPlan', 'debtorPayment'],
  },
  CommunicationsController: {
    allow: ['cancel', 'retry', 'send'],
  },
  CompetitorsController: {
    allow: [
      'aiParse',
      'bulkUnits',
      'createFacility',
      'createUnit',
      'removeFacility',
      'removeUnit',
      'review',
      'updateFacility',
      'updateUnit',
    ],
  },
  ContractAnnexesController: {
    allow: ['cancel'],
    access: ['create', 'resend'],
  },
  ContractPdfController: {
    allow: ['generate'],
  },
  ContractSignaturesController: {
    access: ['bulkRequestSignature', 'requestSignature'],
    deadline: ['extendPaymentDeadline'],
  },
  ContractsController: {
    allow: [
      'activateImported',
      'addNote',
      'cancel',
      'cancelScheduledMove',
      'cancelScheduledPrice',
      'changePrice',
      'changeUnit',
      'collectDeposit',
      'create',
      'end',
      'renew',
      'requestEnd',
      'setDepositPaymentMethod',
      'setInsurance',
      'setIrpfRetention',
      'settleDeposit',
      'update',
    ],
    signature: ['sign'],
  },
  CouponsController: {
    allow: ['create', 'createPersonal', 'remove', 'update', 'updateSettings', 'validate'],
  },
  CustomerAuthorizedPersonsController: {
    allow: ['create', 'remove', 'update'],
  },
  CustomerDocumentsController: {
    allow: ['delete', 'register', 'requestUploadUrl'],
  },
  CustomerEmailsController: {
    allow: ['sendTest', 'update'],
  },
  CustomerFeaturesController: {
    allow: [
      'addContact',
      'bulkMessage',
      'bulkTags',
      'cancelRequest',
      'deleteView',
      'message',
      'messageFacility',
      'removeContact',
      'requestDocument',
      'restore',
      'saveView',
      'updateContact',
    ],
    erase: ['doMerge'],
  },
  CustomerInteractionsController: {
    allow: ['create', 'remove'],
  },
  CustomerMessagesController: {
    allow: ['send', 'update', 'uploadUrl'],
  },
  CustomerMessagesSummaryController: {
    allow: ['broadcast', 'createCanned', 'deleteCanned', 'updateCanned', 'updateSettings'],
  },
  CustomersController: {
    allow: ['clearEmailBlock', 'create', 'delete', 'setBillTo', 'setKyc', 'setMarketing', 'update'],
  },
  DailyOpsController: {
    allow: ['incidentExpense', 'incidentTask', 'reminderTask', 'reply', 'taskExpense'],
  },
  DashboardController: {
    allow: [
      'dismissOnboardingStep',
      'removeTestRun',
      'sendDailySummaryTest',
      'setDailySummaryPrefs',
      'setDashboardLayout',
      'skipOnboardingStep',
      'snooze',
      'unsnooze',
      'updateOnboardingState',
    ],
    access: ['startTestRun'],
  },
  DepositRegistryController: {
    allow: ['update', 'uploadUrl'],
  },
  DunningController: {
    allow: ['updateSettings'],
  },
  EmailDomainsController: {
    allow: ['remove', 'upsert', 'verify'],
  },
  EmailReplyToController: {
    allow: ['update'],
  },
  ExpenseCategoriesController: {
    allow: ['create', 'remove', 'rename'],
  },
  ExpenseSuppliersController: {
    allow: ['create', 'remove', 'update'],
  },
  ExpensesController: {
    allow: [
      'bulk',
      'catchUp',
      'create',
      'createRecurring',
      'markPaid',
      'markPending',
      'readReceipt',
      'receiptUploadUrl',
      'remove',
      'removeRecurring',
      'runRecurring',
      'setBudgets',
      'update',
      'updateRecurring',
    ],
  },
  FacilitiesController: {
    allow: [
      'addDocument',
      'applyOwnerToContracts',
      'create',
      'delete',
      'documentUploadUrl',
      'duplicate',
      'removeDocument',
      'requestImageUploadUrl',
      'restore',
      'setImages',
      'update',
      'updateDocument',
    ],
  },
  FacilityFloorsController: {
    allow: [
      'create',
      'delete',
      'removePlan',
      'requestPlanUploadUrl',
      'setPlan',
      'update',
      'updateLayout',
    ],
  },
  FaqController: {
    allow: ['create', 'remove', 'update'],
  },
  FeatureInterestController: {
    noop: ['record'],
  },
  FiscalController: {
    allow: ['close', 'reopen', 'sendToAccountant', 'updateAccountantSettings'],
  },
  FollowupsController: {
    allow: ['create', 'remove', 'setStatus'],
  },
  Ga4Controller: {
    allow: ['connect', 'disconnect', 'sync'],
  },
  GoCardlessController: {
    allow: ['test'],
    access: ['completeMandate', 'startMandate'],
    payout: ['update'],
  },
  GoogleAdsController: {
    allow: ['remove', 'test', 'update'],
  },
  HelpTopicsController: {
    allow: ['reportMiss'],
  },
  HoldedController: {
    allow: [
      'backfill',
      'resolveInvoiceReview',
      'resolvePaymentReview',
      'syncInvoice',
      'test',
      'update',
    ],
  },
  ImpersonationExitController: {
    noop: ['end'],
  },
  ImportsController: {
    allow: [
      'commitBlogPosts',
      'commitContracts',
      'commitCustomers',
      'commitExpenses',
      'commitLeads',
      'commitLegacyBalances',
      'commitSepaMandates',
      'commitUnits',
      'previewBlogPosts',
      'previewContracts',
      'previewCustomers',
      'previewExpenses',
      'previewLeads',
      'previewLegacyBalances',
      'previewSepaMandates',
      'previewUnits',
      'removeColumnMapping',
      'setLegacyBalanceReminders',
      'undoBatch',
      'undoLegacyBalances',
    ],
  },
  IncidentsController: {
    allow: [
      'addComment',
      'addPhoto',
      'create',
      'delete',
      'photoUploadUrl',
      'removePhoto',
      'transition',
      'update',
      'updateSettings',
    ],
  },
  InspectionPhotosController: {
    allow: ['register', 'remove', 'uploadUrl'],
  },
  InsuranceController: {
    allow: ['create', 'remove', 'update'],
  },
  IntegrationsController: {
    allow: ['retryFailedWebhookDeliveries', 'retryWebhookDelivery', 'testWebhook'],
    account: [
      'createApiKey',
      'createWebhook',
      'revokeApiKey',
      'revokeWebhook',
      'rotateApiKey',
      'rotateWebhookSecret',
      'updateWebhook',
    ],
  },
  InventoryController: {
    allow: ['fix'],
  },
  InvitationsController: {
    account: ['create', 'resend', 'revoke'],
  },
  InvoiceSeriesController: {
    allow: ['create', 'update'],
  },
  InvoiceToolsController: {
    allow: [
      'correctPayment',
      'deleteView',
      'duplicate',
      'generateMonth',
      'saveView',
      'send',
      'undoPayment',
    ],
  },
  InvoicesController: {
    allow: [
      'bulkIssue',
      'bulkRemind',
      'cancel',
      'create',
      'generatePdf',
      'issue',
      'lateFee',
      'linkHolded',
      'markPaid',
      'markPaymentReturned',
      'rectify',
      'refund',
      'remindCustomers',
      'returnFee',
      'runRecurring',
      'setReminders',
      'update',
      'void',
    ],
  },
  InvoicingModeController: {
    allow: ['set'],
  },
  LeadCrmController: {
    allow: [
      'createActivity',
      'createFollowup',
      'linkCustomer',
      'merge',
      'removeActivity',
      'removeFollowup',
      'setFollowupStatus',
      'updateSettings',
    ],
  },
  LeadToolsController: {
    allow: ['createVisit', 'removeVisit', 'updateVisit'],
  },
  LeadsController: {
    allow: [
      'convert',
      'create',
      'quotePreview',
      'quoteSend',
      'remove',
      'reply',
      'setMarketing',
      'transition',
      'update',
    ],
  },
  LegacyInvoicesController: {
    allow: ['createBalances', 'undo'],
  },
  LegacyInvoicesImportController: {
    allow: ['commit', 'preview'],
  },
  MaintenanceController: {
    allow: ['copy', 'create', 'remove', 'run', 'update'],
  },
  MarketingController: {
    allow: ['create', 'remove', 'syncAdSpend', 'update'],
  },
  MarketingSummaryController: {
    allow: ['send', 'setReport'],
  },
  MessageTemplatesController: {
    allow: ['create', 'preview', 'remove', 'update'],
  },
  MetaAdsController: {
    allow: ['remove', 'test', 'update'],
  },
  MyEmailNoticesController: {
    account: ['setPlatformNews', 'update'],
  },
  NoticePrefsController: {
    account: ['update'],
  },
  NotificationsController: {
    noop: ['markAllRead', 'markRead'],
  },
  OpportunitiesController: {
    allow: ['dismiss', 'propose', 'proposeBulk', 'undismiss'],
  },
  OwnerAeatCredentialController: {
    certificate: ['revoke', 'upload'],
  },
  OwnerStatementsController: {
    allow: ['feeInvoice', 'save'],
  },
  OwnersController: {
    payoutIban: ['create', 'update'],
  },
  PaymentMethodsController: {
    allow: ['register', 'remove', 'setupIntent'],
  },
  PaymentsController: {
    allow: ['bulkCharge', 'charge'],
  },
  PlatformBannerPublicController: {
    noop: ['click', 'dismiss', 'seen'],
  },
  PlatformLegalPendingController: {
    payment: ['accept'],
  },
  PlatformMessagesTenantController: {
    noop: ['read'],
  },
  PortalBulkController: {
    account: ['sendAccess'],
  },
  PortalLinkController: {
    account: ['create', 'disablePassword', 'passwordResetLink', 'revokeSessions', 'sendEmail'],
  },
  PortfolioController: {
    allow: ['setAnniversaryPct', 'setExemption'],
    access: ['renewalOffer'],
  },
  PreOpeningController: {
    allow: ['cancel', 'updateOpening'],
  },
  ProductSalesController: {
    allow: ['cancel', 'create'],
  },
  ProductStockController: {
    allow: ['adjust', 'set'],
  },
  ProductUpdatesController: {
    noop: ['event', 'highlightSeen', 'seen'],
    personal: ['setReaction'],
  },
  ProductsController: {
    allow: ['create', 'remove', 'update'],
  },
  PromoLandingsController: {
    allow: [
      'create',
      'draft',
      'duplicate',
      'preview',
      'remove',
      'requestImageUploadUrl',
      'setImage',
      'update',
    ],
  },
  PromotionsController: {
    allow: ['cancelUnitOffer', 'create', 'createUnitOffer', 'remove', 'update', 'validate'],
  },
  PushStaffController: {
    account: ['removeDevice', 'subscribe', 'test', 'unsubscribe'],
  },
  RedsysController: {
    allow: ['test'],
    access: ['redirect'],
    payout: ['update'],
  },
  RentIncreasesController: {
    allow: [
      'apply',
      'cancel',
      'create',
      'preview',
      'previewNotice',
      'removeItem',
      'resendNotice',
      'updateNoticeTemplate',
      'updatePolicy',
    ],
  },
  ReportsController: {
    allow: [
      'createSchedule',
      'preview',
      'remove',
      'removeSchedule',
      'run',
      'sendSchedule',
      'updateSchedule',
    ],
  },
  ReservationsController: {
    allow: ['cancel', 'confirm', 'convert', 'create', 'depositInvoice', 'update', 'updateSettings'],
  },
  RetentionController: {
    allow: ['create'],
  },
  ReviewsController: {
    allow: ['publish', 'request', 'requestGoogle', 'resend'],
  },
  RgpdController: {
    allow: ['create', 'update'],
    erase: ['anonymize'],
  },
  SearchConsoleController: {
    allow: [
      'addKeyword',
      'connect',
      'disconnect',
      'removeKeyword',
      'sendReport',
      'sync',
      'toggleReport',
      'updateSettings',
    ],
  },
  SeoAdvancedAiVisibilityController: {
    allow: ['tracked'],
  },
  SeoAdvancedAssistantController: {
    allow: ['confirm', 'discard', 'remove'],
    personal: ['chat', 'chatStream'],
  },
  SeoAdvancedBriefsController: {
    allow: ['create', 'remove', 'toDraft', 'update'],
  },
  SeoAdvancedController: {
    allow: [
      'addDomain',
      'cancel',
      'check',
      'create',
      'createImport',
      'previewImport',
      'removeDomain',
      'removeImport',
      'sync',
      'update',
      'updateDomain',
    ],
  },
  SeoAdvancedCrawlController: {
    allow: ['cancel', 'deployCheckNow', 'settings', 'start', 'updateIssue'],
  },
  SeoAdvancedDiagnosticsController: {
    allow: [
      'importCommit',
      'importPreview',
      'recalculate',
      'updateCannibalization',
      'updateIndex',
      'updateSettings',
    ],
  },
  SeoAdvancedGa4Controller: {
    allow: ['connect', 'disconnect', 'sync'],
  },
  SeoAdvancedImprovementsController: {
    allow: [
      'acceptUrls',
      'batchUpdate',
      'confirm',
      'confirmMany',
      'createImport',
      'dismiss',
      'previewImport',
      'removeImport',
      'renameGroup',
      'setAreas',
    ],
  },
  SeoAdvancedMasterImportController: {
    allow: ['create', 'preview', 'remove'],
  },
  SeoAdvancedOpportunitiesController: {
    allow: ['recalculate', 'update', 'updateSettings'],
  },
  SeoAdvancedPlanController: {
    allow: [
      'createChange',
      'createTask',
      'moveTask',
      'removeChange',
      'removeTask',
      'updateChange',
      'updateTask',
    ],
  },
  SeoAdvancedReportsController: {
    allow: [
      'alertSettings',
      'checkAlerts',
      'recalc',
      'reportSettings',
      'resolve',
      'send',
      'silence',
      'unsilence',
    ],
  },
  SeoAdvancedSistrixController: {
    allow: [
      'addCompetitor',
      'addKeywords',
      'cancel',
      'removeCompetitor',
      'removeKeyword',
      'settings',
      'syncNow',
      'testApi',
      'updateApi',
      'updateCompetitor',
      'updateKeyword',
    ],
  },
  SeoAdvancedTechnicalController: {
    allow: ['batch', 'inspect', 'pagespeedRun', 'settings'],
  },
  SepaController: {
    allow: [
      'applyItem',
      'resolveItem',
      'bankResponse',
      'cancel',
      'cancelMandate',
      'confirm',
      'createRemittance',
      'markItemReturned',
      'preview',
      'resendPrenotices',
    ],
    access: ['createMandate', 'resendSigningLink'],
    payout: ['updateSettings'],
  },
  SocialController: {
    allow: ['connect', 'disconnect', 'sync'],
  },
  StaffEmailsController: {
    allow: ['update'],
  },
  StripeConnectController: {
    allow: ['refresh'],
    payment: ['dashboard', 'onboarding'],
    payout: ['disconnect', 'setCardProvider'],
  },
  SupportTicketsTenantController: {
    allow: ['addMessage', 'close', 'create', 'reopen', 'setWatchers', 'update', 'uploadUrl'],
    personal: ['rate'],
  },
  TaskRulesController: {
    allow: ['update'],
  },
  TasksController: {
    allow: [
      'addComment',
      'addPhoto',
      'bulkAssign',
      'create',
      'photoUploadUrl',
      'remove',
      'removePhoto',
      'transition',
      'update',
      'updateChecklistItem',
    ],
  },
  TelegramMeController: {
    account: ['link', 'test', 'unlink'],
  },
  TelegramSettingsController: {
    account: ['groupLink', 'groupPrefs', 'unlinkGroup', 'update'],
  },
  TenantAeatCredentialsController: {
    certificate: ['revoke', 'setRepresentative', 'upload'],
  },
  TenantDataExportController: {
    dataExport: ['export'],
  },
  TenantDigestController: {
    allow: ['run', 'update'],
  },
  TenantQuoteOffersController: {
    payment: ['accept'],
  },
  TenantRolesController: {
    allow: ['assign', 'create', 'remove', 'setFacilities', 'update'],
  },
  TenantSettingsController: {
    allow: [
      'checkDomain',
      'requestFaviconUpload',
      'requestLogoUpload',
      'requestOgImageUpload',
      'requestWebHeroUpload',
      'setFavicon',
      'setLogo',
      'setOgImage',
      'setWebHeroImage',
      'updateAccess',
      'updateBranding',
      'updateContractTemplate',
      'updateProfile',
      'updateReferrals',
      'updateReviews',
      'updateSecurity',
      'updateWeb',
    ],
    payoutIban: ['updateBilling'],
    tagManager: ['updateWebAnalytics'],
  },
  TwoFactorController: {
    account: ['disable', 'regenerate', 'setup', 'verify'],
  },
  UnitCessionsController: {
    allow: [
      'end',
      'removeCode',
      'resume',
      'resumeCode',
      'snooze',
      'suspend',
      'suspendCode',
      'toContract',
      'update',
      'updateCode',
      'updateDeposit',
      'updatePrimary',
    ],
    cessionCode: ['createAccess', 'createCode', 'rotate', 'rotateCode'],
    access: ['create'],
  },
  UnitChangesController: {
    allow: ['move', 'propose', 'resolve'],
  },
  UnitInboxController: {
    allow: ['assign'],
  },
  UnitRequestsController: {
    allow: ['resolve', 'toWaitlist'],
  },
  UnitTypesController: {
    allow: ['create', 'delete', 'update'],
  },
  UnitsController: {
    allow: [
      'bulk',
      'bulkCreate',
      'changeStatus',
      'create',
      'delete',
      'deleteView',
      'imageUploadUrl',
      'saveView',
      'setImages',
      'stackWith',
      'unstack',
      'update',
    ],
  },
  UsersController: {
    allow: ['deactivate', 'update'],
    account: [
      'cancelEmailChange',
      'changePassword',
      'requestEmailChange',
      'resetTwoFactor',
      'revokeOtherSessions',
      'revokeSession',
      'transferOwnership',
      'updateProfile',
    ],
  },
  VerifactuAeatController: {
    allow: ['refreshAeatStatus', 'resendAeat'],
  },
  VerifactuSettingsController: {
    allow: ['set'],
  },
  WaitlistController: {
    allow: ['create', 'notify', 'preassign', 'requeue', 'skip', 'update'],
  },
  WebAnalyticsController: {
    allow: ['addAnnotation', 'removeAnnotation'],
  },
  WebChatController: {
    allow: ['remove', 'reply', 'setMode', 'suggest', 'tryAssistant', 'update'],
    noop: ['read'],
  },
  WebLegalController: {
    allow: ['update'],
  },
  WhatsappConversationsController: {
    allow: ['mediaUploadUrl', 'send', 'sendMedia', 'sendTemplate', 'suggest', 'update'],
  },
  WhatsappSettingsController: {
    allow: ['disconnect', 'test', 'testAssistant', 'update', 'updateAssistant'],
  },
  WithdrawalController: {
    allow: ['withdraw'],
  },
};

const RULES = new Map<string, SupportRouteRule>(
  Object.entries(SUPPORT_WRITE_ROUTES).flatMap(([controller, rules]) =>
    Object.entries(rules).flatMap(([rule, handlers]) =>
      handlers.map((h) => [`${controller}.${h}`, rule as SupportRouteRule] as const),
    ),
  ),
);

/**
 * Lecturas que una sesión de soporte no hace en una cuenta real, tampoco en
 * solo lectura.
 */
export const SUPPORT_DATA_EXPORT_READS: readonly string[] = ['RgpdController.exportCustomer'];

/**
 * Ficheros que identifican a un inquilino (lo que ha subido y los PDF que llevan
 * su documento). No los descarga quien entra con el rol soporte.
 */
export const SUPPORT_IDENTITY_FILE_READS: readonly string[] = [
  'CustomerDocumentsController.download',
  'ContractsController.signedPdf',
  'ContractAnnexesController.pdf',
  'InvoicesController.signedPdf',
  'SepaController.mandateDocument',
  'DepositRegistryController.receipt',
];

export function supportRuleFor(controller: string, handler: string): SupportRouteRule | undefined {
  return RULES.get(`${controller}.${handler}`);
}
