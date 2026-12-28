import { createHmac, timingSafeEqual } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';

export type GoCardlessEnvironment = 'sandbox' | 'live';

/** Versión de la API de GoCardless con la que hablamos (header obligatorio). */
const GOCARDLESS_API_VERSION = '2015-07-06';

function baseUrl(environment: GoCardlessEnvironment): string {
  return environment === 'live'
    ? 'https://api.gocardless.com'
    : 'https://api-sandbox.gocardless.com';
}

/**
 * Verifica la firma de un webhook de GoCardless: HMAC-SHA256 (hex) del cuerpo
 * crudo con el secret del endpoint, comparado en tiempo constante con el header
 * `Webhook-Signature`. Función pura (sin estado), reutilizable y testeable.
 */
export function verifyGoCardlessSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Billing request resuelto (lo mínimo que usamos del payload). */
export interface GoCardlessBillingRequest {
  id: string;
  status: string;
  mandateId: string | null;
  customerId: string | null;
  bankAccountId: string | null;
  /** Metadata que le pusimos nosotros al crearlo (ver `createBillingRequest`). */
  metadata: Record<string, string>;
}

/** Mandato SEPA resuelto. */
export interface GoCardlessMandate {
  id: string;
  reference: string | null;
  status: string;
  bankAccountId: string | null;
}

/**
 * GoCardless respondió rechazando la petición: no se creó nada. Cualquier otro
 * error (sin respuesta, 5xx, respuesta ilegible) deja el resultado sin saber.
 */
export class GoCardlessRejectedError extends Error {}

/** Cobro leído en GoCardless. */
export interface GoCardlessPayment {
  id: string;
  status: string;
  metadata: Record<string, string>;
}

/** Devolución leída en GoCardless. */
export interface GoCardlessRefund {
  id: string;
  status: string;
  metadata: Record<string, string>;
}

/** Cuenta bancaria del cliente (para mostrar los últimos 4 del IBAN). */
export interface GoCardlessBankAccount {
  id: string;
  accountNumberEnding: string | null;
  bankName: string | null;
}

/**
 * Cliente HTTP fino para la API de GoCardless (sin SDK; `fetch`, como Redsys /
 * Holded / Anthropic). Incluye el flujo de mandato (Billing Request) para la
 * Fase 2. En `NODE_ENV=test` o con `GOCARDLESS_MODE=stub` opera en modo
 * **stub** determinista (sin red ni credenciales reales), como `AeatClient` /
 * `AiProvider`.
 */
@Injectable()
export class GoCardlessClient {
  private readonly logger = new Logger(GoCardlessClient.name);

  /** Modo stub: e2e/CI sin tocar la API real ni necesitar credenciales. */
  private get stub(): boolean {
    return process.env.GOCARDLESS_MODE === 'stub' || process.env.NODE_ENV === 'test';
  }

  /**
   * Solo para el modo stub: GoCardless (real) persiste la `metadata` que le
   * pasamos al crear el billing request y la devuelve tal cual en
   * `getBillingRequest`; el stub no tiene servidor propio detrás, así que
   * simula ese mismo comportamiento en memoria para que los tests puedan
   * ejercitar el flujo completo (crear con metadata → leer con esa metadata).
   */
  private readonly stubBillingRequestMetadata = new Map<string, Record<string, string>>();

  /** Solo modo stub: los cobros creados, para poder leerlos después. */
  private readonly stubPayments = new Map<
    string,
    GoCardlessPayment & { mandateId: string; createdAt: Date }
  >();

  /** Llamada genérica autenticada a la API de GoCardless. */
  async request<T = unknown>(args: {
    accessToken: string;
    environment: GoCardlessEnvironment;
    method: 'GET' | 'POST';
    path: string;
    body?: unknown;
    idempotencyKey?: string;
  }): Promise<{ status: number; data: T }> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${args.accessToken}`,
      'GoCardless-Version': GOCARDLESS_API_VERSION,
      Accept: 'application/json',
    };
    if (args.body !== undefined) headers['Content-Type'] = 'application/json';
    if (args.idempotencyKey) headers['Idempotency-Key'] = args.idempotencyKey;

    const res = await fetch(`${baseUrl(args.environment)}${args.path}`, {
      method: args.method,
      headers,
      ...(args.body !== undefined ? { body: JSON.stringify(args.body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let data = {} as T;
    try {
      if (text) data = JSON.parse(text) as T;
    } catch {
      // Respuesta que no es JSON (p. ej. la página de error de un intermediario):
      // cuenta el código HTTP.
    }
    return { status: res.status, data };
  }

  /**
   * Prueba la conexión: lista los `creditors` de la cuenta. Si el token es
   * válido devuelve el nombre del primer acreedor; si no, el motivo.
   */
  async testConnection(
    accessToken: string,
    environment: GoCardlessEnvironment,
  ): Promise<{ ok: boolean; creditorName: string | null; error: string | null }> {
    try {
      const { status, data } = await this.request<{
        creditors?: { name: string }[];
        error?: { message?: string };
      }>({ accessToken, environment, method: 'GET', path: '/creditors?limit=1' });
      if (status === 200) {
        return { ok: true, creditorName: data.creditors?.[0]?.name ?? null, error: null };
      }
      return { ok: false, creditorName: null, error: data.error?.message ?? `HTTP ${status}` };
    } catch (err) {
      this.logger.warn(`GoCardless testConnection falló: ${(err as Error).message}`);
      return { ok: false, creditorName: null, error: (err as Error).message };
    }
  }

  // --- Billing Request Flow (mandato SEPA) --------------------------------

  /**
   * Crea un billing request para un mandato SEPA CORE. Devuelve su id.
   * `metadata` (si se pasa) queda adjunta al recurso en GoCardless y se
   * puede releer luego con `getBillingRequest` — se usa para atar el
   * billing request al `customerId` que lo inició (ver
   * `GoCardlessMandatesService`), evitando que otro cliente del mismo
   * tenant complete un flujo que no empezó él con solo conocer el id.
   */
  async createBillingRequest(
    accessToken: string,
    environment: GoCardlessEnvironment,
    metadata?: Record<string, string>,
  ): Promise<{ id: string }> {
    if (this.stub) {
      const id = `BR-stub-${stubSuffix()}`;
      if (metadata) this.stubBillingRequestMetadata.set(id, metadata);
      return { id };
    }
    const { status, data } = await this.request<{
      billing_requests?: { id: string };
      error?: { message?: string };
    }>({
      accessToken,
      environment,
      method: 'POST',
      path: '/billing_requests',
      body: {
        billing_requests: {
          mandate_request: { scheme: 'sepa_core' },
          ...(metadata ? { metadata } : {}),
        },
      },
      idempotencyKey: `br-${stubSuffix()}`,
    });
    const id = data.billing_requests?.id;
    if (status >= 300 || !id) {
      throw new Error(`createBillingRequest: ${data.error?.message ?? `HTTP ${status}`}`);
    }
    return { id };
  }

  /**
   * Crea el flow de autorización del billing request y devuelve la URL a la que
   * mandar al cliente para que autorice la domiciliación.
   */
  async createBillingRequestFlow(
    accessToken: string,
    environment: GoCardlessEnvironment,
    args: { billingRequestId: string; redirectUri: string; exitUri: string },
  ): Promise<{ authorisationUrl: string }> {
    if (this.stub) {
      return {
        authorisationUrl: `https://pay-sandbox.gocardless.com/flow/stub/${args.billingRequestId}`,
      };
    }
    const { status, data } = await this.request<{
      billing_request_flows?: { authorisation_url: string };
      error?: { message?: string };
    }>({
      accessToken,
      environment,
      method: 'POST',
      path: '/billing_request_flows',
      body: {
        billing_request_flows: {
          redirect_uri: args.redirectUri,
          exit_uri: args.exitUri,
          links: { billing_request: args.billingRequestId },
        },
      },
    });
    const url = data.billing_request_flows?.authorisation_url;
    if (status >= 300 || !url) {
      throw new Error(`createBillingRequestFlow: ${data.error?.message ?? `HTTP ${status}`}`);
    }
    return { authorisationUrl: url };
  }

  /** Lee el estado de un billing request (status + mandate/customer enlazados). */
  async getBillingRequest(
    accessToken: string,
    environment: GoCardlessEnvironment,
    billingRequestId: string,
  ): Promise<GoCardlessBillingRequest> {
    if (this.stub) {
      return {
        id: billingRequestId,
        status: 'fulfilled',
        mandateId: `MD-${billingRequestId}`,
        customerId: `CU-${billingRequestId}`,
        bankAccountId: `BA-${billingRequestId}`,
        metadata: this.stubBillingRequestMetadata.get(billingRequestId) ?? {},
      };
    }
    const { status, data } = await this.request<{
      billing_requests?: {
        id: string;
        status: string;
        metadata?: Record<string, string>;
        links?: {
          mandate_request_mandate?: string;
          customer?: string;
          customer_bank_account?: string;
        };
      };
      error?: { message?: string };
    }>({
      accessToken,
      environment,
      method: 'GET',
      path: `/billing_requests/${billingRequestId}`,
    });
    const br = data.billing_requests;
    if (status >= 300 || !br) {
      throw new Error(`getBillingRequest: ${data.error?.message ?? `HTTP ${status}`}`);
    }
    return {
      id: br.id,
      status: br.status,
      mandateId: br.links?.mandate_request_mandate ?? null,
      customerId: br.links?.customer ?? null,
      bankAccountId: br.links?.customer_bank_account ?? null,
      metadata: br.metadata ?? {},
    };
  }

  /** Lee un mandato (referencia + cuenta bancaria enlazada). */
  async getMandate(
    accessToken: string,
    environment: GoCardlessEnvironment,
    mandateId: string,
  ): Promise<GoCardlessMandate> {
    if (this.stub) {
      return {
        id: mandateId,
        reference: `STUB-${mandateId.slice(0, 16)}`,
        status: 'active',
        bankAccountId: `BA-${mandateId}`,
      };
    }
    const { status, data } = await this.request<{
      mandates?: {
        id: string;
        reference: string | null;
        status: string;
        links?: { customer_bank_account?: string };
      };
      error?: { message?: string };
    }>({ accessToken, environment, method: 'GET', path: `/mandates/${mandateId}` });
    const m = data.mandates;
    if (status >= 300 || !m) {
      throw new Error(`getMandate: ${data.error?.message ?? `HTTP ${status}`}`);
    }
    return {
      id: m.id,
      reference: m.reference,
      status: m.status,
      bankAccountId: m.links?.customer_bank_account ?? null,
    };
  }

  /**
   * Crea un cobro (Payment) contra un mandato. GoCardless lo lleva a
   * `pending_submission` → `submitted` → `confirmed` (días); el resultado
   * definitivo llega por webhook. Devuelve el id + status inicial.
   */
  async createPayment(
    accessToken: string,
    environment: GoCardlessEnvironment,
    args: {
      mandateId: string;
      amountCents: number;
      currency: string;
      description: string;
      metadata?: Record<string, string>;
      /** Ligada a nuestro pago: repetir la petición no crea un segundo cobro. */
      idempotencyKey: string;
    },
  ): Promise<{ id: string; status: string }> {
    if (this.stub) {
      const id = `PM-stub-${stubSuffix()}`;
      const status = 'pending_submission';
      this.stubPayments.set(id, {
        id,
        status,
        metadata: args.metadata ?? {},
        mandateId: args.mandateId,
        createdAt: new Date(),
      });
      return { id, status };
    }
    const { status, data } = await this.request<{
      payments?: { id: string; status: string };
      error?: GoCardlessApiError;
    }>({
      accessToken,
      environment,
      method: 'POST',
      path: '/payments',
      body: {
        payments: {
          links: { mandate: args.mandateId },
          amount: args.amountCents,
          currency: args.currency,
          description: args.description,
          ...(args.metadata ? { metadata: args.metadata } : {}),
        },
      },
      idempotencyKey: args.idempotencyKey,
    });
    // La clave ya se usó: GoCardless dice cuál es el cobro que creó con ella.
    const conflict = idempotencyConflict(data?.error);
    if (conflict) {
      const existing = conflict.id
        ? await this.getPayment(accessToken, environment, conflict.id)
        : null;
      if (!existing) throw new Error('createPayment: cobro ya creado y sin poder leerlo');
      return { id: existing.id, status: existing.status };
    }
    const p = data?.payments;
    if (status >= 300 || !p?.id) {
      const message = `createPayment: ${data?.error?.message ?? `HTTP ${status}`}`;
      if (isRejection(status, data?.error)) throw new GoCardlessRejectedError(message);
      throw new Error(message);
    }
    return { id: p.id, status: p.status };
  }

  /** Lee un cobro. null si GoCardless no lo conoce; lanza si no se pudo saber. */
  async getPayment(
    accessToken: string,
    environment: GoCardlessEnvironment,
    paymentId: string,
  ): Promise<GoCardlessPayment | null> {
    if (this.stub) return this.stubPayments.get(paymentId) ?? null;
    const { status, data } = await this.request<{
      payments?: { id: string; status: string; metadata?: Record<string, string> };
      error?: { message?: string };
    }>({
      accessToken,
      environment,
      method: 'GET',
      path: `/payments/${encodeURIComponent(paymentId)}`,
    });
    if (status === 404) return null;
    const p = data.payments;
    if (status >= 300 || !p) {
      throw new Error(`getPayment: ${data.error?.message ?? `HTTP ${status}`}`);
    }
    return { id: p.id, status: p.status, metadata: p.metadata ?? {} };
  }

  /** Todos los cobros de un mandato desde una fecha; lanza si no se pueden leer. */
  async listPayments(
    accessToken: string,
    environment: GoCardlessEnvironment,
    args: { mandateId: string; createdAfter: Date },
  ): Promise<GoCardlessPayment[]> {
    if (this.stub) {
      return [...this.stubPayments.values()].filter(
        (p) => p.mandateId === args.mandateId && p.createdAt >= args.createdAfter,
      );
    }
    const found: GoCardlessPayment[] = [];
    let after: string | null = null;
    do {
      const query = new URLSearchParams({
        mandate: args.mandateId,
        'created_at[gte]': args.createdAfter.toISOString(),
        limit: '500',
        ...(after ? { after } : {}),
      });
      const res: {
        status: number;
        data: {
          payments?: { id: string; status: string; metadata?: Record<string, string> }[];
          meta?: { cursors?: { after?: string | null } };
          error?: { message?: string };
        };
      } = await this.request({
        accessToken,
        environment,
        method: 'GET',
        path: `/payments?${query.toString()}`,
      });
      if (res.status >= 300 || !res.data.payments) {
        throw new Error(`listPayments: ${res.data.error?.message ?? `HTTP ${res.status}`}`);
      }
      found.push(...res.data.payments.map((p) => ({ ...p, metadata: p.metadata ?? {} })));
      after = res.data.meta?.cursors?.after ?? null;
    } while (after);
    return found;
  }

  /**
   * Crea un reembolso (Refund) de un Payment ya confirmado. GoCardless exige
   * `total_amount_confirmation` = suma total reembolsada del payment (incluido
   * este reembolso, en céntimos) como salvaguarda contra dobles reembolsos: si
   * no cuadra con sus registros, la API responde 422 y no devuelve el dinero.
   * El reembolso es asíncrono (SEPA): arranca en `submitted` y liquida en días.
   * Si la clave ya se usó, devuelve el reembolso que se creó con ella. Lanza
   * `GoCardlessRejectedError` solo si GoCardless lo niega; cualquier otro error
   * deja sin saber si se creó.
   */
  async createRefund(
    accessToken: string,
    environment: GoCardlessEnvironment,
    args: {
      paymentId: string;
      amountCents: number;
      totalAmountConfirmationCents: number;
      metadata?: Record<string, string>;
      /** Ligada a esta devolución: repetir la petición no crea otra. */
      idempotencyKey: string;
    },
  ): Promise<{ id: string; status: string }> {
    if (this.stub) {
      return { id: `RF-stub-${stubSuffix()}`, status: 'submitted' };
    }
    const { status, data } = await this.request<{
      refunds?: { id: string; status: string };
      error?: GoCardlessApiError;
    }>({
      accessToken,
      environment,
      method: 'POST',
      path: '/refunds',
      body: {
        refunds: {
          amount: args.amountCents,
          total_amount_confirmation: args.totalAmountConfirmationCents,
          links: { payment: args.paymentId },
          ...(args.metadata ? { metadata: args.metadata } : {}),
        },
      },
      idempotencyKey: args.idempotencyKey,
    });
    const conflict = idempotencyConflict(data?.error);
    if (conflict) {
      if (!conflict.id) throw new Error('createRefund: ya creado y sin identificar');
      // Ya existe: si ahora no se puede leer, está creada igualmente.
      const existing = await this.getRefund(accessToken, environment, conflict.id).catch(
        () => null,
      );
      return { id: conflict.id, status: existing?.status ?? 'submitted' };
    }
    const r = data?.refunds;
    if (status >= 300 || !r?.id) {
      const message = `createRefund: ${data?.error?.message ?? `HTTP ${status}`}`;
      if (isRejection(status, data?.error)) throw new GoCardlessRejectedError(message);
      throw new Error(message);
    }
    return { id: r.id, status: r.status };
  }

  /** Lee una devolución; lanza si no se pudo. */
  private async getRefund(
    accessToken: string,
    environment: GoCardlessEnvironment,
    refundId: string,
  ): Promise<GoCardlessRefund> {
    const { status, data } = await this.request<{
      refunds?: { id: string; status: string; metadata?: Record<string, string> };
    }>({
      accessToken,
      environment,
      method: 'GET',
      path: `/refunds/${encodeURIComponent(refundId)}`,
    });
    const r = data?.refunds;
    if (status >= 300 || !r?.id) throw new Error(`getRefund: HTTP ${status}`);
    return { ...r, metadata: r.metadata ?? {} };
  }

  /** Las devoluciones de un cobro; lanza si no se pueden leer. */
  async listRefunds(
    accessToken: string,
    environment: GoCardlessEnvironment,
    paymentId: string,
  ): Promise<GoCardlessRefund[]> {
    if (this.stub) return [];
    const { status, data } = await this.request<{
      refunds?: { id: string; status: string; metadata?: Record<string, string> }[];
    }>({
      accessToken,
      environment,
      method: 'GET',
      // GoCardless admite muy pocas devoluciones por cobro: caben en una página.
      path: `/refunds?${new URLSearchParams({ payment: paymentId, limit: '500' }).toString()}`,
    });
    if (status >= 300 || !Array.isArray(data?.refunds)) {
      throw new Error(`listRefunds: HTTP ${status}`);
    }
    return data.refunds.map((r) => ({ ...r, metadata: r.metadata ?? {} }));
  }

  /** Lee la cuenta bancaria del cliente (para los últimos 4 del IBAN). */
  async getCustomerBankAccount(
    accessToken: string,
    environment: GoCardlessEnvironment,
    bankAccountId: string,
  ): Promise<GoCardlessBankAccount> {
    if (this.stub) {
      return { id: bankAccountId, accountNumberEnding: '0001', bankName: 'Stub Bank' };
    }
    const { status, data } = await this.request<{
      customer_bank_accounts?: { id: string; account_number_ending: string; bank_name: string };
      error?: { message?: string };
    }>({
      accessToken,
      environment,
      method: 'GET',
      path: `/customer_bank_accounts/${bankAccountId}`,
    });
    const ba = data.customer_bank_accounts;
    if (status >= 300 || !ba) {
      throw new Error(`getCustomerBankAccount: ${data.error?.message ?? `HTTP ${status}`}`);
    }
    return {
      id: ba.id,
      accountNumberEnding: ba.account_number_ending ?? null,
      bankName: ba.bank_name ?? null,
    };
  }
}

interface GoCardlessApiError {
  message?: string;
  errors?: { reason?: string; links?: { conflicting_resource_id?: string } }[];
}

/** Solo es un «no» si GoCardless lo dice: un 4xx con su error. */
function isRejection(status: number, error: GoCardlessApiError | undefined): boolean {
  return status >= 400 && status < 500 && status !== 408 && !!error;
}

/** La clave ya se usó: GoCardless dice qué se creó con ella (null = no la había usado). */
function idempotencyConflict(error: GoCardlessApiError | undefined): { id: string | null } | null {
  const conflict = error?.errors?.find((e) => e.reason === 'idempotent_creation_conflict');
  return conflict ? { id: conflict.links?.conflicting_resource_id ?? null } : null;
}

/** Sufijo pseudoaleatorio para ids/idempotency keys (no usado en prod-crypto). */
function stubSuffix(): string {
  return `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
}
