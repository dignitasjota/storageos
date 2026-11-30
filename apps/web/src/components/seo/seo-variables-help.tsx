import { SEO_TEXT_VARIABLES } from '@storageos/shared';

/**
 * Ayuda bajo los textos SEO: las variables de dato real (`{precio_desde}`…) que
 * la web cambia por el dato de hoy al mostrar la página (SEO web F6).
 */
export function SeoVariablesHelp({ className = '' }: { className?: string }) {
  return (
    <div className={`rounded-md bg-muted/50 p-3 text-xs text-muted-foreground ${className}`}>
      <p>
        Puedes escribir estas variables y la web pondrá el dato real de hoy (así un precio no se
        queda viejo). Si el dato no existe, la variable se quita con las palabras que la acompañan
        («desde {'{precio_desde}'}/mes» entero).
      </p>
      <ul className="mt-1.5 space-y-0.5">
        {SEO_TEXT_VARIABLES.map((v) => (
          <li key={v.key}>
            <code className="rounded bg-background px-1 font-mono text-foreground">{`{${v.key}}`}</code>{' '}
            {v.label}
          </li>
        ))}
      </ul>
    </div>
  );
}
