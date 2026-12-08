-- Casos de éxito de la web de TrasterOS (trasteros.pro/casos-de-exito): cómo
-- trabaja un centro de trasteros con TrasterOS, contado por bloques. Lo escribe
-- el super admin. Tablas globales (sin tenant): solo las usa la conexión de
-- administración.

CREATE TABLE "platform_success_stories" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "slug" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "location" TEXT,
  "units_count" INTEGER,
  "summary" TEXT NOT NULL DEFAULT '',
  "website_url" TEXT,
  "logo_key" TEXT,
  "logo_alt" TEXT NOT NULL DEFAULT '',
  "cover_image_key" TEXT,
  "cover_image_alt" TEXT NOT NULL DEFAULT '',
  "og_image_key" TEXT,
  -- Cifras destacadas de la cabecera: [{ value, label }].
  "highlights" JSONB NOT NULL DEFAULT '[]',
  -- Bloques en su orden: [{ key, enabled, title, challenge, solution, result,
  -- images: [{ key, alt, caption }], metric, featureSlug, timeRows }].
  "blocks" JSONB NOT NULL DEFAULT '[]',
  "seo_title" TEXT,
  "seo_description" TEXT,
  "is_published" BOOLEAN NOT NULL DEFAULT false,
  "published_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "platform_success_stories_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "platform_success_stories_slug_key" ON "platform_success_stories" ("slug");
CREATE INDEX "platform_success_stories_published_idx"
  ON "platform_success_stories" ("is_published", "published_at" DESC);

REVOKE ALL ON "platform_success_stories" FROM storageos_app;

-- Al cambiar la dirección de un caso, la antigua responde 308 a la nueva.
CREATE TABLE "platform_success_story_slug_redirects" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "old_slug" TEXT NOT NULL,
  "target_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "platform_success_story_slug_redirects_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "platform_success_story_slug_redirects_target_id_fkey" FOREIGN KEY ("target_id")
    REFERENCES "platform_success_stories" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "platform_success_story_slug_redirects_old_slug_key"
  ON "platform_success_story_slug_redirects" ("old_slug");
CREATE INDEX "platform_success_story_slug_redirects_target_idx"
  ON "platform_success_story_slug_redirects" ("target_id");

REVOKE ALL ON "platform_success_story_slug_redirects" FROM storageos_app;

-- Primer caso, en borrador: textos provisionales que el dueño revisa, sin
-- cifras (los huecos `[cifra]` impiden publicar el bloque que los lleva), sin
-- localidad ni número de trasteros y sin fotos. No se ve en la web hasta que se
-- publique. Si ya existe (por la dirección), no se toca.

INSERT INTO "platform_success_stories" (
  "slug", "name", "summary", "website_url", "highlights", "blocks", "seo_title", "seo_description"
)
VALUES (
  'guardalobox',
  'GUÁRDALO',
  $txt$Centro de trasteros que gestiona con TrasterOS las reservas online, los contratos, la facturación, los cobros y los accesos de sus inquilinos.$txt$,
  'https://guardalobox.es',
  $json$[
    { "value": "[cifra]", "label": "de las altas, por la reserva online" },
    { "value": "[cifra]", "label": "de ocupación" },
    { "value": "[cifra]", "label": "horas de gestión ahorradas al mes" }
  ]$json$::jsonb,
  $json$[
    {
      "key": "centro",
      "enabled": true,
      "title": "Un centro ordenado desde el plano",
      "challenge": "Con trasteros de distintos tamaños repartidos por el local, saber de un vistazo cuáles están libres, cuáles reservados y cuáles en mantenimiento obligaba a ir a mirar o a cruzar varias hojas de cálculo.",
      "solution": "En GUÁRDALO el local está dibujado en el plano de TrasterOS: cada trastero con su código, sus medidas y su precio, y un color según esté libre, ocupado, reservado o en mantenimiento. Desde el plano se abre la ficha de cada trastero con su inquilino, su contrato y su historial.",
      "result": "El estado del centro se ve en una sola pantalla y una pregunta por un tamaño concreto se responde sin moverse de la mesa.",
      "images": [],
      "metric": null,
      "featureSlug": "plano-de-trasteros",
      "timeRows": []
    },
    {
      "key": "reservas",
      "enabled": true,
      "title": "Reservas online a cualquier hora",
      "challenge": "Muchos clientes buscan trastero fuera del horario de atención y, si no pueden reservar en ese momento, siguen buscando en otro sitio.",
      "solution": "La web de GUÁRDALO enseña los tamaños disponibles con su precio y deja reservar en línea: el cliente elige el tamaño, firma el contrato desde el móvil y paga el primer mes. El trastero queda guardado mientras completa el pago.",
      "result": "Las reservas entran también de noche y en fin de semana, con el contrato firmado y el primer pago hecho, sin llamadas ni papeles.",
      "images": [],
      "metric": { "value": "[cifra]", "label": "de las altas entran por la reserva online" },
      "featureSlug": "reserva-online",
      "timeRows": []
    },
    {
      "key": "accesos",
      "enabled": true,
      "title": "El acceso, con el código de cada inquilino",
      "challenge": "Entregar y recoger llaves o tarjetas obliga a quedar con cada cliente y deja el control en manos de quien las tenga.",
      "solution": "Cuando el contrato está firmado y pagado, TrasterOS emite el código de acceso del inquilino, que lo tiene siempre en su área de clientes. Si deja de pagar, el acceso se corta según la regla que ha elegido el centro y vuelve en cuanto paga. Cada entrada queda registrada.",
      "result": "Los inquilinos entran a su trastero sin esperar a nadie y el centro sabe quién ha entrado y cuándo.",
      "images": [],
      "metric": null,
      "featureSlug": "control-de-accesos",
      "timeRows": []
    },
    {
      "key": "facturas",
      "enabled": true,
      "title": "Facturas y contratos sin papeleo",
      "challenge": "Preparar cada mes las facturas, numerarlas bien y guardar los contratos firmados lleva horas y es fácil equivocarse.",
      "solution": "Los contratos se firman electrónicamente y quedan guardados con su copia en PDF. Cada mes TrasterOS genera las facturas de alquiler de los contratos activos con su numeración y, con Veri*Factu activado, las envía a la AEAT. El inquilino recibe cada factura por correo y la tiene en su área de clientes.",
      "result": "La facturación del mes deja de ser una tarea manual, y la asesoría recibe la exportación con las facturas y los cobros.",
      "images": [],
      "metric": { "value": "[cifra]", "label": "facturas al mes emitidas sin intervención" },
      "featureSlug": "facturacion-veri-factu",
      "timeRows": []
    },
    {
      "key": "impagos",
      "enabled": true,
      "title": "Impagos controlados desde el primer recibo",
      "challenge": "Perseguir recibos pendientes, recordar a cada inquilino y decidir cuándo actuar quita tiempo y genera tensiones.",
      "solution": "Los cobros se hacen con la tarjeta guardada o por domiciliación y, si un recibo falla, TrasterOS lo reintenta y envía los recordatorios en los plazos que ha fijado el centro. En «Deudores» se ve quién debe, cuánto y desde cuándo, con el siguiente paso de cada caso.",
      "result": "El equipo solo interviene en los casos que lo necesitan y cada impago sigue el mismo procedimiento.",
      "images": [],
      "metric": { "value": "[cifra]", "label": "de las facturas cobradas en plazo" },
      "featureSlug": "gestion-de-impagos",
      "timeRows": []
    },
    {
      "key": "ocupacion",
      "enabled": true,
      "title": "La ocupación, siempre a la vista",
      "challenge": "Sin datos al día, decidir precios u ofertas para los tamaños que no se alquilan es ir a ciegas.",
      "solution": "El resumen de TrasterOS enseña la ocupación del centro, lo facturado y lo cobrado en el mes, las altas, las bajas y los tamaños que llevan más tiempo libres. Las sugerencias de precio comparan cada tamaño con el mercado, y el centro decide si las aplica.",
      "result": "Las decisiones sobre precios y ofertas se toman con las cifras del propio centro.",
      "images": [],
      "metric": { "value": "[cifra]", "label": "de ocupación" },
      "featureSlug": null,
      "timeRows": []
    },
    {
      "key": "tiempo",
      "enabled": true,
      "title": "Menos horas de gestión cada mes",
      "challenge": "Facturar, cobrar, contestar dudas y preparar contratos ocupaba buena parte de la semana.",
      "solution": "Con las reservas, los contratos, las facturas, los cobros, los recordatorios y los accesos automatizados, el trabajo diario se concentra en «Hoy»: lo que hay que hacer en el día y nada más.",
      "result": "Según la estimación del propio centro, ahorra unas [cifra] horas de gestión al mes, que dedica a atender a sus clientes.",
      "images": [],
      "metric": null,
      "featureSlug": null,
      "timeRows": []
    }
  ]$json$::jsonb,
  'GUÁRDALO: caso de éxito con TrasterOS',
  'Cómo gestiona GUÁRDALO su centro de trasteros con TrasterOS: reservas online, contratos firmados, facturas, cobros, accesos y ocupación.'
)
ON CONFLICT ("slug") DO NOTHING;
