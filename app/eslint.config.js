import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import tsParser from '@typescript-eslint/parser'
import reactRefresh from 'eslint-plugin-react-refresh'

export default [
  {
    files: ['renderer/src/**/*.tsx'],
    // The Fast Refresh plugin has no version metadata for ESLint's cache key.
    settings: {
      lockfileHash: createHash('sha256').update(readFileSync(new URL('./bun.lock', import.meta.url))).digest('hex'),
    },
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaFeatures: { jsx: true },
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
    },
    plugins: {
      'react-refresh': reactRefresh,
    },
    rules: {
      'react-refresh/only-export-components': [
        'error',
        { allowConstantExport: false },
      ],
    },
    linterOptions: {
      reportUnusedDisableDirectives: false,
    },
  },
]
