/**
 * The features a builder uses from SQL and in dev mode: the backend in dev mode with the API documentation (openapi), a message in
 * the user's own channel (realtime), an email sent by a background job (jobs, email). Each SQL function is made as
 * the builder makes it: `unobase new function`, then its body written, then `unobase migrate`.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import type { Context } from '../context.ts';
import type { Step } from './step.ts';

/** `unobase new function <name>`, then its file rewritten with this SQL: what the builder writes in their editor. */
export async function writeFunction(ctx: Context, name: string, sql: string): Promise<void> {
  await ctx.runUnobase(`new function ${name}`);
  const functions = `${ctx.testcase.folder}/db/functions`;
  const file = readdirSync(join(ctx.project, functions)).find((f) => f.endsWith(`_${name}.sql`));
  ctx.check(`unobase new function made ${functions}/…_${name}.sql`, file !== undefined);
  ctx.writeText(`${functions}/${file}`, sql);
}

/** Applies the new SQL, then restarts the backend: outside dev mode, it reads the functions once. */
async function migrateAndRestart(ctx: Context): Promise<void> {
  await ctx.runUnobase('migrate');
  await ctx.startBackend();
}

/**
 * `unobase up`, PostgreSQL and the rest in Docker, then `unobase backend-config`, then the backend on this machine in dev mode
 * (`UB_DEV_MODE=true node --watch src/main.ts`), as a builder works every day. Dev mode serves the API documentation
 * (openapi). Stopped before the backend runs outside dev mode.
 */
export const dev: Step = {
  name: 'Dev mode (unobase up, then the backend with UB_DEV_MODE=true)',
  async action(ctx) {
    ctx.onCleanup(async () => {
      await ctx.runUnobase('db-reset', { allowFailure: true });
    });
    await ctx.runUnobase('up');
    // Its settings first, as a builder does: backend/config.yaml (backend.config-dir).
    await ctx.runUnobase('backend-config');
    const dev = ctx.background('dev', 'node --watch src/main.ts', {
      cwd: join(ctx.project, 'backend'),
      env: { UB_DEV_MODE: 'true' },
    });
    await ctx.waitFor(`${ctx.backendUrl}/api/health`, 180_000, () => dev.output());
    ctx.devProcess = dev;
  },
  async checks(ctx) {
    const health = await ctx.http('GET', `${ctx.backendUrl}/api/health`);
    ctx.check('the backend runs on this machine: UP', health.json?.status === 'UP', health.json);
    if (ctx.testcase.features.includes('openapi')) {
      const spec = await ctx.http('GET', `${ctx.backendUrl}/api/openapi.json`);
      ctx.check(
        '/api/openapi.json: an OpenAPI 3 document',
        spec.status === 200 && String(spec.json?.openapi).startsWith('3.'),
        spec.status === 200 ? spec.json?.openapi : spec.status,
      );
      const docs = await ctx.http('GET', `${ctx.backendUrl}/api/docs`);
      ctx.check('/api/docs: the documentation page', docs.status === 200 && /<html/i.test(docs.text), docs.status);
    }
    await ctx.devProcess?.stop();
    ctx.devProcess = undefined;
    // Its port free again, for the backend outside dev mode.
    const until = Date.now() + 30_000;
    while (
      Date.now() < until &&
      (await fetch(`${ctx.backendUrl}/api/health`).then(
        () => true,
        () => false,
      ))
    ) {
      await new Promise((r) => setTimeout(r, 1000));
    }
    const stillUp = await fetch(`${ctx.backendUrl}/api/health`).then(
      () => true,
      () => false,
    );
    ctx.check('stopping it stops the backend', !stillUp);
  },
};

const NOTIFY_ME = `-- Tells the caller, in their own channel (docs/features/realtime.md): a message in the same transaction.
CREATE OR REPLACE FUNCTION fn.notify_me(message text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
AS $$
BEGIN
    PERFORM ub.notify_user(ub.user_id(), 'noted', jsonb_build_object('message', message));
    RETURN 'sent';
END
$$;
`;

/** A function publishes to the caller's own channel, `user`: the message arrives on GET /api/realtime/socket. */
export const realtime: Step = {
  name: 'A realtime message (ub.notify_user)',
  async action(ctx) {
    await writeFunction(ctx, 'notify_me', NOTIFY_ME);
    await migrateAndRestart(ctx);
  },
  async checks(ctx) {
    const stranger = await ctx.socket('not-a-token');
    const code = await stranger.closed(15_000);
    ctx.check('the socket with a wrong token: closed, 4401', code === 4401, code ?? stranger.received);
    const socket = await ctx.socket(ctx.token);
    const ready = await socket.waitFor((m) => m.type === 'ready', 15_000);
    ctx.check('the socket knows the user (ready)', ready?.user?.email === ctx.email, socket.received);
    socket.send({ type: 'join', channel: 'user' });
    const joined = await socket.waitFor((m) => m.type === 'joined' && m.channel === 'user', 15_000);
    ctx.check("it joins the user's own channel (joined)", joined !== null, socket.received);
    const call = await ctx.http('POST', `${ctx.backendUrl}/api/rpc/notify_me`, {
      json: { message: 'hello realtime' },
      auth: true,
    });
    ctx.check('/api/rpc/notify_me answers', call.status === 200, call.text);
    const message = await socket.waitFor((m) => m.type === 'message' && m.event === 'noted', 15_000);
    ctx.check(
      'the message arrives, with its payload',
      message?.channel === 'user' && message.payload?.message === 'hello realtime',
      message ?? socket.received,
    );
    socket.close();
  },
};

const EMAIL_ME = `-- Emails the caller (docs/features/email.md): a background job, sent after the transaction commits.
CREATE OR REPLACE FUNCTION fn.email_me(subject text)
RETURNS bigint
LANGUAGE sql
VOLATILE
AS $$
    SELECT ub.send_email_to_user(ub.user_id(), subject, 'Hello from unobase-tests.')
$$;
`;

/** A function emails its caller: a job of the jobs feature sends it, Mailpit receives it. */
export const email: Step = {
  name: 'An email, sent by a job (ub.send_email_to_user)',
  async action(ctx) {
    await writeFunction(ctx, 'email_me', EMAIL_ME);
    await migrateAndRestart(ctx);
  },
  async checks(ctx) {
    const subject = `unobase-tests ${Date.now()}`;
    const call = await ctx.http('POST', `${ctx.backendUrl}/api/rpc/email_me`, { json: { subject }, auth: true });
    ctx.check('/api/rpc/email_me answers with the job', call.status === 200, call.text);
    // The job runs in the backend, then Mailpit has it: its API lists the messages, newest first.
    const until = Date.now() + 60_000;
    let message: any;
    while (!message && Date.now() < until) {
      const list = await ctx.http('GET', `${ctx.mailUrl}/api/v1/messages`);
      message = (list.json?.messages ?? []).find((m: any) => m.Subject === subject);
      if (!message) await new Promise((r) => setTimeout(r, 2000));
    }
    ctx.check('Mailpit received it', message !== undefined);
    ctx.check(
      'sent to the user',
      (message.To ?? []).some((to: any) => to.Address === ctx.email),
      message.To,
    );
  },
};
