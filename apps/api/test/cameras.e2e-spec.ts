import request from 'supertest';

import {
  CAMERA_BAD_TOKENS_PER_MINUTE,
  CAMERA_DEVICE_EVENTS_PER_MINUTE,
} from '../src/modules/cameras/camera-ingest-limits';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

// JPEG mínimo válido (1x1) en base64.
const TINY_JPEG_B64 =
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAv/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAT8AH//Z';

/**
 * Cámaras/alarma: registro de dispositivo con token de ingesta → el equipo/agente
 * empuja un evento (+snapshot) al webhook → el staff lo ve en el feed.
 */
describe('Cámaras: ingesta de eventos + snapshots (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('registra cámara → ingesta con token + imagen → evento con snapshot → feed; token inválido 401', async () => {
    const owner = await registerVerifiedUser(app, 'cameras');
    // La feature `cameras` (videovigilancia + alarma) solo está en el plan `pro`.
    await setTenantPlan(owner.slug, 'pro');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const facility = await request(app.getHttpServer())
      .post('/facilities')
      .set(auth)
      .send({ name: 'Local con cámaras' });
    expect(facility.status).toBe(201);

    // Registrar la cámara → devuelve el token de ingesta una sola vez + la URL.
    const dev = await request(app.getHttpServer()).post('/cameras/devices').set(auth).send({
      facilityId: facility.body.id,
      name: 'Cámara pasillo 1',
      channel: 3,
      provider: 'dahua',
    });
    expect(dev.status).toBe(201);
    expect(dev.body.revealedIngestToken).toBeTruthy();
    expect(dev.body.provider).toBe('dahua');
    expect(dev.body.ingestUrl).toContain('/webhooks/cameras/events');
    expect(dev.body.ingestTokenPreview).toBe(dev.body.revealedIngestToken.slice(0, 8));
    const token = dev.body.revealedIngestToken as string;

    // Token inválido → 401.
    const bad = await request(app.getHttpServer())
      .post('/webhooks/cameras/events')
      .set('X-Camera-Token', 'token-que-no-existe')
      .send({ eventType: 'motion' });
    expect(bad.status).toBe(401);

    // El equipo empuja un evento de detección de persona con snapshot.
    const push = await request(app.getHttpServer())
      .post('/webhooks/cameras/events')
      .set('X-Camera-Token', token)
      .send({
        kind: 'camera',
        eventType: 'person_detected',
        imageBase64: TINY_JPEG_B64,
        imageMimeType: 'image/jpeg',
        metadata: { channel: 3 },
      });
    expect(push.status).toBe(200);
    expect(push.body.id).toBeTruthy();

    // Un evento de alarma (sin imagen).
    const alarm = await request(app.getHttpServer())
      .post('/webhooks/cameras/events')
      .set('X-Camera-Token', token)
      .send({ kind: 'alarm', eventType: 'zone_triggered' });
    expect(alarm.status).toBe(200);

    // El staff ve los 2 eventos en el feed; el de cámara con snapshot firmado.
    const feed = await request(app.getHttpServer()).get('/cameras/events').set(auth);
    expect(feed.status).toBe(200);
    const events = feed.body as {
      eventType: string;
      kind: string;
      snapshotUrl: string | null;
      cameraName: string;
    }[];
    expect(events.length).toBe(2);
    const person = events.find((e) => e.eventType === 'person_detected');
    expect(person?.snapshotUrl).toBeTruthy();
    expect(person?.cameraName).toBe('Cámara pasillo 1');
    const zone = events.find((e) => e.eventType === 'zone_triggered');
    expect(zone?.kind).toBe('alarm');
    expect(zone?.snapshotUrl).toBeNull();

    // Filtro por tipo (solo alarmas).
    const alarms = await request(app.getHttpServer()).get('/cameras/events?kind=alarm').set(auth);
    expect((alarms.body as unknown[]).length).toBe(1);

    // La cámara aparece en el listado de dispositivos con lastEventAt seteado.
    const devices = await request(app.getHttpServer()).get('/cameras/devices').set(auth);
    expect((devices.body as { lastEventAt: string | null }[])[0]?.lastEventAt).toBeTruthy();

    // --- Cross-link: crear una incidencia a partir del evento de alarma ---
    const alarmEvent = (alarms.body as { id: string; eventType: string }[])[0]!;
    const inc = await request(app.getHttpServer())
      .post(`/cameras/events/${alarmEvent.id}/incident`)
      .set(auth)
      .send({});
    expect(inc.status).toBe(201);
    expect(inc.body.title).toBe('Alarma: zone_triggered'); // título derivado del evento
    expect(inc.body.severity).toBe('high'); // las alarmas → severidad alta
    const incidentId = inc.body.id as string;

    // El evento queda vinculado a la incidencia (incidentId + título en el DTO).
    const feed2 = await request(app.getHttpServer()).get('/cameras/events?kind=alarm').set(auth);
    const linked = (
      feed2.body as { id: string; incidentId: string | null; incidentTitle: string | null }[]
    )[0];
    expect(linked?.incidentId).toBe(incidentId);
    expect(linked?.incidentTitle).toBe('Alarma: zone_triggered');

    // Filtro por incidencia → devuelve el evento vinculado (para la ficha de incidencia).
    const byIncident = await request(app.getHttpServer())
      .get(`/cameras/events?incidentId=${incidentId}`)
      .set(auth);
    expect((byIncident.body as unknown[]).length).toBe(1);

    // La incidencia existe en el módulo de incidencias.
    const incidentDetail = await request(app.getHttpServer())
      .get(`/incidents/${incidentId}`)
      .set(auth);
    expect(incidentDetail.status).toBe(200);
    expect(incidentDetail.body.metadata?.source).toBe('camera');

    // Desvincular → el evento deja de tener incidencia.
    const unlink = await request(app.getHttpServer())
      .delete(`/cameras/events/${alarmEvent.id}/incident`)
      .set(auth);
    expect(unlink.status).toBe(200);
    expect(unlink.body.incidentId).toBeNull();
  });

  it('acciones salientes: snapshot on-demand + armar/desarmar (provider stub)', async () => {
    const owner = await registerVerifiedUser(app, 'cam-control');
    await setTenantPlan(owner.slug, 'pro');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const facility = await request(app.getHttpServer())
      .post('/facilities')
      .set(auth)
      .send({ name: 'Local control' });

    // Cámara con provider 'stub' (simula el equipo) + datos de conexión.
    const dev = await request(app.getHttpServer()).post('/cameras/devices').set(auth).send({
      facilityId: facility.body.id,
      name: 'NVR stub',
      channel: 1,
      provider: 'stub',
      controlUrl: 'http://127.0.0.1:1',
      controlSecret: 'admin:pw',
    });
    expect(dev.status).toBe(201);
    expect(dev.body.controlUrl).toBe('http://127.0.0.1:1');
    expect(dev.body.hasControlSecret).toBe(true);
    const deviceId = dev.body.id as string;

    // Snapshot on-demand → el stub devuelve un JPEG → se guarda y aparece en el feed.
    const snap = await request(app.getHttpServer())
      .post(`/cameras/devices/${deviceId}/snapshot`)
      .set(auth);
    expect(snap.status).toBe(200);
    expect(snap.body.dispatched).toBe(true);
    expect(snap.body.snapshotUrl).toBeTruthy();

    const feed = await request(app.getHttpServer()).get('/cameras/events').set(auth);
    const onDemand = (feed.body as { eventType: string }[]).find(
      (e) => e.eventType === 'on_demand_snapshot',
    );
    expect(onDemand).toBeDefined();

    // Armar / desarmar → el stub simula éxito.
    const armed = await request(app.getHttpServer())
      .post(`/cameras/devices/${deviceId}/arm`)
      .set(auth);
    expect(armed.status).toBe(200);
    expect(armed.body.dispatched).toBe(true);

    // Un device 'generic' no soporta acciones salientes → dispatched:false limpio.
    const generic = await request(app.getHttpServer())
      .post('/cameras/devices')
      .set(auth)
      .send({ facilityId: facility.body.id, name: 'Cam generic', provider: 'generic' });
    const snapGeneric = await request(app.getHttpServer())
      .post(`/cameras/devices/${generic.body.id}/snapshot`)
      .set(auth);
    expect(snapGeneric.status).toBe(200);
    expect(snapGeneric.body.dispatched).toBe(false);
    expect(snapGeneric.body.message).toBe('provider_sin_acciones');
  });

  it('sin autenticación no se puede listar el feed (401)', async () => {
    await request(app.getHttpServer()).get('/cameras/events').expect(401);
  });

  it('admite la ráfaga de un equipo y frena los tokens malos', async () => {
    const owner = await registerVerifiedUser(app, 'camburst');
    await setTenantPlan(owner.slug, 'pro');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const facility = await request(app.getHttpServer())
      .post('/facilities')
      .set(auth)
      .send({ name: 'Local con alarma' });
    const dev = await request(app.getHttpServer())
      .post('/cameras/devices')
      .set(auth)
      .send({ facilityId: facility.body.id, name: 'Central', provider: 'generic' });
    const ip = `198.51.100.${1 + Math.floor(Math.random() * 250)}`;
    const push = (token: string) =>
      request(app.getHttpServer())
        .post('/webhooks/cameras/events')
        .set('X-Forwarded-For', ip)
        .set('X-Camera-Token', token)
        .send({ eventType: 'motion' });

    for (let i = 0; i < CAMERA_BAD_TOKENS_PER_MINUTE; i++) await push('malo').expect(401);
    await push('malo').expect(429);
    // El equipo de la misma IP sigue entrando, hasta su propio tope.
    const token = dev.body.revealedIngestToken as string;
    for (let i = 0; i < CAMERA_DEVICE_EVENTS_PER_MINUTE; i++) await push(token).expect(200);
    await push(token).expect(429);
  });

  it('admite capturas grandes solo con el token de un equipo activo', async () => {
    const owner = await registerVerifiedUser(app, 'cambig');
    await setTenantPlan(owner.slug, 'pro');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const facility = await request(app.getHttpServer())
      .post('/facilities')
      .set(auth)
      .send({ name: 'Local con capturas' });
    const dev = await request(app.getHttpServer())
      .post('/cameras/devices')
      .set(auth)
      .send({ facilityId: facility.body.id, name: 'Entrada', provider: 'generic' });
    const push = (token: string, chars: number) =>
      request(app.getHttpServer())
        .post('/webhooks/cameras/events')
        .set('X-Camera-Token', token)
        .send({ eventType: 'intrusion', kind: 'alarm', imageBase64: 'A'.repeat(chars) });
    const token = dev.body.revealedIngestToken as string;

    // Casi el máximo del esquema (unos 9 MB de imagen).
    const ok = await push(token, 11_999_996).expect(200);
    const feed = await request(app.getHttpServer()).get('/cameras/events').set(auth).expect(200);
    const event = (feed.body as { id: string; snapshotUrl: string | null }[]).find(
      (e) => e.id === ok.body.id,
    );
    expect(event?.snapshotUrl).toBeTruthy();

    // Sin un token válido el cuerpo grande ni se lee.
    await push('malo', 300_000).expect(413);
    // Ni con token válido se pasa del tope de la ruta.
    await push(token, 14_000_000).expect(413);
  });
});
