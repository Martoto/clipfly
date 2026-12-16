// `make lint`. Correctness rules from eslint:recommended plus the code style of
// GNOME Shell (gnome-shell-extensions/lint), written out so that no plugin
// has to be installed.
const gjsGlobals = {
    ARGV: 'readonly',
    console: 'readonly',
    global: 'readonly',
    globalThis: 'readonly',
    imports: 'readonly',
    log: 'readonly',
    logError: 'readonly',
    print: 'readonly',
    printerr: 'readonly',
    TextDecoder: 'readonly',
    TextEncoder: 'readonly',
};

const rules = {
    'constructor-super': 'error',
    'for-direction': 'error',
    'getter-return': 'error',
    'no-async-promise-executor': 'error',
    'no-case-declarations': 'error',
    'no-class-assign': 'error',
    'no-compare-neg-zero': 'error',
    'no-cond-assign': 'error',
    'no-const-assign': 'error',
    'no-constant-condition': ['error', {checkLoops: false}],
    'no-dupe-args': 'error',
    'no-dupe-class-members': 'error',
    'no-dupe-else-if': 'error',
    'no-dupe-keys': 'error',
    'no-duplicate-case': 'error',
    'no-duplicate-imports': 'error',
    'no-empty': ['error', {allowEmptyCatch: true}],
    'no-fallthrough': 'error',
    'no-func-assign': 'error',
    'no-import-assign': 'error',
    'no-inner-declarations': 'error',
    'no-loss-of-precision': 'error',
    'no-redeclare': 'error',
    'no-self-assign': 'error',
    'no-self-compare': 'error',
    'no-shadow-restricted-names': 'error',
    'no-sparse-arrays': 'error',
    'no-this-before-super': 'error',
    'no-undef': 'error',
    'no-unreachable': 'error',
    'no-unsafe-finally': 'error',
    'no-unsafe-negation': 'error',
    'no-unused-vars': ['error', {argsIgnorePattern: '^_', varsIgnorePattern: '^_'}],
    'no-use-before-define': ['error', {functions: false, classes: false}],
    'no-useless-escape': 'error',
    'no-var': 'error',
    'prefer-const': 'error',
    'use-isnan': 'error',
    'valid-typeof': 'error',
    'eqeqeq': 'error',

    'arrow-parens': ['error', 'as-needed'],
    'brace-style': ['error', '1tbs', {allowSingleLine: true}],
    'comma-dangle': ['error', 'always-multiline'],
    'curly': ['error', 'multi-or-nest', 'consistent'],
    'indent': ['error', 4, {
        ignoredNodes: [
            'CallExpression[callee.object.name=GObject][callee.property.name=registerClass] > ClassExpression:first-child',
        ],
        MemberExpression: 'off',
    }],
    'object-curly-spacing': ['error', 'never'],
    'quotes': ['error', 'single', {avoidEscape: true}],
    'semi': ['error', 'always'],
};

export default [
    {
        files: ['extension/**/*.js', 'tests/app.js', 'tests/driver@clipfly.test/*.js'],
        languageOptions: {ecmaVersion: 2024, sourceType: 'module', globals: gjsGlobals},
        rules,
    },
    {
        // Evaluated in the test shell, where Main is a global.
        files: ['tests/helpers.js'],
        languageOptions: {
            ecmaVersion: 2024,
            sourceType: 'script',
            globals: {...gjsGlobals, Main: 'readonly', T: 'writable'},
        },
        rules,
    },
];
