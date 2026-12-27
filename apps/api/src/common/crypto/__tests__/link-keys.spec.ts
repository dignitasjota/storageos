import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { accountantReportKey, readAccountantReportToken } from '../../accountant-report-token';
import { contactFormKey, contactFormTokenState } from '../../contact-form-token';
import { invoiceDownloadKey, verifyInvoiceDownloadToken } from '../../invoice-download-token';
import { clickKey, parseClickToken } from '../../marketing/click-token';
import { oauthStateKey, parseOauthState } from '../../marketing/oauth-state';
import { promoPreviewKey, verifyPromoPreviewToken } from '../../marketing/promo-preview-token';
import {
  buildUnsubscribeToken,
  parseUnsubscribeToken,
  unsubscribeKey,
} from '../../marketing/unsubscribe-token';
import { ownerStatementKey, verifyOwnerStatementToken } from '../../owner-statement-token';
import { readReportFileToken, reportFileKey } from '../../report-file-token';
import { offerKey, verifyOffer } from '../../sales/offer-token';
import { parseRatingToken, supportRatingKey } from '../../support/rating-token';
import { linkSecrets, type LinkSecrets } from '../link-keys';

import { ID, OLD, OLD_MASTER, TENANT } from './vectors';

const NEW = 'n'.repeat(32);
const secrets = (env: Record<string, string> = {}): string[] => {
  const all: Record<string, string> = { MASTER_ENCRYPTION_KEY: OLD_MASTER, ...env };
  return linkSecrets({ get: (key: string) => all[key] } as never);
};

/** Cada enlace ya enviado, comprobado con las claves de ahora. */
const stillValid = (s: LinkSecrets): boolean[] => [
  verifyInvoiceDownloadToken(invoiceDownloadKey(s), OLD.invoice, TENANT),
  verifyOwnerStatementToken(ownerStatementKey(s), OLD.owner, TENANT),
  readReportFileToken(reportFileKey(s), OLD.report) !== null,
  readAccountantReportToken(accountantReportKey(s), OLD.accountant) !== null,
  contactFormTokenState(contactFormKey(s), OLD.contact, 1_700_000_100_000) === 'ok',
  verifyOffer(offerKey(s), ID, OLD.offer),
  parseRatingToken(supportRatingKey(s), OLD.rating) === ID,
  parseOauthState(oauthStateKey(s), OLD.oauth, 1_700_000_000_500) !== null,
  parseClickToken(clickKey(s), OLD.click) !== null,
  parseUnsubscribeToken(unsubscribeKey(s), OLD.unsubscribe) !== null,
  verifyPromoPreviewToken(promoPreviewKey(s), OLD.promo) === ID,
];

describe('claves de los enlaces firmados', () => {
  it('sin variables nuevas es la maestra y lo ya enviado sigue valiendo', () => {
    expect(secrets()).toEqual([OLD_MASTER]);
    expect(stillValid(secrets()).every(Boolean)).toBe(true);
    expect(stillValid(OLD_MASTER).every(Boolean)).toBe(true);
  });

  it('con clave propia firma con ella y sigue aceptando lo anterior', () => {
    const s = secrets({ LINK_SIGNING_KEYS: NEW });
    expect(stillValid(s).every(Boolean)).toBe(true);
    const token = buildUnsubscribeToken(unsubscribeKey(s), 'c', ID);
    expect(token).not.toBe(OLD.unsubscribe);
    expect(parseUnsubscribeToken(unsubscribeKey(NEW), token)).not.toBeNull();
  });

  it('al dejar de aceptar la maestra, lo firmado con ella no vale', () => {
    const s = secrets({ LINK_SIGNING_KEYS: NEW, LINK_SIGNING_ACCEPT_MASTER: 'false' });
    expect(s).toEqual([NEW]);
    expect(stillValid(s).some(Boolean)).toBe(false);
    // Sin clave propia no hay otra: se ignora.
    expect(secrets({ LINK_SIGNING_ACCEPT_MASTER: 'false' })).toEqual([OLD_MASTER]);
  });

  it('nadie firma con la maestra por su cuenta', () => {
    const root = join(__dirname, '../../..');
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== '__tests__') walk(path);
        } else if (name.endsWith('.ts')) {
          if (/get(<\w+>)?\(\s*'MASTER_ENCRYPTION_KEY'/.test(readFileSync(path, 'utf8'))) {
            offenders.push(relative(root, path));
          }
        }
      }
    };
    walk(root);
    expect(offenders).toEqual(['common/crypto/crypto.service.ts']);
  });
});
