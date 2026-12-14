import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/dev-dist/**',
      '**/coverage/**',
      '**/playwright-report/**',
      '**/test-results/**',
      'apps/api/drizzle/**',
      'docs/**',
      // Skills are installed into .agents/skills and mirrored to .claude/skills (symlinks on a dev machine, but
      // committed as real files, so CI lints both); both roots are covered.
      // Sample apps that installed skills ship as evaluation fixtures. They contain deliberately flawed
      // code (and plain `any`) for the skill to find, are never built or run, and are pinned by
      // skills-lock.json. They are not Dishari source, so they stay out of the lint scope unmodified.
      '{.agents,.claude}/skills/**/evals/**/fixtures/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': ['error', { allow: ['warn', 'error', 'info'] }],
      eqeqeq: ['error', 'always'],
    },
  },
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
  {
    files: ['scripts/**/*.mjs', '**/scripts/**/*.{ts,mjs}', '**/*.config.{ts,js}'],
    rules: { 'no-console': 'off' },
  },
  {
    // Installed skill scripts run in Node but drive a browser: callbacks passed to page.evaluate()
    // execute in the page, so `window` and `document` are real there. Scoped to skill scripts only;
    // everything else in the repo keeps Node-only globals.
    files: ['{.agents,.claude}/skills/**/scripts/**/*.mjs'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
);
