'use client';

import type { ImportApi } from '@/lib/imports/hooks';

import { ImportWizard } from '@/components/imports/import-wizard';
import { adminApiFetch } from '@/lib/admin/api';

/** El importador del blog de trasteros.pro: el mismo asistente, con la sesión del panel admin. */
const ADMIN_BLOG_IMPORT: ImportApi = {
  basePath: '/admin/platform/blog/import',
  fetch: (path, options) => adminApiFetch(path, options),
  invalidate: [['admin', 'platform', 'blog']],
};

export default function ImportPlatformBlogPostsPage() {
  return (
    <ImportWizard
      entity="blog-posts"
      api={ADMIN_BLOG_IMPORT}
      title="Importar entradas del blog de TrasterOS"
      description="Sube un CSV o Excel con las entradas, por ejemplo las que ha preparado una IA."
      templateFilename="plantilla-blog-trasteros.csv"
      backHref="/admin/blog"
      backLabel="Blog de TrasterOS"
      doneHref="/admin/blog"
      doneLabel="Ir al blog"
      note="Una fila por entrada. Hacen falta el título y el contenido (en Markdown, como en el editor: ## para los subtítulos, **negrita**, listas y enlaces). Las categorías van separadas por comas (como mucho 3). Todas entran en borrador y sin portada: súbela en el editor de cada entrada antes de publicarla. Si la dirección (o el título, si no hay dirección) ya es de otra entrada, la fila se salta."
      skipDuplicatesNote="Las entradas que repiten dirección se saltan: no se crea ninguna copia."
    />
  );
}
