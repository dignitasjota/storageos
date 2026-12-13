'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useConfirmSuperAdminEmail } from '@/lib/admin/hooks';
import { ApiError } from '@/lib/auth/api';

/**
 * Confirmar el email nuevo de una cuenta del panel. Pide pulsar un botón: algunos
 * filtros de correo abren los enlaces solos.
 */
export default function AdminConfirmEmailPage() {
  const { token } = useParams<{ token: string }>();
  const confirm = useConfirmSuperAdminEmail();
  const code = confirm.error instanceof ApiError ? confirm.error.body.code : null;

  return (
    <div className="flex min-h-screen flex-col items-center justify-center px-4 py-12">
      <Card className="w-full max-w-md border-border/60">
        <CardHeader className="space-y-2 text-center">
          <CardTitle className="text-2xl">Confirma tu email</CardTitle>
          <CardDescription>Panel de administración de TrasterOS.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 text-center">
          {confirm.isSuccess ? (
            <p role="status">Hecho. A partir de ahora entras con esta dirección.</p>
          ) : (
            <>
              {confirm.isError && (
                <p role="alert" className="rounded-md border border-destructive/40 p-3 text-sm">
                  {code === 'invalid_token'
                    ? 'El enlace no es válido o ha caducado. Pide que vuelvan a cambiar el email.'
                    : confirm.error instanceof ApiError
                      ? confirm.error.body.message
                      : 'No hemos podido confirmarlo. Inténtalo otra vez.'}
                </p>
              )}
              <Button
                className="w-full"
                disabled={confirm.isPending}
                onClick={() => confirm.mutate(token)}
              >
                Confirmar este email
              </Button>
            </>
          )}
          <Button asChild variant="link" className="w-full">
            <Link href="/admin/login">Ir al panel</Link>
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
