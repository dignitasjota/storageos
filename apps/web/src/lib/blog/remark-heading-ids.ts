import { blogHeadingSlug, blogPlainText, type BlogHeading } from '@storageos/shared';

/** Lo mínimo del árbol de Markdown (mdast) que hace falta para dar `id` a los subtítulos. */
interface MdNode {
  type: string;
  depth?: number;
  value?: string;
  alt?: string;
  children?: MdNode[];
  data?: { hProperties?: Record<string, unknown> };
}

function nodeText(node: MdNode): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value ?? '';
  if (node.type === 'image') return node.alt ?? '';
  return (node.children ?? []).map(nodeText).join('');
}

/**
 * Plugin de remark que da a cada subtítulo `##`/`###` (de primer nivel, como
 * los cuenta `blogHeadings`) el `id` que le toca, buscándolo por su texto en
 * orden: así un subtítulo que el índice no conozca no descoloca los demás. Lo
 * usan el blog de los negocios y el de trasteros.pro.
 */
export function remarkHeadingIds(headings: readonly BlogHeading[]) {
  return () => (tree: MdNode) => {
    let next = 0;
    for (const node of tree.children ?? []) {
      if (node.type !== 'heading' || (node.depth !== 2 && node.depth !== 3)) continue;
      const base = blogHeadingSlug(blogPlainText(nodeText(node)));
      for (let k = next; k < headings.length; k++) {
        if (headings[k]!.base !== base) continue;
        node.data = {
          ...node.data,
          hProperties: { ...node.data?.hProperties, id: headings[k]!.id },
        };
        next = k + 1;
        break;
      }
    }
  };
}
