import type { Context } from '../context.ts';

/**
 * A step of a test case: what the builder does (`action`), then the checks that must all pass before the next step.
 * A test case's own steps.ts exports more of them: `export const steps: Step[]`.
 */
export interface Step {
  name: string;
  action(ctx: Context): Promise<void>;
  checks(ctx: Context): Promise<void>;
}

/** A step the runner can't do yet for this test case: it fails with what is missing. */
export class NotWritten extends Error {
  override name = 'NotWritten';
}
