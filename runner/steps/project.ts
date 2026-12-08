/**
 * Making the project, installing it and typechecking it, as a builder does in a terminal.
 */
import { join } from 'node:path';

import { parse } from 'yaml';

import type { Context } from '../context.ts';
import { PIECES } from '../testcase.ts';
import { NotWritten, type Step } from './step.ts';

/** How long the runner waits for npm to serve a version right after its release. */
const WAIT_MINUTES = 30;

/** Whether npm serves this package at the tested version: listed, and its tarball downloadable. */
async function served(ctx: Context, name: string): Promise<boolean> {
  const found = await ctx.run(`npm view @unobase/${name}@${ctx.version} dist.tarball --prefer-online`, {
    cwd: ctx.dir,
    allowFailure: true,
  });
  const tarball = found.output.trim();
  if (found.code !== 0 || !tarball.startsWith('https://')) return false;
  try {
    const response = await fetch(tarball, { method: 'HEAD', cache: 'no-store' });
    return response.ok;
  } catch {
    return false;
  }
}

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
    // Right after a release, npm serves each package when it is ready, not all at once: wait for those used.
    const adapter = testcase.framework === 'nestjs' ? 'express' : testcase.framework;
    const packages = [
      'cli',
      'core',
      adapter,
      ...testcase.pieces,
      ...(testcase.pieces.includes('admin') ? ['admin-backend'] : []),
    ];
    // Its version listed is not enough: its file (the tarball) can answer 404 for a while longer (0.4.0: @unobase/realtime
    // and @unobase/fastify, about 20 minutes), and the install fails. Both are waited for.
    const until = Date.now() + WAIT_MINUTES * 60_000;
    for (const name of packages) {
      while (!(await served(ctx, name))) {
        if (Date.now() > until) {
          throw new Error(`npm doesn't serve @unobase/${name}@${ctx.version} after ${WAIT_MINUTES} minutes`);
        }
        await new Promise((r) => setTimeout(r, 20_000));
      }
    }
    await ctx.run(
      `${ctx.pm.dlx} @unobase/cli@${ctx.version} create my-app --framework ${testcase.framework} --with ${testcase.pieces.join(',')}`,
      {
        cwd: ctx.dir,
        // Yarn holds back what is less than a day old; yarn dlx runs outside the project, which exempts @unobase/*.
        // On a release's first day, builders do the same (docs/cli.md in unobase, "Yarn's minimum age").
        env: testcase.packageManager === 'yarn' ? { YARN_NPM_MINIMAL_AGE_GATE: '0' } : {},
      },
    );
    ctx.project = join(ctx.dir, 'my-app');
  },
  async checks(ctx) {
    // The Unobase folder: unobase.yaml, the app's settings; unobase-local.yaml, this machine's; db/, the SQL.
    ctx.checkFiles(
      'package.json',
      'unobase/unobase.yaml',
      'unobase/unobase-local.yaml',
      'unobase/db/migrations',
      'unobase/db/seeds/local',
      'backend/package.json',
      'backend/src/main.ts',
    );
    // The backend reads the project's files itself (docs/configuration.md in unobase): main.ts names unobase.yaml and
    // holds no setting.
    const main = ctx.readText('backend/src/main.ts');
    ctx.check("the backend's main.ts names unobase/unobase.yaml", main.includes("'../../unobase/unobase.yaml'"));
    ctx.check("the backend's main.ts holds no setting", !/UB_DB_PORT|UB_SERVER_PORT|UB_AUTH_SECRET/.test(main));
    // This machine's ports, chosen by unobase create, in unobase-local.yaml.
    ctx.readPorts();
    ctx.check(`its ports in unobase-local.yaml: the backend at ${ctx.backendUrl}`, ctx.backendUrl !== '');
    // One version of each library (docs/backend.md, "Versions"). npm: the root package.json has them, a backend lists
    // what it uses at *. pnpm, Yarn and Bun: their catalog has them, the root and a backend list catalog:.
    const root = ctx.readJson('package.json');
    const pm = ctx.testcase.packageManager;
    const catalogFile = { npm: null, pnpm: 'pnpm-workspace.yaml', yarn: '.yarnrc.yml', bun: 'package.json' }[pm];
    const versions =
      pm === 'bun'
        ? (root.workspaces?.catalog ?? {})
        : catalogFile
          ? (parse(ctx.readText(catalogFile))?.catalog ?? {})
          : { ...root.dependencies, ...root.devDependencies };
    const where =
      pm === 'bun'
        ? "package.json's catalog (workspaces.catalog)"
        : catalogFile
          ? `${catalogFile}'s catalog`
          : 'the root';
    for (const name of ['@unobase/core', '@unobase/cli']) {
      ctx.check(`${where} has ${name} ^${ctx.version}`, versions[name] === `^${ctx.version}`, versions[name]);
    }
    const spec = catalogFile ? 'catalog:' : '*';
    if (pm === 'bun') {
      ctx.check("Bun's workspaces: the backend", root.workspaces?.packages?.includes('backend'), root.workspaces);
    }
    if (catalogFile) {
      ctx.check(
        'the root lists everything at catalog:',
        Object.values({ ...root.dependencies, ...root.devDependencies }).every((range) => range === 'catalog:'),
        root.dependencies,
      );
    }
    const backend = ctx.readJson('backend/package.json');
    for (const piece of ['core', ...ctx.testcase.pieces]) {
      const range = backend.dependencies?.[`@unobase/${piece}`];
      ctx.check(`the backend lists @unobase/${piece} at ${spec}`, range === spec, range);
    }
    // Only the pieces asked for: `--with` leaves the others out.
    for (const piece of PIECES.filter((p) => !ctx.testcase.pieces.includes(p))) {
      ctx.check(`the backend doesn't list @unobase/${piece}`, !backend.dependencies?.[`@unobase/${piece}`]);
      ctx.check(
        `its main.ts doesn't start ${piece}()`,
        !ctx.readText('backend/src/main.ts').includes(`@unobase/${piece}'`),
      );
    }
    const adapter = ctx.testcase.framework === 'nestjs' ? 'express' : ctx.testcase.framework;
    ctx.check(`the backend lists @unobase/${adapter}`, backend.dependencies?.[`@unobase/${adapter}`] === spec);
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
    // What the backend itself loads: the same copy, not one of its own at another version.
    const loaded = await ctx.run(
      `node --input-type=module -e "import { createRequire } from 'node:module'; console.log(createRequire(process.cwd() + '/x.js')('@unobase/core/package.json').version)"`,
      { cwd: join(ctx.project, 'backend'), allowFailure: true },
    );
    ctx.check(
      `the backend loads @unobase/core ${ctx.version}`,
      loaded.output.trim() === ctx.version,
      loaded.output.trim(),
    );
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
