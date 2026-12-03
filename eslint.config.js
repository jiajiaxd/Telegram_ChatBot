import js from '@eslint/js';

export default [
  { ignores: ['**/node_modules/**'] },
  js.configs.recommended,
  {
    languageOptions: {
      globals: Object.fromEntries([
        'AbortSignal', 'Blob', 'Buffer', 'FormData', 'Headers', 'Request', 'Response',
        'TextDecoder', 'TextEncoder', 'URL', 'URLSearchParams', 'atob', 'btoa',
        'clearInterval', 'clearTimeout', 'console', 'crypto', 'fetch',
        'process', 'setInterval', 'setTimeout',
      ].map(name => [name, 'readonly'])),
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-useless-escape': 'off',
      'preserve-caught-error': 'off',
    },
  },
];
