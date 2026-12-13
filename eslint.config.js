import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

// Сервер создаётся только в src/server/app.ts, см. docs/architecture.md.
const message =
  'Fastify создаётся только через createApp() из src/server/app.ts. Типы импортируйте через import type.';
const fastifyModules = ['fastify', 'fastify/fastify', 'fastify/fastify.js'];
// "." вместо "/": косую черту внутри регулярного выражения селектор не разбирает.
const fastifyPattern = '/^fastify($|.fastify)/';

// По типу, а не по имени переменной: (q, r) => r.raw тоже должно ловиться.
const noRawReply = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      forbidden:
        'reply.{{name}} запрещён в прикладном коде: ответ ушёл бы мимо проверки (docs/architecture.md).',
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    const isReply = (node) => {
      const type = services.getTypeAtLocation(node);
      const parts = type.isUnionOrIntersection() ? type.types : [type];
      return parts.some((part) => part.getSymbol()?.getName() === 'FastifyReply');
    };
    const check = (key, computed, owner, node) => {
      const name = !computed && key.type === 'Identifier' ? key.name : key.value;
      if ((name === 'raw' || name === 'hijack') && isReply(owner)) {
        context.report({ node, messageId: 'forbidden', data: { name } });
      }
    };
    return {
      MemberExpression: (node) => check(node.property, node.computed, node.object, node),
      'ObjectPattern > Property': (node) => check(node.key, node.computed, node.parent, node),
    };
  },
};

export default defineConfig(
  globalIgnores(['**/dist/', 'test-results/', 'playwright-report/', 'Test/', 'tmp/']),
  js.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    // response.ts — сама защита, тесты проверяют, что запрет действует.
    ignores: ['src/server/response.ts', '**/*.test.ts', 'smoke/bench/**'],
    plugins: { marketlab: { rules: { 'no-raw-reply': noRawReply } } },
    rules: { 'marketlab/no-raw-reply': 'error' },
  },
  {
    files: ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}'],
    // Тесты и замеры проверяют части сервера по отдельности и создают Fastify сами.
    ignores: ['src/server/app.ts', '**/*.test.ts', 'smoke/bench/**'],
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: fastifyModules.map((name) => ({
            name,
            importNames: ['default', 'fastify'],
            allowTypeImports: true,
            message,
          })),
        },
      ],
      'no-restricted-syntax': [
        'error',
        { selector: `ImportExpression[source.value=${fastifyPattern}]`, message },
        {
          selector: `CallExpression[callee.name='require'][arguments.0.value=${fastifyPattern}]`,
          message,
        },
      ],
    },
  },
  {
    // The library ships with zero runtime dependencies: only relative imports.
    files: ['packages/chart/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [{ regex: '^(?!\\.{1,2}/)', message: 'The chart library has zero runtime dependencies.' },
            { regex: '^(\\.\\./){2,}', message: 'The chart library must not import code outside packages/chart/src (data sources, server, demo).' }] },
      ],
    },
  },
  {
    // The core is platform-independent: no browser globals, no renderer or input code.
    files: ['packages/chart/src/core/**/*.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        ...['window', 'document', 'navigator', 'requestAnimationFrame', 'cancelAnimationFrame', 'ResizeObserver', 'HTMLElement', 'HTMLCanvasElement', 'CanvasRenderingContext2D', 'localStorage', 'performance', 'setTimeout', 'setInterval'].map(
          (name) => ({ name, message: 'The chart core must not touch the platform (see docs/architecture).' }),
        ),
      ],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { regex: '^(?!\\.{1,2}/)', message: 'The chart library has zero runtime dependencies.' },
            { regex: '^(\\.\\./){2,}', message: 'The chart library must not import code outside packages/chart/src (data sources, server, demo).' },
            { regex: '^\\.\\./(render|input)', message: 'The core must not depend on rendering or input.' },
          ],
        },
      ],
    },
  },
);
