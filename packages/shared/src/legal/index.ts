import { z } from 'zod';

/** Slugs de los documentos legales de la plataforma. */
export const LEGAL_SLUGS = ['terms', 'privacy', 'cookies', 'data-deletion'] as const;
export const LegalSlugEnum = z.enum(LEGAL_SLUGS);
export type LegalSlug = (typeof LEGAL_SLUGS)[number];

export interface LegalDocumentDto {
  slug: LegalSlug;
  title: string;
  /** Contenido en Markdown. */
  content: string;
  /** ISO; null si aún no se ha guardado en BD (se sirve el contenido por defecto). */
  updatedAt: string | null;
  /**
   * Solo en el panel admin: el texto de serie cambió después de la última vez
   * que se guardó el propio, así que la página publicada no lleva ese cambio.
   */
  defaultUpdate?: { updatedOn: string; title: string; content: string } | null;
}

/** Actualización de un documento legal desde el panel super admin. */
export const UpdateLegalDocumentSchema = z.object({
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(20, 'El texto es demasiado corto').max(100_000),
});
export type UpdateLegalDocumentInput = z.infer<typeof UpdateLegalDocumentSchema>;

/** Guardar con opción de pedir a los tenants que acepten la versión nueva. */
export const SaveLegalDocumentSchema = UpdateLegalDocumentSchema.extend({
  notifyTenants: z.boolean().default(false),
  /**
   * `updatedAt` del texto que se estaba editando (null = el de serie). Si
   * alguien ha guardado entretanto, no se pisa (409 `legal_document_changed`).
   */
  baseUpdatedAt: z.string().nullable().optional(),
});
export type SaveLegalDocumentInput = z.infer<typeof SaveLegalDocumentSchema>;

/** Una versión guardada de un documento legal. */
export interface LegalVersionDto {
  id: string;
  slug: LegalSlug;
  title: string;
  /** Solo en el detalle de una versión. */
  content?: string;
  authorName: string | null;
  notifyTenants: boolean;
  /** Tenants que la han aceptado (al registrarse o desde su panel). */
  acceptedCount: number;
  /** Ya no se pide aceptarla (se retiró la petición). */
  withdrawnAt: string | null;
  /** Correo del cambio importante: cuándo salió y a cuántas direcciones. */
  noticeSentAt: string | null;
  noticeRecipients: number | null;
  noticeError: string | null;
  createdAt: string;
}

/** Versión que un tenant tiene pendiente de aceptar. */
export interface PendingLegalVersionDto {
  id: string;
  slug: LegalSlug;
  title: string;
  createdAt: string;
  /** La cuenta no tiene ninguna aceptación registrada (no es un cambio). */
  initial: boolean;
}

/** El texto exacto de una versión, para leerlo antes de aceptarlo. */
export interface LegalVersionContentDto {
  id: string;
  slug: LegalSlug;
  title: string;
  content: string;
  createdAt: string;
  /**
   * Solo en el panel del negocio: el texto que tenía aceptado de ese
   * documento, para enseñar qué ha cambiado. null si no consta ninguno.
   */
  previous?: PreviousLegalVersionDto | null;
}

export interface PreviousLegalVersionDto {
  title: string;
  content: string;
  createdAt: string;
  acceptedAt: string;
  /** `signup`: aceptó al registrarse y se toma el texto publicado entonces. */
  basis: 'accepted' | 'signup';
}

/** Datos fiscales de la plataforma para rellenar los huecos de los textos. */
export interface LegalFillDataDto {
  /** Hueco (`[NIF]`) → valor. Solo los que hay. */
  values: Record<string, string>;
  /** Huecos que no se pueden rellenar porque falta el dato. */
  missing: string[];
}

/** Huecos conocidos de los textos de serie y de qué dato salen. */
export const LEGAL_PLACEHOLDERS = [
  { key: '[NIF]', field: 'taxId', label: 'NIF' },
  { key: '[Domicilio social]', field: 'address', label: 'Domicilio' },
  { key: '[localidad]', field: 'city', label: 'Localidad' },
] as const;

/** Rellena los huecos de un texto con los datos que haya (el resto se queda). */
export function fillLegalPlaceholders(content: string, values: Record<string, string>): string {
  let out = content;
  for (const [key, value] of Object.entries(values)) out = out.split(key).join(value);
  return out;
}

/** Huecos por rellenar de un texto: «[NIF]», «[Domicilio social]»… */
export function legalPlaceholdersIn(content: string): string[] {
  return [...new Set(content.match(/\[[^\]\n]{2,40}\](?!\()/g) ?? [])];
}

const TERMS_MD = `## 1. Información del prestador

El servicio es prestado por:

- Titular: **TrasterOS**
- NIF/CIF: **[NIF]**
- Domicilio: **[Domicilio social]**
- Contacto: **info@trasteros.pro**

Esta información se facilita en cumplimiento de la Ley 34/2002 de servicios de la sociedad de la información y de comercio electrónico (LSSI-CE).

## 2. Objeto y descripción del servicio

TrasterOS es una plataforma en la nube (SaaS) para la gestión integral de locales de self-storage: trasteros, contratos, inquilinos, facturación, control de accesos y operativa diaria. El servicio se presta bajo la modalidad de suscripción y se dirige a empresas y profesionales; no está destinado a consumidores.

## 3. Cuenta y registro

- Para usar el servicio debes crear una cuenta con información veraz, completa y actualizada.
- Eres responsable de la confidencialidad de tus credenciales y de toda la actividad que se realice desde tu cuenta. Recomendamos activar la autenticación en dos pasos.
- Debes notificarnos sin demora cualquier uso no autorizado o brecha de seguridad de la que tengas conocimiento.

## 4. Planes, precios y facturación

- El servicio se ofrece en distintos planes de suscripción, con las funcionalidades y límites que se indiquen en cada momento.
- Los precios y la periodicidad de cobro son los vigentes en la contratación. Cada precio indica si incluye el IVA o si este se añade aparte.
- La suscripción se renueva automáticamente por periodos iguales salvo cancelación antes de la renovación.
- El impago habilita al prestador a suspender o cancelar el acceso al servicio, previo aviso, conforme a la política de gestión de cobros.

## 5. Periodo de prueba

Si se ofrece un periodo de prueba, el servicio se presta durante dicho periodo sin coste y «tal cual», con el plan elegido al darse de alta. Al finalizar, para seguir usándolo hay que elegir una forma de pago; si no, la cuenta queda en solo lectura (sin perder los datos) hasta que se pague.

## 6. Uso aceptable y obligaciones del cliente

Te comprometes a utilizar el servicio conforme a la ley y a estas condiciones, y a no:

- Usar el servicio para fines ilícitos o que vulneren derechos de terceros.
- Introducir datos de terceros sin base jurídica para ello, o sin haber informado a los interesados cuando corresponda.
- Intentar acceder de forma no autorizada a la plataforma, a las cuentas de otros clientes o a su infraestructura.
- Realizar ingeniería inversa, revender o explotar el servicio más allá de lo permitido, salvo autorización expresa.
- Introducir código malicioso o comprometer la seguridad o disponibilidad del servicio.

## 7. Datos de tus inquilinos y protección de datos

Respecto de los datos personales que introduces en la plataforma sobre tus inquilinos, contratos o accesos, tú actúas como responsable del tratamiento y TrasterOS como encargado, tratándolos únicamente para prestarte el servicio y siguiendo tus instrucciones, conforme al art. 28 RGPD y al acuerdo de tratamiento de datos aplicable. Eres responsable de disponer de base jurídica y de informar a tus inquilinos. El tratamiento de tus propios datos como cliente se rige por nuestra [Política de Privacidad](/privacidad).

## 8. Propiedad intelectual

El software, la marca, el diseño y demás elementos de la plataforma son titularidad del prestador o de sus licenciantes y están protegidos por la normativa de propiedad intelectual e industrial. La suscripción te concede un derecho de uso limitado, no exclusivo e intransferible, mientras esté vigente. Los datos y contenidos que introduces siguen siendo tuyos.

## 9. Disponibilidad, soporte y modificaciones del servicio

Nos esforzamos por mantener el servicio disponible y seguro, pero puede haber interrupciones por mantenimiento, causas técnicas o de fuerza mayor. Podemos evolucionar, mejorar o modificar funcionalidades del servicio; si un cambio fuera sustancial y te perjudicara, te lo comunicaremos con antelación razonable.

## 10. Limitación de responsabilidad

En la máxima medida permitida por la ley, el prestador no responde de los daños indirectos, lucro cesante, pérdida de datos derivada de un uso indebido o interrupciones ajenas a su control. Nada en estas condiciones excluye la responsabilidad que no pueda limitarse legalmente (como el dolo o la negligencia grave). El servicio se presta con diligencia profesional, pero no se garantiza que esté libre de errores ni que resulte apto para un fin particular no acordado.

## 11. Duración, cancelación y suspensión

- Puedes cancelar tu suscripción en cualquier momento; surtirá efecto al final del periodo de facturación en curso, sin derecho a reembolso de importes ya devengados salvo que la ley disponga otra cosa.
- Podemos suspender o cancelar el servicio en caso de incumplimiento grave de estas condiciones, impago o uso que ponga en riesgo la seguridad o a terceros.
- Tras la baja podrás solicitar la exportación de tus datos durante un plazo razonable, tras el cual podrán suprimirse conforme a nuestra Política de Privacidad y a la ley.

## 12. Modificación de las condiciones

Podemos actualizar estas condiciones. Publicaremos la versión vigente en esta página con su fecha de actualización y, si los cambios fueran relevantes, te avisaremos. El uso continuado del servicio tras la entrada en vigor implica su aceptación.

## 13. Ley aplicable y jurisdicción

Estas condiciones se rigen por la legislación española. Para la resolución de cualquier controversia, las partes se someten a los Juzgados y Tribunales de **[localidad]**, salvo que una norma imperativa disponga otro fuero.

## 14. Contacto

Para cualquier duda sobre estas condiciones, escríbenos a **info@trasteros.pro**.`;

const PRIVACY_MD = `En TrasterOS nos tomamos en serio la protección de tus datos. Esta política explica qué datos personales tratamos, con qué finalidad y base jurídica, con quién los compartimos y qué derechos te asisten, conforme al Reglamento (UE) 2016/679 (RGPD) y a la Ley Orgánica 3/2018 (LOPDGDD).

## 1. Responsable del tratamiento

- Titular: **TrasterOS**
- NIF/CIF: **[NIF]**
- Domicilio: **[Domicilio social]**
- Correo de contacto: **info@trasteros.pro**

En adelante, «TrasterOS», «nosotros» o «el prestador». TrasterOS es una plataforma de gestión de trasteros (self-storage) que se ofrece como servicio (SaaS) a empresas.

## 2. Doble rol: responsable y encargado del tratamiento

Es importante distinguir dos situaciones, porque nuestro papel cambia en cada una:

- **Como responsable.** Respecto de los datos de las empresas clientes y de los usuarios de su equipo (quien contrata y administra la cuenta), TrasterOS decide los fines y medios del tratamiento y actúa como responsable. Esta política regula ese tratamiento.
- **Como encargado.** Respecto de los datos que la empresa cliente introduce en la plataforma sobre sus propios inquilinos, contratos, facturas o accesos, la empresa cliente es la responsable y TrasterOS actúa como *encargado del tratamiento*, tratando esos datos únicamente siguiendo sus instrucciones y para prestarle el servicio. Las condiciones de ese encargo se regulan en el correspondiente acuerdo de tratamiento de datos (DPA), conforme al art. 28 RGPD.

## 3. Datos que tratamos

- **Datos de registro y cuenta:** nombre y apellidos, correo electrónico, teléfono (si se aporta), contraseña (almacenada cifrada mediante hash) y datos de la empresa (denominación, NIF, dirección de facturación).
- **Datos de uso y técnicos:** registros de acceso, dirección IP, tipo de dispositivo y navegador, y actividad dentro de la plataforma, con fines de seguridad y funcionamiento.
- **Datos de facturación de la suscripción:** los necesarios para gestionar el cobro del servicio. Los datos de la tarjeta o cuenta bancaria los tratan directamente los proveedores de pago; nosotros no almacenamos el número completo de la tarjeta.
- **Comunicaciones:** los datos que nos facilitas al contactar con soporte, por correo electrónico o con los formularios de la web.
- **Medición de la web** (solo si pulsas «Aceptar todas» en el aviso de cookies): de qué web, anuncio o enlace llegaste y la primera página que viste, que se adjuntan a tu solicitud o a tu alta, y los datos de uso que recoge Google Analytics.

## 4. Finalidades y base jurídica

- **Prestar y gestionar el servicio** (alta, autenticación, soporte y funcionamiento de la plataforma). Base: ejecución del contrato (art. 6.1.b RGPD).
- **Facturación y obligaciones contables y fiscales.** Base: cumplimiento de una obligación legal (art. 6.1.c RGPD).
- **Seguridad de la plataforma** y prevención del fraude o de accesos no autorizados. Base: interés legítimo (art. 6.1.f RGPD).
- **Comunicaciones sobre el servicio** (avisos operativos, cambios, incidencias). Base: ejecución del contrato e interés legítimo.
- **Comunicaciones comerciales** sobre nuestros productos, cuando proceda. Base: consentimiento o interés legítimo, con posibilidad de oposición en cualquier momento.
- **Medir las visitas de nuestra web** y saber de dónde llegan. Base: consentimiento (art. 6.1.a RGPD), que puedes retirar cuando quieras.

## 5. Plazo de conservación

Conservamos los datos mientras la cuenta esté activa y la relación contractual vigente. Una vez finalizada, los bloquearemos y conservaremos solo durante los plazos legalmente exigibles (por ejemplo, la normativa mercantil y tributaria obliga a conservar la facturación), tras lo cual se suprimirán o anonimizarán. Los datos que tratamos como encargado se devuelven o suprimen al terminar el encargo, según lo pactado con la empresa cliente.

## 6. Destinatarios y encargados del tratamiento

No vendemos tus datos. Para prestar el servicio nos apoyamos en proveedores que actúan como encargados del tratamiento, con los que suscribimos los contratos exigidos por el art. 28 RGPD. Según la configuración del servicio, pueden incluir:

- Proveedor de alojamiento e infraestructura del servidor.
- Almacenamiento de archivos (documentos y ficheros subidos).
- Proveedor de correo electrónico transaccional.
- Pasarelas y proveedores de pago (por ejemplo, para tarjeta y domiciliación SEPA).
- Herramientas de monitorización de errores y disponibilidad.
- Meta Platforms (WhatsApp Business Platform), cuando la empresa cliente conecta su número de WhatsApp.
- Proveedores de inteligencia artificial que generan las respuestas del asistente automático de WhatsApp (por ejemplo, Anthropic, OpenAI o MiniMax, según la configuración).
- Telegram, cuando una persona del equipo de la empresa cliente conecta su cuenta (o un grupo) para recibir avisos: se le envían el texto del aviso, que puede incluir nombres e importes salvo que la empresa lo desactive, y el enlace al panel.
- Google Ireland Ltd. (Google Analytics), solo en nuestra web y si aceptas las cookies de medición.

También podremos comunicar datos a las Administraciones públicas y organismos competentes (por ejemplo, la Agencia Tributaria) cuando exista una obligación legal.

## 7. WhatsApp y asistente automático

Las empresas clientes pueden conectar su número de WhatsApp Business a TrasterOS para atender desde el panel a quien les escribe y, si lo activan, responder con un asistente automático basado en inteligencia artificial. En ese caso:

- **Quién es responsable.** La empresa cliente es la responsable de las conversaciones con sus contactos; TrasterOS actúa como encargado del tratamiento.
- **Qué datos se tratan.** El número de teléfono y el nombre de perfil de WhatsApp de quien escribe, el contenido de los mensajes y, si el contacto decide reservar un trastero por el chat, los datos que facilita para la reserva (nombre, apellidos, email y documento de identidad).
- **Para qué.** Responder las consultas, preparar reservas y pasar la conversación a una persona del equipo cuando hace falta.
- **Asistente automático.** Para generar cada respuesta, el contenido reciente de la conversación y la información pública del negocio se envían al proveedor de inteligencia artificial configurado, que actúa como encargado del tratamiento. La primera respuesta del asistente en cada conversación avisa de que es automática, y el contacto puede pedir hablar con una persona en cualquier momento. El asistente no toma decisiones con efectos jurídicos: las reservas se completan con la firma y el pago del propio contacto.
- **Conservación.** Las conversaciones se suprimen automáticamente tras 12 meses sin actividad, o antes si la empresa cliente lo solicita o anonimiza al contacto.
- **Tus derechos.** Puedes ejercerlos ante la empresa con la que hablaste o escribiéndonos a **info@trasteros.pro**. Más información en [Eliminación de datos](/eliminar-datos).

## 8. Transferencias internacionales

Priorizamos proveedores dentro del Espacio Económico Europeo. Algunos servicios, como WhatsApp (Meta), Telegram, Google Analytics o los proveedores de inteligencia artificial, pueden tratar datos fuera del EEE. Si algún proveedor tratara datos fuera del EEE, la transferencia se ampararía en una decisión de adecuación de la Comisión Europea o en garantías adecuadas (como las Cláusulas Contractuales Tipo), conforme al Capítulo V del RGPD.

## 9. Tus derechos

Puedes ejercer en cualquier momento los siguientes derechos:

- Acceso a tus datos personales.
- Rectificación de datos inexactos.
- Supresión («derecho al olvido»).
- Limitación del tratamiento.
- Oposición al tratamiento.
- Portabilidad de los datos.
- Retirar el consentimiento prestado, sin efecto retroactivo.

Para ejercerlos, escríbenos a **info@trasteros.pro** indicando el derecho que deseas ejercer. Si tus datos los trata una empresa cliente (como responsable) y nosotros solo actuamos como encargado, te redirigiremos a dicha empresa. Tienes además derecho a presentar una reclamación ante la Agencia Española de Protección de Datos ([www.aepd.es](https://www.aepd.es)) si consideras que el tratamiento no se ajusta a la normativa.

## 10. Seguridad

Aplicamos medidas técnicas y organizativas apropiadas para proteger los datos, como el cifrado de datos sensibles, el hash de las contraseñas, el aislamiento de la información entre clientes, el control de accesos por roles, la autenticación en dos pasos y registros de auditoría. Ningún sistema es infalible, pero trabajamos para minimizar los riesgos y reaccionar con diligencia ante cualquier incidente.

## 11. Cookies

Utilizamos las cookies y tecnologías equivalentes necesarias para el funcionamiento y la seguridad de la plataforma (por ejemplo, para mantener la sesión) y, solo con tu consentimiento, las de medición de nuestra web (origen de la visita y Google Analytics). El detalle está en la [Política de Cookies](/cookies).

## 12. Menores

El servicio se dirige a empresas y profesionales; no está destinado a menores de edad y no recabamos deliberadamente sus datos.

## 13. Cambios en esta política

Podemos actualizar esta política para adaptarla a cambios normativos o del servicio. Publicaremos la versión vigente en esta misma página, indicando la fecha de última actualización, y te informaremos si los cambios fueran sustanciales.

## 14. Contacto

Para cualquier cuestión relativa a esta política o al tratamiento de tus datos, contacta con nosotros en **info@trasteros.pro**.`;

const COOKIES_MD = `Esta política explica qué son las cookies y tecnologías similares, cuáles utiliza TrasterOS y cómo puedes gestionarlas.

## 1. ¿Qué son las cookies?

Una cookie es un pequeño fichero de texto que un sitio web almacena en tu navegador cuando lo visitas. Sirve, entre otras cosas, para que la web recuerde tu sesión y funcione correctamente. Junto a las cookies existen tecnologías equivalentes (como el almacenamiento local del navegador) que tratamos de forma análoga en esta política.

## 2. Cookies que utilizamos

### Necesarias (siempre)

- **Sesión y autenticación:** para mantener tu sesión iniciada de forma segura y proteger frente a accesos no autorizados. Sin ellas no es posible usar el panel ni el portal.
- **Preferencias:** para recordar ajustes como el tema (claro/oscuro), el idioma o tu elección sobre las cookies.

### De medición (solo si pulsas «Aceptar todas»)

- **Origen de la visita:** guardamos en tu navegador, durante 30 días, de qué web, anuncio o enlace llegaste y la primera página que viste. Si nos escribes o creas una cuenta, ese dato acompaña a tu solicitud.
- **Google Analytics** (Google Ireland Ltd.), cuando está activado en nuestra web: cookies «_ga», de hasta 2 años, para contar visitas y saber qué páginas se usan. Si creas una cuenta, anotamos el alta en Analytics con el identificador de esa visita.

Con «Solo necesarias» no se guarda ni se envía nada de lo anterior. No utilizamos cookies de publicidad.

Las webs que publican con TrasterOS las empresas clientes tienen su propia política de cookies.

## 3. Base jurídica

Las cookies estrictamente necesarias no requieren consentimiento, conforme al artículo 22.2 de la LSSI-CE y a las directrices de la Agencia Española de Protección de Datos. Las de medición se instalan solo con tu consentimiento, que puedes retirar en cualquier momento.

## 4. Cómo cambiar tu elección o eliminar las cookies

Puedes cambiar tu elección con el enlace «Configurar cookies» del pie de la web, o borrando los datos de este sitio en tu navegador (se te volverá a preguntar). También puedes configurar el navegador para bloquearlas; si bloqueas las estrictamente necesarias, es posible que la plataforma no funcione correctamente.

## 5. Cambios en esta política

Podemos actualizar esta política de cookies para adaptarla a cambios legales o técnicos. Publicaremos la versión vigente en esta misma página con su fecha de actualización.

## 6. Contacto

Para cualquier duda sobre el uso de cookies, escríbenos a **info@trasteros.pro**. Puedes consultar también nuestra [Política de Privacidad](/privacidad).`;

const DATA_DELETION_MD = `Esta página explica cómo pedir que se eliminen los datos personales tratados a través de TrasterOS, incluidos los de las conversaciones de WhatsApp con las empresas que usan la plataforma.

## 1. Si escribiste por WhatsApp a una empresa de trasteros

Las empresas que usan TrasterOS pueden atender por WhatsApp a quien les escribe. En ese caso, la empresa es la responsable de tus datos y TrasterOS los trata por su cuenta.

Para pedir que se eliminen tus mensajes y tus datos:

- **Escribe a la propia empresa** (por el mismo chat de WhatsApp o por su email) pidiendo que se eliminen tus datos. Desde su panel pueden anonimizar tus conversaciones al momento.
- **O escríbenos a info@trasteros.pro** desde tu email indicando el número de teléfono desde el que escribiste y el nombre de la empresa. Trasladaremos la solicitud a la empresa y te confirmaremos cuando esté hecho.

Al eliminarlos se borran el texto de los mensajes, tu nombre de perfil y tu número de teléfono. Si llegaste a firmar un contrato, la empresa puede tener que conservar algunos datos (por ejemplo, las facturas) durante los plazos que exige la ley.

Aunque no lo pidas, las conversaciones se eliminan automáticamente tras 12 meses sin actividad.

## 2. Si eres cliente de TrasterOS

- **Desconectar WhatsApp.** En Configuración → WhatsApp puedes desactivar tu número en cualquier momento. Si además quieres eliminar las conversaciones guardadas, escríbenos.
- **Eliminar tu cuenta.** Escríbenos a info@trasteros.pro desde el email de la cuenta. Antes de eliminarla puedes descargar tus datos desde Configuración → Empresa → Exportar tus datos.

## 3. Plazos

Respondemos a las solicitudes en un máximo de 30 días. Si no estás conforme con la respuesta, puedes reclamar ante la Agencia Española de Protección de Datos ([www.aepd.es](https://www.aepd.es)).

Más información en nuestra [Política de Privacidad](/privacidad).`;

/**
 * Contenido por defecto (seed + fallback si la BD está vacía). `updatedOn` es
 * el día en que cambió ese texto de serie (`AAAA-MM-DD`): lo enseña la página
 * («Última actualización») y es su `lastmod` en el sitemap mientras no se
 * guarde otro en el panel. **Al cambiar un texto, cambia su fecha**: la prueba
 * `legal.test.ts` falla si el texto cambia y la fecha no.
 */
export const DEFAULT_LEGAL_DOCUMENTS: Record<
  LegalSlug,
  { title: string; content: string; updatedOn: string }
> = {
  terms: { title: 'Términos y Condiciones de Uso', content: TERMS_MD, updatedOn: '2026-12-04' },
  privacy: { title: 'Política de Privacidad', content: PRIVACY_MD, updatedOn: '2026-12-10' },
  cookies: { title: 'Política de Cookies', content: COOKIES_MD, updatedOn: '2026-12-10' },
  'data-deletion': {
    title: 'Eliminación de datos',
    content: DATA_DELETION_MD,
    updatedOn: '2026-10-15',
  },
};

/**
 * Fecha de la última versión de un documento legal: la que se guardó en el
 * panel o, si se sirve el texto de serie, la de ese texto. Nunca «hoy».
 */
export function legalDocumentDate(doc: Pick<LegalDocumentDto, 'slug' | 'updatedAt'>): string {
  return doc.updatedAt ?? DEFAULT_LEGAL_DOCUMENTS[doc.slug].updatedOn;
}

export * from './diff';
export * from './acceptances';
