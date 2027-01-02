import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { ZodError } from 'zod';

import { logContext } from '../logging/request-context';
import { sanitizeUrl } from '../logging/sanitize';

import { GENERIC_VALIDATION_MESSAGES, readableValidationMessage } from './validation-message';

import type { Request, Response } from 'express';

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

function requestIdOf(request: Request): string | undefined {
  const id = (request as { id?: unknown }).id;
  return typeof id === 'string' ? id : undefined;
}

function statusText(status: number): string {
  return STATUS_TEXT[status] ?? HttpStatus[status] ?? 'Error';
}

interface NormalizedError {
  statusCode: number;
  error: string;
  message: string;
  details?: unknown;
  /** Codigo semantico opcional (p.ej. `email_not_verified`, `account_disabled`). */
  code?: string;
}

/**
 * Errores del lector del cuerpo (`body-parser`/`raw-body`): son de la petición,
 * no del servidor. Llegan como `http-errors` con `type` y `status`; antes
 * acababan en un 500 «Error interno del servidor» (y en Sentry). El caso real:
 * una firma dibujada que pasaba del tamaño admitido. (Un JSON roto ya llega
 * como 400: Nest convierte el `SyntaxError` antes de este filtro.)
 */
export function bodyParserError(exception: unknown): NormalizedError | null {
  if (!exception || typeof exception !== 'object' || exception instanceof HttpException) {
    return null;
  }
  const e = exception as { type?: unknown; status?: unknown; expose?: unknown };
  if (typeof e.type !== 'string' || typeof e.status !== 'number') return null;
  if (e.status < 400 || e.status >= 500) return null;
  switch (e.type) {
    case 'entity.too.large':
      return {
        statusCode: HttpStatus.PAYLOAD_TOO_LARGE,
        error: 'Payload Too Large',
        message:
          'Lo que has enviado ocupa demasiado. Si es una firma dibujada, bórrala y vuelve a firmar con un trazo más sencillo.',
        code: 'payload_too_large',
      };
    case 'encoding.unsupported':
    case 'charset.unsupported':
      return {
        statusCode: HttpStatus.UNSUPPORTED_MEDIA_TYPE,
        error: 'Unsupported Media Type',
        message: 'El formato del contenido enviado no se admite.',
        code: 'unsupported_body',
      };
    default:
      if (e.expose !== true) return null;
      return {
        statusCode: e.status,
        error: statusText(e.status),
        message: 'El contenido enviado no es válido.',
        code: 'invalid_body',
      };
  }
}

/**
 * Filtro global: convierte cualquier excepcion en una respuesta JSON con la
 * envoltura definida en docs/API.md.
 *
 *   {
 *     "statusCode": 400,
 *     "error": "Bad Request",
 *     "message": "Email: no es válido",
 *     "details": [...],
 *     "code": "email_not_verified"   // opcional
 *   }
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const normalized = this.normalize(exception);

    if (normalized.statusCode >= 500) {
      this.logger.error(
        `${request.method} ${sanitizeUrl(request.url)} -> ${normalized.statusCode}: ${normalized.message}`,
        exception instanceof Error ? exception.stack : undefined,
      );
      // Errores inesperados a Sentry (no-op sin SENTRY_DSN). Los 4xx son
      // flujo de negocio y no se reportan.
      Sentry.captureException(exception, {
        tags: logContext(),
        extra: { method: request.method, url: sanitizeUrl(request.url) },
      });
    }

    // Con un fallo del servidor el usuario ve un código con el que buscarlo en
    // el registro; los demás errores no cambian.
    const requestId = normalized.statusCode >= 500 ? requestIdOf(request) : undefined;

    if (normalized.code === 'database_busy') response.setHeader('Retry-After', '5');
    response.status(normalized.statusCode).json({
      statusCode: normalized.statusCode,
      error: normalized.error,
      message:
        requestId && normalized.statusCode === HttpStatus.INTERNAL_SERVER_ERROR
          ? `${normalized.message} (código: ${requestId})`
          : normalized.message,
      ...(requestId ? { requestId } : {}),
      ...(normalized.details ? { details: normalized.details } : {}),
      ...(normalized.code ? { code: normalized.code } : {}),
    });
  }

  private normalize(exception: unknown): NormalizedError {
    if (exception instanceof ZodError) {
      return {
        statusCode: HttpStatus.BAD_REQUEST,
        error: 'Bad Request',
        message: readableValidationMessage(exception.issues) ?? 'Revisa los datos del formulario',
        details: exception.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      };
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      if (typeof body === 'string') {
        return {
          statusCode: status,
          error: statusText(status),
          message: body,
        };
      }
      const obj = body as {
        message?: string | string[];
        error?: string;
        details?: unknown;
        errors?: unknown;
        code?: string;
      };
      // nestjs-zod expone los issues en `errors`; los normalizamos a `details`.
      const details = obj.details ?? obj.errors;
      const message = Array.isArray(obj.message)
        ? obj.message.join('; ')
        : (obj.message ?? 'Error');
      return {
        statusCode: status,
        error: obj.error ?? statusText(status),
        message: GENERIC_VALIDATION_MESSAGES.has(message)
          ? (readableValidationMessage(details) ?? 'Revisa los datos del formulario')
          : message,
        ...(details ? { details } : {}),
        ...(obj.code ? { code: obj.code } : {}),
      };
    }

    const bodyError = bodyParserError(exception);
    if (bodyError) return bodyError;

    // Errores de Prisma que son de la petición, no del servidor (un registro que
    // otro usa, uno que ya no existe): 409/404 en vez de un 500 crudo.
    const prismaCode = (exception as { code?: unknown } | null)?.code;
    if (
      exception instanceof Error &&
      exception.constructor.name === 'PrismaClientKnownRequestError' &&
      typeof prismaCode === 'string'
    ) {
      if (prismaCode === 'P2003') {
        return {
          statusCode: HttpStatus.CONFLICT,
          error: statusText(HttpStatus.CONFLICT),
          message: 'No se puede borrar o cambiar: hay otros datos que dependen de este registro',
          code: 'record_in_use',
        };
      }
      // Sin conexión libre o transacción que no llegó a tiempo: pasajero.
      if (prismaCode === 'P2024' || prismaCode === 'P2028') {
        return {
          statusCode: HttpStatus.SERVICE_UNAVAILABLE,
          error: statusText(HttpStatus.SERVICE_UNAVAILABLE),
          message: 'Hay mucha carga ahora mismo. Vuelve a intentarlo en unos segundos.',
          code: 'database_busy',
        };
      }
      if (prismaCode === 'P2025') {
        return {
          statusCode: HttpStatus.NOT_FOUND,
          error: statusText(HttpStatus.NOT_FOUND),
          message: 'No encontrado',
          code: 'not_found',
        };
      }
    }

    return {
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      error: statusText(HttpStatus.INTERNAL_SERVER_ERROR),
      message: 'Error interno del servidor',
    };
  }
}
