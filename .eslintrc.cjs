module.exports = {
  root: true,
  env: {
    browser: true,
    es2022: true,
    node: true,
  },
  parser: 'vue-eslint-parser',
  parserOptions: {
    parser: '@typescript-eslint/parser',
    ecmaVersion: 'latest',
    sourceType: 'module',
    extraFileExtensions: ['.vue'],
  },
  extends: [
    'eslint:recommended',
    'plugin:vue/vue3-recommended',
    'plugin:@typescript-eslint/recommended',
  ],
  ignorePatterns: [
    'dist/',
    'functions/lib/',
    'node_modules/',
    'docs/debug-kb/_artifacts/',
  ],
  rules: {
    'no-unused-vars': 'off',
    '@typescript-eslint/no-unused-vars': 'off',
    '@typescript-eslint/no-explicit-any': 'off',
    'vue/multi-word-component-names': 'off',
    'vue/valid-v-slot': ['error', { allowModifiers: true }],
  },
  overrides: [
    {
      // E8 part 3: the SPA talks to the CourtMastr API only (src/services/api.ts, publicReadModels.ts).
      files: ['src/**/*.{ts,vue}'],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            { group: ['firebase', 'firebase/*'], message: 'The SPA has no Firebase SDK. Use @/services/api.' },
            { group: ['@aws-sdk/*'], message: 'No AWS SDK in the SPA. Use @/services/api or the auth provider.' },
          ],
        }],
      },
    },
    {
      files: ['services/*/src/**/*.ts', 'packages/*/src/**/*.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'error',
      },
    },
    {
      files: ['src/**/*.{ts,vue}'],
      excludedFiles: ['src/types/brackets-viewer.d.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'warn',
      },
    },
    {
      // Ionic web components use the native `slot` attribute (owner decision 2026-11-27, apps/mobile only).
      files: ['apps/mobile/**/*.vue'],
      rules: {
        'vue/no-deprecated-slot-attribute': 'off',
      },
    },
    {
      files: ['**/*.cjs'],
      rules: {
        '@typescript-eslint/no-var-requires': 'off',
      },
    },
  ],
};
