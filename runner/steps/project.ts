/**
 * Making the project, installing it and typechecking it, as a builder does in a terminal.
 */
import { join } from 'node:path';

import { NotWritten, type Step } from './step.ts';

/** `unobase create`: the project, its backend in the test case's framework, with its pieces. */
export const create: Step = {
  name: 'Create the project (unobase create)',
  async action(ctx) {
    const { testcase } = ctx;
    if (testcase.layout === 'workspace' || testcase.monorepo !== 'none') {
      throw new NotWritten(
        `layout "${testcase.layout}" with monorepo "${testcase.monorepo}": the runner can't make that workspace yet`,
      );
    }
    await ctx.run(
      `${ctx.pm.dlx} @unobase/cli@${ctx.version} create my-app --framework ${testcase.framework} --with ${testcase.pieces.join(',')}`,
      { cwd: ctx.dir },
    );
    ctx.project = join(ctx.dir, 'my-app');
  },
  async checks(ctx) {
    ctx.checkFiles(
      'package.json',
      'compose.yaml',
      '.env',
      'db/migrations',
      'backend/package.json',
      'backend/src/main.ts',
    );
    const root = ctx.readJson('package.json');
    // One version of each library, the root's; a backend lists what it uses at * (docs/backend.md, "Versions").
    ctx.check(
      `the root has @unobase/core ^${ctx.version}`,
      root.dependencies?.['@unobase/core'] === `^${ctx.version}`,
      root.dependencies?.['@unobase/core'],
    );
    ctx.check(
      `the root has @unobase/cli ^${ctx.version}`,
      root.devDependencies?.['@unobase/cli'] === `^${ctx.version}`,
      root.devDependencies?.['@unobase/cli'],
    );
    const backend = ctx.readJson('backend/package.json');
    for (const piece of ['core', ...ctx.testcase.pieces]) {
      const range = backend.dependencies?.[`@unobase/${piece}`];
      ctx.check(`the backend lists @unobase/${piece} at *`, range === '*', range);
    }
    const adapter = ctx.testcase.framework === 'nestjs' ? 'express' : ctx.testcase.framework;
    ctx.check(`the backend lists @unobase/${adapter}`, backend.dependencies?.[`@unobase/${adapter}`] === '*');
  },
};

/** The package manager's install, in the project. */
export const install: Step = {
  name: 'Install',
  async action(ctx) {
    await ctx.run(ctx.pm.install);
  },
  async checks(ctx) {
    for (const piece of ['core', 'cli', ...ctx.testcase.pieces]) {
      const installed = ctx.readJson(`node_modules/@unobase/${piece}/package.json`).version;
      ctx.check(`@unobase/${piece} ${ctx.version} is installed`, installed === ctx.version, installed);
    }
  },
};

/** The project's typecheck script: the backend's TypeScript against the packages' types. */
export const typecheck: Step = {
  name: 'Typecheck',
  async action(ctx) {
    await ctx.run(ctx.pm.run('typecheck'));
  },
  async checks(ctx) {
    ctx.check('the backend typechecks', true);
  },
};
