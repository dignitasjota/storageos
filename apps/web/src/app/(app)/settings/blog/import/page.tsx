import { ImportWizard } from '@/components/imports/import-wizard';

export default function ImportBlogPostsPage() {
  return (
    <ImportWizard
      entity="blog-posts"
      title="Importar entradas del blog"
      description="Sube un CSV o Excel con tus entradas, por ejemplo las que te ha preparado una IA."
      templateFilename="plantilla-entradas-blog.csv"
      backHref="/settings/blog"
      backLabel="Blog"
      doneHref="/settings/blog"
      doneLabel="Ir al blog"
      note="Una fila por entrada. Hacen falta el título y el contenido (en Markdown, como en el editor: ## para los subtítulos, **negrita**, listas y enlaces). Las categorías van separadas por comas (como mucho 3). Todas entran en borrador y sin portada: súbela en el editor de cada entrada antes de publicarla. Si la dirección (o el título, si no hay dirección) ya es de otra entrada, la fila se salta."
      skipDuplicatesNote="Las entradas que repiten dirección se saltan: no se crea ninguna copia."
    />
  );
}
