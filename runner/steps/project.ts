/**
 * The builder's repository, the Unobase packages in it, its unobase/ folder (`unobase init`) and the backend the builder
 * writes, typechecked: as a builder does in a terminal and an editor (docs/cli.md and docs/backend.md in unobase).
 */
import { join } from 'node:path';

import { ADAPTERS, backendFiles, devLibraries, FRAMEWORK_LIBRARIES } from '../backend.ts';
import type { Context } from '../context.ts';
import { PIECES } from '../testcase.ts';
import { NotWritten, type Step } from './step.ts';

/** How long the runner waits for npm to serve a version right after its release. */
const WAIT_MINUTES = 30;

/** The versions of the package managers a builder's package.json names (`packageManager`). */
const PACKAGE_MANAGER_VERSIONS = { pnpm: '12.26.0', yarn: '4.19.0', bun: '1.4.5' } as const;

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

/** The @unobase packages a package depends on, as npm lists them (without the scope): [] while npm doesn't know it. */
async function unobaseDependencies(ctx: Context, name: string): Promise<string[]> {
  const found = await ctx.run(`npm view @unobase/${name}@${ctx.version} dependencies --json --prefer-online`, {
    cwd: ctx.dir,
    allowFailure: true,
  });
  if (found.code !== 0 || !found.output.trim()) return [];
  const dependencies = JSON.parse(found.output) as Record<string, string>;
  return Object.keys(dependencies)
    .filter((dependency) => dependency.startsWith('@unobase/'))
    .map((dependency) => dependency.slice('@unobase/'.length));
}

/** The @unobase packages the builder's backend uses: core, its pieces, its framework's adapter. */
function backendPackages(ctx: Context): string[] {
  return ['core', ...ctx.testcase.pieces, ADAPTERS[ctx.testcase.framework]];
}

/**
 * The libraries these packages ask for (their peer dependencies), at the versions Unobase tests: the least each one
 * accepts, `>=1.7.29` installed as `^1.7.29` (docs/backend.md in unobase, "Versions").
 */
async function peerLibraries(ctx: Context, packages: string[]): Promise<string[]> {
  const libraries = new Map<string, string>();
  for (const name of packages) {
    const found = await ctx.run(`npm view @unobase/${name}@${ctx.version} peerDependencies --json`, { cwd: ctx.dir });
    const peers = (found.output.trim() ? JSON.parse(found.output) : {}) as Record<string, string>;
    for (const [library, range] of Object.entries(peers)) {
      if (!library.startsWith('@unobase/')) libraries.set(library, range.replace(/^>=\s*/, '^'));
    }
  }
  return [...libraries].map(([library, range]) => `${library}@${range}`);
}

/** The builder's repository, before Unobase: a package.json, as their package manager's init or their editor makes it. */
export const repository: Step = {
  name: "The builder's repository",
  async action(ctx) {
    const { testcase } = ctx;
    if (testcase.layout === 'workspace' || testcase.monorepo !== 'none') {
      throw new NotWritten(
        `layout "${testcase.layout}" with monorepo "${testcase.monorepo}": the runner can't make that workspace yet`,
      );
    }
    ctx.project = join(ctx.dir, 'my-app');
    const pm = testcase.packageManager;
    ctx.writeText(
      'package.json',
      JSON.stringify(
        {
          name: 'my-app',
          private: true,
          type: 'module',
          ...(pm === 'npm' ? {} : { packageManager: `${pm}@${PACKAGE_MANAGER_VERSIONS[pm]}` }),
        },
        null,
        2,
      ) + '\n',
    );
    if (pm === 'yarn') {
      // node_modules, as Node and Docker Compose read them (docs/cli.md in unobase); Unobase's releases install the day
      // they are out, the rest waits for Yarn's one-day minimum age.
      ctx.writeText('.yarnrc.yml', "nodeLinker: node-modules\nnpmPreapprovedPackages:\n  - '@unobase/*'\n");
    }
  },
  async checks(ctx) {
    ctx.checkFiles('package.json');
  },
};

/** The packages of the builder's backend and the unobase command, with the package manager's add. */
export const install: Step = {
  name: 'Install the packages',
  async action(ctx) {
    const packages = backendPackages(ctx);
    // Right after a release, npm serves each package when it is ready, not all at once: wait for those used. Its
    // version listed is not enough: its file (the tarball) can answer 404 for a while longer (0.4.0: @unobase/realtime
    // and @unobase/fastify, about 20 minutes), and the install fails. Both are waited for.
    // unobase admin runs @unobase/admin-backend, which brings its own @unobase packages (@unobase/hono, whatever the
    // test case's framework): those too.
    const used = new Set([...packages, 'cli']);
    if (ctx.testcase.pieces.includes('admin')) {
      used.add('admin-backend');
      for (const name of await unobaseDependencies(ctx, 'admin-backend')) used.add(name);
    }
    const until = Date.now() + WAIT_MINUTES * 60_000;
    for (const name of used) {
      while (!(await served(ctx, name))) {
        if (Date.now() > until) {
          throw new Error(`npm doesn't serve @unobase/${name}@${ctx.version} after ${WAIT_MINUTES} minutes`);
        }
        await new Promise((r) => setTimeout(r, 20_000));
      }
    }
    const libraries = await peerLibraries(ctx, packages);
    await ctx.run(
      ctx.pm.add([
        ...packages.map((name) => `@unobase/${name}@${ctx.version}`),
        ...libraries,
        ...FRAMEWORK_LIBRARIES[ctx.testcase.framework],
      ]),
    );
    await ctx.run(ctx.pm.add([`@unobase/cli@${ctx.version}`, ...devLibraries(ctx.testcase.framework)], { dev: true }));
  },
  async checks(ctx) {
    for (const name of [...backendPackages(ctx), 'cli']) {
      const installed = ctx.readJson(`node_modules/@unobase/${name}/package.json`).version;
      ctx.check(`@unobase/${name} ${ctx.version} is installed`, installed === ctx.version, installed);
    }
    // Only the pieces asked for.
    const pkg = ctx.readJson('package.json');
    for (const piece of PIECES.filter((p) => !ctx.testcase.pieces.includes(p))) {
      ctx.check(`package.json doesn't list @unobase/${piece}`, !pkg.dependencies?.[`@unobase/${piece}`]);
    }
  },
};

/** `unobase init`: the project's unobase/ folder, and nothing else of the builder's changed. */
export const init: Step = {
  name: 'Its unobase/ folder (unobase init)',
  async action(ctx) {
    await ctx.run(ctx.pm.exec('unobase init'));
  },
  async checks(ctx) {
    // unobase.yaml, the app's settings; unobase-local.yaml, this machine's; db/, the SQL.
    ctx.checkFiles(
      'unobase/unobase.yaml',
      'unobase/unobase-local.yaml',
      'unobase/db/migrations',
      'unobase/db/functions',
      'unobase/db/seeds/local',
    );
    ctx.check(
      'named after package.json: project: my-app',
      /^project: my-app$/m.test(ctx.readText('unobase/unobase.yaml')),
    );
    // This machine's ports, chosen by unobase init, in unobase-local.yaml.
    ctx.readPorts();
    ctx.check(`its ports in unobase-local.yaml: the backend at ${ctx.backendUrl}`, ctx.backendUrl !== '');
    const pkg = ctx.readJson('package.json');
    ctx.check(
      "the builder's package.json is theirs: no workspaces added",
      pkg.workspaces === undefined,
      pkg.workspaces,
    );
  },
};

/** The backend the builder writes (runner/backend.ts, from docs/backend.md), typechecked against the packages' types. */
export const backend: Step = {
  name: 'The backend the builder writes, typechecked',
  async action(ctx) {
    for (const [path, content] of Object.entries(backendFiles(ctx.testcase.framework, ctx.testcase.pieces))) {
      ctx.writeText(path, content);
    }
    await ctx.run(ctx.pm.exec('tsc -p backend/tsconfig.json'));
  },
  async checks(ctx) {
    ctx.check('the backend typechecks', true);
    // What the backend loads: the repository's copy of @unobase/core, at the version tested.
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
