import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { InjectQueue } from '@nestjs/bullmq';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  NPS_CONTINUOUS_EVERY_MONTHS,
  NPS_CONTINUOUS_FIRST_DAYS,
  NPS_LOW_SCORE_MAX,
  npsOneClickRow,
  npsScore,
  renderAdminEmail,
  type AnnouncementPreviewDto,
  type AnnouncementSegment,
  type CreateNpsSurveyInput,
  type NpsSurveyDetailDto,
  type NpsSurveyDto,
  type PublicNpsSurveyDto,
  type SubmitNpsResponseInput,
  type TenantFollowupDto,
  type UpdateNpsSurveySettingsInput,
} from '@storageos/shared';
import { Queue } from 'bullmq';

import { todayInTimezone } from '../../common/format';
import { platformNewsOptOutsFor } from '../../common/marketing/platform-news-opt-out';
import {
  platformUnsubscribeFooter,
  type PlatformUnsubscribeFooter,
} from '../../common/marketing/platform-unsubscribe';
import { unsubscribeKey } from '../../common/marketing/unsubscribe-token';
import { assertRecoveryWriteAllowed } from '../../common/recovery/recovery-charge-guard';
import { recoveryBlocksExternal } from '../../common/recovery/recovery-gate';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { JOB_EMAIL_SEND, QUEUE_EMAIL } from '../queues/queue-names';

import { AdminSegmentService } from './admin-segment.service';
import { AdminTenantFollowupsService } from './admin-tenant-followups.service';

import type { Env } from '../../config/env.schema';
import type { Prisma } from '@storageos/database';

type SurveyRow = Prisma.PlatformNpsSurveyGetPayload<{
  include: {
    responses: { select: { score: true; respondedAt: true; queuedAt: true; remindedAt: true } };
  };
}>;

/**
 * Encuestas de satisfacción (NPS) del super admin a los propietarios de los
 * tenants. Cada destinatario recibe un enlace firmado (sin sesión) para
 * puntuar de 0 a 10 y dejar un comentario.
 */
@Injectable()
export class PlatformNpsService {
  private readonly key: Buffer;
  private readonly webBaseUrl: string;
  private readonly apiBaseUrl: string;
  private readonly unsubKey: Buffer;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly segments: AdminSegmentService,
    private readonly followups: AdminTenantFollowupsService,
    @InjectQueue(QUEUE_EMAIL) private readonly emailQueue: Queue,
    config: ConfigService<Env, true>,
  ) {
    this.key = createHash('sha256')
      .update(`platform-nps:v1:${config.get('MASTER_ENCRYPTION_KEY', { infer: true })}`)
      .digest();
    this.webBaseUrl = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
    this.apiBaseUrl = config.get('API_BASE_URL', { infer: true }).replace(/\/+$/, '');
    this.unsubKey = unsubscribeKey(config.get('MASTER_ENCRYPTION_KEY', { infer: true }));
  }

  private unsubscribeFooter(userId: string): PlatformUnsubscribeFooter {
    return platformUnsubscribeFooter({
      key: this.unsubKey,
      webBaseUrl: this.webBaseUrl,
      apiBaseUrl: this.apiBaseUrl,
      userId,
    });
  }

  /**
   * El público de una encuesta: las mismas reglas que lo comercial (demo fuera,
   * exentas solo si se piden, cuentas sin activar fuera, baja de «novedades y
   * ofertas» y direcciones bloqueadas respetadas) y solo cuentas que pagan: las
   * pruebas terminadas sin pagar no entran.
   */
  private async audience(segment: AnnouncementSegment) {
    const { tenants, excluded } = await this.segments.resolveTenants(segment, {
      commercial: true,
      payingOnly: true,
    });
    const { recipients: found, unreachable } = await this.segments.recipientsWithExclusions(
      tenants,
      true,
    );
    const recipients = await this.segments.markBlocked(found);
    const sendable = recipients.filter((r) => !r.optedOut && !r.blocked && r.userId != null);
    return { tenants, excluded, unreachable, recipients, sendable };
  }

  /** Cuántos correos saldrían (sin enviar) y cuántos se quedan fuera y por qué. */
  async preview(segment: AnnouncementSegment): Promise<AnnouncementPreviewDto> {
    const a = await this.audience(segment);
    return {
      tenants: new Set(a.sendable.map((r) => r.tenantId)).size,
      recipients: a.sendable.length,
      optedOut: a.recipients.filter((r) => r.optedOut).length,
      blocked: a.recipients.filter((r) => !r.optedOut && r.blocked).length,
      demo: a.excluded.filter((e) => e.reason === 'demo').length,
      exempt: a.excluded.filter((e) => e.reason === 'exempt').length,
      notActivated: a.unreachable.filter((u) => u.reason === 'not_activated').length,
      noRecipient: a.unreachable.filter((u) => u.reason === 'no_recipient').length,
      sample: [...new Set(a.sendable.map((r) => r.tenantName))].slice(0, 10),
    };
  }

  // ── Panel admin ───────────────────────────────────────────────────────────

  async list(): Promise<NpsSurveyDto[]> {
    const rows = await this.admin.platformNpsSurvey.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        responses: { select: { score: true, respondedAt: true, queuedAt: true, remindedAt: true } },
      },
    });
    return rows.map((r) => this.toDto(r));
  }

  async detail(id: string): Promise<NpsSurveyDetailDto> {
    const row = await this.findOrThrow(id);
    const answers = await this.admin.platformNpsResponse.findMany({
      where: { surveyId: id, respondedAt: { not: null } },
      orderBy: { respondedAt: 'desc' },
      include: { tenant: { select: { name: true } } },
    });
    return {
      ...this.toDto(row),
      answers: answers.map((a) => ({
        id: a.id,
        tenantId: a.tenantId,
        tenantName: a.tenant.name,
        email: a.email,
        score: a.score ?? 0,
        comment: a.comment,
        respondedAt: a.respondedAt!.toISOString(),
        followupId: a.followupId,
        round: a.round,
      })),
    };
  }

  async create(input: CreateNpsSurveyInput, superAdminId: string): Promise<NpsSurveyDto> {
    const row = await this.admin.platformNpsSurvey.create({
      data: {
        name: input.name,
        question: input.question,
        segment: input.segment as unknown as Prisma.InputJsonValue,
        reminderDays: input.reminderDays ?? null,
        createdById: superAdminId,
      },
      include: {
        responses: { select: { score: true, respondedAt: true, queuedAt: true, remindedAt: true } },
      },
    });
    return this.toDto(row);
  }

  /**
   * Envía la encuesta a los propietarios del público (una vez por usuario).
   * La primera vez fija a los destinatarios (una fila por persona) y pasa la
   * encuesta a «Enviada» en una sola transacción, ANTES de encolar nada; el
   * correo de cada fila se encola con un id de trabajo fijo y se marca después.
   * Si el envío se corta (Redis, un reinicio), la encuesta queda «Enviada» con
   * destinatarios pendientes y volver a pulsar «Enviar» (reanudar) encola solo
   * los que faltan, sin duplicar.
   */
  async send(id: string): Promise<NpsSurveyDto> {
    assertRecoveryWriteAllowed('enviar la encuesta NPS');
    const survey = await this.findOrThrow(id);
    if (survey.status === 'closed') {
      throw new BadRequestException({
        code: 'survey_closed',
        message: 'La encuesta está cerrada: ya no se puede enviar.',
      });
    }
    if (survey.status === 'draft') {
      const a = await this.audience(survey.segment as unknown as AnnouncementSegment);
      if (a.sendable.length === 0) {
        throw new BadRequestException({
          code: 'announcement_no_recipients',
          message:
            a.recipients.length > 0
              ? 'Nadie de este público puede recibirla (de baja o con la dirección bloqueada). No se ha enviado.'
              : 'Este público no tiene a nadie a quien enviarla. No se ha enviado.',
        });
      }
      await this.admin.$transaction(async (tx) => {
        const claimed = await tx.platformNpsSurvey.updateMany({
          where: { id, status: 'draft' },
          data: { status: 'sent', sentAt: new Date() },
        });
        // Otra réplica o un doble clic la fijó antes: no se vuelve a crear nada.
        if (claimed.count === 0) return;
        await tx.platformNpsResponse.createMany({
          data: a.sendable.map((r) => ({
            surveyId: id,
            tenantId: r.tenantId,
            userId: r.userId,
            email: r.email,
          })),
          skipDuplicates: true,
        });
      });
    } else if (survey.responses.every((r) => r.queuedAt != null)) {
      throw new BadRequestException({
        code: 'survey_already_sent',
        message: 'La encuesta ya se envió a todos.',
      });
    }
    await this.enqueuePending(id);
    return this.toDto(await this.findOrThrow(id));
  }

  /** Encola el correo de cada destinatario pendiente (id de trabajo fijo: no se duplica). */
  private async enqueuePending(surveyId: string): Promise<void> {
    const survey = await this.admin.platformNpsSurvey.findUniqueOrThrow({
      where: { id: surveyId },
      select: { question: true },
    });
    const rows = await this.admin.platformNpsResponse.findMany({
      where: { surveyId, queuedAt: null, respondedAt: null },
      include: { user: { select: { fullName: true, isActive: true } } },
      orderBy: { createdAt: 'asc' },
    });
    if (rows.length === 0) return;
    // Quien se dio de baja entre la creación y un reintento ya no lo recibe.
    const optOuts = await platformNewsOptOutsFor(
      this.admin,
      rows.map((r) => r.email),
    );
    const skipped = rows.filter((r) => optOuts.has(r.email.toLowerCase()) || !r.userId);
    if (skipped.length > 0) {
      await this.admin.platformNpsResponse.deleteMany({
        where: { id: { in: skipped.map((r) => r.id) } },
      });
    }
    const skippedIds = new Set(skipped.map((r) => r.id));
    const question = this.plainQuestion(survey.question);
    const jobs = rows
      .filter((r) => !skippedIds.has(r.id))
      .map((r) => this.emailJob(r, question, 'first'));
    if (jobs.length > 0) {
      await this.emailQueue.addBulk(jobs);
      await this.admin.platformNpsResponse.updateMany({
        where: { id: { in: rows.filter((r) => !skippedIds.has(r.id)).map((r) => r.id) } },
        data: { queuedAt: new Date() },
      });
    }
  }

  /** La pregunta como texto: no se interpreta como Markdown en el correo. */
  private plainQuestion(q: string): string {
    return q
      .replace(/\*\*/g, '')
      .replace(/(^|\s)_|_(?=\s|$)/g, '$1')
      .replace(/\[/g, '(')
      .replace(/\]/g, ')');
  }

  /**
   * El correo de una respuesta: la pregunta, la fila de notas de 0 a 10 (un
   * clic registra la nota y lleva a la página para el comentario) y el botón.
   * El recordatorio lleva un trabajo y un asunto propios.
   */
  private emailJob(
    r: {
      id: string;
      email: string;
      tenantId: string;
      userId: string | null;
      user: { fullName: string | null } | null;
    },
    question: string,
    kind: 'first' | 'reminder',
  ) {
    const url = `${this.webBaseUrl}/nps/${this.token(r.id)}`;
    const name = r.user?.fullName?.trim().split(/\s+/)[0];
    const body = [
      `Hola${name ? `, ${name}` : ''}:`,
      '',
      ...(kind === 'reminder'
        ? ['Hace unos días te preguntamos algo y aún no hemos recibido tu respuesta:', '']
        : []),
      question,
      '',
      'Pulsa tu nota (0 = nada probable, 10 = muy probable):',
      '',
      npsOneClickRow(url),
      '',
      'Después podrás añadir un comentario si quieres. Te llevará un minuto y nos ayuda mucho a mejorar TrasterOS:',
      '',
      `[[boton: Contestar la encuesta | ${url}]]`,
      '',
      'Gracias,',
      'El equipo de TrasterOS',
    ].join('\n');
    const unsub = this.unsubscribeFooter(r.userId!);
    return {
      name: JOB_EMAIL_SEND,
      data: {
        to: r.email,
        kind: 'nps_survey',
        aboutTenantId: r.tenantId,
        subject:
          kind === 'reminder'
            ? 'Recordatorio: ¿qué tal te va con TrasterOS?'
            : '¿Qué tal te va con TrasterOS?',
        ...renderAdminEmail(body, unsub),
        headers: unsub.headers,
      },
      opts: { jobId: kind === 'reminder' ? `nps-rem-${r.id}` : `nps-${r.id}` },
    };
  }

  /** Recordatorio y encuesta continua de una encuesta ya enviada (no cerrada). */
  async updateSettings(id: string, input: UpdateNpsSurveySettingsInput): Promise<NpsSurveyDto> {
    const survey = await this.findOrThrow(id);
    if (survey.status === 'closed') {
      throw new BadRequestException({
        code: 'survey_closed',
        message: 'La encuesta está cerrada: ya no se pueden cambiar sus ajustes.',
      });
    }
    await this.admin.platformNpsSurvey.update({
      where: { id },
      data: {
        ...(input.reminderDays !== undefined ? { reminderDays: input.reminderDays } : {}),
        ...(input.continuous !== undefined ? { continuous: input.continuous } : {}),
      },
    });
    return this.toDto(await this.findOrThrow(id));
  }

  /**
   * Recordatorio único: a quien no ha respondido pasados `reminderDays` desde
   * que se le encoló el correo. Respeta bajas, direcciones bloqueadas y a quien
   * ya no está activo, y no vuelve a recordar a nadie.
   */
  async sendReminders(now = new Date()): Promise<number> {
    if (recoveryBlocksExternal()) return 0;
    const surveys = await this.admin.platformNpsSurvey.findMany({
      where: { status: 'sent', reminderDays: { not: null } },
      select: { id: true, question: true, reminderDays: true },
    });
    let sent = 0;
    for (const sv of surveys) {
      const before = new Date(now.getTime() - (sv.reminderDays ?? 0) * 86_400_000);
      const rows = await this.admin.platformNpsResponse.findMany({
        where: {
          surveyId: sv.id,
          respondedAt: null,
          remindedAt: null,
          queuedAt: { not: null, lte: before },
          userId: { not: null },
          tenant: { deletedAt: null, status: { not: 'cancelled' } },
          user: { isActive: true },
        },
        include: { user: { select: { fullName: true } } },
        take: 500,
      });
      if (rows.length === 0) continue;
      const optOuts = await platformNewsOptOutsFor(
        this.admin,
        rows.map((r) => r.email),
      );
      const suppressed = await this.admin.emailSuppression.findMany({
        where: { email: { in: rows.map((r) => r.email) }, tenantId: null, scope: 'all' },
        select: { email: true },
      });
      const blockedEmails = new Set(suppressed.map((x) => x.email));
      const ok = rows.filter(
        (r) => !optOuts.has(r.email.toLowerCase()) && !blockedEmails.has(r.email),
      );
      // Reserva primero: dos réplicas no recuerdan dos veces.
      const claimed: typeof ok = [];
      for (const r of ok) {
        const res = await this.admin.platformNpsResponse.updateMany({
          where: { id: r.id, remindedAt: null, respondedAt: null },
          data: { remindedAt: now },
        });
        if (res.count === 1) claimed.push(r);
      }
      // Los que no se pueden recordar se marcan para no volver a mirarlos.
      await this.admin.platformNpsResponse.updateMany({
        where: { id: { in: rows.filter((r) => !ok.includes(r)).map((r) => r.id) } },
        data: { remindedAt: now },
      });
      if (claimed.length === 0) continue;
      const question = this.plainQuestion(sv.question);
      await this.emailQueue.addBulk(claimed.map((r) => this.emailJob(r, question, 'reminder')));
      sent += claimed.length;
    }
    return sent;
  }

  /**
   * Encuesta continua: a cada propietario de una cuenta que paga, 30 días tras
   * el primer pago y después cada 6 meses. No duplica: nadie recibe otra ronda
   * si ya tiene una respuesta (de cualquier encuesta) creada en los últimos 6
   * meses ni si su ronda anterior de esta encuesta sigue reciente.
   */
  async runContinuous(now = new Date()): Promise<number> {
    if (recoveryBlocksExternal()) return 0;
    const surveys = await this.admin.platformNpsSurvey.findMany({
      where: { status: 'sent', continuous: true },
      select: { id: true, segment: true },
    });
    const firstCutoff = new Date(now.getTime() - NPS_CONTINUOUS_FIRST_DAYS * 86_400_000);
    const everyCutoff = new Date(now);
    everyCutoff.setUTCMonth(everyCutoff.getUTCMonth() - NPS_CONTINUOUS_EVERY_MONTHS);
    let created = 0;
    for (const sv of surveys) {
      const a = await this.audience(sv.segment as unknown as AnnouncementSegment);
      if (a.sendable.length === 0) continue;
      const tenantIds = [...new Set(a.sendable.map((r) => r.tenantId))];
      const firstPaid = await this.admin.tenantSubscriptionPayment.groupBy({
        by: ['tenantId'],
        where: { tenantId: { in: tenantIds }, status: 'paid', amount: { gt: 0 } },
        _min: { paidAt: true },
      });
      const old = new Set(
        firstPaid
          .filter((p) => p._min.paidAt && p._min.paidAt <= firstCutoff)
          .map((p) => p.tenantId),
      );
      const candidates = a.sendable.filter((r) => old.has(r.tenantId));
      if (candidates.length === 0) continue;
      const userIds = candidates.map((r) => r.userId!);
      const recent = await this.admin.platformNpsResponse.findMany({
        where: { userId: { in: userIds }, createdAt: { gt: everyCutoff } },
        select: { userId: true },
      });
      const blockedUsers = new Set(recent.map((x) => x.userId));
      const last = await this.admin.platformNpsResponse.groupBy({
        by: ['userId'],
        where: { surveyId: sv.id, userId: { in: userIds } },
        _max: { round: true },
      });
      const lastRound = new Map(last.map((l) => [l.userId, l._max.round ?? 0]));
      const data = candidates
        .filter((r) => !blockedUsers.has(r.userId))
        .map((r) => ({
          surveyId: sv.id,
          tenantId: r.tenantId,
          userId: r.userId,
          email: r.email,
          round: (lastRound.get(r.userId) ?? 0) + 1,
        }));
      if (data.length === 0) continue;
      const res = await this.admin.platformNpsResponse.createMany({ data, skipDuplicates: true });
      created += res.count;
      await this.enqueuePending(sv.id);
    }
    return created;
  }

  /** «Crear seguimiento» desde una respuesta baja: queda enlazado a ella. */
  async createFollowup(responseId: string, superAdminId: string): Promise<TenantFollowupDto> {
    const resp = await this.admin.platformNpsResponse.findUnique({
      where: { id: responseId },
      include: { survey: { select: { name: true } } },
    });
    if (!resp || resp.respondedAt == null || resp.score == null) {
      throw new NotFoundException({
        code: 'answer_not_found',
        message: 'Respuesta no encontrada',
      });
    }
    if (resp.score > NPS_LOW_SCORE_MAX) {
      throw new BadRequestException({
        code: 'answer_not_low',
        message: 'Solo se crean seguimientos de notas bajas (0 a 6).',
      });
    }
    if (resp.followupId) {
      throw new BadRequestException({
        code: 'followup_exists',
        message: 'Ya hay un seguimiento creado desde esta respuesta.',
      });
    }
    const due = todayInTimezone('Europe/Madrid');
    due.setUTCDate(due.getUTCDate() + 2);
    const created = await this.followups.create({
      tenantId: resp.tenantId,
      superAdminId,
      input: {
        title: `Contactar: nota ${resp.score} en la encuesta NPS`,
        note: `Encuesta «${resp.survey.name}»${resp.comment ? ` — ${resp.comment.slice(0, 500)}` : ''}\n${resp.email}`,
        dueDate: due.toISOString().slice(0, 10),
      },
    });
    // Se enlaza solo si nadie lo hizo antes (doble clic): si no, se retira el sobrante.
    const linked = await this.admin.platformNpsResponse.updateMany({
      where: { id: responseId, followupId: null },
      data: { followupId: created.id },
    });
    if (linked.count === 0) {
      await this.admin.tenantFollowup.delete({ where: { id: created.id } });
      throw new BadRequestException({
        code: 'followup_exists',
        message: 'Ya hay un seguimiento creado desde esta respuesta.',
      });
    }
    return created;
  }

  async close(id: string): Promise<NpsSurveyDto> {
    const survey = await this.findOrThrow(id);
    if (survey.status !== 'sent') {
      throw new BadRequestException({
        code: 'survey_not_open',
        message:
          survey.status === 'draft'
            ? 'Solo se cierra una encuesta ya enviada. Si no la vas a usar, bórrala.'
            : 'La encuesta ya estaba cerrada.',
      });
    }
    await this.admin.platformNpsSurvey.update({ where: { id }, data: { status: 'closed' } });
    return this.toDto(await this.findOrThrow(id));
  }

  async remove(id: string): Promise<void> {
    await this.findOrThrow(id);
    await this.admin.platformNpsSurvey.delete({ where: { id } });
  }

  // ── Público (enlace del correo) ───────────────────────────────────────────

  async publicGet(token: string): Promise<PublicNpsSurveyDto> {
    const resp = await this.resolve(token);
    return {
      question: resp.survey.question,
      tenantName: resp.tenant.name,
      answered: resp.respondedAt != null,
      score: resp.score,
      comment: resp.comment,
      closed: resp.survey.status === 'closed',
    };
  }

  async publicSubmit(token: string, input: SubmitNpsResponseInput): Promise<PublicNpsSurveyDto> {
    const resp = await this.resolve(token);
    if (resp.survey.status === 'closed') {
      throw new BadRequestException({
        code: 'survey_closed',
        message: 'La encuesta ya está cerrada.',
      });
    }
    // Se puede corregir la respuesta mientras la encuesta siga abierta. Sin
    // comentario en la petición se conserva el anterior; vacío lo borra.
    const comment = input.comment === undefined ? undefined : input.comment.trim() || null;
    await this.admin.platformNpsResponse.update({
      where: { id: resp.id },
      data: {
        score: input.score,
        ...(comment !== undefined ? { comment } : {}),
        respondedAt: new Date(),
      },
    });
    await this.noteAnswer(resp, input.score, comment === undefined ? resp.comment : comment);
    return this.publicGet(token);
  }

  /** La respuesta queda en la ficha del tenant y, si es baja, avisa al super admin. */
  private async noteAnswer(
    resp: { id: string; tenantId: string; surveyId: string; survey: { name: string } },
    score: number,
    comment: string | null,
  ): Promise<void> {
    try {
      const link = `/admin/nps?survey=${resp.surveyId}`;
      await this.admin.tenantInteraction.create({
        data: {
          tenantId: resp.tenantId,
          superAdminId: null,
          type: 'note',
          content: `Respuesta a la encuesta NPS «${resp.survey.name}»: nota ${score}${comment ? ` — ${comment}` : ''}`,
          link,
        },
      });
      if (score <= 6) {
        const tenant = await this.admin.tenant.findUnique({
          where: { id: resp.tenantId },
          select: { name: true },
        });
        await this.admin.superAdminNotification.create({
          data: {
            type: 'nps.low_score',
            title: `Nota ${score} en la encuesta NPS: ${tenant?.name ?? 'un tenant'}`,
            body: comment ? comment.slice(0, 300) : 'Sin comentario.',
            link,
          },
        });
      }
    } catch {
      // Es un aviso: no puede estropear la respuesta del propietario.
    }
  }

  // ── Ayudantes ─────────────────────────────────────────────────────────────

  token(responseId: string): string {
    const sig = createHmac('sha256', this.key).update(responseId).digest('base64url');
    return `${responseId}.${sig}`;
  }

  private async resolve(token: string) {
    const notFound = new NotFoundException({
      code: 'survey_not_found',
      message: 'Este enlace no es válido.',
    });
    const [id, sig, ...rest] = token.split('.');
    if (rest.length > 0 || !id || !sig || !/^[0-9a-f-]{36}$/i.test(id)) throw notFound;
    const expected = Buffer.from(this.token(id).split('.')[1] ?? '');
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw notFound;
    const resp = await this.admin.platformNpsResponse.findUnique({
      where: { id },
      include: {
        survey: { select: { question: true, status: true, name: true } },
        tenant: { select: { name: true, deletedAt: true, status: true } },
        user: { select: { isActive: true } },
      },
    });
    if (!resp) throw notFound;
    // Tenant anonimizado o dado de baja, o usuario desactivado: el enlace ya no vale.
    if (
      resp.tenant.deletedAt ||
      resp.tenant.status === 'cancelled' ||
      (resp.userId != null && resp.user?.isActive === false) ||
      resp.userId == null
    ) {
      throw notFound;
    }
    return resp;
  }

  private async findOrThrow(id: string): Promise<SurveyRow> {
    const row = await this.admin.platformNpsSurvey.findUnique({
      where: { id },
      include: {
        responses: { select: { score: true, respondedAt: true, queuedAt: true, remindedAt: true } },
      },
    });
    if (!row) {
      throw new NotFoundException({ code: 'survey_not_found', message: 'Encuesta no encontrada' });
    }
    return row;
  }

  private toDto(r: SurveyRow): NpsSurveyDto {
    const scores = r.responses
      .filter((x) => x.respondedAt != null && x.score != null)
      .map((x) => x.score as number);
    return {
      id: r.id,
      name: r.name,
      question: r.question,
      segment: r.segment as unknown as AnnouncementSegment,
      status: r.status as NpsSurveyDto['status'],
      sentAt: r.sentAt?.toISOString() ?? null,
      sent: r.responses.length,
      responses: scores.length,
      nps: npsScore(scores),
      promoters: scores.filter((s) => s >= 9).length,
      passives: scores.filter((s) => s >= 7 && s <= 8).length,
      detractors: scores.filter((s) => s <= 6).length,
      pendingToSend: r.responses.filter((x) => x.queuedAt == null).length,
      reminderDays: r.reminderDays,
      reminded: r.responses.filter((x) => x.remindedAt != null).length,
      continuous: r.continuous,
      createdAt: r.createdAt.toISOString(),
    };
  }
}
