/**
 * Nombre y descripción en español de cada tarea programada («Sistema y colas»).
 * Una tarea nueva (`@Cron`) tiene que estar aquí: una prueba del API lo exige.
 */

export type AdminCronArea =
  | 'billing'
  | 'platform'
  | 'rentals'
  | 'access'
  | 'messages'
  | 'marketing'
  | 'seo'
  | 'sales'
  | 'system';

export const ADMIN_CRON_AREA_LABELS: Record<AdminCronArea, string> = {
  billing: 'Facturas y cobros de los negocios',
  platform: 'Suscripciones y tenants',
  rentals: 'Contratos y reservas',
  access: 'Accesos e inventario',
  messages: 'Avisos y mensajes',
  marketing: 'Web y marketing',
  seo: 'SEO',
  sales: 'Leads y equipo comercial',
  system: 'Sistema y limpieza',
};

export interface AdminCronInfo {
  label: string;
  description: string;
  area: AdminCronArea;
}

const cron = (area: AdminCronArea, label: string, description: string): AdminCronInfo => ({
  area,
  label,
  description,
});

export const ADMIN_CRON_INFO: Record<string, AdminCronInfo> = {
  // Facturas y cobros de los negocios
  'billing.generate-recurring.daily': cron(
    'billing',
    'Facturación recurrente',
    'Crea las facturas del periodo de los contratos activos de cada negocio.',
  ),
  'dunning.daily': cron(
    'billing',
    'Impagos de inquilinos',
    'Marca las facturas vencidas y programa recordatorios, recargos y cortes de acceso.',
  ),
  'payments.auto-retry': cron(
    'billing',
    'Reintento de cobros rechazados',
    'Vuelve a cobrar las facturas vencidas a quien tiene tarjeta o domiciliación guardada.',
  ),
  'cron-runs.resume': cron(
    'platform',
    'Retomar tareas cortadas',
    'Repite las tareas diarias que se quedaron a medias porque el proceso se cayó.',
  ),
  'payments.stale-charges': cron(
    'billing',
    'Cobros sin respuesta',
    'Cierra los cobros que se quedaron en curso porque la pasarela no contestó.',
  ),
  'payments.review-in-progress': cron(
    'billing',
    'Cobros en curso desde hace días',
    'Pregunta a la pasarela por los cobros que llevan días sin confirmarse y avisa de los atascados.',
  ),
  'payment-plans.daily': cron(
    'billing',
    'Planes de pago',
    'Da por cumplidos o rotos los planes de pago de los inquilinos.',
  ),
  'sepa.automation': cron(
    'billing',
    'Remesas SEPA de los negocios',
    'Prepara la remesa del mes y avisa de las que siguen sin confirmar o se registraron a medias y de los mandatos por caducar.',
  ),
  'sepa.mandate-expiry': cron(
    'billing',
    'Caducidad de mandatos SEPA',
    'Caduca los mandatos que llevan 36 meses sin ningún cobro.',
  ),
  'verifactu-status.requeue': cron(
    'billing',
    'Envíos a Hacienda parados',
    'Vuelve a programar los registros de Veri*Factu que se quedaron sin enviar.',
  ),
  'verifactu-status.poll-orphans': cron(
    'billing',
    'Respuestas pendientes de Hacienda',
    'Consulta a la AEAT los registros enviados que no tienen respuesta.',
  ),
  'verifactu.renuncia': cron(
    'billing',
    'Baja de Veri*Factu',
    'Deja de enviar en los negocios cuya renuncia ya surte efecto.',
  ),
  'payments.coherence': cron(
    'billing',
    'Cobros que no cuadran',
    'Avisa de las facturas cuyo pagado no coincide con la suma de sus cobros.',
  ),
  'aeat-cert-expiry.daily': cron(
    'billing',
    'Certificados de la AEAT por caducar',
    'Avisa a cada negocio de que su certificado va a caducar.',
  ),
  'fiscal.accountant-report': cron(
    'billing',
    'Envío a la asesoría',
    'Manda a la asesoría de cada negocio su informe mensual o trimestral.',
  ),
  'expenses-recurring.daily': cron(
    'billing',
    'Gastos recurrentes',
    'Apunta los gastos que se repiten cuando les toca.',
  ),
  'collections.alerts': cron(
    'billing',
    'Expedientes de impago',
    'Avisa al equipo de lo que piden hoy los expedientes abiertos.',
  ),

  // Suscripciones y tenants
  'platform-redsys.auto-charge': cron(
    'platform',
    'Cobro de cuotas con tarjeta',
    'Cobra las suscripciones con tarjeta guardada en el TPV de la plataforma.',
  ),
  'platform-redsys.card-expiry': cron(
    'platform',
    'Tarjetas de los tenants por caducar',
    'Avisa a los tenants cuya tarjeta guardada caduca en 30 días.',
  ),
  'platform-redsys.watch': cron(
    'platform',
    'Cobros de cuotas sin respuesta',
    'Avisa de los cobros sin respuesta del banco y registra los que quedaron a medias.',
  ),
  'platform-sepa.auto-prepare': cron(
    'platform',
    'Remesa SEPA de las cuotas',
    'Caduca mandatos, prepara la remesa si está activado y recuerda subirla al banco.',
  ),
  'platform-sepa.evidence-purge': cron(
    'platform',
    'Borrado de pruebas SEPA antiguas',
    'Borra la prueba de mandatos anonimizados y los ficheros de remesas de hace más de 14 meses.',
  ),
  'platform-dunning.daily': cron(
    'platform',
    'Impagos de suscripciones',
    'Manda los recordatorios a los tenants que deben cuotas y suspende según los plazos.',
  ),
  'platform-invoices.repair': cron(
    'platform',
    'Facturas de suscripción pendientes',
    'Vuelve a intentar las facturas de suscripción que no se pudieron emitir y termina las correcciones que quedaron a medias.',
  ),
  'platform-renewal-notices.daily': cron(
    'platform',
    'Aviso de renovación',
    'Avisa de la renovación a los tenants que pagan a mano.',
  ),
  'saas-cancel-request.daily': cron(
    'platform',
    'Bajas pedidas por los tenants',
    'Aplica las bajas pedidas cuyo periodo pagado ya ha terminado.',
  ),
  'admin-tenants.scheduled': cron(
    'platform',
    'Bajas y anonimizados programados',
    'Aplica las bajas y anonimizaciones que se programaron desde el panel.',
  ),
  'catalog-price-changes.daily': cron(
    'platform',
    'Cambios de precio programados',
    'Aplica los cambios de precio y de plan cuya fecha ha llegado.',
  ),
  'extra-units.daily': cron(
    'platform',
    'Trasteros de más y tramos SEPA',
    'Pone al día lo que se cobra por trasteros de más y por domiciliaciones.',
  ),
  'feature-overrides.expiry': cron(
    'platform',
    'Cortesías y pruebas que caducan',
    'Retira las funciones regaladas o de prueba que han vencido.',
  ),
  'quote-offers.watch': cron(
    'platform',
    'Propuestas por caducar',
    'Marca las propuestas que dejan de valer y recuerda las que van a caducar.',
  ),
  'tenant-lifecycle.daily': cron(
    'platform',
    'Correos automáticos a los tenants',
    'Bienvenida, fin de la prueba, suspensión y demás correos del ciclo de vida.',
  ),
  'tenant-lifecycle.unverified': cron(
    'platform',
    'Cuentas sin activar',
    'Recuerda activar la cuenta y borra las que nunca se activaron.',
  ),
  'tenant-monthly-digest.monthly': cron(
    'platform',
    'Informe mensual del negocio',
    'Entre el 1 y el 5, una vez, envía a cada operador el resumen de su mes.',
  ),
  'suspension-holds.release': cron(
    'platform',
    'Lo retenido por una suspensión',
    'Suelta los cobros y correos de los tenants que han vuelto a pagar.',
  ),
  'tenant-health.daily-snapshot': cron(
    'platform',
    'Foto de salud de los tenants',
    'Guarda la salud de cada tenant para ver la tendencia.',
  ),
  'mrr.daily-snapshot': cron(
    'platform',
    'Foto de ingresos recurrentes',
    'Guarda el MRR del mes en curso.',
  ),
  'storage-usage.daily': cron(
    'platform',
    'Espacio que usa cada tenant',
    'Mide los ficheros guardados por cada negocio.',
  ),
  'platform-nps.daily': cron(
    'platform',
    'Encuestas NPS',
    'Recuerda las encuestas sin contestar y lanza las continuas.',
  ),
  'support.admin-messages-autoclose': cron(
    'platform',
    'Cierre de mensajes sin respuesta',
    'Cierra los mensajes a tenants que llevan 14 días sin contestar.',
  ),
  'weekly-digest.weekly': cron(
    'platform',
    'Resumen semanal para el panel',
    'Los lunes envía las cifras de la semana.',
  ),

  // Contratos y reservas
  'contracts.auto-end': cron(
    'rentals',
    'Fin y prórroga de contratos',
    'Prorroga o finaliza los contratos que llegan a su fecha de fin.',
  ),
  'contracts.ending-soon': cron(
    'rentals',
    'Contratos por vencer',
    'Avisa de los contratos que vencen en 30 días.',
  ),
  'contracts.pre-opening': cron(
    'rentals',
    'Apertura de locales',
    'Pone en marcha las reservas de los locales que abren hoy.',
  ),
  'contracts.scheduled-changes': cron(
    'rentals',
    'Cuotas y traslados programados',
    'Aplica los cambios de cuota y de trastero antes de facturar.',
  ),
  'rent-increases.apply': cron(
    'rentals',
    'Subidas de precio',
    'Aplica las subidas de precio cuya fecha ha llegado.',
  ),
  'retention.discount-expiry': cron(
    'rentals',
    'Fin de descuentos',
    'Devuelve la cuota normal cuando termina un descuento.',
  ),
  'reservations.expiry': cron(
    'rentals',
    'Reservas caducadas',
    'Caduca las reservas vencidas y libera sus trasteros.',
  ),
  'move-in.booking-expiry': cron(
    'rentals',
    'Reservas online sin pagar',
    'Cancela las reservas online cuyo primer pago no llegó a tiempo.',
  ),
  'move-in.booking-recovery': cron(
    'rentals',
    'Reservas sin terminar',
    'Recuerda terminar la reserva a quien la dejó a medias.',
  ),
  'waitlist.notice-expiry': cron(
    'rentals',
    'Lista de espera',
    'Caduca los avisos sin respuesta y avisa a la siguiente persona.',
  ),
  'unit-cessions.notices': cron(
    'rentals',
    'Trasteros cedidos',
    'Avisa de las cesiones que vencen.',
  ),

  // Accesos e inventario
  'access.sweep': cron(
    'access',
    'Repaso de accesos',
    'Retira de las puertas los códigos caducados o de quien ya no tiene contrato.',
  ),
  'access.device-health': cron(
    'access',
    'Conexión de las puertas',
    'Comprueba qué dispositivos de acceso han dejado de responder.',
  ),
  'access.gateway-health': cron(
    'access',
    'Conexión de los gateways',
    'Avisa al negocio y al super admin cuando un gateway deja de hablar con TrasterOS.',
  ),
  'access.gateway-maintenance': cron(
    'access',
    'Mantenimiento de los gateways',
    'Cierra los mantenimientos vencidos y avisa de los que no levantan el túnel.',
  ),
  'inventory.reconciliation': cron(
    'access',
    'Descuadres de trasteros',
    'Avisa de los trasteros cuyo estado no cuadra con sus contratos.',
  ),
  'maintenance.generate': cron(
    'access',
    'Tareas de mantenimiento',
    'Crea las tareas de los planes de mantenimiento que tocan.',
  ),
  'facility-documents.expiry': cron(
    'access',
    'Documentos de los locales',
    'Avisa de los documentos que caducan.',
  ),

  // Avisos y mensajes
  'system-watch.check': cron(
    'messages',
    'Vigilancia del sistema',
    'Revisa el worker, las colas, Redis, los ficheros y las tareas, y avisa si algo falla.',
  ),
  'today-watch.check': cron(
    'messages',
    'Avisos urgentes de «Hoy»',
    'Avisa al momento de tickets urgentes, impagos nuevos y puertas caídas.',
  ),
  'today-tools.hourly': cron(
    'messages',
    'Resumen y tendencia de «Hoy»',
    'Anota la tendencia del día y envía los resúmenes personales a su hora.',
  ),
  'platform-alerts.daily': cron(
    'messages',
    'Aviso diario del panel',
    'Envía cada mañana lo que hay pendiente, a la hora elegida.',
  ),
  'chat-alerts.daily': cron(
    'messages',
    'Aviso diario por chat',
    'Manda por Telegram o Slack lo urgente de la mañana.',
  ),
  'chat-alerts.commercial': cron(
    'messages',
    'Novedades comerciales por chat',
    'Cuenta por chat las altas y cambios de los tenants.',
  ),
  'chat-alerts.retry': cron(
    'messages',
    'Reintento de avisos por chat',
    'Vuelve a mandar los avisos de chat que no salieron.',
  ),
  'alerts.held-release': cron(
    'messages',
    'Avisos retenidos',
    'Envía los avisos guardados durante las horas de silencio.',
  ),
  'ai-down.check': cron(
    'messages',
    'Vigilancia de la IA',
    'Avisa si la IA de la plataforma deja de responder.',
  ),
  'ai-spend-watch.check': cron(
    'messages',
    'Gasto de la IA',
    'Avisa si el gasto de IA del mes supera su límite.',
  ),
  'business-instant.check': cron(
    'messages',
    'Avisos de negocio al momento',
    'Avisa de un cliente grande en riesgo, un contracargo o una caída de ingresos.',
  ),
  'email-watch.check': cron(
    'messages',
    'Salud del correo',
    'Vigila rebotes, quejas y dominios de envío.',
  ),
  'security-alerts.scan': cron(
    'messages',
    'Alertas de seguridad',
    'Busca intentos de entrada repetidos y avisa.',
  ),
  'super-admin-push.send': cron(
    'messages',
    'Avisos al móvil del equipo de la plataforma',
    'Envía como notificación los avisos nuevos del panel.',
  ),
  'notifications.digest': cron(
    'messages',
    'Avisos agrupados al equipo',
    'Envía a cada negocio sus avisos agrupados.',
  ),
  'today.daily-summary': cron(
    'messages',
    'Resumen del día',
    'Envía a cada usuario su resumen a la hora que eligió.',
  ),
  'business-reminders.notices': cron(
    'messages',
    'Vencimientos del negocio',
    'Avisa a cada negocio de sus vencimientos.',
  ),
  'customer-messages.unanswered': cron(
    'messages',
    'Mensajes sin contestar',
    'Recuerda al equipo las conversaciones con un día sin respuesta.',
  ),
  'communications.requeue-stuck': cron(
    'messages',
    'Mensajes a inquilinos atascados',
    'Vuelve a poner en cola los envíos que se quedaron pendientes.',
  ),
  'reports.schedules': cron(
    'messages',
    'Informes programados',
    'Genera y envía los informes que cada negocio ha programado.',
  ),
  'ai.scheduled-questions': cron(
    'messages',
    'Preguntas programadas al asistente',
    'Responde y envía las preguntas programadas.',
  ),
  'admin.announcements-scheduled': cron(
    'messages',
    'Anuncios programados',
    'Envía los anuncios cuya hora ha llegado y termina los que quedaron a medias.',
  ),
  'product-updates-digest.monthly': cron(
    'messages',
    'Resumen mensual de novedades',
    'Envía por correo las novedades del mes.',
  ),
  'reviews.auto-request': cron(
    'messages',
    'Peticiones de valoración',
    'Pide su valoración a los inquilinos cuando toca.',
  ),

  // Web y marketing
  'blog.publish-scheduled': cron(
    'marketing',
    'Publicación del blog',
    'Publica las entradas programadas.',
  ),
  'campaigns.automations': cron(
    'marketing',
    'Campañas automáticas',
    'Envía las campañas de aniversario y a contactos que no avanzan.',
  ),
  'campaigns.resume': cron(
    'marketing',
    'Campañas atascadas o programadas',
    'Envía las campañas programadas y retoma las que quedaron a medias.',
  ),
  'campaigns.results-snapshot': cron(
    'marketing',
    'Resultados de campañas',
    'Guarda los resultados antes de que se borren los envíos.',
  ),
  'winback.daily': cron(
    'marketing',
    'Recuperación de antiguos inquilinos',
    'Envía la oferta de vuelta a quien se dio de baja.',
  ),
  'web-chat.weekly-ratings': cron(
    'marketing',
    'Valoraciones del chat de la web',
    'Cada semana avisa de las respuestas que no gustaron.',
  ),
  'whatsapp.booking-reminders': cron(
    'marketing',
    'Recordatorios por WhatsApp',
    'Recuerda las reservas sin terminar hechas por WhatsApp.',
  ),
  'marketing.ad-spend-sync': cron(
    'marketing',
    'Gasto en anuncios',
    'Descarga el gasto de Google Ads y Meta.',
  ),
  'marketing.ad-conversions': cron(
    'marketing',
    'Conversiones a los anuncios',
    'Envía a Google Ads y Meta los contratos que vienen de un anuncio.',
  ),
  'marketing-renewals.daily': cron(
    'marketing',
    'Renovaciones de canales',
    'Avisa de las suscripciones a portales y campañas que se renuevan.',
  ),
  'marketing-budgets.daily': cron(
    'marketing',
    'Presupuestos de marketing',
    'Avisa si un canal se pasa de presupuesto o no trae clientes.',
  ),
  'marketing-summary.monthly': cron(
    'marketing',
    'Resumen mensual de marketing',
    'Envía a cada negocio su marketing del mes.',
  ),
  'ga4.daily': cron(
    'marketing',
    'Datos de Google Analytics',
    'Descarga las visitas de las webs conectadas.',
  ),
  'ga4-measurement.retry': cron(
    'marketing',
    'Reintento de eventos a Analytics',
    'Vuelve a enviar los eventos que fallaron.',
  ),
  'social.daily': cron(
    'marketing',
    'Datos de Instagram y Facebook',
    'Descarga las cifras de las redes conectadas.',
  ),
  'search-console.daily': cron(
    'marketing',
    'Posiciones en Google',
    'Descarga las búsquedas de Search Console.',
  ),
  'seo-report.monthly': cron(
    'marketing',
    'Informe mensual de posiciones',
    'Entre el 3 y el 7, una vez, envía el informe de Google del mes anterior.',
  ),
  'custom-domains.dns-check': cron(
    'marketing',
    'Dominios pendientes',
    'Comprueba si los dominios nuevos ya apuntan a la plataforma.',
  ),
  'custom-domains.full-check': cron(
    'marketing',
    'Revisión de dominios propios',
    'Comprueba cada día DNS, https y certificados.',
  ),
  'custom-domains.plan-sync': cron(
    'marketing',
    'Dominios según el plan',
    'Pausa o reactiva dominios cuando cambia el plan.',
  ),
  'email-domains.recheck': cron(
    'marketing',
    'Dominios de correo',
    'Revisa los dominios de correo de los negocios.',
  ),

  // SEO
  'seo.gsc-daily': cron('seo', 'SEO: Search Console', 'Descarga diaria de datos de Google.'),
  'seo.ga4-daily': cron('seo', 'SEO: Analytics', 'Descarga diaria del tráfico desde Google.'),
  'seo.conversions-daily': cron(
    'seo',
    'SEO: conversiones',
    'Calcula las reservas y contactos que llegan desde Google.',
  ),
  'seo.alerts': cron('seo', 'SEO: alertas', 'Avisa de caídas y problemas de los proyectos.'),
  'seo.report-weekly': cron('seo', 'SEO: informe semanal', 'Genera y envía el informe semanal.'),
  'seo.report-monthly': cron('seo', 'SEO: informe mensual', 'Genera y envía el informe mensual.'),
  'seo.tasks-due': cron('seo', 'SEO: tareas que vencen', 'Avisa de las tareas de hoy o atrasadas.'),
  'seo.crawl-weekly': cron('seo', 'SEO: rastreo semanal', 'Rastrea las webs que lo tienen hoy.'),
  'seo.inspection-batch': cron(
    'seo',
    'SEO: inspección diaria de direcciones',
    'Prepara las direcciones que hay que consultar a Google.',
  ),
  'seo.inspection-queue': cron(
    'seo',
    'SEO: inspecciones en espera',
    'Lanza las inspecciones que ya caben en la cuota de Google.',
  ),
  'seo.pagespeed-weekly': cron('seo', 'SEO: velocidad', 'Mide cada semana la velocidad.'),
  'seo.sistrix-schedule': cron(
    'seo',
    'SEO: descargas de SISTRIX',
    'Programa lo que toca descargar de SISTRIX.',
  ),
  'seo.sistrix-resume': cron(
    'seo',
    'SEO: SISTRIX tras la cuota diaria',
    'Reanuda lo que esperaba a que se renovara la cuota.',
  ),
  'seo.sistrix-daily': cron('seo', 'SEO: SISTRIX diario', 'Tareas diarias de SISTRIX.'),

  // Leads y equipo comercial
  'leads.automations': cron(
    'sales',
    'Correos automáticos a contactos',
    'Seguimiento a contactos de las webs, presupuestos y visitas.',
  ),
  'leads.unattended': cron(
    'sales',
    'Contactos sin atender',
    'Avisa de los contactos que superan el plazo de respuesta.',
  ),
  'leads.retention': cron(
    'sales',
    'Borrado de contactos antiguos',
    'Borra los datos de los contactos perdidos según el plazo de cada negocio.',
  ),
  'platform-leads.watch': cron(
    'sales',
    'Leads de la plataforma',
    'Reparte los leads nuevos, actualiza sus fases y avisa de los desatendidos.',
  ),
  'platform-leads.sequences': cron(
    'sales',
    'Secuencias de correos a leads',
    'Envía los pasos de las secuencias que tocan.',
  ),
  'sales.appointments': cron(
    'sales',
    'Recordatorios de citas',
    'Avisa de las citas el día antes y una hora antes.',
  ),
  'sales.hourly': cron('sales', 'Comisiones y avisos de venta', 'Calcula comisiones y avisa.'),
  'sales.daily': cron(
    'sales',
    'Repaso nocturno comercial',
    'Libera prospectos sin actividad y reinicia la cuenta de demostración.',
  ),
  'sales.recovery': cron(
    'sales',
    'Clientes que recuperar',
    'Avisa de los archivados a los que toca volver a intentarlo.',
  ),

  // Sistema y limpieza
  'workers.heartbeat': cron(
    'system',
    'Señal de vida del worker',
    'El worker anota cada minuto que sigue funcionando.',
  ),
  'redis.memory-watch': cron(
    'system',
    'Memoria de Redis',
    'Anota en el registro del servidor si Redis se está llenando.',
  ),
  'data-retention.cleanup': cron(
    'system',
    'Limpieza de datos antiguos',
    'Borra lo que ha superado su plazo de conservación.',
  ),
  'security-events.cleanup': cron(
    'system',
    'Limpieza de eventos de seguridad',
    'Borra los eventos de seguridad antiguos.',
  ),
  'stripe-events.cleanup': cron(
    'system',
    'Limpieza de avisos de las pasarelas',
    'Borra los avisos antiguos de Stripe y GoCardless.',
  ),
  'webhooks.deliveries.cleanup': cron(
    'system',
    'Limpieza de webhooks',
    'Borra los envíos antiguos de webhooks.',
  ),
  'webhooks.deliveries.requeue-stuck': cron(
    'system',
    'Webhooks atascados',
    'Vuelve a poner en cola los envíos que se quedaron pendientes.',
  ),
  'api-keys.expiry-notice': cron(
    'system',
    'Claves de API por caducar',
    'Avisa al negocio de las claves de API que caducan pronto.',
  ),
  'help-topics.orphan-images': cron(
    'system',
    'Imágenes sueltas de las guías',
    'Borra las imágenes subidas que no usa ninguna guía.',
  ),
  'platform-blog.orphan-images': cron(
    'system',
    'Imágenes sueltas del blog',
    'Borra las imágenes subidas que no usa ninguna entrada.',
  ),
  'product-updates.orphan-images': cron(
    'system',
    'Imágenes sueltas de novedades',
    'Borra las capturas subidas que no usa ninguna novedad.',
  ),
};

/** Nombre en español; si falta, el interno. */
export function adminCronLabel(name: string): string {
  return ADMIN_CRON_INFO[name]?.label ?? name;
}

const WEEKDAYS = ['domingos', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábados'];

const pad = (n: string) => n.padStart(2, '0');

/**
 * La expresión de una tarea en palabras. Las horas fijas dicen su zona (sin
 * zona, la del servidor: UTC). Lo que no reconoce se devuelve tal cual.
 */
export function describeCronSchedule(expression: string, timeZone: string | null): string {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return expression;
  const [minute, hour, day, month, weekday] = parts as [string, string, string, string, string];
  if (month !== '*') return expression;
  const everyDay = day === '*' && weekday === '*';

  if (everyDay && hour === '*') {
    if (minute === '*') return 'Cada minuto';
    const step = minute.match(/^\*\/(\d+)$/);
    if (step) return `Cada ${step[1]} minutos`;
    if (/^\d+$/.test(minute)) return `Cada hora, en el minuto ${minute}`;
    return expression;
  }
  if (!/^\d+$/.test(minute)) return expression;
  const everyHours = hour.match(/^\*\/(\d+)$/);
  if (everyDay && everyHours) return `Cada ${everyHours[1]} horas`;

  let time: string;
  const range = hour.match(/^(\d+)-(\d+)$/);
  if (/^\d+$/.test(hour)) time = `a las ${pad(hour)}:${pad(minute)}`;
  else if (range) {
    time = `cada hora de ${pad(range[1]!)}:${pad(minute)} a ${pad(range[2]!)}:${pad(minute)}`;
  } else return expression;

  let when: string;
  if (everyDay) when = 'Cada día';
  else if (day === '*' && /^[0-7]$/.test(weekday)) when = `Los ${WEEKDAYS[Number(weekday) % 7]}`;
  else if (day === '*' && /^[0-7]-[0-7]$/.test(weekday)) {
    const [from, to] = weekday.split('-').map((d) => WEEKDAYS[Number(d) % 7]);
    when = `De ${from} a ${to}`;
  } else if (weekday === '*' && /^\d+$/.test(day)) when = `El día ${day} de cada mes`;
  else if (weekday === '*' && /^\d+-\d+$/.test(day)) {
    const [from, to] = day.split('-');
    when = `Del día ${from} al ${to} de cada mes`;
  } else return expression;

  const zone =
    timeZone === 'Europe/Madrid' ? 'hora de España' : !timeZone ? 'UTC' : String(timeZone);
  return `${when} ${time} (${zone})`;
}
