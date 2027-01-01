-- De qué usuario del equipo es un acceso, para retirarlo al desactivarlo. Aditiva.
SET lock_timeout = '5s';
ALTER TABLE "access_credentials" ADD COLUMN IF NOT EXISTS "user_id" UUID;
