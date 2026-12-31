import { ConfigModule } from '@nestjs/config';

import { type Env, envSchema } from './env.schema';

/**
 * Modulo de configuracion del API. Valida `process.env` contra `envSchema`
 * en el arranque y deja disponible `ConfigService<Env, true>` con tipado
 * estricto (las claves estan tipadas, los valores no son `string | undefined`).
 */
export const AppConfigModule = ConfigModule.forRoot({
  isGlobal: true,
  cache: true,
  validate: (raw) => {
    // Sin la variable el API ejecutaría las tareas a la vez que el worker. Va aquí
    // y no en el esquema, que solo ve el valor ya completado.
    if (raw.NODE_ENV === 'production' && !raw.ENABLE_WORKERS_IN_API) {
      throw new Error('En producción hay que indicar ENABLE_WORKERS_IN_API («true» o «false»)');
    }
    const result = envSchema.safeParse(raw);
    if (!result.success) {
      const formatted = result.error.issues
        .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('\n');
      throw new Error(`Configuracion de entorno invalida:\n${formatted}`);
    }
    return result.data;
  },
});

export type { Env };
