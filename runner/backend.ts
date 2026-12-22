/**
 * The builder's backend, in the test case's framework with its features, as docs/get-started/backend.md in unobase shows it ("Your
 * backend", "Frameworks", "NestJS"): Unobase generates none, the builder writes these few lines. Its files, by path in
 * the builder's repository: backend/src/main.ts next to the Unobase folder, and backend/tsconfig.json.
 */
import type { Testcase } from './testcase.ts';

type Framework = Testcase['framework'];
type Feature = Testcase['features'][number];

/** The @unobase package of each framework. */
export const ADAPTERS: Record<Framework, Framework> = {
  hono: 'hono',
  express: 'express',
  fastify: 'fastify',
  nestjs: 'nestjs',
};

/**
 * What a framework needs besides the libraries the @unobase packages ask for (their peer dependencies): NestJS's HTTP
 * server, Node's own, and SWC, which compiles its decorators as Node loads the files (src/decorators.ts). The builder's
 * versions.
 */
export const FRAMEWORK_LIBRARIES: Record<Framework, string[]> = {
  hono: [],
  express: [],
  fastify: [],
  nestjs: ['@nestjs/platform-node@^12.6.3', '@swc/core@^1.16.30'],
};

/** What the typecheck needs: TypeScript, Node's types, and Express's, which has none of its own. */
export function devLibraries(framework: Framework): string[] {
  return ['typescript@~6.0.3', '@types/node@^26.0.0', ...(framework === 'express' ? ['@types/express@^5.0.6'] : [])];
}

/** Hono and Express: the server is the builder's, with realtime's WebSockets on it, and so is its shutdown. */
const LISTEN = `await unobase.start(server);
server.listen(unobase.config.port);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    server.close(() => void unobase.close());
    void unobase.stop();
  });
}`;

/** The app of each framework: Unobase first, then a route of the builder's, the user's email. */
const APPS: Record<Exclude<Framework, 'nestjs'>, { imports: string; app: (options: string) => string }> = {
  hono: {
    imports: `import { createServer } from 'node:http';

import { getRequestListener } from '@hono/node-server';
import { mountUnobase, unobaseErrorHandler, unobaseNotFoundHandler } from '@unobase/hono';
import { Hono } from 'hono';`,
    app: (options) => `const app = new Hono();
const unobase = await mountUnobase(app, ${options});
app.onError(unobaseErrorHandler(unobase));
app.notFound(unobaseNotFoundHandler());
app.get('/custom/hello', (c) => c.json({ hello: c.var.unobase.requireUser().email }));

const server = createServer(getRequestListener(app.fetch));
${LISTEN}`,
  },
  express: {
    imports: `import { createServer } from 'node:http';

import { mountUnobase, unobaseErrorHandler, unobaseNotFoundHandler } from '@unobase/express';
import express from 'express';`,
    app: (options) => `const app = express();
const unobase = await mountUnobase(app, ${options});
app.use(express.json()); // after it: the framework's routes read their own bodies
app.get('/custom/hello', (req, res) => {
  res.json({ hello: req.unobase.requireUser().email });
});
app.use(unobaseNotFoundHandler()); // last: after the routes
app.use(unobaseErrorHandler(unobase));

const server = createServer(app);
${LISTEN}`,
  },
  fastify: {
    imports: `import { unobaseErrorHandler, unobaseNotFoundHandler, unobasePlugin } from '@unobase/fastify';
import Fastify from 'fastify';`,
    app: (options) => `const app = Fastify();
await app.register(unobasePlugin, ${options});
app.setErrorHandler(unobaseErrorHandler(app.unobase));
app.setNotFoundHandler(unobaseNotFoundHandler());
app.get('/custom/hello', async (request) => ({ hello: request.unobase.requireUser().email }));

await app.listen({ port: app.unobase.config.port });
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.close());`,
  },
};

const featureImports = (features: Feature[]): string =>
  features.map((feature) => `import { ${feature} } from '@unobase/${feature}';`).join('\n');

/** No config: Unobase reads backend/config.yaml, written by unobase backend-config, from the Unobase folder. */
const options = (features: Feature[]): string =>
  `{ features: [${features.map((feature) => `${feature}()`).join(', ')}] }`;

const NEST_MAIN = `import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';
import { NodeAdapter } from '@nestjs/platform-node';
import type { Unobase } from '@unobase/core';
import { UNOBASE } from '@unobase/nestjs';

import './decorators.ts'; // from here on, SWC compiles the files Node loads

const { AppModule } = await import('./app.module.ts');
const app = await NestFactory.create(AppModule, new NodeAdapter());
app.enableShutdownHooks();
await app.listen(app.get<Unobase>(UNOBASE).config.port);
`;

function main(framework: Framework, features: Feature[]): string {
  if (framework === 'nestjs') return NEST_MAIN;
  const { imports, app } = APPS[framework];
  return `${imports}
${featureImports(features)}

${app(options(features))}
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
const appModule = (
  features: Feature[],
): string => `import { Controller, Get, Injectable, Module } from '@nestjs/common';
import { CurrentUser, UnobaseModule } from '@unobase/nestjs';
${featureImports(features)}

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
  hello(@CurrentUser() user: CurrentUser) {
    return { hello: this.greeter.greet(user.email) };
  }
}

@Module({
  imports: [UnobaseModule.forRoot(${options(features)})],
  controllers: [HelloController],
  providers: [Greeter],
})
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

/** The backend's files, by path in the builder's repository (its settings: backend/config.yaml, unobase backend-config's). */
export function backendFiles(framework: Framework, features: Feature[]): Record<string, string> {
  return {
    'backend/tsconfig.json': tsconfig(framework),
    'backend/src/main.ts': main(framework, features),
    ...(framework === 'nestjs'
      ? { 'backend/src/decorators.ts': DECORATORS, 'backend/src/app.module.ts': appModule(features) }
      : {}),
  };
}
