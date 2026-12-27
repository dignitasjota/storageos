-- El reconocimiento facial está retirado: ningún extra que active esa función se
-- puede contratar, tenga el identificador que tenga. No cambia las contratadas.
UPDATE "subscription_addons" SET "is_active" = false WHERE "feature" = 'facial_access';
