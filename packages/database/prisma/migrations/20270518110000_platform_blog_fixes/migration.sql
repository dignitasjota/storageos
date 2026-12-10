-- Blog de TrasterOS: «Actualizada el» solo cambia cuando cambia lo que se lee.
ALTER TABLE "platform_blog_posts" ADD COLUMN "content_updated_at" TIMESTAMPTZ(6);
-- Lo que ya había conserva la fecha que se venía enseñando.
UPDATE "platform_blog_posts" SET "content_updated_at" = "updated_at";

-- Quien marcó «quiero recibir novedades» en el formulario: cuándo lo hizo.
ALTER TABLE "platform_contact_messages" ADD COLUMN "marketing_consent_at" TIMESTAMPTZ(6);
