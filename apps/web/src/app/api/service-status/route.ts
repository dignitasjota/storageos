import { NextResponse } from 'next/server';

import { readPublicServiceStatus } from '@/lib/public-service-status';

/** El estado del servicio desde el propio web (responde aunque el API no lo haga). */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<NextResponse> {
  return NextResponse.json(await readPublicServiceStatus(), {
    headers: { 'Cache-Control': 'no-store' },
  });
}
