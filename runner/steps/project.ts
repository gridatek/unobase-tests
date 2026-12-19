/**
 * The builder's repository, the Unobase packages in it, its unobase/ folder (`unobase init`) and the backend the builder
 * writes, typechecked: as a builder does in a terminal and an editor (docs/cli.md and docs/backend.md in unobase).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ADAPTERS, backendFiles, devLibraries, FRAMEWORK_LIBRARIES } from '../backend.ts';
import { type Context, TURBO_TASKS } from '../context.ts';
import { FEATURES } from '../testcase.ts';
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

/** The @unobase packages the builder's backend uses: core, its features, its framework's adapter. */
function backendPackages(ctx: Context): string[] {
  return ['core', ...ctx.testcase.features, ADAPTERS[ctx.testcase.framework]];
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

/**
 * An Nx workspace as create-nx-workspace makes it (its empty template: npm workspaces in packages/), then the app's
 * folder in it, packages/my-app, with its package.json: the project.
 */
async function nxWorkspace(ctx: Context): Promise<void> {
  if (ctx.testcase.packageManager !== 'npm') {
    throw new NotWritten(
      `Nx with ${ctx.testcase.packageManager}: the runner makes an Nx workspace with npm only, so far`,
    );
  }
  await ctx.run(
    'npx -y create-nx-workspace@latest my-workspace --preset=apps --packageManager=npm --nxCloud=skip --skipGit --interactive=false',
    { cwd: ctx.dir },
  );
  ctx.root = join(ctx.dir, 'my-workspace');
  ctx.project = join(ctx.root, 'packages', 'my-app');
  ctx.writeText('package.json', JSON.stringify({ name: 'my-app', private: true, type: 'module' }, null, 2) + '\n');
}

/**
 * A Turborepo workspace as create-turbo makes it (its basic example, npm workspaces in apps/ and packages/), then the
 * app's folder in it, apps/my-app, with its package.json: the project.
 */
async function turboWorkspace(ctx: Context): Promise<void> {
  if (ctx.testcase.packageManager !== 'npm') {
    throw new NotWritten(
      `Turborepo with ${ctx.testcase.packageManager}: the runner makes a Turborepo workspace with npm only, so far`,
    );
  }
  await ctx.run('npx -y create-turbo@latest my-workspace -m npm --no-git', { cwd: ctx.dir });
  ctx.root = join(ctx.dir, 'my-workspace');
  ctx.project = join(ctx.root, 'apps', 'my-app');
  ctx.writeText('package.json', JSON.stringify({ name: 'my-app', private: true, type: 'module' }, null, 2) + '\n');
}

/** The builder's repository, before Unobase: a package.json, as their package manager's init or their editor makes it. */
export const repository: Step = {
  name: "The builder's repository",
  async action(ctx) {
    const { testcase } = ctx;
    if (testcase.monorepo === 'nx' && testcase.layout === 'workspace') return nxWorkspace(ctx);
    if (testcase.monorepo === 'turbo' && testcase.layout === 'workspace') return turboWorkspace(ctx);
    if (testcase.layout === 'workspace' || testcase.monorepo !== 'none') {
      throw new NotWritten(
        `layout "${testcase.layout}" with monorepo "${testcase.monorepo}": the runner can't make that workspace yet`,
      );
    }
    ctx.project = join(ctx.dir, 'my-app');
    ctx.root = ctx.project;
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
    if (ctx.testcase.monorepo === 'nx') ctx.check('an Nx workspace: nx.json', existsSync(join(ctx.root, 'nx.json')));
    if (ctx.testcase.monorepo === 'turbo') {
      ctx.check('a Turborepo workspace: turbo.json', existsSync(join(ctx.root, 'turbo.json')));
    }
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
    if (ctx.testcase.monorepo === 'nx') used.add('nx');
    if (ctx.testcase.features.includes('admin')) {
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
    // At the repository's root: in a monorepo, its packages are the root's (one version of each, as Nx has it).
    await ctx.run(
      ctx.pm.add([
        ...packages.map((name) => `@unobase/${name}@${ctx.version}`),
        ...libraries,
        ...FRAMEWORK_LIBRARIES[ctx.testcase.framework],
      ]),
      { cwd: ctx.root },
    );
    // With Nx, @unobase/cli comes with the plugin: nx add @unobase/nx adds it (the next step).
    const cli = ctx.testcase.monorepo === 'nx' ? [] : [`@unobase/cli@${ctx.version}`];
    await ctx.run(ctx.pm.add([...cli, ...devLibraries(ctx.testcase.framework)], { dev: true }), { cwd: ctx.root });
  },
  async checks(ctx) {
    for (const name of [...backendPackages(ctx), ...(ctx.testcase.monorepo === 'nx' ? [] : ['cli'])]) {
      const installed = ctx.readJson(`node_modules/@unobase/${name}/package.json`, ctx.root).version;
      ctx.check(`@unobase/${name} ${ctx.version} is installed`, installed === ctx.version, installed);
    }
    // Only the features asked for.
    const pkg = ctx.readJson('package.json', ctx.root);
    for (const feature of FEATURES.filter((p) => !ctx.testcase.features.includes(p))) {
      ctx.check(`package.json doesn't list @unobase/${feature}`, !pkg.dependencies?.[`@unobase/${feature}`]);
    }
  },
};

/** The output's JSON: from its first `{` to its last `}` (npm's notices around it). */
function jsonIn(output: string): any {
  return JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1));
}

/**
 * `unobase init`: in the project's Unobase folder, `unobase/` or the test case's folder, made first (`mkdir unobase`):
 * init makes no folder. Nothing else of the builder's changed.
 */
export const init: Step = {
  name: 'Its Unobase folder (mkdir unobase, then unobase init in it; with Nx, nx g @unobase/nx:project from the root)',
  async action(ctx) {
    const folder = ctx.testcase.folder;
    if (ctx.testcase.monorepo === 'nx') {
      ctx.initOutput = (
        await ctx.run(ctx.pm.exec(`nx g @unobase/nx:project packages/my-app/${folder}`), { cwd: ctx.root })
      ).output;
    } else {
      await ctx.run(`mkdir ${folder}`);
      ctx.initOutput = (await ctx.runUnobase('init')).output;
    }
  },
  async checks(ctx) {
    const folder = ctx.testcase.folder;
    // unobase.yaml, the app's settings; unobase-local.yaml, this machine's; db/, the SQL.
    ctx.checkFiles(
      `${folder}/unobase.yaml`,
      `${folder}/unobase-local.yaml`,
      `${folder}/db/migrations`,
      `${folder}/db/functions`,
      `${folder}/db/seeds/local`,
    );
    if (folder !== 'unobase')
      ctx.check('no unobase/ folder: the one asked for only', !existsSync(join(ctx.project, 'unobase')));
    ctx.check(
      'named after package.json: project: my-app',
      /^project: my-app$/m.test(ctx.readText(`${folder}/unobase.yaml`)),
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
    if (ctx.testcase.monorepo === 'nx') {
      // The generator made the folder and ran unobase init in it, and says which Nx project it is; no project.json.
      ctx.check(
        'unobase init ran: Created unobase.yaml, unobase-local.yaml and db/ for my-app',
        ctx.initOutput.includes('Created unobase.yaml, unobase-local.yaml and db/ for my-app'),
        ctx.initOutput,
      );
      ctx.check(
        'it names the Nx project: my-app-unobase',
        ctx.initOutput.includes('Nx: the project my-app-unobase'),
        ctx.initOutput,
      );
      ctx.check('no project.json written', !existsSync(join(ctx.project, folder, 'project.json')));
      const shown = await ctx.run(ctx.pm.exec('nx show project my-app-unobase --json'), { cwd: ctx.root });
      const project = jsonIn(shown.output);
      ctx.check(
        `the Nx project my-app-unobase, at packages/my-app/${folder}`,
        project.root === `packages/my-app/${folder}`,
        project.root,
      );
      const targets = Object.keys(project.targets ?? {});
      ctx.check(
        'its targets: up, down, migrate, db-reset, admin, config',
        ['up', 'down', 'migrate', 'db-reset', 'admin', 'config'].every((t) => targets.includes(t)),
        targets,
      );
      ctx.check(
        `nx run my-app-unobase:up runs unobase up in packages/my-app/${folder}`,
        project.targets.up.options.command === 'unobase up' &&
          project.targets.up.options.cwd === `packages/my-app/${folder}`,
        project.targets.up.options,
      );
    }
  },
};

/**
 * `nx add @unobase/nx` (docs/cli.md in unobase, "Nx"): installed; its init generator registers it in nx.json and adds
 * @unobase/cli, which the workspace doesn't have yet, at the plugin's version.
 */
export const nxPlugin: Step = {
  name: 'The Nx plugin (nx add @unobase/nx)',
  async action(ctx) {
    await ctx.run(ctx.pm.exec(`nx add @unobase/nx@${ctx.version}`), { cwd: ctx.root });
  },
  async checks(ctx) {
    const pkg = ctx.readJson('package.json', ctx.root);
    const added = pkg.devDependencies?.['@unobase/nx'] ?? pkg.dependencies?.['@unobase/nx'];
    ctx.check(`@unobase/nx ${ctx.version} in the root's package.json`, String(added).includes(ctx.version), added);
    const plugins: (string | { plugin: string })[] = ctx.readJson('nx.json', ctx.root).plugins ?? [];
    ctx.check(
      'registered in nx.json',
      plugins.some((p) => (typeof p === 'string' ? p : p.plugin) === '@unobase/nx'),
      plugins,
    );
    const cli = pkg.devDependencies?.['@unobase/cli'];
    ctx.check(`@unobase/cli added by its init generator: ^${ctx.version}`, cli === `^${ctx.version}`, cli);
    const installed = ctx.readJson('node_modules/@unobase/cli/package.json', ctx.root).version;
    ctx.check(`@unobase/cli ${ctx.version} is installed`, installed === ctx.version, installed);
  },
};

/**
 * Turborepo has no plugin: the builder adds the unobase commands as scripts of the project's package.json
 * (`"unobase:up": "unobase up"`…) and as tasks of turbo.json, never cached, the admin persistent (docs/cli.md in
 * unobase, "Turborepo"). From here, the runner runs them with `turbo run unobase:<command> --filter=my-app`.
 */
export const turboTasks: Step = {
  name: 'Its Turborepo tasks (the builder adds the scripts and turbo.json tasks)',
  async action(ctx) {
    const pkg = ctx.readJson('package.json');
    const folder = ctx.testcase.folder;
    const scripts = TURBO_TASKS.map((c) => [`unobase:${c}`, `cd ${folder} && unobase ${c}`]);
    pkg.scripts = { ...pkg.scripts, ...Object.fromEntries(scripts) };
    ctx.writeText('package.json', JSON.stringify(pkg, null, 2) + '\n');
    const file = join(ctx.root, 'turbo.json');
    const turbo = JSON.parse(readFileSync(file, 'utf8'));
    for (const c of TURBO_TASKS) {
      turbo.tasks[`unobase:${c}`] = c === 'admin' ? { cache: false, persistent: true } : { cache: false };
    }
    writeFileSync(file, JSON.stringify(turbo, null, 2) + '\n');
  },
  async checks(ctx) {
    const dry = await ctx.run(ctx.pm.exec('turbo run unobase:up unobase:admin --filter=my-app --dry=json'), {
      cwd: ctx.root,
    });
    const tasks: any[] = jsonIn(dry.output).tasks ?? [];
    const up = tasks.find((t) => t.taskId === 'my-app#unobase:up');
    const admin = tasks.find((t) => t.taskId === 'my-app#unobase:admin');
    const inFolder = `cd ${ctx.testcase.folder} && unobase up`;
    ctx.check(`turbo run unobase:up runs ${inFolder} in my-app`, up?.command === inFolder, up?.command);
    ctx.check('never cached', up?.resolvedTaskDefinition?.cache === false, up?.resolvedTaskDefinition);
    ctx.check(
      'unobase:admin keeps running (persistent)',
      admin?.resolvedTaskDefinition?.persistent === true,
      admin?.resolvedTaskDefinition,
    );
    const config = await ctx.run(ctx.unobase('config'), { cwd: ctx.root });
    ctx.check(
      `turbo run unobase:config: the backend's port, ${ctx.backendUrl.split(':').pop()}`,
      config.output.includes(`backend.port`) && config.output.includes(ctx.backendUrl.split(':').pop()!),
      config.output.slice(-1500),
    );
  },
};

/** The backend the builder writes (runner/backend.ts, from docs/backend.md), typechecked against the packages' types. */
export const backend: Step = {
  name: 'The backend the builder writes, typechecked',
  async action(ctx) {
    for (const [path, content] of Object.entries(
      backendFiles(ctx.testcase.framework, ctx.testcase.features),
    )) {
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
