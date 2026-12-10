import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { TtlCache } from '../../common/cache/ttl-cache';
import { BrevoDomainsClient, BrevoDomainsError } from '../email-domains/brevo-domains.client';

import type { Env } from '../../config/env.schema';
import type { EmailDnsRecordDto, PlatformDomainProviderStatus } from '@storageos/shared';

export interface SenderDomainStatus {
  brevo: PlatformDomainProviderStatus;
  resend: PlatformDomainProviderStatus;
  brevoRecords: EmailDnsRecordDto[];
}

/**
 * ¿Está autenticado el dominio de un remitente en Brevo y en Resend? Si no lo
 * está, el proveedor acepta el envío y lo rechaza después: el enrutador lo usa
 * para no enviar por ahí y el panel para avisar antes de guardar el remitente.
 */
@Injectable()
export class SenderDomainStatusService {
  private readonly logger = new Logger(SenderDomainStatusService.name);
  /** Preguntar en cada envío sería lento: el estado se guarda 10 minutos. */
  private readonly cache = new TtlCache<SenderDomainStatus>(
    process.env.NODE_ENV === 'test' ? 0 : 10 * 60_000,
  );

  constructor(
    private readonly brevo: BrevoDomainsClient,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** Estado para decidir un envío (guardado 10 minutos). Nunca lanza. */
  cached(domain: string): Promise<SenderDomainStatus> {
    return this.cache.get(domain.toLowerCase(), () => this.check(domain));
  }

  clear(): void {
    this.cache.clear();
  }

  /** Estado preguntado ahora a los dos proveedores. Nunca lanza. */
  async check(domain: string): Promise<SenderDomainStatus> {
    const name = domain.toLowerCase();
    const [brevo, resend] = await Promise.all([this.brevoStatus(name), this.resendStatus(name)]);
    return { brevo: brevo.status, resend, brevoRecords: brevo.records };
  }

  private async brevoStatus(
    domain: string,
  ): Promise<{ status: PlatformDomainProviderStatus; records: EmailDnsRecordDto[] }> {
    if (!this.brevo.available) return { status: 'no_key', records: [] };
    try {
      const state = await this.brevo.get(domain);
      return {
        status: state.authenticated ? 'authenticated' : 'pending',
        records: state.records,
      };
    } catch (err) {
      if (err instanceof BrevoDomainsError && (err.status === 404 || err.status === 400)) {
        return { status: 'missing', records: [] };
      }
      this.logger.warn(`Brevo: estado de ${domain}: ${err instanceof Error ? err.message : err}`);
      return { status: 'error', records: [] };
    }
  }

  private async resendStatus(domain: string): Promise<PlatformDomainProviderStatus> {
    const key = this.config.get('RESEND_API_KEY', { infer: true });
    if (!key || process.env.NODE_ENV === 'test') return 'no_key';
    try {
      const res = await fetch('https://api.resend.com/domains', {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return 'error';
      const body = (await res.json()) as { data?: { name?: string; status?: string }[] };
      const found = (body.data ?? []).find((d) => d.name?.toLowerCase() === domain);
      if (!found) return 'missing';
      return found.status === 'verified' ? 'authenticated' : 'pending';
    } catch (err) {
      this.logger.warn(`Resend: estado de ${domain}: ${err instanceof Error ? err.message : err}`);
      return 'error';
    }
  }
}

/** Consta que el proveedor rechazaría ese remitente (no vale «no se pudo comprobar»). */
export function isKnownUnauthenticated(status: PlatformDomainProviderStatus): boolean {
  return status === 'pending' || status === 'missing';
}

/** El dominio no sirve en ningún proveedor: ninguno lo autentica y alguno lo rechaza. */
export function isDomainUnusable(s: SenderDomainStatus): boolean {
  const all = [s.brevo, s.resend];
  return !all.includes('authenticated') && all.some(isKnownUnauthenticated);
}
