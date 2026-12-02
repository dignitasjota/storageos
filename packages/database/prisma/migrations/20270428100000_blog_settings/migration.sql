-- Ajustes del blog del negocio: la llamada a la acción del final de todas las
-- entradas y la barra fija del móvil. NULL = los de por defecto
-- («¿Necesitas un trastero?» → reserva, con la barra activada).
ALTER TABLE "tenants" ADD COLUMN "blog_settings" JSONB;
