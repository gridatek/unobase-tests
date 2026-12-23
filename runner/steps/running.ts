/**
 * Running the project and using it as an app does: the backend with Node outside dev mode, as a server runs it, a user
 * who signs up and logs in, an SQL function called over RPC, a file up and down, the admin; then everything stopped.
 */
import { randomUUID } from 'node:crypto';

import { writeFunction } from './features.ts';
import type { Step } from './step.ts';

/**
 * `unobase up`: PostgreSQL, RustFS, Mailpit and the migrations; then the backend with Node, outside dev mode, as a
 * server runs it (`node src/main.ts`; here the local environment).
 */
export const start: Step = {
  name: 'Start it (unobase up, then node src/main.ts)',
  async action(ctx) {
    ctx.onCleanup(async () => {
      await ctx.runUnobase('db-reset', { allowFailure: true });
    });
    await ctx.runUnobase('up');
    await ctx.startBackend();
  },
  async checks(ctx) {
    await ctx.waitFor(`${ctx.backendUrl}/actuator/health`, 120_000);
    const health = await ctx.http('GET', `${ctx.backendUrl}/actuator/health`);
    ctx.check('the backend is UP', health.json?.status === 'UP', health.json);
  },
};

const PASSWORD = 'correct-horse-battery';

/** A user signs up, then logs in: a session token, and /auth/me knows them. */
export const auth: Step = {
  name: 'Sign up and log in',
  async action(ctx) {
    const email = `builder-${randomUUID()}@example.com`;
    const signup = await ctx.http('POST', `${ctx.backendUrl}/auth/signup`, { json: { email, password: PASSWORD } });
    ctx.check('signup answers 201', signup.status === 201, signup.status);
    const login = await ctx.http('POST', `${ctx.backendUrl}/auth/login`, { json: { email, password: PASSWORD } });
    ctx.check('login answers 200', login.status === 200, login.status);
    ctx.token = login.json?.token ?? '';
    ctx.email = email;
  },
  async checks(ctx) {
    ctx.check('login gives a session token', ctx.token.length > 0);
    const me = await ctx.http('GET', `${ctx.backendUrl}/auth/me`, { auth: true });
    ctx.check('/auth/me knows the user', me.status === 200 && String(me.json?.email).startsWith('builder-'), me.json);
    const anonymous = await ctx.http('GET', `${ctx.backendUrl}/auth/me`);
    ctx.check('/auth/me without a token: 401', anonymous.status === 401, anonymous.status);
    // The builder's own route, through the framework's adapter: the user, and the access rule.
    const hello = await ctx.http('GET', `${ctx.backendUrl}/custom/hello`, { auth: true });
    ctx.check("the backend's own route knows the user", hello.json?.hello === ctx.email, hello.text);
    const closed = await ctx.http('GET', `${ctx.backendUrl}/custom/hello`);
    ctx.check('its own route without a token: 401', closed.status === 401, closed.status);
  },
};

const WELCOME = `-- For visitors too (docs/get-started/backend.md, "Who may call: @public").
CREATE OR REPLACE FUNCTION fn.welcome()
RETURNS text
LANGUAGE sql
STABLE
AS $$
    SELECT 'welcome'
$$;

COMMENT ON FUNCTION fn.welcome() IS E'Says welcome.\\n@public';
`;

const INTERNAL = `-- Outside fn, the API's schema: the builder's own, never at /rpc (docs/database/database-structure.md).
CREATE OR REPLACE FUNCTION public.internal()
RETURNS text
LANGUAGE sql
STABLE
AS $$
    SELECT 'internal'
$$;
`;

const ADMINS_ONLY = `-- Refuses a caller without the role (docs/auth/authentication.md, "Roles").
CREATE OR REPLACE FUNCTION fn.admins_only()
RETURNS text
LANGUAGE plpgsql
STABLE
AS $$
BEGIN
    PERFORM ub.require_role('admin');
    RETURN 'admin';
END
$$;
`;

/** A new SQL function (`unobase new function`), migrated, then called at /rpc; and its TypeScript types. */
export const rpc: Step = {
  name: 'An SQL function over RPC (unobase new function, migrate)',
  async action(ctx) {
    await ctx.runUnobase('new function hello');
    await writeFunction(ctx, 'welcome', WELCOME);
    await writeFunction(ctx, 'internal', INTERNAL);
    await writeFunction(ctx, 'admins_only', ADMINS_ONLY);
    await ctx.runUnobase('migrate');
    // Outside dev mode, the backend reads the functions when it starts.
    await ctx.startBackend();
    // Its paths from the Unobase folder, where it runs: the file in the project folder.
    await ctx.runUnobase('types --out ../types.ts --name AppFunctions');
  },
  async checks(ctx) {
    const hello = await ctx.http('POST', `${ctx.backendUrl}/rpc/hello`, { json: {}, auth: true });
    ctx.check(
      '/rpc/hello answers the new function\'s "TODO"',
      hello.status === 200 && hello.json === 'TODO',
      hello.text,
    );
    // A function needs a login, unless its comment says @public.
    const anonymous = await ctx.http('POST', `${ctx.backendUrl}/rpc/hello`, { json: {} });
    ctx.check('/rpc/hello without a token: 401', anonymous.status === 401, anonymous.status);
    const visitor = await ctx.http('POST', `${ctx.backendUrl}/rpc/welcome`, { json: {} });
    ctx.check(
      '/rpc/welcome, @public, answers without a token',
      visitor.status === 200 && visitor.json === 'welcome',
      visitor.text,
    );
    const missing = await ctx.http('POST', `${ctx.backendUrl}/rpc/no_such_function`, { json: {}, auth: true });
    ctx.check('a function that does not exist: 404', missing.status === 404, missing.status);
    const internal = await ctx.http('POST', `${ctx.backendUrl}/rpc/internal`, { json: {}, auth: true });
    ctx.check('a function in public, not in fn: 404', internal.status === 404, internal.status);
    const refused = await ctx.http('POST', `${ctx.backendUrl}/rpc/admins_only`, { json: {}, auth: true });
    ctx.check("ub.require_role('admin') refuses a user without the role: 403", refused.status === 403, refused.text);
    const types = ctx.readText('types.ts');
    ctx.check('types.ts has hello', types.includes('hello: { args'));
  },
};

/** A file uploaded, listed, downloaded: the same bytes back. */
export const storage: Step = {
  name: 'A file up and down',
  async action(ctx) {
    const form = new FormData();
    form.append('file', new Blob(['hello unobase'], { type: 'text/plain' }), 'hello.txt');
    const upload = await ctx.http('POST', `${ctx.backendUrl}/storage/files`, { form, auth: true });
    ctx.check('the upload answers 201', upload.status === 201, upload.text);
    ctx.fileId = upload.json?.id ?? '';
  },
  async checks(ctx) {
    const list = await ctx.http('GET', `${ctx.backendUrl}/storage/files`, { auth: true });
    ctx.check(
      'the file is in the list',
      Array.isArray(list.json) && list.json.some((f: any) => f.id === ctx.fileId),
      list.json,
    );
    const download = await ctx.http('GET', `${ctx.backendUrl}/storage/files/${ctx.fileId}`, { auth: true });
    ctx.check('the download is the same text', download.text === 'hello unobase', download.text);
  },
};

/** `unobase admin`: the admin backend from npm, the page at /admin/, the API in dev mode from this machine. */
export const admin: Step = {
  name: 'The admin (unobase admin)',
  async action(ctx) {
    const admin = ctx.background('admin', ctx.unobase('admin'), { cwd: ctx.unobaseDir });
    await ctx.waitFor(`${ctx.adminUrl}/actuator/health`, 180_000, () => admin.output());
  },
  async checks(ctx) {
    const page = await ctx.http('GET', `${ctx.adminUrl}/admin/`);
    ctx.check('the page is at /admin/', page.status === 200 && page.text.includes('<app-root'), page.status);
    const config = await ctx.http('GET', `${ctx.adminUrl}/admin/config.json`);
    ctx.check('its config.json: the same origin', config.json?.backendUrl === '', config.json);
    const root = await ctx.http('GET', `${ctx.adminUrl}/`);
    ctx.check('/ goes to /admin/', root.headers.get('location') === '/admin/', root.headers.get('location'));
    const overview = await ctx.http('GET', `${ctx.adminUrl}/admin/api/overview`);
    ctx.check(
      'the API, in dev mode from this machine',
      overview.status === 200 && overview.json?.users?.total >= 1,
      overview.json,
    );
  },
};

/** Everything stopped, the data deleted: nothing left running. */
export const stop: Step = {
  name: 'Stop it',
  async action(ctx) {
    await ctx.cleanup();
  },
  async checks(ctx) {
    const left = await ctx.compose('ps -q', { allowFailure: true });
    ctx.check('no container left', left.output.trim() === '', left.output.trim());
  },
};
