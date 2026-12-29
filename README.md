# unobase-tests

[Unobase](https://github.com/gridatek/unobase) as builders get it: a workspace made with npm, pnpm, yarn or bun, with or without Turborepo or Nx, then Unobase from npm, run and used like an app would, with checks after every step. Unobase's own CI tests its packages before a release; this repository tests what npm serves, after it.

## A test case

A folder of `testcases/`, `testcase1`, `testcase2`…, with its `testcase.yaml`:

```yaml
name: npm, standalone, Hono, every feature     # what it is, for people: shown in the logs and in CI
packageManager: npm                          # npm | pnpm | yarn | bun
monorepo: none                               # none | turbo | nx (default: none)
layout: standalone                           # standalone: a repository of its own;
                                             # workspace: Unobase goes into a monorepo the builder made (default: standalone)
framework: hono                              # the backend the builder writes: hono | express | fastify | nestjs (default: hono)
features: [auth, rpc, storage, admin]          # its features, the @unobase packages it installs (default: all)
os: [ubuntu]                                 # ubuntu | windows | macos: where CI runs it (default: ubuntu)
unobase: latest                              # an npm tag (latest, test) or a version: 0.3.0 (default: latest)
folder: unobase                              # the Unobase folder, made, then unobase init in it (default: unobase)
```

An unknown key or value is an error, before anything runs. A test case may add steps of its own in `steps.ts`, run after the common ones:

```ts
import type { Step } from '../../runner/steps/step.ts';

export const steps: Step[] = [
  {
    name: 'Something only this builder does',
    async action(ctx) {
      await ctx.run(ctx.pm.exec('unobase new migration add_orders'));
    },
    async checks(ctx) {
      ctx.checkFiles('db/migrations');
    },
  },
];
```

## The steps

Each step does what the builder does (`action`), then its checks; the first check that fails stops the test case, and what it started is stopped (containers, processes).

| Step | Checks after it |
|---|---|
| The builder's repository | Its `package.json`, as `npm init` or the editor makes it (`packageManager` for pnpm, Yarn and Bun; Yarn's `.yarnrc.yml`: `nodeLinker: node-modules`, `@unobase/*` exempt from its minimum age). With Nx (`monorepo: nx`, `layout: workspace`): a workspace from `create-nx-workspace` (its empty template, npm), the project in `packages/my-app` with its `package.json`. With Turborepo (`monorepo: turbo`): a workspace from `create-turbo` (its basic example, npm), the project in `apps/my-app` |
| Install the packages | First, npm serves every package it needs at that version, listed and downloadable (right after a release, they come one by one; up to 30 minutes). Then the package manager's `add`: `@unobase/core`, the features, the adapter, and their libraries (peer dependencies) at the least version each accepts; `@unobase/cli` and TypeScript as dev dependencies. Every `@unobase` package at the version tested, only the features asked for. In a monorepo, at its root; with Nx, `@unobase/cli` comes with the plugin (next step) |
| The Nx plugin (`nx add @unobase/nx`; Nx only) | `@unobase/nx` in the root's `package.json`, registered in `nx.json`; its init generator added `@unobase/cli` (`^` the version tested), installed |
| Its `unobase/` folder (`mkdir unobase`, then `unobase init` in it; with Nx, `nx g @unobase/nx:project packages/my-app/unobase` from the root) | `unobase/unobase.yaml` (named after `package.json`), `unobase/unobase-local.yaml` (this machine's ports, which the next steps use), `unobase/db/`; the builder's `package.json` unchanged. With Nx: the generator ran `unobase init` and names the Nx project; no `project.json`; `my-app-unobase` at `packages/my-app/unobase`, its targets the unobase commands. From here, `up`, `migrate`, `db-reset` and `backend-config` run as `nx run my-app-unobase:<target>` |
| Its Turborepo tasks (Turborepo only) | The builder adds the unobase commands as scripts of `apps/my-app/package.json` (`"unobase:up": "unobase up"`…) and as tasks of `turbo.json` (never cached), as docs/get-started/cli.md in unobase shows: `turbo run unobase:up` runs `unobase up` in `my-app`, uncached; `turbo run unobase:config` prints the project's ports. From here, `up`, `migrate` and `db-reset` run as `turbo run unobase:<command> --filter=my-app` |
| The backend the builder writes, typechecked | `backend/src/main.ts` in the test case's framework with its features, as docs/get-started/backend.md in unobase shows it (`runner/backend.ts`; NestJS: on Node's HTTP server, its SWC hook and a module), and its `tsconfig.json`: it typechecks, and loads the `@unobase/core` tested |
| Dev mode (`unobase up`, then the backend with `UB_DEV_MODE=true`) | The backend on this machine (`node --watch`) is `UP` (`/api/health`); with openapi, `/api/openapi.json` and `/api/docs`; stopping it stops it |
| Start it (`unobase up`, then `node src/main.ts`) | The backend, run with Node outside dev mode as a server runs it, is `UP`; restarted after each `unobase migrate` (it reads the functions when it starts) |
| Sign up and log in (auth) | Better Auth's endpoints (`/api/auth/sign-up/email`, `/api/auth/sign-in/email`): a session token, in the `set-auth-token` header; `/api/auth/get-session` knows the user, and answers `null` without a token; the backend's own route (`/api/hello`, through the adapter) knows the user, and refuses without a token |
| An SQL function over RPC (rpc) | `unobase new function`, `migrate`: `/api/rpc/hello` answers the user, and refuses without a token; one whose comment says `@public` answers without; an unknown one is a 404, and so is one in `public` (only the `fn` schema is the API); `ub.has_role_or_throw('admin')` refuses a user without the role (403); its TypeScript types |
| A realtime message (realtime) | A function (`unobase new function`, then written) calls `ub.notify_user`: the socket (`/api/realtime/socket`) refuses a wrong token (4401), is `ready` for the user, joins their own channel, gets the message with its payload |
| An email, sent by a job (jobs, email) | A function calls `ub.send_email_to_user`: Mailpit receives it, sent to the user |
| A file up and down (storage) | Listed, downloaded: the same bytes |
| The admin's routes (admin) | `/api/admin/overview` refuses without a token (401) and without the role (403); the first admin, made with `unobase compose exec postgres psql`, gets it, and the users at Better Auth's `/api/auth/admin/list-users` |
| Stop it (`unobase db-reset`) | No container left |

A feature the test case doesn't have, no step for it. Not written yet: Nx or Turborepo with another package manager than npm, and `layout: workspace` without either; such a test case fails at its first step, saying so.

## Running them

Needs Node 26, Docker, for pnpm or yarn `corepack enable`, and for bun [Bun](https://bun.com) (the package manager: Node runs the backend).

```bash
npm install
npm test                               # every test case
node runner/run.ts testcase1           # one
UB_TESTS_VERSION=0.3.0 npm test        # another Unobase version than the test cases'
UB_TESTS_VERSION=test npm test         # the test version published last (docs/get-started/cli.md in unobase, "Test versions")
```

Each test case runs in an empty folder of the system's temporary folder (`UB_TESTS_WORKDIR` to choose another): its `commands.log` has every command, HTTP call and output, and each process left running has its own log.

In CI (`.github/workflows/testcases.yml`): on changes here, every night, after a Unobase release (`repository_dispatch`, type `unobase-released`, with `{ "version": "…" }`), and by hand with a version or an npm tag (`test`: the test version published last, `gh workflow run testcases.yml -f version=test`). Each test case on each of its systems is a job of its own; a failure keeps its logs as an artifact.

CI also types [Unobase's quick start](https://github.com/gridatek/unobase#quick-start), "Your first table" and "Frontend and backend apart" word for word, and opens their pages in a browser: the docs of the latest version on npm, with what npm serves that day (`create-react-router@latest`…), by Unobase's own `tools/quick-start.ts`.
