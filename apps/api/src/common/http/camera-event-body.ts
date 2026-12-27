import { json, type NextFunction, type Request, type Response } from 'express';

/**
 * Un evento de cámara o alarma trae su captura en base64: el esquema admite
 * 12.000.000 de caracteres en `imageBase64`, más el resto de campos.
 */
export const CAMERA_EVENT_BODY_LIMIT = '13mb';

/** Lo que admite Express por defecto; hasta aquí no hace falta mirar el token. */
const DEFAULT_BODY_BYTES = 100 * 1024;

/**
 * Lector del cuerpo de la ingesta de cámaras: solo un `X-Camera-Token` de un
 * equipo activo puede enviar más de 100 KB, y se comprueba antes de leer nada.
 * El resto sigue con el límite general y lo rechaza el controlador (que vuelve
 * a comprobar el token).
 */
export function cameraEventBodyParser(isKnownToken: (token: string) => Promise<boolean>) {
  const parser = json({ limit: CAMERA_EVENT_BODY_LIMIT });

  return (req: Request, res: Response, next: NextFunction): void => {
    const token = req.headers['x-camera-token'];
    // Sin `Content-Length` (envío troceado) no se sabe cuánto ocupa.
    const length = Number(req.headers['content-length'] ?? Number.NaN);
    if (req.method !== 'POST' || typeof token !== 'string' || length <= DEFAULT_BODY_BYTES) {
      return next();
    }
    isKnownToken(token)
      .then((known) => (known ? parser(req, res, next) : next()))
      .catch(next);
  };
}
