/**
 * The API types through Nx: unobase.yaml's api-types (its file and names) gives the project the targets api-types and
 * api-types-check (@unobase/nx); the database is the one the common steps started and migrated.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Step } from '../../runner/steps/step.ts';

export const steps: Step[] = [
  {
    name: 'The API types through Nx (nx run my-app-unobase:api-types)',
    async action(ctx) {
      // As the builder writes it in unobase.yaml (docs/configuration.md in unobase): from the Unobase folder, so ../ for
      // the project's folder.
      appendFileSync(
        join(ctx.unobaseDir, 'unobase.yaml'),
        '\napi-types:\n  out: ../nx-api-types.ts\n  name: NxFunctions\n',
      );
      await ctx.run(ctx.pm.exec('nx run my-app-unobase:api-types'));
    },
    async checks(ctx) {
      const types = ctx.readText('nx-api-types.ts');
      ctx.check(
        'nx-api-types.ts: NxFunctions, with hello',
        types.includes('NxFunctions') && types.includes('hello: { args'),
      );
      const check = await ctx.run(ctx.pm.exec('nx run my-app-unobase:api-types-check'), { allowFailure: true });
      ctx.check('api-types-check passes: up to date', check.code === 0, check.output.slice(-2000));
      // A change to the types file, and the check fails.
      const file = join(ctx.project, 'nx-api-types.ts');
      writeFileSync(file, readFileSync(file, 'utf8') + '\n// changed\n');
      const stale = await ctx.run(ctx.pm.exec('nx run my-app-unobase:api-types-check'), { allowFailure: true });
      ctx.check('api-types-check fails when the file is not up to date', stale.code !== 0, stale.code);
    },
  },
];
