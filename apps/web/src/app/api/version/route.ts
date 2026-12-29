import { NextResponse } from 'next/server';

/**
 * El commit con el que se compiló la imagen de la web, para comprobar tras un
 * despliegue que la web, el API y el worker son de la misma versión
 * (`scripts/check-deploy.sh`).
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(): NextResponse {
  return NextResponse.json(
    { version: (process.env.APP_VERSION ?? '').trim() || null },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
