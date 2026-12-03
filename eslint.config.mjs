import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

// No import-ordering rule on purpose: src/index.ts must import the OpenTelemetry bootstrap first.
export default defineConfig(
    globalIgnores(['dist/', 'coverage/', 'node_modules/']),
    {
        files: ['src/**/*.ts', 'test/**/*.ts', 'scripts/**/*.ts'],
        extends: [js.configs.recommended, tseslint.configs.recommendedTypeChecked],
        languageOptions: {
            parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
        },
        rules: {
            // The ports are asynchronous by contract; the in-memory adapters implement them without awaiting.
            '@typescript-eslint/require-await': 'off',
            '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
        },
    },
    {
        files: ['test/**/*.ts'],
        rules: {
            // supertest types response bodies as `any`.
            '@typescript-eslint/no-unsafe-assignment': 'off',
            '@typescript-eslint/no-unsafe-member-access': 'off',
            '@typescript-eslint/no-unsafe-argument': 'off',
            '@typescript-eslint/no-unsafe-call': 'off',
            '@typescript-eslint/no-unsafe-return': 'off',
        },
    },
);
