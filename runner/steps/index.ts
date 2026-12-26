/**
 * A test case's steps, in order: the common ones its testcase.yaml asks for (a feature it doesn't have, no step for it),
 * then its own (testcases/<id>/steps.ts), then stopping everything.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { Testcase } from '../testcase.ts';
import { dev, email, realtime } from './features.ts';
import { backend, init, install, nxPlugin, repository, turboTasks } from './project.ts';
import { admin, auth, rpc, start, stop, storage } from './running.ts';
import type { Step } from './step.ts';

export async function plan(testcase: Testcase): Promise<Step[]> {
  const has = (feature: Testcase['features'][number]) => testcase.features.includes(feature);
  // With Nx: the plugin first (nx add), then the project from the workspace's root (nx g @unobase/nx:project).
  // With Turborepo: the builder's tasks, after unobase init.
  const common = [
    repository,
    install,
    ...(testcase.monorepo === 'nx' ? [nxPlugin] : []),
    init,
    ...(testcase.monorepo === 'turbo' ? [turboTasks] : []),
    backend,
    dev,
    start,
  ];
  // Signing up needs auth; calling a function or uploading a file needs a user. The realtime event and the email are
  // sent by SQL functions the user calls: they need rpc too. The admin's routes need a user with the role.
  if (has('auth')) {
    common.push(auth);
    if (has('rpc')) {
      common.push(rpc);
      if (has('realtime')) common.push(realtime);
      if (has('jobs') && has('email')) common.push(email);
    }
    if (has('storage')) common.push(storage);
    if (has('admin')) common.push(admin);
  }
  const file = join(testcase.dir, 'steps.ts');
  const own = existsSync(file) ? (((await import(pathToFileURL(file).href)) as { steps?: Step[] }).steps ?? []) : [];
  return [...common, ...own, stop];
}
