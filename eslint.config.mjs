import prettier from 'eslint-config-prettier';

import apify from '@apify/eslint-config/ts.js';
import globals from 'globals';
import tsEslint from 'typescript-eslint';

// eslint-disable-next-line import/no-default-export
export default [
    { ignores: ['**/dist', 'eslint.config.mjs', 'vitest.config.ts', '.github', '.cli-test-*'] },
    ...apify,
    prettier,
    {
        languageOptions: {
            parser: tsEslint.parser,
            parserOptions: {
                project: 'tsconfig.json',
            },
            globals: {
                ...globals.node,
                ...globals.jest,
            },
        },
        plugins: {
            '@typescript-eslint': tsEslint.plugin,
        },
        rules: {
            // stdout is reserved for CLI results; diagnostics go through the shared logger.
            'no-console': 'error',
            // This was used heavily, I don't have string opinion so turning it off for now, feel free to refactor later
            'no-use-before-define': 'off',
        },
    },
    {
        files: ['**/*.ts'],
        ignores: ['bin/main.ts'],
        rules: {
            'no-restricted-imports': [
                'error',
                {
                    patterns: [
                        {
                            group: ['**/command-logger', '**/command-logger.*'],
                            allowTypeImports: true,
                            message:
                                'Only bin/main.ts imports the command logger. Pass it explicitly or import debug from logger.js.',
                        },
                    ],
                },
            ],
        },
    },
    {
        files: ['lib/**/*.ts'],
        rules: {
            // The importable library has its own diagnostics, independent of CLI logging.
            'no-console': ['error', { allow: ['warn', 'error'] }],
        },
    },
    {
        files: ['workflow-scripts-src/**/*.ts'],
        rules: {
            // Workflow helpers preserve the existing standalone scripts' console output and GitHub expression text.
            'no-console': 'off',
            'no-template-curly-in-string': 'off',
            'prefer-destructuring': 'off',
        },
    },
];
