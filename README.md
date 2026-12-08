# unobase-tests

[Unobase](https://github.com/klagrida/unobase) as builders get it: a workspace made with npm, pnpm, yarn or bun, with or without Turborepo or Nx, then Unobase from npm, run and used like an app would, with checks after every step. Unobase's own CI tests its packages before a release; this repository tests what npm serves, after it.

## A test case

A folder of `testcases/`, `testcase1`, `testcase2`…, with its `testcase.yaml`:

```yaml
name: npm, standalone, Hono, every piece     # what it is, for people: shown in the logs and in CI
packageManager: npm                          # npm | pnpm | yarn | bun
monorepo: none                               # none | turbo | nx (default: none)
layout: standalone                           # standalone: `unobase create` makes the project;
                                             # workspace: Unobase goes into a workspace the builder made (default: standalone)
framework: hono                              # hono | express | fastify | nestjs (default: hono)
pieces: [auth, rpc, storage, admin]          # the backend's pieces (default: all)
os: [ubuntu]                                 # ubuntu | windows | macos: where CI runs it (default: ubuntu)
unobase: latest                              # an npm tag (latest, test) or a version: 0.3.0 (default: latest)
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
| Create the project (`unobase create`) | First, npm serves every package it needs at that version, listed and downloadable (right after a release, they come one by one; up to 30 minutes). Its files: `unobase/unobase.yaml`, `unobase/unobase-local.yaml` (this machine's ports, which the next steps use), `unobase/db/`; the backend's `main.ts` names `unobase.yaml`. The versions: npm, in the root `package.json` and `*` in the backend's; pnpm, Yarn and Bun, in their catalog (Bun's in `package.json`) and `catalog:` in both; only the pieces asked for |
| Install | Every `@unobase` package at the version tested; the backend loads that `@unobase/core`, not a copy of its own |
| Typecheck | The backend typechecks |
| Dev mode (`unobase dev`) | The backend on this machine is `UP`; with openapi, `/openapi.json` and `/docs`; stopping it stops it |
| Start it (`unobase up`, then `node src/main.ts`) | The backend, run with Node outside dev mode as a server runs it, is `UP`; restarted after each `unobase migrate` (it reads the functions when it starts) |
| Sign up and log in (auth) | A session token; `/auth/me` knows the user, and refuses without a token |
| An SQL function over RPC (rpc) | `unobase new function`, `migrate`: `/rpc/hello` answers (anonymous callers too: the function decides); an unknown one is a 404; its TypeScript types |
| A realtime event (realtime) | A function (`unobase new function`, then written) calls `ub_realtime.notify_user`: the user's stream refuses no token, opens, is `ready`, gets the event with its payload |
| An email, sent by a job (jobs, email) | A function calls `ub_email.send_to_user`: Mailpit receives it, sent to the user |
| A file up and down (storage) | Listed, downloaded: the same bytes |
| The admin (`unobase admin`, admin) | The page at `/admin/`, its `config.json`, the API in dev mode |
| Stop it (`unobase db-reset`) | No container left |

A piece the test case doesn't have, no step for it. Not written yet: workspaces made by the builder (`layout: workspace`, Turborepo, Nx); such a test case fails at its first step, saying so.

## Running them

Needs Node 26, Docker, for pnpm or yarn `corepack enable`, and for bun [Bun](https://bun.com) (the package manager: Node runs the backend).

```bash
npm install
npm test                               # every test case
node runner/run.ts testcase1           # one
UB_TESTS_VERSION=0.3.0 npm test        # another Unobase version than the test cases'
UB_TESTS_VERSION=test npm test         # the test version published last (docs/cli.md in unobase, "Test versions")
```

Each test case runs in an empty folder of the system's temporary folder (`UB_TESTS_WORKDIR` to choose another): its `commands.log` has every command, HTTP call and output, and each process left running has its own log.

In CI (`.github/workflows/testcases.yml`): on changes here, every night, after a Unobase release (`repository_dispatch`, type `unobase-released`, with `{ "version": "…" }`), and by hand with a version or an npm tag (`test`: the test version published last, `gh workflow run testcases.yml -f version=test`). Each test case on each of its systems is a job of its own; a failure keeps its logs as an artifact.
