/**
 * A test case: a folder of testcases/ with its testcase.yaml (what the builder uses), and optionally its steps.ts (steps
 * of its own). See README.md.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parse } from 'yaml';

export const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'] as const;
export const MONOREPOS = ['none', 'turbo', 'nx'] as const;
export const LAYOUTS = ['standalone', 'workspace'] as const;
export const FRAMEWORKS = ['hono', 'express', 'fastify', 'nestjs'] as const;
export const FEATURES = ['auth', 'rpc', 'storage', 'realtime', 'jobs', 'email', 'openapi', 'admin'] as const;
export const SYSTEMS = ['ubuntu', 'windows', 'macos'] as const;

export interface Testcase {
  /** The folder's name: testcase1. */
  id: string;
  /** The folder, absolute. */
  dir: string;
  /** What it is, for people: shown in the logs and in CI. */
  name: string;
  packageManager: (typeof PACKAGE_MANAGERS)[number];
  /** The monorepo tool the builder's workspace uses. */
  monorepo: (typeof MONOREPOS)[number];
  /** standalone: a repository of its own; workspace: Unobase goes into a monorepo the builder made. */
  layout: (typeof LAYOUTS)[number];
  /** The framework of the backend the builder writes (runner/backend.ts). */
  framework: (typeof FRAMEWORKS)[number];
  /** The backend's features: the @unobase packages it installs and starts. */
  features: (typeof FEATURES)[number][];
  /** Where it runs in CI. */
  os: (typeof SYSTEMS)[number][];
  /** The Unobase version from npm: `latest`, or one like 0.3.0. UB_TESTS_VERSION wins. */
  unobase: string;
  /** The project's Unobase folder, made, then `unobase init` in it: unobase (the default), or another name. */
  folder: string;
}

export const TESTCASES = join(import.meta.dirname, '..', 'testcases');

/** The test cases' folders, in their number's order (testcase2 before testcase10). */
export function listTestcases(): string[] {
  return readdirSync(TESTCASES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(TESTCASES, entry.name, 'testcase.yaml')))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

/** A test case's testcase.yaml, checked: an unknown key or value is an error, not ignored. */
export function loadTestcase(id: string): Testcase {
  const dir = join(TESTCASES, id);
  const file = join(dir, 'testcase.yaml');
  if (!existsSync(file)) throw new Error(`No test case ${id}: no ${file}`);
  const data = (parse(readFileSync(file, 'utf8')) ?? {}) as Record<string, unknown>;
  const fail = (message: string): never => {
    throw new Error(`${file}: ${message}`);
  };
  const known = ['name', 'packageManager', 'monorepo', 'layout', 'framework', 'features', 'os', 'unobase', 'folder'];
  for (const key of Object.keys(data))
    if (!known.includes(key)) fail(`unknown key "${key}" (known: ${known.join(', ')})`);

  function oneOf<T extends string>(key: string, values: readonly T[], fallback?: T): T {
    const value = data[key] ?? fallback;
    if (value === undefined) return fail(`${key} is missing (one of ${values.join(', ')})`);
    if (!values.includes(value as T))
      return fail(`${key} must be one of ${values.join(', ')}: found "${String(value)}"`);
    return value as T;
  }
  function list<T extends string>(key: string, values: readonly T[], fallback: T[]): T[] {
    const value = data[key] ?? fallback;
    if (!Array.isArray(value) || value.length === 0) return fail(`${key} must be a list of ${values.join(', ')}`);
    for (const item of value) {
      if (!values.includes(item as T)) fail(`${key}: "${String(item)}" is not one of ${values.join(', ')}`);
    }
    return value as T[];
  }

  const name = data['name'];
  if (typeof name !== 'string' || name.trim() === '') fail('name is missing: what the test case is, for people');
  const unobase = String(data['unobase'] ?? 'latest');
  if (!/^\d+\.\d+\.\d+/.test(unobase) && !/^[a-z][a-z0-9-]*$/.test(unobase))
    fail(`unobase must be an npm tag (latest, test) or a version: "${unobase}"`);
  // A folder's name the unobase commands look in (not node_modules, not starting with a dot).
  const folder = String(data['folder'] ?? 'unobase');
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(folder) || folder === 'node_modules')
    fail(`folder must be a folder's name, as the unobase commands run in it: "${folder}"`);
  const features = list('features', FEATURES, [...FEATURES]);
  if (features.includes('email') && !features.includes('jobs')) fail('features: email needs jobs');

  return {
    id,
    dir,
    name: name as string,
    packageManager: oneOf('packageManager', PACKAGE_MANAGERS),
    monorepo: oneOf('monorepo', MONOREPOS, 'none'),
    layout: oneOf('layout', LAYOUTS, 'standalone'),
    framework: oneOf('framework', FRAMEWORKS, 'hono'),
    features,
    os: list('os', SYSTEMS, ['ubuntu']),
    unobase,
    folder,
  };
}
