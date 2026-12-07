/**
 * A test case's steps, in order: the common ones its testcase.yaml asks for (a piece it doesn't have, no step for it),
 * then its own (testcases/<id>/steps.ts), then stopping everything.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { Testcase } from '../testcase.ts';
import { create, install, typecheck } from './project.ts';
import { admin, auth, rpc, start, stop, storage } from './running.ts';
import type { Step } from './step.ts';

export async function plan(testcase: Testcase): Promise<Step[]> {
  const has = (piece: Testcase['pieces'][number]) => testcase.pieces.includes(piece);
  const common = [create, install, typecheck, start];
  // Signing up needs auth; calling a function or uploading a file needs a user.
  if (has('auth')) {
    common.push(auth);
    if (has('rpc')) common.push(rpc);
    if (has('storage')) common.push(storage);
    if (has('admin')) common.push(admin);
  }
  const file = join(testcase.dir, 'steps.ts');
  const own = existsSync(file) ? (((await import(pathToFileURL(file).href)) as { steps?: Step[] }).steps ?? []) : [];
  return [...common, ...own, stop];
}
