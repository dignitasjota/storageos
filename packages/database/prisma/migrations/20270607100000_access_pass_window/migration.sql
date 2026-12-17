-- Un pase de un solo uso vale para todas las puertas durante un rato desde el primer uso.
ALTER TABLE "access_credentials" ADD COLUMN "first_used_at" TIMESTAMPTZ(6);
