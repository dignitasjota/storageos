-- El bloqueo automático de IP reincidentes pasa a venir encendido. Solo cambia
-- el valor de partida: unos ajustes ya guardados no se tocan.
ALTER TABLE "platform_security_settings" ALTER COLUMN "auto_block_enabled" SET DEFAULT true;
