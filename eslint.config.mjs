// ESLint flat config for the Nexus Browser Worker (plain JS, no TypeScript).
//
// The worker is CommonJS in `.js` files (no `"type": "module"` in
// package.json) and ESM in `.mjs` test files, so the two extensions get
// different `sourceType`s. Node 20+ globals (fetch, URL, etc.) are on.
import js from '@eslint/js';
import globals from 'globals';

export default [
  // Recommended rules for plain JS (no TS plugin — the worker has no TS).
  js.configs.recommended,

  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: globals.node,
    },
  },
  {
    files: ['**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.node,
    },
  },
  {
    // These files embed browser-context code inside page.evaluate(...)
    // callbacks (serialised and run in the page), so `window` / `document`
    // / `InputEvent` are real globals there, not Node mistakes.
    files: ['server.js', 'lib/aistudio-agent.js', 'lib/stealth.js', 'lib/liveSessions.js'],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
  },
  {
    files: ['**/*.js', '**/*.mjs'],
    rules: {
      // `_`-prefixed names are this codebase's marker for "intentionally
      // unused" (e.g. `catch (_) { /* ignore */ }` and placeholder params).
      'no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        // `const { params, ...pub } = job` — excluding a key via a rest
        // sibling is intentional, not an unused variable.
        ignoreRestSiblings: true,
      }],
    },
  },
  {
    ignores: ['node_modules/**'],
  },
];
