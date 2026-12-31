import { Logger } from '@nestjs/common';

import { cronProblem, cronRunContext, type CronRunStore } from '../cron-run-context';

describe('cronProblem', () => {
  it('cuenta el fallo atrapado en la ejecución en curso, y fuera solo avisa', () => {
    const logger = new Logger('prueba');
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const store: CronRunStore = { errors: [], skipped: false, done: false };

    cronRunContext.run(store, () => cronProblem(logger, 'contrato 1: no se pudo'));
    cronProblem(logger, 'fuera de una tarea');

    expect(store.errors).toEqual(['contrato 1: no se pudo']);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
