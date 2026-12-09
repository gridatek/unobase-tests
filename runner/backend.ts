/**
 * The builder's backend, in the test case's framework with its pieces, as docs/backend.md in unobase shows it ("Your
 * backend", "Frameworks", "NestJS"): Unobase generates none, the builder writes these few lines. Its files, by path in
 * the builder's repository: backend/src/main.ts next to the Unobase folder, and backend/tsconfig.json.
 */
import type { Testcase } from './testcase.ts';

type Framework = Testcase['framework'];
type Piece = Testcase['pieces'][number];

/** The adapter of each framework: NestJS runs on Express, and uses Express's. */
export const ADAPTERS: Record<Framework, 'hono' | 'express' | 'fastify'> = {
  hono: 'hono',
  express: 'express',
  fastify: 'fastify',
  nestjs: 'express',
};

/**
 * What a framework needs besides the libraries the @unobase packages ask for (their peer dependencies): NestJS itself,
 * and SWC, which compiles its decorators as Node loads the files (src/decorators.ts). The builder's versions.
 */
export const FRAMEWORK_LIBRARIES: Record<Framework, string[]> = {
  hono: [],
  express: [],
  fastify: [],
  nestjs: [
    '@nestjs/common@^12.6.3',
    '@nestjs/core@^12.6.3',
    '@nestjs/platform-express@^12.6.3',
    '@swc/core@^1.16.30',
    'reflect-metadata@^0.2.2',
    'rxjs@^7.8.2',
  ],
};

/** What the typecheck needs: TypeScript, Node's types, and Express's for a framework without its own. */
export function devLibraries(framework: Framework): string[] {
  return [
    'typescript@~6.0.3',
    '@types/node@^26.0.0',
    ...(ADAPTERS[framework] === 'express' ? ['@types/express@^5.0.6'] : []),
  ];
}

/** The app of each framework, the adapter first, and a route of the builder's: the user's email. */
const APPS: Record<Exclude<Framework, 'nestjs'>, { imports: string; app: string }> = {
  hono: {
    imports: `import { Hono } from 'hono';`,
    app: `const app = new Hono();
app.use(unobase(backend));
app.get('/custom/hello', (c) => c.json({ hello: requireUser(c).email }));`,
  },
  express: {
    imports: `import express from 'express';`,
    app: `const app = express();
app.use(unobase(backend));
app.use(express.json()); // after it: the framework's routes read their own bodies
app.get('/custom/hello', (req, res) => {
  res.json({ hello: requireUser(req).email });
});`,
  },
  fastify: {
    imports: `import Fastify from 'fastify';`,
    app: `const app = Fastify();
await app.register(unobase(backend));
app.get('/custom/hello', async (request) => ({ hello: requireUser(request).email }));`,
  },
};

function main(framework: Framework, pieces: Piece[], folder: string): string {
  const adapter = ADAPTERS[framework];
  const head = `import { resolve } from 'node:path';

import { createBackend } from '@unobase/core';
${pieces.map((piece) => `import { ${piece} } from '@unobase/${piece}';`).join('\n')}
`;
  const backend = `const backend = await createBackend({
  config: resolve(import.meta.dirname, '../../${folder}/unobase.yaml'), // the project's settings
  pieces: [${pieces.map((piece) => `${piece}()`).join(', ')}],
});`;
  if (framework === 'nestjs') {
    return `${head}import { serve, unobase } from '@unobase/express';
import { NestFactory } from '@nestjs/core';
import 'reflect-metadata';

import './decorators.ts'; // from here on, SWC compiles the files Node loads

${backend}
const { AppModule } = await import('./app.module.ts');
const app = await NestFactory.create(AppModule);
app.use(unobase(backend));
await serve(app, backend);
`;
  }
  const { imports, app } = APPS[framework];
  return `${head}import { requireUser, serve, unobase } from '@unobase/${adapter}';
${imports}

${backend}
${app}
await serve(app, backend);
`;
}

const DECORATORS = `import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

import { transformSync } from '@swc/core';

registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith('file:') || !url.endsWith('.ts') || url.includes('/node_modules/')) {
      return nextLoad(url, context);
    }
    const filename = fileURLToPath(url);
    const { code } = transformSync(readFileSync(filename, 'utf8'), {
      filename,
      sourceMaps: 'inline',
      module: { type: 'es6' },
      jsc: {
        target: 'es2024',
        keepClassNames: true,
        parser: { syntax: 'typescript', decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true },
      },
    });
    return { format: 'module', source: code, shortCircuit: true };
  },
});
`;

/** A controller with a service it gets by dependency injection: what SWC's decorator metadata is for. */
const APP_MODULE = `import { Controller, Get, Injectable, Module, Req } from '@nestjs/common';
import { requireUser } from '@unobase/express';
import type { Request } from 'express';

@Injectable()
export class Greeter {
  greet(email: string) {
    return email;
  }
}

@Controller('custom')
export class HelloController {
  constructor(private readonly greeter: Greeter) {}

  @Get('hello')
  hello(@Req() req: Request) {
    return { hello: this.greeter.greet(requireUser(req).email) };
  }
}

@Module({ controllers: [HelloController], providers: [Greeter] })
export class AppModule {}
`;

/** Checks what Node runs: erasable TypeScript only, or NestJS's decorators (compiled by SWC). */
function tsconfig(framework: Framework): string {
  const syntax =
    framework === 'nestjs'
      ? ['"experimentalDecorators": true', '"emitDecoratorMetadata": true']
      : ['"erasableSyntaxOnly": true'];
  return `{
  "compilerOptions": {
    "target": "esnext",
    "lib": ["esnext"],
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "types": ["node"],
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "verbatimModuleSyntax": true,
    ${syntax.join(',\n    ')}
  },
  "include": ["src/**/*.ts"]
}
`;
}

/** The backend's files, by path in the builder's repository; `folder`, the Unobase folder (unobase init <folder>). */
export function backendFiles(framework: Framework, pieces: Piece[], folder: string): Record<string, string> {
  return {
    'backend/tsconfig.json': tsconfig(framework),
    'backend/src/main.ts': main(framework, pieces, folder),
    ...(framework === 'nestjs'
      ? { 'backend/src/decorators.ts': DECORATORS, 'backend/src/app.module.ts': APP_MODULE }
      : {}),
  };
}
