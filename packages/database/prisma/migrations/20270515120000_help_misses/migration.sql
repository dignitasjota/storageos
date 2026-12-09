-- Guías de ayuda: lo que los tenants buscan y no encuentran. Una fila por
-- (tipo, texto normalizado) con un contador: sin tenant ni usuario, solo qué guía
-- escribir después. Tabla global (sin tenant).
CREATE TABLE "platform_help_misses" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  -- search = búsqueda de /help sin resultado; route = «?» en una pantalla sin guía
  -- (o petición de guía); assistant = el asistente no encontró guía.
  "kind" TEXT NOT NULL,
  -- Texto normalizado (sin tildes ni mayúsculas): clave de agrupación.
  "key" TEXT NOT NULL,
  -- Cómo lo escribió la primera vez.
  "query" TEXT NOT NULL,
  "count" INTEGER NOT NULL DEFAULT 1,
  -- Veces que alguien ha pulsado «Pedir una guía».
  "requested_count" INTEGER NOT NULL DEFAULT 0,
  "first_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  -- El super admin lo da por atendido (vuelve a salir si se repite).
  "resolved_at" TIMESTAMPTZ(6),
  CONSTRAINT "platform_help_misses_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "platform_help_misses_kind_check" CHECK ("kind" IN ('search', 'route', 'assistant'))
);
CREATE UNIQUE INDEX "platform_help_misses_kind_key_key" ON "platform_help_misses"("kind", "key");
CREATE INDEX "platform_help_misses_last_seen_idx" ON "platform_help_misses"("last_seen_at");
REVOKE ALL ON "platform_help_misses" FROM storageos_app;
