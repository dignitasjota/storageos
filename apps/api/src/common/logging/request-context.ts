import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

import { isInternalHttpRequest } from '../http/internal-request';

import type { NextFunction, Request, Response } from 'express';
import type { IncomingMessage } from 'node:http';

/**
 * Identificador de petición: cada petición tiene uno, sale en la cabecera
 * `X-Request-Id` (y en el mensaje de un error 500), acompaña a todas sus líneas
 * del registro y viaja a los trabajos de las colas que encola.
 *
 * Es un almacén aparte del `AsyncContextService` a propósito: aquel decide con
 * qué negocio consulta `PrismaService`; este solo sirve para el registro.
 */
export interface LogStore {
  requestId?: string | undefined;
  /** La petición: el negocio y el usuario se leen de ella cuando los guards ya han pasado. */
  req?: RequestWithActor | undefined;
  tenantId?: string | undefined;
  userId?: string | undefined;
  customerId?: string | undefined;
  queue?: string | undefined;
  jobId?: string | undefined;
}

type RequestWithActor = IncomingMessage & {
  id?: unknown;
  user?: { sub?: string; tenantId?: string } | undefined;
  apiKey?: { tenantId?: string } | undefined;
};

export const logStore = new AsyncLocalStorage<LogStore>();

const VALID_ID = /^[A-Za-z0-9_-]{8,64}$/;

export function newRequestId(): string {
  return randomBytes(8).toString('hex');
}

/** Para sumar al registro el inquilino de una sesión del área de clientes. */
export function setLogActor(actor: { tenantId?: string; customerId?: string }): void {
  const store = logStore.getStore();
  if (store) Object.assign(store, actor);
}

/** Los campos que acompañan a cada línea del registro (`mixin` de pino). */
export function logContext(): Record<string, string> {
  const store = logStore.getStore();
  if (!store) return {};
  return compact({
    ...actorOf(store.req),
    requestId: store.requestId,
    tenantId: store.tenantId ?? actorOf(store.req).tenantId,
    customerId: store.customerId,
    queue: store.queue,
    jobId: store.jobId,
    ...(store.userId ? { userId: store.userId } : {}),
  });
}

/** Para la línea de «petición terminada», que se escribe ya fuera del contexto. */
export function requestLogFields(req: IncomingMessage): Record<string, string> {
  const r = req as RequestWithActor;
  return compact({ requestId: typeof r.id === 'string' ? r.id : undefined, ...actorOf(r) });
}

function actorOf(req: RequestWithActor | undefined): { tenantId?: string; userId?: string } {
  return compact({
    tenantId: req?.user?.tenantId ?? req?.apiKey?.tenantId,
    userId: req?.user?.sub,
  });
}

function compact(fields: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(fields).filter((e): e is [string, string] => typeof e[1] === 'string'),
  );
}

/**
 * Antes que nada (también que los lectores del cuerpo): pone el identificador.
 * Uno recibido de fuera solo se respeta si viene de nuestro web
 * (`INTERNAL_API_TOKEN`); si no, cualquiera podría mezclar sus líneas con otras.
 */
export function assignRequestId(internalToken: string | undefined) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const sent = req.headers['x-request-id'];
    const id =
      typeof sent === 'string' && VALID_ID.test(sent) && isInternalHttpRequest(req, internalToken)
        ? sent
        : newRequestId();
    (req as { id?: unknown }).id = id;
    res.setHeader('X-Request-Id', id);
    next();
  };
}

/** Después de los lectores del cuerpo (perderían el contexto): abre el almacén. */
export function requestContextMiddleware(
  req: IncomingMessage,
  _res: unknown,
  next: () => void,
): void {
  const id = (req as { id?: unknown }).id;
  logStore.run({ requestId: typeof id === 'string' ? id : undefined, req }, next);
}
