/**
 * Runs test cases (README.md): each in an empty folder, its steps in order, the checks after each; the first failure
 * stops the test case, and what it started is stopped.
 *
 *   node runner/run.ts                  # every test case
 *   node runner/run.ts testcase1        # some
 *   node runner/run.ts --list           # the CI matrix: each test case on each of its systems, as JSON
 *
 * UB_TESTS_VERSION: the Unobase version to install (else each test case's `unobase`, `latest` by default).
 * UB_TESTS_WORKDIR: where the test cases run (else the system's temporary folder).
 */
import { execSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Context } from './context.ts';
import { plan } from './steps/index.ts';
import { listTestcases, loadTestcase, type Testcase } from './testcase.ts';

const RUNNERS = { ubuntu: 'ubuntu-latest', windows: 'windows-latest', macos: 'macos-latest' } as const;
const inCi = process.env['GITHUB_ACTIONS'] === 'true';

/**
 * The version a test case installs: never an npm tag (`latest`, `test`), the version it points at, so every step checks
 * the same one.
 */
function versionOf(testcase: Testcase): string {
  const wanted = process.env['UB_TESTS_VERSION'] || testcase.unobase;
  if (/^\d+\.\d+\.\d+/.test(wanted)) return wanted;
  const version = execSync(`npm view @unobase/cli@${wanted} version`, { encoding: 'utf8' }).trim();
  if (!version) throw new Error(`No @unobase/cli under the npm tag "${wanted}"`);
  return version;
}

const seconds = (since: number) => `${Math.round((Date.now() - since) / 1000)}s`;

async function runTestcase(testcase: Testcase): Promise<boolean> {
  const version = versionOf(testcase);
  const dir = join(process.env['UB_TESTS_WORKDIR'] || join(tmpdir(), 'unobase-tests'), testcase.id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'commands.log'), '');
  console.log(`\n${testcase.id}: ${testcase.name}`);
  console.log(`  Unobase ${version}, ${testcase.packageManager}, in ${dir}`);

  const ctx = new Context(testcase, dir, version, (line) => console.log(line));
  const started = Date.now();
  let step = '';
  try {
    for (const each of await plan(testcase)) {
      step = each.name;
      const since = Date.now();
      console.log(`▶ ${step}`);
      await each.action(ctx);
      await each.checks(ctx);
      console.log(`  (${seconds(since)})`);
    }
    console.log(`✔ ${testcase.id} passed (${seconds(started)})`);
    return true;
  } catch (e) {
    const error = e as Error;
    console.log(`✖ ${testcase.id} › ${step}: ${error.name}\n${error.message}`);
    console.log(`  Every command and its output: ${ctx.log}`);
    if (inCi) {
      // An annotation on the run's page, one line: GitHub's format escapes the newlines.
      const message = `${step}: ${error.message}`.replace(/%/g, '%25').replace(/\r?\n/g, '%0A');
      console.log(`::error title=${testcase.id}: ${testcase.name}::${message}`);
    }
    return false;
  } finally {
    await ctx.cleanup();
  }
}

async function main(args: string[]): Promise<number> {
  if (args.includes('--list')) {
    const matrix = listTestcases().flatMap((id) => {
      const testcase = loadTestcase(id);
      return testcase.os.map((os) => ({ id, name: testcase.name, os, runner: RUNNERS[os] }));
    });
    console.log(JSON.stringify(matrix));
    return 0;
  }
  const ids = args.length > 0 ? args : listTestcases();
  // Every testcase.yaml checked before anything runs: a typo fails at once.
  const testcases = ids.map(loadTestcase);
  const results: [string, boolean][] = [];
  for (const testcase of testcases) results.push([testcase.id, await runTestcase(testcase)]);
  console.log(`\n${results.map(([id, ok]) => `${ok ? '✔' : '✖'} ${id}`).join('\n')}`);
  return results.every(([, ok]) => ok) ? 0 : 1;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
