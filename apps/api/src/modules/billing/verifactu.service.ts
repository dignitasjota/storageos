import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import QRCode from 'qrcode';

import { PrismaAdminService } from '../database/prisma-admin.service';

import {
  AEAT_CLIENT,
  type AeatClient,
  type GetStatusResult,
  type SendBatchResult,
  type SendInvoiceResult,
} from './aeat-client';
import { faultAsLineError } from './aeat-client/submission-response';
import { formatSpanishDate } from './aeat-client/verifactu-xml-builder';
import { PENDING_RECORD_WHERE, VerifactuDispatcher } from './verifactu-dispatcher.service';
import {
  ALONE_RETEST_MS,
  DEFAULT_WAIT_SECONDS,
  emitterKey,
  MAX_RECORDS_PER_SUBMISSION,
  retryDelayMs,
  SEND_LEASE_MS,
  sendableAt,
} from './verifactu-flow';
import { computeAltaHash } from './verifactu-hash';
import { VerifactuRecordsService } from './verifactu-records.service';

import type { Env } from '../../config/env.schema';
import type { AeatStatus, Invoice, Prisma, VerifactuEmitter } from '@storageos/database';

/** Envíos seguidos de un emisor en una vuelta (con 1.000 registros acumulados cada vez). */
const MAX_BATCHES_PER_RUN = 5;

/** Lo que ha hecho una vuelta de `sendPending`. */
export interface SendPendingResult {
  /** Envíos hechos (o intentados) en esta vuelta. */
  submissions: number;
  /** Registros que llevaban. */
  records: number;
  /** Queda algo pendiente y sale a esta hora (ya programado). */
  nextRunAt: Date | null;
  /** Otro proceso estaba enviando lo de este emisor. */
  busy?: boolean;
}

/** Lo que lleva un envío. */
interface PendingBatch {
  ids: string[];
  incident: boolean;
  /** Es parte de la búsqueda del registro que tumba el lote. */
  searching?: boolean;
}

/** Lo que cambia un envío en la búsqueda del registro que tumba el lote. */
interface IsolationStep {
  results: Record<string, SendInvoiceResult>;
  emitter: Prisma.VerifactuEmitterUpdateInput;
  /** Se ha apartado el registro: el emisor sigue con normalidad. */
  setAside?: boolean;
  /** Espera hasta el siguiente envío (son otros registros, no una repetición). */
  retryInMs?: number;
}

const BATCH_MODE = { isolatingSince: null, isolationOkAt: null, isolationSpan: null };

function toAeatStatus(status: SendInvoiceResult['status'] | GetStatusResult['status']): AeatStatus {
  return status === 'accepted'
    ? 'accepted'
    : status === 'accepted_with_warnings'
      ? 'accepted_with_warnings'
      : status === 'rejected'
        ? 'rejected'
        : 'error';
}

/**
 * Veri*Factu (RD 1007/2023, Orden HAC/1177/2024).
 *
 * - **Registros** (`VerifactuRecordsService`): el alta de cada factura, sus
 *   subsanaciones y su anulación, con la huella oficial encadenada por emisor.
 * - **QR** con la URL de cotejo de la AEAT (pruebas o producción según
 *   `AEAT_MODE`) y la fecha en DD-MM-AAAA.
 * - **Envío** (cola `verifactu`, `sendPending`): por emisor, en lotes de hasta
 *   1.000 registros en el orden de su cadena, esperando entre un envío y otro
 *   lo que diga la AEAT (art. 16.2 de la Orden). Lo que no llegó se repite con
 *   espera creciente, como mucho cada hora, y sale marcado como incidencia
 *   (art. 16.4); si un envío anterior sí llegó, la AEAT contesta «duplicado»
 *   con lo que tiene y se toma eso. Si la AEAT devuelve un lote entero por su
 *   contenido (SoapFault), se parte por la mitad hasta encontrar y apartar el
 *   que lo provoca (`isolationStep`). Con la baja programada, cada envío lleva
 *   la renuncia (`FechaFinVeriFactu`, art. 17.3).
 */
@Injectable()
export class VerifactuService {
  private readonly logger = new Logger(VerifactuService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    @Inject(AEAT_CLIENT) private readonly aeat: AeatClient,
    private readonly config: ConfigService<Env, true>,
    private readonly dispatcher: VerifactuDispatcher,
    private readonly records: VerifactuRecordsService,
  ) {}

  /** Envío real a la AEAT (pruebas o producción): exige datos fiscales completos. */
  get realMode(): boolean {
    return this.config.get('AEAT_MODE', { infer: true }) !== 'stub';
  }

  /**
   * Construye el QR AEAT. En Fase 4 usamos el endpoint generico de
   * cotejo de AEAT con los campos clave. En Fase 8, una vez recibido el
   * CSV, sustituye este QR por el oficial.
   */
  async buildQrDataUrl(args: {
    tenantTaxId: string;
    invoiceNumber: string;
    issueDate: Date;
    total: number;
  }): Promise<string> {
    // URL de cotejo de la AEAT: pruebas o producción según el modo.
    const base =
      this.config.get('AEAT_MODE', { infer: true }) === 'production'
        ? 'https://www2.agenciatributaria.gob.es/wlpl/TIKE-CONT/ValidarQR'
        : 'https://prewww2.aeat.es/wlpl/TIKE-CONT/ValidarQR';
    const url = new URL(base);
    url.searchParams.set('nif', args.tenantTaxId || 'PENDIENTE');
    url.searchParams.set('numserie', args.invoiceNumber);
    url.searchParams.set('fecha', formatSpanishDate(args.issueDate));
    url.searchParams.set('importe', args.total.toFixed(2));
    // Nivel M (art. 21). Se imprime a 34 mm: con 440 px sale bien definido.
    const qrPng = await QRCode.toDataURL(url.toString(), {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 440,
    });
    return qrPng;
  }

  /**
   * Envía lo pendiente de un emisor (el negocio o un propietario): lotes de
   * hasta 1.000 registros, en el orden de su cadena, y esperando entre uno y
   * otro lo que pida la AEAT (o a juntar 1.000). Lo llama el trabajo de la
   * cola; si aún no toca, deja programado el siguiente.
   */
  async sendPending(tenantId: string, ownerId: string | null): Promise<SendPendingResult> {
    const out: SendPendingResult = { submissions: 0, records: 0, nextRunAt: null };
    const first = await this.pendingBatch(tenantId, ownerId, new Set());
    if (first.ids.length === 0) {
      // Nada por enviar: si se buscaba un registro, ya no está.
      await this.admin.verifactuEmitter.updateMany({
        where: { tenantId, ownerId, isolatingSince: { not: null } },
        data: BATCH_MODE,
      });
      return out;
    }
    const emitter = await this.ensureEmitter(tenantId, ownerId);
    const at = sendableAt(emitter, emitter.isolatingSince ? 1 : first.ids.length);
    if (at && at.getTime() > Date.now()) {
      out.nextRunAt = await this.dispatcher.schedule(tenantId, ownerId);
      return out;
    }

    // Dos envíos del mismo emisor nunca van a la vez (el orden de la cadena).
    const leased = await this.admin.verifactuEmitter.updateMany({
      where: { id: emitter.id, OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }] },
      data: { leaseUntil: new Date(Date.now() + SEND_LEASE_MS) },
    });
    if (leased.count === 0) {
      out.busy = true;
      out.nextRunAt = await this.dispatcher.schedule(tenantId, ownerId, {
        notBefore: new Date(Date.now() + 30_000),
      });
      return out;
    }

    let followUp = false;
    const attempted = new Set<string>();
    try {
      // Tras un fallo, todo lo pendiente salió tarde por la incidencia: va
      // marcado (Incidencia=S), también lo que se emitió mientras tanto.
      if (emitter.consecutiveFailures > 0) await this.markIncident(tenantId, ownerId);
      for (let batch = 0; ; batch++) {
        const state = await this.admin.verifactuEmitter.findUniqueOrThrow({
          where: { id: emitter.id },
        });
        const next = await this.nextBatch(state, attempted);
        if (next.ids.length === 0) break;
        const when = sendableAt(state, next.ids.length);
        if ((when && when.getTime() > Date.now()) || batch >= MAX_BATCHES_PER_RUN) {
          followUp = true;
          break;
        }
        for (const id of next.ids) attempted.add(id);
        // Cada lote puede tardar lo que tarde la AEAT: se renueva la reserva.
        await this.admin.verifactuEmitter.update({
          where: { id: emitter.id },
          data: { leaseUntil: new Date(Date.now() + SEND_LEASE_MS) },
        });
        const ok = await this.sendBatch(state, next);
        out.submissions += 1;
        out.records += next.ids.length;
        if (!ok) {
          followUp = true;
          break;
        }
      }
    } finally {
      await this.admin.verifactuEmitter.updateMany({
        where: { id: emitter.id },
        data: { leaseUntil: null },
      });
    }
    if (followUp) out.nextRunAt = await this.dispatcher.schedule(tenantId, ownerId);
    return out;
  }

  /**
   * Registros por enviar del emisor, en el orden de su cadena (como mucho
   * 1.000). Los retrasados por una incidencia y los demás no van juntos: la
   * marca de la cabecera vale para todo el envío.
   */
  private async pendingBatch(
    tenantId: string,
    ownerId: string | null,
    exclude: ReadonlySet<string>,
  ): Promise<PendingBatch> {
    const rows = await this.admin.verifactuRecord.findMany({
      where: {
        tenantId,
        ownerId,
        ...PENDING_RECORD_WHERE,
        ...(exclude.size > 0 ? { id: { notIn: [...exclude] } } : {}),
      },
      orderBy: { chainSeq: 'asc' },
      take: MAX_RECORDS_PER_SUBMISSION,
      select: { id: true, incident: true },
    });
    return this.sameIncident(rows);
  }

  /** Los primeros registros con la misma marca de incidencia. */
  private sameIncident(rows: readonly { id: string; incident: boolean }[]): PendingBatch {
    const incident = rows[0]?.incident ?? false;
    const end = rows.findIndex((r) => r.incident !== incident);
    return { ids: rows.slice(0, end < 0 ? rows.length : end).map((r) => r.id), incident };
  }

  /** El siguiente envío: un lote o, mientras se busca el que lo tumba, una parte. */
  private async nextBatch(
    state: VerifactuEmitter,
    attempted: ReadonlySet<string>,
  ): Promise<PendingBatch> {
    if (state.isolatingSince) {
      const part = await this.searchBatch(state, state.isolatingSince, attempted);
      if (part) return part;
      // Nada más que probar: vuelta a los lotes.
      await this.backToBatches(state);
    }
    return this.pendingBatch(state.tenantId, state.ownerId, attempted);
  }

  /** El siguiente envío de la búsqueda (ver `isolationStep`); null si no queda nada que probar. */
  private async searchBatch(
    state: VerifactuEmitter,
    since: Date,
    attempted: ReadonlySet<string>,
  ): Promise<PendingBatch | null> {
    const { tenantId, isolationOkAt: okAt } = state;
    const pending: Prisma.VerifactuRecordWhereInput = {
      ownerId: state.ownerId,
      ...PENDING_RECORD_WHERE,
      ...(attempted.size > 0 ? { id: { notIn: [...attempted] } } : {}),
    };
    const select = { id: true, incident: true };

    if (okAt) {
      // La AEAT acaba de procesar otro: ya se puede decidir sobre el sospechoso.
      const suspect = await this.admin.verifactuRecord.findFirst({
        where: { ...pending, tenantId, aloneFaultAt: { gte: since, lt: okAt } },
        orderBy: { aloneFaultAt: 'asc' },
        select,
      });
      if (suspect) return { ids: [suspect.id], incident: suspect.incident, searching: true };
    }
    // Con un sospechoso, basta uno suelto para saber si la AEAT procesa algo.
    const probing = !okAt && (await this.suspectCount(state, new Date())) > 0;
    // Los que no han fallado solos en esta búsqueda.
    const others = { ...pending, OR: [{ aloneFaultAt: null }, { aloneFaultAt: { lt: since } }] };
    const span = Math.min(
      state.isolationSpan ??
        (await this.admin.verifactuRecord.count({ where: { ...others, tenantId } })),
      MAX_RECORDS_PER_SUBMISSION,
    );
    const rows = await this.admin.verifactuRecord.findMany({
      where: { ...others, tenantId },
      orderBy: { chainSeq: 'asc' },
      take: probing ? 1 : Math.max(1, Math.ceil(span / 2)),
      select,
    });
    if (rows.length === 0) return null;
    const { ids, incident } = this.sameIncident(rows);
    return { ids, incident, searching: true };
  }

  /** Pendientes que fallaron solos en esta búsqueda, hasta ese momento. */
  private suspectCount(
    state: VerifactuEmitter,
    until: Date,
    where: Prisma.VerifactuRecordWhereInput = {},
  ): Promise<number> {
    return this.admin.verifactuRecord.count({
      where: {
        ...PENDING_RECORD_WHERE,
        ...where,
        tenantId: state.tenantId,
        ownerId: state.ownerId,
        aloneFaultAt: { gte: state.isolatingSince!, lte: until },
      },
    });
  }

  /** Registros que no han fallado solos hace poco. */
  private untested(): Prisma.VerifactuRecordWhereInput[] {
    return [
      { aloneFaultAt: null },
      { aloneFaultAt: { lt: new Date(Date.now() - ALONE_RETEST_MS) } },
    ];
  }

  private async backToBatches(state: VerifactuEmitter): Promise<void> {
    await this.admin.verifactuEmitter.updateMany({
      where: { id: state.id, tenantId: state.tenantId },
      data: BATCH_MODE,
    });
  }

  /**
   * La AEAT devuelve el mensaje entero (SoapFault) si un solo registro está mal
   * formado, y con él se quedaría sin enviar todo lo que el emisor emita
   * después. Tras un lote devuelto se busca el registro partiendo por la mitad,
   * en el orden de la cadena y con la misma espera entre envíos:
   *
   * - La mitad que falla lo contiene; si pasa, está en lo que queda.
   * - Uno que falla solo se aparta como rechazado (con «Corregir y volver a
   *   enviar» sale una subsanación) si el envío justo anterior sí se procesó:
   *   el resto del mensaje es válido. Lo demás vuelve a ir en lotes.
   * - Si el envío anterior también falló, es solo sospechoso: también fallaría
   *   si el problema fuera de la cabecera o del emisor. Salen otros, de uno en
   *   uno, hasta que la AEAT procese alguno, y se le vuelve a probar.
   * - Si el sospechoso pasa entonces, el fallo era general y ya está resuelto:
   *   vuelta a los lotes.
   * - Si fallan todos, no se aparta ninguno: se repite como hasta ahora.
   */
  private async isolationStep(
    state: VerifactuEmitter,
    batch: PendingBatch,
    result: SendBatchResult,
    now: Date,
  ): Promise<IsolationStep> {
    const same: IsolationStep = { results: result.results, emitter: {} };
    const fault = result.outcome === 'failed' && result.contentFault === true;
    const size = batch.ids.length;

    if (!batch.searching) {
      if (!fault) return same;
      if (size === 1) {
        await this.markAloneFault(state, batch.ids[0]!, now);
        return same;
      }
      const untested = await this.admin.verifactuRecord.count({
        where: { id: { in: batch.ids }, tenantId: state.tenantId, OR: this.untested() },
      });
      if (untested === 0) return same;
      return {
        ...same,
        emitter: { isolatingSince: now, isolationOkAt: null, isolationSpan: size },
        retryInMs: retryDelayMs(1),
      };
    }

    if (result.outcome === 'sent') {
      const suspects = await this.suspectCount(state, now);
      const passed = await this.suspectCount(state, now, { id: { in: batch.ids } });
      if (passed > 0) return { ...same, emitter: BATCH_MODE };
      const done = Object.values(result.results).filter((r) => r.status !== 'error').length;
      const span = state.isolationSpan === null ? null : state.isolationSpan - done;
      // Han pasado todos los del tramo: el fallo del lote no era de ninguno.
      if (span !== null && span <= 0 && suspects === 0) return { ...same, emitter: BATCH_MODE };
      return {
        ...same,
        emitter: { isolationOkAt: now, isolationSpan: span === null ? null : Math.max(1, span) },
      };
    }

    // Un registro que ni siquiera se puede armar tampoco para a los demás. No
    // ha salido nada: lo que se sabía de la AEAT sigue valiendo.
    if (size === 1 && result.outcome === 'not_sent' && result.message === 'no_records') {
      // No es sospechoso: se deja fuera de la búsqueda un tiempo.
      await this.markAloneFault(state, batch.ids[0]!, new Date(now.getTime() + ALONE_RETEST_MS));
      return {
        ...same,
        emitter:
          state.isolationSpan === null
            ? {}
            : { isolationSpan: Math.max(1, state.isolationSpan - 1) },
        retryInMs: retryDelayMs(1),
      };
    }

    // Un corte no dice nada de los registros, pero ya no se sabe si la AEAT
    // procesa los envíos: antes de apartar a nadie tiene que volver a hacerlo.
    if (!fault) return { ...same, emitter: { isolationOkAt: null } };

    if (size > 1) {
      return {
        ...same,
        emitter: { isolationOkAt: null, isolationSpan: size },
        retryInMs: retryDelayMs(1),
      };
    }

    const id = batch.ids[0]!;
    if (state.isolationOkAt) {
      const message = faultAsLineError(result.message);
      const moreSuspects = await this.suspectCount(state, state.isolationOkAt, { id: { not: id } });
      this.logger.warn(
        `[Verifactu ${this.aeat.mode}] tenant ${state.tenantId} emisor ${emitterKey(state.ownerId)}: ` +
          `registro ${id} apartado, la AEAT devuelve el envío que lo lleva: ${message}`,
      );
      return {
        results: {
          ...result.results,
          [id]: { status: 'rejected', message, raw: { isolated: true } },
        },
        // Otro que también falló solo antes de ese envío: se decide ahora.
        emitter: moreSuspects > 0 ? {} : BATCH_MODE,
        setAside: true,
      };
    }
    await this.markAloneFault(state, id, now);
    const tested = await this.suspectCount(state, now);
    return { ...same, retryInMs: retryDelayMs(tested) };
  }

  /** El registro salió solo y la AEAT devolvió el envío. */
  private async markAloneFault(state: VerifactuEmitter, id: string, at: Date): Promise<void> {
    await this.admin.verifactuRecord.updateMany({
      where: { id, tenantId: state.tenantId },
      data: { aloneFaultAt: at },
    });
  }

  /** Lo pendiente del emisor sale tarde por una incidencia técnica (art. 16.4). */
  private async markIncident(tenantId: string, ownerId: string | null): Promise<void> {
    await this.admin.verifactuRecord.updateMany({
      where: { tenantId, ownerId, ...PENDING_RECORD_WHERE, incident: false },
      data: { incident: true },
    });
  }

  private async ensureEmitter(tenantId: string, ownerId: string | null): Promise<VerifactuEmitter> {
    const where = { tenantId_emitterKey: { tenantId, emitterKey: emitterKey(ownerId) } };
    const found = await this.admin.verifactuEmitter.findUnique({ where });
    if (found) return found;
    try {
      return await this.admin.verifactuEmitter.create({
        data: { tenantId, ownerId, emitterKey: emitterKey(ownerId) },
      });
    } catch (err) {
      // Otro proceso lo acaba de crear.
      if ((err as { code?: string }).code === 'P2002') {
        return this.admin.verifactuEmitter.findUniqueOrThrow({ where });
      }
      throw err;
    }
  }

  /**
   * La renuncia que lleva cada envío mientras la baja esté programada (y el
   * año siguiente, para lo que salga en enero de diciembre; 4120 de la AEAT).
   */
  private async renunciaDate(tenantId: string): Promise<Date | null> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { verifactuEndDate: true },
    });
    const end = tenant?.verifactuEndDate ?? null;
    if (!end) return null;
    return end.getUTCFullYear() >= new Date().getUTCFullYear() - 1 ? end : null;
  }

  /**
   * Un envío y lo que deja: el resultado de cada registro, la constancia del
   * envío y el estado del emisor (la espera que pide la AEAT o, si falló, el
   * reintento). Devuelve false si hay que repetirlo.
   */
  private async sendBatch(state: VerifactuEmitter, batch: PendingBatch): Promise<boolean> {
    const { tenantId, ownerId } = state;
    const fechaFin = await this.renunciaDate(tenantId);
    const result = await this.aeat.sendBatch({
      tenantId,
      ownerId,
      recordIds: batch.ids,
      remision: { fechaFinVerifactu: fechaFin, incidencia: batch.incident },
    });
    const now = new Date();
    const step = await this.isolationStep(state, batch, result, now);
    const results = await this.resolveDuplicates(step.results);
    const list = Object.values(results);
    const accepted = list.filter(
      (r) => r.status === 'accepted' || r.status === 'accepted_with_warnings',
    ).length;
    const rejected = list.filter((r) => r.status === 'rejected').length;
    const went = result.outcome !== 'not_sent';

    const submission = went
      ? await this.admin.verifactuSubmission.create({
          data: {
            tenantId,
            ownerId,
            emitterTaxId: result.emitterTaxId,
            mode: this.aeat.mode,
            status: result.outcome === 'sent' ? (result.status ?? 'rejected') : 'error',
            csv: result.csv ?? null,
            waitSeconds: result.outcome === 'sent' ? (result.waitSeconds ?? null) : null,
            recordCount: result.recordCount,
            acceptedCount: accepted,
            rejectedCount: rejected,
            message: result.message?.slice(0, 500) ?? null,
            sentAt: now,
            fechaFinVerifactu: fechaFin,
            incident: batch.incident,
          },
          select: { id: true },
        })
      : null;
    await this.applyResults(tenantId, results, {
      sentAt: went ? now : null,
      submissionId: submission?.id ?? null,
    });

    // Un registro sin resultado claro se repite más tarde (los rechazados no:
    // es la decisión de la AEAT).
    const ok =
      step.setAside || (result.outcome === 'sent' && !list.some((r) => r.status === 'error'));
    // Lo que queda por enviar ya sale tarde: va como incidencia.
    if (!ok) await this.markIncident(tenantId, ownerId);
    const failures = ok ? 0 : state.consecutiveFailures + 1;
    const waitSeconds = result.waitSeconds ?? DEFAULT_WAIT_SECONDS;
    await this.admin.verifactuEmitter.update({
      where: { id: state.id },
      data: {
        ...(result.outcome === 'sent'
          ? { nextSendAt: new Date(now.getTime() + waitSeconds * 1000), waitSeconds }
          : {}),
        // Un envío sin respuesta pudo llegar: también cuenta para la espera.
        ...(result.outcome === 'failed'
          ? {
              nextSendAt: new Date(
                Math.max(
                  state.nextSendAt?.getTime() ?? 0,
                  now.getTime() + DEFAULT_WAIT_SECONDS * 1000,
                ),
              ),
            }
          : {}),
        consecutiveFailures: failures,
        retryAt: ok ? null : new Date(now.getTime() + (step.retryInMs ?? retryDelayMs(failures))),
        ...step.emitter,
        lastError: ok
          ? null
          : (result.message ?? list.find((r) => r.status === 'error')?.message ?? 'error').slice(
              0,
              500,
            ),
      },
    });
    this.logger.debug(
      `[Verifactu ${this.aeat.mode}] tenant ${tenantId} emisor ${emitterKey(ownerId)}: ` +
        `${result.outcome} ${result.recordCount} registros (${accepted} aceptados, ${rejected} rechazados)` +
        `${result.csv ? ` CSV=${result.csv}` : ''}${batch.incident ? ' incidencia' : ''}` +
        `${batch.searching ? ' búsqueda' : ''}${step.setAside ? ' apartado' : ''}` +
        `${fechaFin ? ` renuncia ${fechaFin.toISOString().slice(0, 10)}` : ''}`,
    );
    return ok;
  }

  /**
   * «Registro duplicado» sin el detalle de lo guardado: ya estaba en la AEAT
   * (llegó un envío anterior cuya respuesta se perdió) → su estado real.
   */
  private async resolveDuplicates(
    results: Record<string, SendInvoiceResult>,
  ): Promise<Record<string, SendInvoiceResult>> {
    const out = { ...results };
    const duplicated = Object.entries(results).filter(
      ([, r]) => r.status === 'rejected' && /\b3000\b/.test(r.message ?? ''),
    );
    if (duplicated.length === 0) return out;
    const rows = await this.admin.verifactuRecord.findMany({
      where: { id: { in: duplicated.map(([id]) => id) }, kind: 'alta' },
      select: { id: true, invoiceId: true },
    });
    for (const row of rows) {
      const known = await this.aeat.getStatus({ invoiceId: row.invoiceId });
      if (known.status === 'accepted' || known.status === 'accepted_with_warnings') {
        out[row.id] = {
          status: known.status,
          csv: known.csv ?? null,
          message: 'duplicate_already_registered',
        };
      }
    }
    return out;
  }

  /**
   * Guarda en cada registro su resultado (los que quedan igual, de una vez) y
   * lo pasa a su factura, que enseña el estado de su último registro.
   */
  private async applyResults(
    tenantId: string,
    results: Record<string, SendInvoiceResult>,
    ctx: { sentAt: Date | null; submissionId: string | null },
  ): Promise<void> {
    const groups = new Map<
      string,
      { ids: string[]; data: Prisma.VerifactuRecordUpdateManyMutationInput }
    >();
    for (const [recordId, r] of Object.entries(results)) {
      const status = toAeatStatus(r.status);
      const registered = status === 'accepted' || status === 'accepted_with_warnings';
      const data: Prisma.VerifactuRecordUpdateManyMutationInput = {
        status,
        ...(ctx.sentAt ? { sentAt: ctx.sentAt } : {}),
        ...(ctx.submissionId ? { submissionId: ctx.submissionId } : {}),
        // El CSV acredita la remisión de lo registrado; un duplicado sin CSV
        // conserva el que tenía.
        ...(registered ? (r.csv ? { csv: r.csv } : {}) : { csv: null }),
        response: {
          mode: this.aeat.mode,
          ...(ctx.submissionId ? { submissionId: ctx.submissionId } : {}),
          ...(r.message ? { message: r.message } : {}),
          ...(r.raw ?? {}),
        } as Prisma.InputJsonValue,
      };
      const key = JSON.stringify(data);
      const group = groups.get(key);
      if (group) group.ids.push(recordId);
      else groups.set(key, { ids: [recordId], data });
    }
    for (const g of groups.values()) {
      await this.admin.verifactuRecord.updateMany({
        where: { id: { in: g.ids }, tenantId },
        data: g.data,
      });
    }
    const invoices = await this.admin.verifactuRecord.findMany({
      where: { id: { in: Object.keys(results) }, tenantId },
      select: { invoiceId: true },
      distinct: ['invoiceId'],
    });
    await this.records.syncInvoices(
      this.admin,
      invoices.map((i) => i.invoiceId),
    );
  }

  /**
   * Consulta a la AEAT el estado de la factura y lo guarda en su último
   * registro si la respuesta lo aclara. Lo usan el cron que repasa lo que se
   * quedó sin respuesta y el botón «Consultar AEAT».
   *
   * Sin datos en la AEAT (`pending`) no se toca nada: se volverá a mirar.
   */
  async refreshStatus(invoiceId: string, tenantId: string): Promise<GetStatusResult> {
    const invoice = await this.admin.invoice.findUnique({
      where: { id: invoiceId },
      select: { id: true, tenantId: true, issuedBy: true },
    });
    if (!invoice || invoice.tenantId !== tenantId) {
      return { status: 'error', message: 'invoice_not_found' };
    }
    // Emitida por Holded: Holded la registra en la AEAT, no la app.
    if (invoice.issuedBy === 'holded') {
      return { status: 'error', message: 'issued_by_holded' };
    }
    const latest = await this.records.latest(this.admin, invoiceId);
    if (!latest) return { status: 'error', message: 'not_a_verifactu_record' };

    const result = await this.aeat.getStatus({ invoiceId });
    if (result.status === 'pending') {
      this.logger.debug(
        `[Verifactu ${this.aeat.mode}] refreshStatus(${invoiceId}) -> pending, no se actualiza BD`,
      );
      return result;
    }
    // La AEAT responde por la factura: «Anulado» confirma una anulación; si el
    // último registro es una anulación y la factura sigue dada de alta, la
    // anulación aún no ha llegado.
    const annulled = result.message === 'Anulado';
    if ((latest.kind === 'anulacion') !== annulled) return result;

    const status: AeatStatus = annulled ? 'accepted' : toAeatStatus(result.status);
    await this.admin.verifactuRecord.update({
      where: { id: latest.id },
      data: {
        status,
        ...(result.csv ? { csv: result.csv } : {}),
        response: {
          mode: this.aeat.mode,
          source: 'refresh_status',
          ...(result.message ? { message: result.message } : {}),
          ...(result.raw ?? {}),
        } as Prisma.InputJsonValue,
      },
    });
    await this.records.syncInvoices(this.admin, [invoiceId]);
    this.logger.debug(
      `[Verifactu ${this.aeat.mode}] refreshStatus(${invoiceId}) -> ${status}${result.csv ? ` CSV=${result.csv}` : ''}`,
    );
    return result;
  }

  /** Comprueba la huella de una factura ya emitida (auditoría). */
  verifyHash(args: {
    tenantTaxId: string;
    invoice: Pick<
      Invoice,
      | 'invoiceNumber'
      | 'issueDate'
      | 'invoiceType'
      | 'taxAmount'
      | 'total'
      | 'previousHash'
      | 'hash'
      | 'aeatRecordTimestamp'
    >;
  }): boolean {
    const i = args.invoice;
    if (!i.hash || !i.issueDate || !i.aeatRecordTimestamp) return false;
    return (
      computeAltaHash({
        emitterTaxId: args.tenantTaxId,
        invoiceNumber: i.invoiceNumber,
        issueDate: formatSpanishDate(i.issueDate),
        invoiceType: i.invoiceType,
        cuotaTotal: Number(i.taxAmount),
        importeTotal: Number(i.total),
        previousHash: i.previousHash,
        recordTimestamp: i.aeatRecordTimestamp,
      }) === i.hash.toUpperCase()
    );
  }
}
