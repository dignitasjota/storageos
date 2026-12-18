'use client';

import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export interface ConfirmOptions {
  title: string;
  description?: ReactNode;
  confirmLabel?: string;
  /** Botón rojo (borrar, devolver, limpiar…). */
  destructive?: boolean;
  /** Pide además un texto opcional (p. ej. el motivo). */
  input?: {
    label: string;
    placeholder?: string;
    required?: boolean;
    /** Texto ya escrito al abrir (se puede cambiar). */
    defaultValue?: string;
    /** Con `password` el texto se devuelve tal cual, sin recortar espacios. */
    type?: 'text' | 'email' | 'password' | 'date';
  };
  /** Pide además marcar o desmarcar algo; se devuelve en `checked`. */
  checkbox?: {
    label: string;
    /** Texto pequeño debajo. */
    hint?: string;
    defaultChecked?: boolean;
  };
}

/**
 * `false` si se cancela; si no, `{ value, checked }` con el texto escrito (o '')
 * y la casilla (false si no se pidió).
 */
type ConfirmResult = false | { value: string; checked: boolean };

type ConfirmFn = (options: ConfirmOptions) => Promise<ConfirmResult>;

const ConfirmContext = createContext<ConfirmFn | null>(null);

/**
 * Diálogo de confirmación de los paneles (sustituye a `window.confirm` y
 * `window.prompt`, que el navegador puede bloquear y no siguen el tema).
 */
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [options, setOptions] = useState<ConfirmOptions | null>(null);
  const [value, setValue] = useState('');
  const [checked, setChecked] = useState(false);
  const resolver = useRef<((r: ConfirmResult) => void) | null>(null);

  const confirm = useCallback<ConfirmFn>((opts) => {
    setOptions(opts);
    setValue(opts.input?.defaultValue ?? '');
    setChecked(opts.checkbox?.defaultChecked ?? false);
    return new Promise<ConfirmResult>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  function close(result: ConfirmResult) {
    resolver.current?.(result);
    resolver.current = null;
    setOptions(null);
  }

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <Dialog open={options !== null} onOpenChange={(open) => !open && close(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{options?.title}</DialogTitle>
            {options?.description && <DialogDescription>{options.description}</DialogDescription>}
          </DialogHeader>
          {options?.input && (
            <div className="space-y-1.5">
              <Label htmlFor="confirm-input">{options.input.label}</Label>
              <Input
                id="confirm-input"
                type={options.input.type ?? 'text'}
                autoComplete={options.input.type === 'password' ? 'current-password' : undefined}
                value={value}
                placeholder={options.input.placeholder}
                onChange={(e) => setValue(e.target.value)}
              />
            </div>
          )}
          {options?.checkbox && (
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-0.5 size-4"
                checked={checked}
                onChange={(e) => setChecked(e.target.checked)}
              />
              <span>
                {options.checkbox.label}
                {options.checkbox.hint && (
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {options.checkbox.hint}
                  </span>
                )}
              </span>
            </label>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => close(false)}>
              Cancelar
            </Button>
            <Button
              variant={options?.destructive ? 'destructive' : 'default'}
              disabled={!!options?.input?.required && !value.trim()}
              onClick={() =>
                close({
                  value: options?.input?.type === 'password' ? value : value.trim(),
                  checked: !!options?.checkbox && checked,
                })
              }
            >
              {options?.confirmLabel ?? 'Confirmar'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </ConfirmContext.Provider>
  );
}

/** Confirmación con diálogo propio: `if (!(await confirm({...}))) return;` */
export function useConfirm(): ConfirmFn {
  const fn = useContext(ConfirmContext);
  if (!fn) throw new Error('useConfirm fuera de <ConfirmProvider>');
  return fn;
}
