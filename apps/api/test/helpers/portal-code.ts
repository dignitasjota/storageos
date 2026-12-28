import request from 'supertest';

import { waitForEmail } from './mailpit';

import type { INestApplication } from '@nestjs/common';

/** Pide el código del área de clientes y lo lee del correo enviado a esa dirección. */
export async function portalCode(
  app: INestApplication,
  portalToken: string,
  email: string,
  purpose: 'password' | 'email',
): Promise<string> {
  await request(app.getHttpServer())
    .post('/portal/me/security-code')
    .set({ Authorization: `Bearer ${portalToken}` })
    .send({ purpose })
    .expect(204);
  const mail = await waitForEmail(email, { subjectIncludes: 'código' });
  return mail.Text.match(/\b(\d{6})\b/)![1]!;
}

export const passwordCode = (app: INestApplication, portalToken: string, email: string) =>
  portalCode(app, portalToken, email, 'password');
