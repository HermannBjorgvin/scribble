import js from '@eslint/js';
import globals from 'globals';
export default [
  { ignores: ['node_modules/**', '**/dist/**', '**/.astro/**', 'coverage/**'] },
  js.configs.recommended,
  { files: ['**/*.{js,mjs}'], languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals.node, ...globals.browser } }, rules: { 'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }] } },
];
