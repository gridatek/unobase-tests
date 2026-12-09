/**
 * What a step gets: the test case, its working folder, commands as the builder types them (through a shell, with the
 * test case's package manager), processes left running, HTTP calls as an app makes them, and the checks.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { parse } from 'yaml';

import type { Testcase } from './testcase.ts';

/** A check that failed: what was expected, and what was found. */
export class CheckFailed extends Error {
  override name = 'CheckFailed';
}

/** A command that failed: its exit code and output. */
export class CommandFailed extends Error {
  override name = 'CommandFailed';
}

export interface RunResult {
  code: number;
  output: string;
}

export interface HttpResult {
  status: number;
  headers: Headers;
  text: string;
  /** The body as JSON, or undefined if it isn't. */
  json: any;
}

/** The commands of a package manager, as a builder types them. */
export interface PackageManager {
  /** Adds packages to the project's package.json, and installs them: dependencies, or dev dependencies. */
  add: (packages: string[], options?: { dev?: boolean }) => string;
  /** Runs an installed package's command: npx unobase, pnpm exec unobase, yarn exec unobase, bun x unobase. */
  exec: (command: string) => string;
}

export const PACKAGE_MANAGER: Record<Testcase['packageManager'], PackageManager> = {
  npm: {
    add: (packages, options) => `npm install --no-audit --no-fund${options?.dev ? ' -D' : ''} ${packages.join(' ')}`,
    exec: (command) => `npx ${command}`,
  },
  pnpm: {
    add: (packages, options) => `pnpm add${options?.dev ? ' -D' : ''} ${packages.join(' ')}`,
    exec: (command) => `pnpm exec ${command}`,
  },
  // Yarn 2 and later (Berry). In CI (CI=true) Yarn refuses to change the lockfile: the builder's add does.
  yarn: {
    add: (packages, options) =>
      `YARN_ENABLE_IMMUTABLE_INSTALLS=false yarn add${options?.dev ? ' -D' : ''} ${packages.join(' ')}`,
    exec: (command) => `yarn exec ${command}`,
  },
  // Bun, the package manager: bun x runs a command written for Node with Node.
  bun: {
    add: (packages, options) => `bun add${options?.dev ? ' -D' : ''} ${packages.join(' ')}`,
    exec: (command) => `bun x ${command}`,
  },
};

/** A realtime stream (GET /realtime/events), read as the client reads it: with fetch and the session token. */
export interface EventStream {
  /** Its answer's status: 200 when the stream is open. */
  readonly status: number;
  /** The events received so far: `event:` and the parsed `data:`. */
  readonly received: { event: string; data: any }[];
  /** Waits for an event of this name (`ready`, or an `event` whose data.event is the name); null after the timeout. */
  waitFor(name: string, timeoutMs: number): Promise<{ event: string; data: any } | null>;
  close(): void;
}

/** A process left running (the admin backend…): its output goes to its own log file. */
export interface Background {
  readonly log: string;
  output(): string;
  stop(): Promise<void>;
}

/** The unobase commands that @unobase/nx makes targets of: with Nx, run as `nx run <project>-unobase:<command>`. */
const NX_TARGETS = ['up', 'down', 'migrate', 'db-reset', 'admin', 'backend-config'];

/**
 * The unobase commands a Turborepo builder makes tasks of (scripts `unobase:<command>` in the project's package.json,
 * the tasks in turbo.json): run as `turbo run unobase:<command> --filter=my-app`.
 */
export const TURBO_TASKS = ['up', 'down', 'migrate', 'db-reset', 'admin', 'config'];

export class Context {
  /** The Unobase project's folder, once a step made it. */
  project = '';
  /** The builder's repository: the project's folder, or the monorepo's root around it (Nx). */
  root = '';
  /** What `unobase init` printed: its next steps. */
  initOutput = '';
  /** A user's session token, once a step logged in. */
  token = '';
  /** A file the user uploaded. */
  fileId = '';
  /** The logged-in user's email address. */
  email = '';
  /** The backend in dev mode (`node --watch`), while it runs. */
  devProcess: Background | undefined;
  /** The backend run with Node outside dev mode, while it runs. */
  backendProcess: Background | undefined;
  /**
   * The project's backend and admin backend, and Mailpit's API (the emails): at the ports `unobase init` wrote in
   * unobase/unobase-local.yaml ({@link readPorts}).
   */
  backendUrl = '';
  adminUrl = '';
  mailUrl = '';
  readonly testcase: Testcase;
  /** The test case's working folder: empty at the start. */
  readonly dir: string;
  /** The Unobase version it installs: a version, never `latest`. */
  readonly version: string;
  /** What the runner shows: one line per check. */
  readonly say: (line: string) => void;
  readonly pm: PackageManager;
  /** Every command's output, in order: <working folder>/commands.log. */
  readonly log: string;
  readonly #cleanups: (() => Promise<void>)[] = [];

  constructor(testcase: Testcase, dir: string, version: string, say: (line: string) => void) {
    this.testcase = testcase;
    this.dir = dir;
    this.version = version;
    this.say = say;
    this.pm = PACKAGE_MANAGER[testcase.packageManager];
    this.log = join(dir, 'commands.log');
  }

  /** The ports of this machine, as `unobase init` wrote them in the Unobase folder's unobase-local.yaml. */
  readPorts(): void {
    const local = (parse(this.readText(`${this.testcase.folder}/unobase-local.yaml`)) ?? {}) as {
      backend?: { port?: number };
      'admin-backend'?: { url?: string };
      services?: { mailpit?: number };
    };
    const url = (port: number | undefined, key: string) => {
      if (!port) throw new CheckFailed(`${this.testcase.folder}/unobase-local.yaml has no ${key}`);
      return `http://localhost:${port}`;
    };
    this.backendUrl = url(local.backend?.port, 'backend.port');
    // unobase admin's address: admin-backend.url (unobase#105; services.admin before).
    const admin = local['admin-backend']?.url;
    if (!admin) throw new CheckFailed(`${this.testcase.folder}/unobase-local.yaml has no admin-backend.url`);
    this.adminUrl = admin.replace(/\/$/, '');
    this.mailUrl = url(local.services?.mailpit, 'services.mailpit');
  }

  /**
   * A unobase command as the builder types it: with Nx, the target @unobase/nx gives the project's unobase/
   * (`nx run my-app-unobase:up`); with Turborepo, the builder's task (`turbo run unobase:up --filter=my-app`); else
   * the unobase command (`npx unobase up`).
   */
  unobase(command: string): string {
    if (this.testcase.monorepo === 'nx' && NX_TARGETS.includes(command)) {
      return this.pm.exec(`nx run my-app-unobase:${command}`);
    }
    if (this.testcase.monorepo === 'turbo' && TURBO_TASKS.includes(command)) {
      return this.pm.exec(`turbo run unobase:${command} --filter=my-app`);
    }
    // pnpm exec runs its command in the package's folder, not in the Unobase folder: pnpm projects use npx.
    return this.testcase.packageManager === 'pnpm' ? `npx unobase ${command}` : this.pm.exec(`unobase ${command}`);
  }

  /** The project's Unobase folder, where the unobase commands run. */
  get unobaseDir(): string {
    return join(this.project, this.testcase.folder);
  }

  /** A unobase command (as unobase() spells it), run in the Unobase folder, as the builder runs it. */
  runUnobase(command: string, options: { allowFailure?: boolean } = {}): Promise<RunResult> {
    return this.run(this.unobase(command), { ...options, cwd: this.unobaseDir });
  }

  /** Docker Compose on the project's services, through the unobase command (`unobase compose`). */
  compose(args: string, options: { allowFailure?: boolean } = {}): Promise<RunResult> {
    return this.runUnobase(`compose ${args}`, options);
  }

  /**
   * Starts the backend with Node outside dev mode, as a server runs it (the local environment here), and waits for it.
   * Stops the one running first: it reads the SQL functions when it starts.
   */
  async startBackend(): Promise<void> {
    if (this.backendProcess) {
      await this.backendProcess.stop();
      // It stops cleanly, answering until it has: its port free first, else the health check would find the old one.
      await this.waitUntilDown(`${this.backendUrl}/actuator/health`, 60_000);
    }
    // Its settings first, as a builder does: backend/config.yaml, from the Unobase folder's (backend.config-dir).
    await this.runUnobase('backend-config');
    // exec: the process stopped is Node itself, not the shell around it (sh -c doesn't always exec).
    const command = process.platform === 'win32' ? 'node src/main.ts' : 'exec node src/main.ts';
    const backend = this.background('backend', command, { cwd: join(this.project, 'backend') });
    this.backendProcess = backend;
    await this.waitFor(`${this.backendUrl}/actuator/health`, 120_000, () => backend.output());
  }

  /** Waits until the URL no longer answers (its process gone); throws after the timeout. */
  async waitUntilDown(url: string, timeoutMs: number): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const up = await fetch(url).then(
        () => true,
        () => false,
      );
      if (!up) return;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new CheckFailed(`${url} still answers ${timeoutMs / 1000}s after its process was stopped`);
  }

  /** Runs a command through a shell, in the project (or `cwd`); throws {@link CommandFailed} on a non-zero exit. */
  async run(
    command: string,
    options: { cwd?: string; env?: NodeJS.ProcessEnv; allowFailure?: boolean; timeoutMs?: number } = {},
  ): Promise<RunResult> {
    const cwd = options.cwd ?? (this.project || this.dir);
    appendFileSync(this.log, `\n$ ${command}    (in ${cwd})\n`);
    const result = await new Promise<RunResult>((resolve, reject) => {
      const child = spawn(command, { cwd, env: { ...process.env, ...options.env }, shell: true });
      let output = '';
      const keep = (chunk: Buffer) => {
        output += chunk;
        appendFileSync(this.log, chunk);
      };
      child.stdout.on('data', keep);
      child.stderr.on('data', keep);
      const timer = setTimeout(
        () => {
          killTree(child.pid);
          reject(new CommandFailed(`${command}: no end after ${(options.timeoutMs ?? 0) / 1000}s\n${tail(output)}`));
        },
        options.timeoutMs ?? 20 * 60_000,
      );
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 1, output });
      });
    });
    if (result.code !== 0 && !options.allowFailure) {
      throw new CommandFailed(`${command} failed (exit code ${result.code})\n${tail(result.output)}`);
    }
    return result;
  }

  /** Starts a long-running command (the builder's second terminal); stopped at the end, if not before. */
  background(name: string, command: string, options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Background {
    const log = join(this.dir, `${name}.log`);
    const fd = openSync(log, 'a');
    // Its own process group (not on Windows), so that stopping it stops what it started.
    const child = spawn(command, {
      cwd: options.cwd ?? (this.project || this.dir),
      env: { ...process.env, ...options.env },
      shell: true,
      stdio: ['ignore', fd, fd],
      detached: process.platform !== 'win32',
    });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    let stopped = false;
    const background: Background = {
      log,
      output: () => (existsSync(log) ? readFileSync(log, 'utf8') : ''),
      async stop() {
        if (stopped) return;
        stopped = true;
        if (child.exitCode === null) {
          killTree(child.pid);
          await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
        }
      },
    };
    this.onCleanup(() => background.stop());
    return background;
  }

  /** Runs at the end, whatever happened, the last added first: stopping containers, processes. */
  onCleanup(cleanup: () => Promise<void>): void {
    this.#cleanups.unshift(cleanup);
  }

  async cleanup(): Promise<void> {
    for (const cleanup of this.#cleanups.splice(0)) {
      await cleanup().catch((e: Error) => this.say(`  (cleanup failed: ${e.message})`));
    }
  }

  /** An HTTP call, as an app makes it: JSON or a form; with the session token when `auth` is set. */
  async http(
    method: string,
    url: string,
    options: { json?: unknown; form?: FormData; auth?: boolean; headers?: Record<string, string> } = {},
  ): Promise<HttpResult> {
    const headers: Record<string, string> = { ...options.headers };
    if (options.auth) headers['Authorization'] = `Bearer ${this.token}`;
    let body: RequestInit['body'] = options.form;
    if (options.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.json);
    }
    const response = await fetch(url, { method, headers, body, redirect: 'manual' });
    const text = await response.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    appendFileSync(this.log, `\n${method} ${url} → ${response.status}\n${text.slice(0, 2000)}\n`);
    return { status: response.status, headers: response.headers, text, json };
  }

  /** Waits until the URL answers 2xx; throws after the timeout, with `why` when given (a process's log). */
  async waitFor(url: string, timeoutMs: number, why?: () => string): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const ok = await fetch(url).then(
        (r) => r.ok,
        () => false,
      );
      if (ok) return;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new CheckFailed(`${url} doesn't answer after ${timeoutMs / 1000}s${why ? `\n${tail(why())}` : ''}`);
  }

  /** A check: shown when it passes, the step stops when it doesn't (with what was found). */
  check(what: string, ok: boolean, found?: unknown): void {
    if (!ok) throw new CheckFailed(found === undefined ? what : `${what}: found ${JSON.stringify(found)}`);
    this.say(`  ✔ ${what}`);
  }

  /** Checks that these files or folders exist, under the project. */
  checkFiles(...paths: string[]): void {
    for (const path of paths) this.check(`${path} exists`, existsSync(join(this.project, path)));
  }

  /** Writes a file of the project, as the builder does in their editor. */
  writeText(path: string, content: string): void {
    const file = join(this.project, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    appendFileSync(this.log, `\n(wrote ${path})\n${content}\n`);
  }

  /** Opens the user's realtime stream on these channels (default: the user's own); closed at the end. */
  async events(channels?: string[]): Promise<EventStream> {
    const controller = new AbortController();
    const url = `${this.backendUrl}/realtime/events${channels ? `?channels=${channels.join(',')}` : ''}`;
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    appendFileSync(this.log, `\nGET ${url} → ${response.status} (a stream)\n`);
    const received: { event: string; data: any }[] = [];
    const waiting = new Set<() => void>();
    if (response.ok && response.body) {
      void (async () => {
        const decoder = new TextDecoder();
        let buffer = '';
        try {
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            buffer += decoder.decode(chunk, { stream: true });
            let end: number;
            // Messages end with a blank line; lines are `field: value`, comments start with `:`.
            // Lines may end with \r\n: made \n first.
            buffer = buffer.replaceAll('\r\n', '\n');
            while ((end = buffer.indexOf('\n\n')) !== -1) {
              const message = buffer.slice(0, end);
              buffer = buffer.slice(end + 2);
              let event = 'message';
              let data = '';
              for (const line of message.split('\n')) {
                if (line.startsWith('event:')) event = line.slice(6).trim();
                else if (line.startsWith('data:')) data += line.slice(5).trim();
              }
              if (!data) continue;
              let parsed: unknown = data;
              try {
                parsed = JSON.parse(data);
              } catch {
                // Kept as text.
              }
              received.push({ event, data: parsed });
              appendFileSync(this.log, `(event ${event}) ${data}\n`);
              for (const wake of waiting) wake();
            }
          }
        } catch {
          // Closed.
        }
      })();
    } else {
      await response.body?.cancel();
    }
    const find = (name: string) =>
      received.find((e) => e.event === name || (e.event === 'event' && e.data?.event === name)) ?? null;
    const stream: EventStream = {
      status: response.status,
      received,
      async waitFor(name, timeoutMs) {
        const until = Date.now() + timeoutMs;
        while (!find(name) && Date.now() < until) {
          await new Promise<void>((resolve) => {
            const wake = () => {
              waiting.delete(wake);
              resolve();
            };
            waiting.add(wake);
            setTimeout(wake, 500);
          });
        }
        return find(name);
      },
      close: () => controller.abort(),
    };
    this.onCleanup(async () => stream.close());
    return stream;
  }

  /** A text file of the project (or of `from`, the repository's root…): a failed check when it is missing. */
  readText(path: string, from = this.project): string {
    const file = join(from, path);
    if (!existsSync(file)) throw new CheckFailed(`${path} is missing`);
    return readFileSync(file, 'utf8');
  }

  /** A JSON file of the project (or of `from`). */
  readJson(path: string, from = this.project): any {
    return JSON.parse(this.readText(path, from));
  }
}

/** The end of a long output: what a failure shows. */
export function tail(output: string, lines = 40): string {
  return output.trimEnd().split('\n').slice(-lines).join('\n');
}

/** Stops a process and the ones it started. */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-pid, 'SIGTERM');
  } catch {
    // Already gone.
  }
}
