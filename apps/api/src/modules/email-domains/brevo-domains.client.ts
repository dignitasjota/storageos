import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { BREVO_API_BASE } from '../email/providers/brevo.provider';

import { relativeDnsHost } from './domain-ownership.checker';

import type { Env } from '../../config/env.schema';
import type { EmailDnsRecordDto } from '@storageos/shared';

export interface BrevoDomainState {
  authenticated: boolean;
  records: EmailDnsRecordDto[];
}

export interface BrevoDomainSummary {
  domain: string;
  authenticated: boolean;
}

/** Dominios «creados» en modo simulado (test): permite listar y borrar. */
const stubDomains = new Set<string>();

export class BrevoDomainsError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * Dominios remitentes en la cuenta Brevo de la PLATAFORMA (API v3
 * `/senders/domains`). Cada tenant con dominio propio de correo lo da de alta
 * aquí; Brevo devuelve los registros DNS (código de verificación, DKIM, DMARC)
 * que el tenant pone en su proveedor, y `authenticate` los comprueba.
 *
 * En `NODE_ENV=test` (o `BREVO_DOMAINS_MODE=stub`) responde de forma
 * determinista sin red: un dominio que empieza por `fail` nunca se autentica y
 * uno que empieza por `gone` deja de existir al borrarlo.
 */
@Injectable()
export class BrevoDomainsClient {
  private readonly logger = new Logger(BrevoDomainsClient.name);

  constructor(private readonly config: ConfigService<Env, true>) {}

  private get stub(): boolean {
    return process.env.NODE_ENV === 'test' || process.env.BREVO_DOMAINS_MODE === 'stub';
  }

  /** ¿Se pueden gestionar dominios? (clave de Brevo configurada, o stub). */
  get available(): boolean {
    return this.stub || Boolean(this.config.get('BREVO_API_KEY', { infer: true }));
  }

  async create(domain: string): Promise<BrevoDomainState> {
    if (this.stub) {
      stubDomains.add(domain);
      return stubState(domain, false);
    }
    // Primero se mira si ya existe en la cuenta (p. ej. creado a mano desde el
    // panel de Brevo): en ese caso se adopta con su estado y registros. No se
    // depende del código de error que Brevo devuelve al duplicar un alta.
    try {
      return await this.get(domain);
    } catch (err) {
      if (!(err instanceof BrevoDomainsError) || !isBrevoDomainNotFound(err)) throw err;
    }
    let body: unknown;
    try {
      body = await this.request('POST', '/senders/domains', { name: domain });
    } catch (err) {
      if (!(err instanceof BrevoDomainsError)) throw err;
      throw new BrevoDomainsError(`alta del dominio (${err.status}): ${err.message}`, err.status);
    }
    // Algunas respuestas de alta no traen registros: se piden aparte.
    const records = parseDnsRecords((body as { dns_records?: unknown }).dns_records, domain);
    return records.length > 0 ? { authenticated: false, records } : this.get(domain);
  }

  async get(domain: string): Promise<BrevoDomainState> {
    if (this.stub) {
      // `gone…` borrado de la cuenta: como Brevo, responde que no existe.
      if (domain.startsWith('gone') && !stubDomains.has(domain)) {
        throw new BrevoDomainsError('Domain not found', 404);
      }
      return stubState(domain, !domain.startsWith('fail'));
    }
    const body = (await this.request('GET', `/senders/domains/${encodeURIComponent(domain)}`)) as {
      authenticated?: boolean;
      dns_records?: unknown;
    };
    return {
      authenticated: body.authenticated === true,
      records: parseDnsRecords(body.dns_records, domain),
    };
  }

  /** Pide a Brevo que compruebe los DNS y devuelve el estado resultante. */
  async authenticate(domain: string): Promise<BrevoDomainState> {
    if (this.stub) return stubState(domain, !domain.startsWith('fail'));
    try {
      await this.request('PUT', `/senders/domains/${encodeURIComponent(domain)}/authenticate`);
    } catch (err) {
      // Brevo responde 400 si los DNS aún no están bien: no es un fallo nuestro.
      if (!(err instanceof BrevoDomainsError) || err.status !== 400) throw err;
    }
    return this.get(domain);
  }

  /** Todos los dominios dados de alta en la cuenta Brevo de la plataforma. */
  async list(): Promise<BrevoDomainSummary[]> {
    if (this.stub) {
      return [...stubDomains].map((domain) => ({
        domain,
        authenticated: !domain.startsWith('fail'),
      }));
    }
    const body = (await this.request('GET', '/senders/domains')) as {
      domains?: { domain_name?: unknown; authenticated?: unknown }[];
    };
    return (body.domains ?? [])
      .filter(
        (d): d is { domain_name: string; authenticated?: unknown } =>
          typeof d.domain_name === 'string',
      )
      .map((d) => ({
        domain: d.domain_name.toLowerCase(),
        authenticated: d.authenticated === true,
      }));
  }

  /** Créditos de envío que le quedan a la cuenta (null si Brevo no lo dice). */
  async account(): Promise<{ credits: number | null; plan: string | null }> {
    if (this.stub) return { credits: 300, plan: 'free' };
    const body = (await this.request('GET', '/account')) as {
      plan?: { type?: unknown; credits?: unknown; creditsType?: unknown }[];
    };
    const plans = body.plan ?? [];
    const sending =
      plans.find((p) => p.creditsType === 'sendLimit') ??
      plans.find((p) => typeof p.credits === 'number');
    return {
      credits: typeof sending?.credits === 'number' ? sending.credits : null,
      plan: typeof sending?.type === 'string' ? sending.type : null,
    };
  }

  /** Borra un dominio de la cuenta Brevo (idempotente: 404 = ya no estaba). */
  async deleteDomain(domain: string): Promise<void> {
    if (this.stub) {
      stubDomains.delete(domain);
      return;
    }
    try {
      await this.request('DELETE', `/senders/domains/${encodeURIComponent(domain)}`);
    } catch (err) {
      if (err instanceof BrevoDomainsError && err.status === 404) return;
      throw err;
    }
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const apiKey = this.config.get('BREVO_API_KEY', { infer: true });
    if (!apiKey) throw new BrevoDomainsError('BREVO_API_KEY no configurada', 503);
    let res: Response;
    try {
      res = await fetch(`${BREVO_API_BASE}${path}`, {
        method,
        headers: {
          'api-key': apiKey,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        // Sin respuesta en 15 s no se deja colgada la petición del panel ni el cron.
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      this.logger.warn(
        `Brevo ${method} ${path} sin respuesta: ${err instanceof Error ? err.message : err}`,
      );
      throw new BrevoDomainsError('no responde', 0);
    }
    if (!res.ok) {
      const err = (await res.json().catch(() => null)) as { message?: string } | null;
      const msg = err?.message ?? res.statusText;
      this.logger.warn(`Brevo ${method} ${path} → ${res.status}: ${msg}`);
      throw new BrevoDomainsError(msg, res.status);
    }
    if (res.status === 204) return {};
    return res.json().catch(() => ({}));
  }
}

const RECORD_LABELS: [RegExp, string][] = [
  [/brevo_code|code/i, 'Código de verificación de Brevo'],
  [/dkim/i, 'Firma DKIM'],
  [/dmarc/i, 'DMARC'],
  [/spf/i, 'SPF'],
];

/**
 * Normaliza `dns_records` de Brevo (objeto `{ clave: { type, value, host_name,
 * status } }`). Tolerante al formato: ignora entradas sin tipo o valor.
 */
export function parseDnsRecords(raw: unknown, domain: string): EmailDnsRecordDto[] {
  if (!raw || typeof raw !== 'object') return [];
  const out: EmailDnsRecordDto[] = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const r = value as { type?: unknown; value?: unknown; host_name?: unknown; status?: unknown };
    if (typeof r.type !== 'string' || typeof r.value !== 'string') continue;
    const host = typeof r.host_name === 'string' && r.host_name.trim() ? r.host_name.trim() : '@';
    out.push({
      label: RECORD_LABELS.find(([re]) => re.test(key))?.[1] ?? key,
      type: r.type.toUpperCase(),
      host: relativeDnsHost(host, domain),
      value: r.value,
      ok: r.status === true,
    });
  }
  return out;
}

/** Brevo responde 404 (o 400 «not found» en algunas cuentas) si el dominio no existe. */
export function isBrevoDomainNotFound(err: BrevoDomainsError): boolean {
  return (
    err.status === 404 || (err.status === 400 && /not\s*found|does not exist/i.test(err.message))
  );
}

function stubState(domain: string, authenticated: boolean): BrevoDomainState {
  return {
    authenticated,
    records: [
      {
        label: 'Código de verificación de Brevo',
        type: 'TXT',
        host: '@',
        value: `brevo-code:stub${domain.length}`,
        ok: authenticated,
      },
      {
        label: 'Firma DKIM',
        type: 'TXT',
        host: 'mail._domainkey',
        value: 'k=rsa;p=STUB',
        ok: authenticated,
      },
      {
        label: 'DMARC',
        type: 'TXT',
        host: '_dmarc',
        value: 'v=DMARC1; p=none; rua=mailto:rua@dmarc.brevo.com',
        ok: authenticated,
      },
    ],
  };
}
