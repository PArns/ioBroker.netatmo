// ioBroker eslint template configuration file for js and ts files
// Please note that esm or react based modules need additional modules loaded.
import config from '@iobroker/eslint-config';

export default [
    ...config,
    {
        // specify files to exclude from linting here
        ignores: [
            '.dev-server/',
            '.vscode/',
            '*.test.js',
            'test/**/*.js',
            '*.config.mjs',
            'build',
            'dist',
            'admin/build',
            'admin/words.js',
            'admin/admin.d.ts',
            '**/adapter-config.d.ts',
        ],
    },
    {
        rules: {
            // JSDoc for all exported functions, classes and public methods; the many private state handlers of the
            // device modules are self-explanatory (handleTemperature, handleCO2, ...)
            'jsdoc/require-jsdoc': [
                'warn',
                {
                    require: { FunctionDeclaration: true, ClassDeclaration: true, MethodDefinition: false },
                    contexts: ['MethodDefinition:not([accessibility="private"]):not([kind="constructor"])'],
                },
            ],
        },
    },
    {
        languageOptions: {
            parserOptions: {
                projectService: true,
                tsconfigRootDir: import.meta.dirname,
            },
        },
    },
];
