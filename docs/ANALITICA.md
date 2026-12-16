# Analítica, conversiones y consentimiento de las webs de los negocios

Cómo se mide la web pública de un negocio (portada, locales, precios, landings, reserva, firma y pago) con Google Analytics 4, qué pasa con el permiso del visitante y cómo llevar las conversiones a Google Ads.

## Estado

| Parte                                                                                           | Estado                                |
| ----------------------------------------------------------------------------------------------- | ------------------------------------- |
| Permiso por categorías y Consent Mode v2 (modo básico)                                          | Hecho                                 |
| Eventos de GA4 con comercio electrónico, `purchase` y `refund` desde el servidor                | Hecho                                 |
| Google Tag Manager, pantalla «Analítica y publicidad» y contenedor importable                   | Siguiente PR (fase 1)                 |
| Origen de la visita (origen, medio, campaña, página de entrada, `gclid`, `gbraid`, `wbraid`)    | Ya existía (`lib/attribution.ts`)     |
| Coste por canal, coste de captación, primer y último origen                                     | Ya existía (Marketing → Rendimiento)  |
| Gasto de Google Ads y Meta                                                                      | Ya existía (Marketing → Canales)      |
| `utm_content`, `utm_term`, `utm_id`, permanencia y valor por canal, rendimiento por tamaño, CSV | Pendiente (fase 2)                    |
| Conversiones mejoradas                                                                          | Pendiente (fase 3, requiere análisis) |

## Auditoría inicial (2026-12-16)

- GA4 iba con `gtag.js` directo, solo tras aceptar. Sin GTM ni etiqueta de Google Ads.
- El aviso solo tenía «Solo necesarias» y «Aceptar todas», y no hablaba de publicidad.
- No había Consent Mode: a Google no le llegaban `ad_user_data` ni `ad_personalization`.
- El primer pago se mandaba desde el servidor, una vez por contrato, pero sin importe. No había `refund`.
- La reserva, la firma y la vuelta de Redsys van en el dominio propio del negocio: no hace falta medición entre dominios.
- El portal del inquilino, el panel y las páginas de seguridad no se miden.

## Permiso del visitante

Tres categorías: necesarias, **analítica** y **publicidad**. Nada marcado de inicio y los tres botones con el mismo peso. Se guarda por negocio en el navegador y se cambia con «Configurar cookies» del pie.

| Elige           | `analytics_storage` | `ad_storage`, `ad_user_data`, `ad_personalization` | Google          |
| --------------- | ------------------- | -------------------------------------------------- | --------------- |
| Nada todavía    | —                   | —                                                  | No se carga     |
| Solo necesarias | —                   | —                                                  | No se carga     |
| Analítica       | `granted`           | `denied`                                           | GA4             |
| Publicidad      | —                   | —                                                  | No se carga GA4 |
| Todas           | `granted`           | `granted`                                          | GA4 con señales |

- Modo **básico**: sin analítica no sale nada, ni siquiera el estado del permiso.
- Con permiso, primero van `consent default` (todo denegado) y `consent update`, y después `config`.
- Al retirarlo, GA4 se para y se borran `_ga`, `_ga_*` y `_gcl_*`. Lo que esperaba permiso se descarta.
- El `gclid` solo se guarda con **publicidad** aceptada.
- Quien había aceptado con el aviso anterior vuelve a ver el aviso (no hablaba de publicidad). Un rechazo anterior sigue valiendo.
- La medición propia y anónima de visitas sigue igual: funciona mientras no se rechace la analítica. Es una decisión anterior; conviene que la revise la asesoría.

Consent Mode v2 no garantiza por sí solo el cumplimiento de la normativa.

## Catálogo de eventos

La lista cerrada de eventos y parámetros está en `packages/shared/src/web/tenant-ecommerce.ts` (`TENANT_EVENTS`). Un parámetro que no está en la lista de su evento no sale, y un nombre que no está en el catálogo no compila.

| Evento                               | Cuándo                                                                   | Importe y artículos |
| ------------------------------------ | ------------------------------------------------------------------------ | ------------------- |
| `page_view`                          | Automático de GA4                                                        | —                   |
| `view_item_list`                     | Se enseñan tamaños: portada, local, ciudad, precios, landing y reserva   | Artículos           |
| `select_item`                        | Pulsa «Reservar» en un tamaño o lo elige en la reserva                   | Artículo            |
| `view_item`                          | Tamaño elegido en la reserva, con su precio                              | Sí                  |
| `view_promotion`, `select_promotion` | Se ve la promoción de la web o la landing; se pulsa su enlace con cupón  | —                   |
| `reservation_started`                | Primer tamaño elegido en la reserva                                      | —                   |
| `begin_checkout`                     | Empieza a dar sus datos (email válido)                                   | Sí                  |
| `reservation_completed`              | El API ha creado la reserva y el trastero queda guardado                 | Sí                  |
| `contract_signed`                    | El API ha registrado la firma                                            | —                   |
| `add_payment_info`                   | Tarjeta guardada en Stripe (en Redsys la recoge el banco: no hay evento) | —                   |
| `payment_redirect`                   | Sale hacia Redsys                                                        | —                   |
| `purchase`                           | Primer cobro confirmado de una contratación nueva                        | Sí                  |
| `refund`                             | Devolución confirmada de ese cobro (también parcial)                     | Importe             |
| `generate_lead`                      | Formulario enviado (contacto, blog o landing; `lead_source`)             | —                   |
| `click_phone`, `click_whatsapp`      | Clic en teléfono o WhatsApp                                              | —                   |
| `click_directions`                   | Clic en cómo llegar                                                      | —                   |

Además: `cta_reservar_click`, `waitlist_notify_click`, `calculator_*` y `blog_cta_click`, que ya existían. La web del negocio no tiene registro de usuarios, y el acceso al área de clientes no se mide: no hay `sign_up` ni `login`.

Nombres que cambian: `payment_completed` → `purchase`, `phone_click` → `click_phone`, `whatsapp_click` → `click_whatsapp`, `contact_submitted` → `generate_lead`, `size_selected` → `view_item`, `availability_viewed` → `view_item_list`, `book_lead_captured` → `begin_checkout`, `book_submitted` → `reservation_completed`, `sign_completed` → `contract_signed`.

### Importes

- `value`: alquiler con su descuento más servicios, **sin IVA** (va en `tax`) y **sin fianza**.
- `price × quantity` de los artículos suma `value`. `quantity` son los meses pagados.
- `rental_period_months`, `prepaid_months` y `free_months`: con «paga 2 y disfruta 3», 3, 2 y 1.
- Salen de la factura; no se recalcula ninguna tarifa. En `begin_checkout` y `reservation_completed`, del presupuesto que ve el visitante.
- Si el primer pago va prorrateado (un mes sin cupón), no se mandan meses en `purchase`.

### `purchase`: una vez por contratación

Con la **clave de Measurement Protocol** puesta (Configuración → Marca y SEO, Web Premium) lo manda el servidor al confirmarse el cobro, por cualquier vía: tarjeta, Bizum, Redsys, Stripe, GoCardless, SEPA, transferencia o efectivo. Sin ella lo manda el navegador al volver del banco. Nunca los dos.

- Reserva atómica por contrato (`ga4_measurement_events`): ni recargas, ni avisos repetidos del banco, ni reintentos lo duplican.
- `transaction_id` es una huella: no expone el número de contrato.
- No cuentan las cuotas siguientes, los pagos fallidos o pendientes, la fianza ni un primer pago de 0 €.
- Solo contrataciones hechas desde la web con la analítica aceptada. Las del mostrador no van a GA4; sí están en Marketing.
- `refund` necesita la clave, porque ocurre cuando el cliente ya no está en la web.

**Límite de GA4**: solo hereda la campaña si el evento llega antes de 24 horas desde el inicio de la visita. Una transferencia o un adeudo confirmados días después pueden salir sin campaña en GA4. En TrasterOS el origen sí se conserva.

## Poner en marcha un negocio

1. **GA4**: Configuración → Marca y SEO → ID de medición (`G-…`). Se conserva el que ya tuviera y su histórico.
2. **Clave de Measurement Protocol**: en GA4, Administrador → Flujos de datos → tu web → Secretos de la API de Measurement Protocol → Crear. Pegarla en Configuración → Marca y SEO.
3. En GA4, Administrador → Flujos de datos → Medición mejorada: dejar «Cambios de página basados en eventos del historial».
4. En GA4, Administrador → Eventos clave: marcar `purchase` y `generate_lead`. Desmarcar `payment_completed` si estaba.
5. Opcional, Administrador → Definiciones personalizadas (ámbito evento): `facility_id`, `contact_method`, `lead_source`, `rental_period_months`, `prepaid_months`, `free_months`.

### Conversiones en Google Ads

1. GA4 → Administrador → Vinculaciones con Google Ads → vincular la cuenta. Etiquetado automático activado en Google Ads.
2. Google Ads → Objetivos → Conversiones → Importar → Propiedades de Google Analytics 4 → Web.
3. Clasificarlas:

| Evento                                                                                                            | Clasificación |
| ----------------------------------------------------------------------------------------------------------------- | ------------- |
| `purchase`                                                                                                        | Principal     |
| `generate_lead`                                                                                                   | Principal     |
| `reservation_completed`, `contract_signed`, `begin_checkout`, `click_whatsapp`, `click_phone`, `click_directions` | Secundaria    |

4. **No duplicar**: en Marketing → Canales → Google Ads, dejar **vacío** el campo de la acción de conversión. Ese envío directo de contratos firmados ya existía y contaría la misma venta otra vez.
5. No crear además etiquetas de conversión de Google Ads para esas acciones.

## Cómo validarlo

Mejor en una propiedad de GA4 de pruebas. El navegador del equipo no cuenta: usar una ventana privada o abrir la web con `?no_track=0`.

1. Abrir la web con la extensión Tag Assistant y mirar GA4 → Administrador → DebugView.
2. Sin elegir en el aviso y con «Solo necesarias»: en la pestaña de red, ninguna llamada a `google-analytics.com` ni a `googletagmanager.com`.
3. Con «Aceptar todas»: llamadas a `collect` con `gcs=G111`. Solo analítica: `gcs=G101`.
4. Reservar y pagar con el TPV en pruebas: `purchase` sale una vez. Recargar la página de vuelta no lo repite. Lo que manda el servidor no sale en DebugView: se ve en Tiempo real.
5. Devolver el cobro desde la factura: `refund`.

Pruebas automáticas: `packages/shared` (`tenant-consent`, `tenant-ecommerce`), API (`ga4-measurement.e2e`) y navegador (`apps/web/e2e/16-tenant-analytics`, con Google interceptado).

## Volver atrás

- **Un negocio**: borrar el ID de medición en Configuración → Marca y SEO. No se carga nada más y la web sigue igual.
- **Solo el envío del servidor**: borrar la clave. Pasa a mandarlo el navegador.
- **Todo**: volver a la imagen anterior (`IMAGE_TAG`). No hay migración. Los eventos recuperan los nombres antiguos y habría que volver a marcar `payment_completed` en GA4.

## Riesgos y pendientes

- Los textos de cookies y privacidad cambian (importes, categoría de publicidad). Los debe validar la asesoría. Si el negocio tiene **su propio texto** guardado en Textos legales, hay que actualizarlo a mano.
- Con consentimiento de verdad se mide menos gente: GA4 no verá a quien rechace.
- Retirar el permiso para el navegador, pero no borra el identificador ya guardado con una reserva (se borra a los 90 días).
- trasteros.pro (la web de TrasterOS) conserva su aviso propio, sin categorías ni Consent Mode.
