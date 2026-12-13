import { redirect } from 'next/navigation';

/** La limpieza es ahora una pestaña de «Webhooks de los tenants». */
export default function WebhooksCleanupRedirect() {
  redirect('/admin/webhooks?tab=cleanup');
}
