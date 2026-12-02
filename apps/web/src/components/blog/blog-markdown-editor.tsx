'use client';

import {
  buttonBlock,
  calloutBlock,
  comparisonBlock,
  faqBlock,
  videoBlock,
} from '@storageos/shared';
import {
  Columns3,
  HelpCircle,
  Image as ImageIcon,
  Link2,
  Loader2,
  MessageSquareWarning,
  MousePointerClick,
  Table2,
  Video,
} from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { toast } from 'sonner';

import { BlogFormatToolbar } from './blog-format-toolbar';
import {
  BlogImageUploadProvider,
  InsertCalloutDialog,
  InsertComparisonDialog,
  InsertFaqDialog,
  InsertImageDialog,
  InsertVideoDialog,
  type BlogImageUploader,
} from './blog-insert-dialogs';

import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { ApiError } from '@/lib/auth/api';
import { inlineEdit, lineEdit, type EditorEdit } from '@/lib/blog/editor-format';

/** Imágenes que se pueden arrastrar o pegar en el texto (las mismas que la portada). */
const INLINE_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

function escapeRegExp(v: string): string {
  return v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Imágenes del texto sin descripción: `![](https://…)`. */
export function imagesWithoutAlt(markdown: string): string[] {
  const urls: string[] = [];
  for (const m of markdown.matchAll(/!\[\s*\]\((https:\/\/[^\s)]+)(?:\s+"[^"]*")?\)/g)) {
    if (!urls.includes(m[1]!)) urls.push(m[1]!);
  }
  return urls;
}

/** Lo que el editor ofrece a los menús propios de cada blog (llamadas a la acción, widgets). */
export interface BlogEditorApi {
  /** Inserta en el cursor: un enlace en la línea, un bloque en una línea propia. */
  insertText: (text: string, asBlock: boolean) => void;
  /** Texto seleccionado ahora en el editor. */
  selectedText: () => string;
}

/**
 * Editor de Markdown del blog que comparten el panel del negocio y el panel
 * admin (blog de trasteros.pro): barra de formato, enlaces y botones, imágenes
 * (botón, arrastrar o pegar, con descripción obligatoria), tabla, comparativa,
 * vídeo, preguntas y recuadro. Lo propio de cada blog (a qué páginas se
 * enlaza, sus llamadas a la acción y widgets) llega por `renderTargetDialog` y
 * `extraTools`.
 */
export function BlogMarkdownEditor({
  id,
  value,
  onChange,
  uploadImage,
  maxLength,
  tableTemplate,
  placeholder,
  renderTargetDialog,
  extraTools,
  help,
  onUploadingChange,
  disabled = false,
}: {
  id: string;
  value: string;
  onChange: Dispatch<SetStateAction<string>>;
  uploadImage: BlogImageUploader;
  maxLength: number;
  /** Tabla de ejemplo que inserta el botón «Tabla». */
  tableTemplate: string;
  placeholder?: string;
  renderTargetDialog: (args: {
    kind: 'link' | 'button';
    initialText: string;
    onClose: () => void;
    onInsert: (text: string, href: string) => void;
  }) => ReactNode;
  extraTools?: (api: BlogEditorApi) => ReactNode;
  /** Ayuda bajo el texto (después del aviso de imágenes y bloques). */
  help?: ReactNode;
  onUploadingChange?: (count: number) => void;
  disabled?: boolean;
}) {
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const uploadSeq = useRef(0);
  const [insert, setInsert] = useState<{ kind: 'link' | 'button'; text: string } | null>(null);
  const [comparisonOpen, setComparisonOpen] = useState(false);
  const [imageOpen, setImageOpen] = useState(false);
  const [videoOpen, setVideoOpen] = useState(false);
  const [faqOpen, setFaqOpen] = useState(false);
  const [callout, setCallout] = useState<{ text: string } | null>(null);
  // Imágenes arrastradas o pegadas: cuántas se están subiendo y cuáles faltan por describir.
  const [uploading, setUploading] = useState(0);
  const [altQueue, setAltQueue] = useState<string[]>([]);
  const missingAlt = imagesWithoutAlt(value);

  // El diálogo no deja guardar mientras se sube una imagen.
  useEffect(() => {
    onUploadingChange?.(uploading);
  }, [uploading, onUploadingChange]);

  /**
   * Aplica un cambio al texto. Si el editor tiene el foco, con `insertText`
   * del navegador para que «Deshacer» (⌘Z) siga funcionando; si no (p. ej. con
   * otro diálogo abierto encima), cambiando el valor.
   */
  function applyEdit(edit: EditorEdit) {
    const el = editorRef.current;
    let done = false;
    if (el) {
      el.focus();
      if (document.activeElement === el) {
        el.setSelectionRange(edit.start, edit.end);
        done = edit.text
          ? document.execCommand('insertText', false, edit.text)
          : document.execCommand('delete');
        // Algún navegador no avisa del cambio: se lee del propio editor.
        if (done) onChange(el.value);
      }
    }
    if (!done) {
      onChange((v) => v.slice(0, edit.start) + edit.text + v.slice(Math.min(edit.end, v.length)));
    }
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(edit.selStart, edit.selEnd);
    });
  }

  function insertText(text: string, asBlock: boolean) {
    const el = editorRef.current;
    const current = el?.value ?? value;
    const start = el?.selectionStart ?? current.length;
    const end = el?.selectionEnd ?? current.length;
    const before = current.slice(0, start);
    const after = current.slice(end);
    const chunk = asBlock
      ? `${before && !before.endsWith('\n') ? '\n' : ''}${text}\n${after.startsWith('\n') ? '' : '\n'}`
      : text;
    const caret = start + chunk.length;
    applyEdit({ start, end, text: chunk, selStart: caret, selEnd: caret });
  }

  function selectedText(): string {
    const el = editorRef.current;
    if (!el) return '';
    return value.slice(el.selectionStart, el.selectionEnd);
  }

  function formatInline(format: 'bold' | 'italic') {
    const el = editorRef.current;
    if (!el) return;
    applyEdit(inlineEdit(el.value, el.selectionStart, el.selectionEnd, format));
  }

  function formatLines(format: 'h2' | 'h3' | 'ul' | 'ol' | 'quote') {
    const el = editorRef.current;
    if (!el) return;
    applyEdit(lineEdit(el.value, el.selectionStart, el.selectionEnd, format));
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
    const key = e.key.toLowerCase();
    if (key === 'b' || key === 'i') {
      e.preventDefault();
      formatInline(key === 'b' ? 'bold' : 'italic');
    }
  }

  /**
   * Imágenes arrastradas o pegadas sobre el texto: se suben una tras otra; un
   * marcador ocupa su sitio mientras tanto y luego se pide la descripción.
   */
  async function uploadInlineImages(files: File[]) {
    const images = files.filter((f) => INLINE_IMAGE_TYPES.includes(f.type));
    if (images.length < files.length) {
      toast.error('Solo se pueden poner imágenes JPG, PNG o WebP.');
    }
    for (const file of images) {
      uploadSeq.current += 1;
      const marker = `![Subiendo imagen… ${uploadSeq.current}]()`;
      insertText(marker, true);
      setUploading((n) => n + 1);
      try {
        const url = await uploadImage(file);
        onChange((v) => v.replace(marker, `![](${url})`));
        setAltQueue((q) => [...q, url]);
      } catch (err) {
        onChange((v) => v.replace(`${marker}\n`, '').replace(marker, ''));
        toast.error(
          err instanceof ApiError
            ? err.body.message
            : `No se pudo subir «${file.name}» (JPG, PNG o WebP de hasta 5 MB).`,
        );
      } finally {
        setUploading((n) => n - 1);
      }
    }
  }

  function filesOf(list: DataTransferItemList | null | undefined): File[] {
    return Array.from(list ?? [])
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter((f): f is File => !!f && f.type.startsWith('image/'));
  }

  function onPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    if (disabled) return;
    const files = filesOf(e.clipboardData?.items);
    // Sin imágenes (texto normal): se pega como siempre.
    if (files.length === 0) return;
    e.preventDefault();
    void uploadInlineImages(files);
  }

  function onDrop(e: React.DragEvent<HTMLTextAreaElement>) {
    if (disabled) return;
    const files = filesOf(e.dataTransfer?.items);
    if (files.length === 0) return;
    e.preventDefault();
    void uploadInlineImages(files);
  }

  /** Pone la descripción a una imagen del texto que no la tenía. */
  function describeImage(url: string, markdown: string) {
    const re = new RegExp(`!\\[\\s*\\]\\(${escapeRegExp(url)}(?:\\s+"[^"]*")?\\)`);
    onChange((v) => v.replace(re, markdown));
  }

  const api: BlogEditorApi = { insertText, selectedText };

  return (
    <BlogImageUploadProvider upload={uploadImage}>
      {!disabled && <BlogFormatToolbar onInline={formatInline} onLines={formatLines} />}
      {!disabled && (
        <div className="flex flex-wrap gap-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setInsert({ kind: 'link', text: selectedText() })}
          >
            <Link2 className="mr-1 h-4 w-4" /> Enlace
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setInsert({ kind: 'button', text: selectedText() })}
          >
            <MousePointerClick className="mr-1 h-4 w-4" /> Botón
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => setImageOpen(true)}>
            <ImageIcon className="mr-1 h-4 w-4" /> Imagen
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => insertText(`\n${tableTemplate}\n`, true)}
          >
            <Table2 className="mr-1 h-4 w-4" /> Tabla
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => setComparisonOpen(true)}>
            <Columns3 className="mr-1 h-4 w-4" /> Comparativa
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => setVideoOpen(true)}>
            <Video className="mr-1 h-4 w-4" /> Vídeo
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => setFaqOpen(true)}>
            <HelpCircle className="mr-1 h-4 w-4" /> Preguntas
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setCallout({ text: selectedText() })}
          >
            <MessageSquareWarning className="mr-1 h-4 w-4" /> Destacado
          </Button>
          {extraTools?.(api)}
        </div>
      )}
      <Textarea
        id={id}
        ref={editorRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onDrop={onDrop}
        rows={14}
        maxLength={maxLength}
        readOnly={disabled}
        className="font-mono text-xs"
        placeholder={placeholder}
        aria-describedby={`${id}-help`}
      />
      {uploading > 0 && (
        <p className="flex items-center gap-1 text-xs text-muted-foreground" role="status">
          <Loader2 className="h-3 w-3 animate-spin" />
          {uploading === 1 ? 'Subiendo una imagen…' : `Subiendo ${uploading} imágenes…`}
        </p>
      )}
      {!disabled && missingAlt.length > 0 && altQueue.length === 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
          <span>
            {missingAlt.length === 1
              ? 'Una imagen no tiene descripción'
              : `${missingAlt.length} imágenes no tienen descripción`}{' '}
            (la necesitan Google y quien usa un lector de pantalla).
          </span>
          <Button type="button" size="sm" variant="outline" onClick={() => setAltQueue(missingAlt)}>
            Describir
          </Button>
        </div>
      )}
      <div id={`${id}-help`} className="text-xs text-muted-foreground">
        {help}
      </div>

      {imageOpen && (
        <InsertImageDialog
          open
          onOpenChange={setImageOpen}
          onInsert={(markdown) => insertText(markdown, true)}
        />
      )}
      {altQueue[0] && (
        <InsertImageDialog
          key={altQueue[0]}
          open
          initialUrl={altQueue[0]}
          onOpenChange={(o) => {
            if (!o) setAltQueue((q) => q.slice(1));
          }}
          onInsert={(markdown) => describeImage(altQueue[0]!, markdown)}
        />
      )}
      {videoOpen && (
        <InsertVideoDialog
          open
          onOpenChange={setVideoOpen}
          onInsert={(url) => insertText(videoBlock(url), true)}
        />
      )}
      {faqOpen && (
        <InsertFaqDialog
          open
          onOpenChange={setFaqOpen}
          onInsert={(items, withHeading) =>
            insertText(
              `${withHeading ? '## Preguntas frecuentes\n\n' : ''}${faqBlock(items)}`,
              true,
            )
          }
        />
      )}
      {callout && (
        <InsertCalloutDialog
          open
          initialText={callout.text}
          onOpenChange={(o) => !o && setCallout(null)}
          onInsert={(kind, text) => insertText(calloutBlock(kind, text), true)}
        />
      )}
      {comparisonOpen && (
        <InsertComparisonDialog
          open
          onOpenChange={setComparisonOpen}
          onInsert={(columns) => insertText(comparisonBlock(columns), true)}
        />
      )}
      {insert &&
        renderTargetDialog({
          kind: insert.kind,
          initialText: insert.text,
          onClose: () => setInsert(null),
          onInsert: (text, href) =>
            insert.kind === 'link'
              ? insertText(`[${text.replace(/[[\]]/g, '')}](${href})`, false)
              : insertText(buttonBlock(text, href), true),
        })}
    </BlogImageUploadProvider>
  );
}
