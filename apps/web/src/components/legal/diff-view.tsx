import { legalDiff, type LegalDiffPart } from '@storageos/shared';

const DEL_LINE = 'bg-red-50 text-red-900 dark:bg-red-950/50 dark:text-red-200';
const ADD_LINE = 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200';

function DiffParts({ parts, mark }: { parts: LegalDiffPart[]; mark: string }) {
  return (
    <>
      {parts.map((p, i) =>
        p.changed ? (
          <mark key={i} className={`rounded-sm text-inherit ${mark}`}>
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
}

/** Dos textos legales comparados: en rojo lo que había, en verde lo nuevo. */
export function DiffView({
  before,
  after,
  onlyChanges = false,
  className = 'mt-2 max-h-[50vh] overflow-auto rounded border bg-background p-2 font-mono text-xs',
}: {
  before: string;
  after: string;
  /** Sin los párrafos que no han cambiado. */
  onlyChanges?: boolean;
  className?: string;
}) {
  const lines = legalDiff(before, after).filter((d) => !onlyChanges || d.type !== 'same');
  return (
    <div className={`text-foreground ${className}`}>
      {lines.map((d, k) =>
        d.type === 'edit' ? (
          <div key={k} className={onlyChanges ? 'mb-3' : undefined}>
            <p className={DEL_LINE}>
              - <DiffParts parts={d.before ?? []} mark="bg-red-200 line-through dark:bg-red-800" />
            </p>
            <p className={ADD_LINE}>
              + <DiffParts parts={d.after ?? []} mark="bg-emerald-200 dark:bg-emerald-800" />
            </p>
          </div>
        ) : (
          <p
            key={k}
            className={`${onlyChanges ? 'mb-3 ' : ''}${
              d.type === 'add'
                ? ADD_LINE
                : d.type === 'del'
                  ? `${DEL_LINE} line-through`
                  : 'text-muted-foreground'
            }`}
          >
            {d.type === 'add' ? '+ ' : d.type === 'del' ? '- ' : '  '}
            {d.text}
          </p>
        ),
      )}
    </div>
  );
}
