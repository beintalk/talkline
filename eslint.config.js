export default [
  {
    files: ['src/**/*.js', 'test/**/*.js', 'test/**/*.mjs', 'build.mjs'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: { process: 'readonly', Buffer: 'readonly', console: 'readonly', fetch: 'readonly', AbortSignal: 'readonly', AbortController: 'readonly', URL: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly', Atomics: 'readonly', SharedArrayBuffer: 'readonly', globalThis: 'readonly', Headers: 'readonly', Response: 'readonly', TextEncoder: 'readonly', TextDecoder: 'readonly' } },
    rules: {
      'no-restricted-imports': ['error', { patterns: [{ group: ['**/app/web/**', '**/app/web', '**/connector/**'], message: 'Talkline is self-contained: no Beintalk app or connector code.' }] }],
      'no-undef': 'error',
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }]
    }
  }
]
