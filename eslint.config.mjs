import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';
import html from 'eslint-plugin-html';
import noUnsanitized from 'eslint-plugin-no-unsanitized';

// Markup is built with the auto-escaping safeHtml`` tag (src/safeHtml.ts on the server, the copies of
// test/helpers/escapeHtml.canonical.js in the browser files). These rules make the alternatives an error.

/** rawHtml() is the one way to insert markup unescaped, so it only takes constants. */
const RAW_HTML_ONLY_CONSTANTS = [
  {
    selector:
      'CallExpression[callee.name="rawHtml"] > :not(Literal, TemplateLiteral[expressions.length=0], Identifier[name=/^[A-Z][A-Z0-9_]*$/]).arguments',
    message:
      'rawHtml() inserts markup without escaping: pass only a string literal, a template without ${...}, or an UPPER_CASE constant. Build everything else with the safeHtml`` tag.',
  },
  {
    selector: 'CallExpression[callee.name="rawHtml"][arguments.length!=1]',
    message: 'rawHtml() takes exactly one constant argument.',
  },
  {
    // The browser copies of the tag (test/escape_html.spec.ts pins their text) are the only code allowed to do this.
    selector: 'NewExpression[callee.name="SafeMarkup"]:not(Program > FunctionDeclaration[id.name=/^(safeHtml|rawHtml)$/] NewExpression)',
    message: 'Only safeHtml`` and rawHtml() may create SafeMarkup.',
  },
];

/** Markup in a plain template or concatenation is not escaped: it has to go through the safeHtml`` tag. */
const MARKUP_ONLY_IN_HTML_TAG = [
  {
    selector: ':not(TaggedTemplateExpression) > TemplateLiteral[expressions.length>0] > TemplateElement[value.raw=/<[a-zA-Z!\\/]/]',
    message: 'Markup with ${...} in a plain template is not escaped. Tag the template with safeHtml``.',
  },
  {
    selector: 'BinaryExpression[operator="+"] > Literal[value=/<[a-zA-Z!\\/]/]',
    message: 'Markup built by concatenation is not escaped. Use a safeHtml`` template.',
  },
  {
    selector: 'AssignmentExpression[operator="+="] > Literal[value=/<[a-zA-Z!\\/]/]',
    message: 'Markup built by concatenation is not escaped. Use a safeHtml`` template.',
  },
];

const INJECTION_SYNTAX = ['error', ...RAW_HTML_ONLY_CONSTANTS, ...MARKUP_ONLY_IN_HTML_TAG];

/**
 * Bodies are read with a size cap (src/limitedBody.ts), and requests to servers we don't control go
 * through fetchExternal (src/externalFetch.ts), which requires https: and sets a timeout.
 */
const BOUNDED_IO = [
  {
    selector: 'CallExpression[arguments.length=0] > MemberExpression.callee[property.name=/^(json|text|formData|blob)$/]',
    message: 'This reads a body of any size into memory. Use readJsonLimited / readTextLimited / readTextPreview from src/limitedBody.ts.',
  },
  {
    selector: 'CallExpression[callee.name="fetch"]',
    message: 'Use fetchExternal (src/externalFetch.ts) for outside servers: it requires https: and sets a timeout.',
  },
  {
    selector: 'MemberExpression[object.name=/^(globalThis|self|window)$/][property.name="fetch"]',
    message: 'Use fetchExternal (src/externalFetch.ts) for outside servers: it requires https: and sets a timeout.',
  },
];

/** Paths under USERS_PATH are built from resolveUsersPath (src/usersPath.ts), never written as /users/. */
const USERS_PATH_ONLY = [
  {
    selector: 'Literal[value=/^\\/users(\\/|$)/]',
    message:
      "Don't write '/users/': USERS_PATH can be changed. Use resolveUsersPath(env) or the usersPath you were given (src/usersPath.ts).",
  },
  {
    selector: 'TemplateElement[value.raw=/^\\/users\\//]',
    message:
      "Don't write '/users/': USERS_PATH can be changed. Use resolveUsersPath(env) or the usersPath you were given (src/usersPath.ts).",
  },
];

/**
 * The UserDO copy of memberships is only an index: who belongs to an account, and with which role,
 * is asked of the account through src/accounts/membership.ts.
 */
const MEMBERSHIP_FROM_ACCOUNT = [
  {
    selector: 'CallExpression > MemberExpression.callee[property.name=/^(getMemberships|getCurrentAccount)$/]',
    message:
      'The UserDO membership copy can be stale. Use memberRole / verifiedMemberships / verifiedCurrentAccount (src/accounts/membership.ts), which ask the account.',
  },
];

const SERVER_SYNTAX = [...INJECTION_SYNTAX, ...BOUNDED_IO, ...USERS_PATH_ONLY, ...MEMBERSHIP_FROM_ACCOUNT];

/** Sinks such as innerHTML and insertAdjacentHTML only accept a safeHtml`` template. */
const SINK_OPTIONS = { escape: { taggedTemplates: ['safeHtml'], methods: [] } };

export default [
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.browser,
      },
    },
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off', // Too many existing instances to fix now
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'prefer-const': 'error',
      'preserve-caught-error': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',
    },
  },
  {
    files: ['public/**/*.js'],
    rules: {
      'no-unused-vars': 'off', // Handled by typescript-eslint for ts files, but public js might need a different approach
    },
  },
  {
    // The browser files: scripts, and the inline scripts of the pages.
    files: ['public/**/*.js', 'public/**/*.html'],
    plugins: { html, 'no-unsanitized': noUnsanitized },
    rules: {
      'no-unsanitized/property': ['error', SINK_OPTIONS],
      'no-unsanitized/method': ['error', SINK_OPTIONS],
      'no-restricted-syntax': [
        ...INJECTION_SYNTAX,
        {
          // The pages take USERS_PATH from the server (data-users-path); '/users/' alone is only its fallback.
          selector: 'Literal[value=/^\\/users\\/./]',
          message: "Don't write a path under '/users/': build it from USERS_PATH (the page's data-users-path).",
        },
      ],
    },
  },
  {
    // power-strip.js and the pages' inline scripts were not linted before the injection rules above were
    // added. These rules fail on code that is fine (functions only called from on* attributes, unused
    // catch bindings), so they stay off here.
    files: ['public/users/power-strip.js', 'public/**/*.html'],
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      'no-empty': 'off',
      'no-useless-assignment': 'off',
    },
  },
  {
    // The server: every page and fragment it builds.
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-syntax': SERVER_SYNTAX,
    },
  },
  {
    // The one file that calls the global fetch and the one that reads bodies.
    files: ['src/externalFetch.ts', 'src/limitedBody.ts', 'src/usersPath.ts'],
    rules: {
      'no-restricted-syntax': INJECTION_SYNTAX,
    },
  },
  {
    // The one place that reads the UserDO membership copy, to know which accounts to ask.
    files: ['src/accounts/membership.ts'],
    rules: {
      'no-restricted-syntax': [...INJECTION_SYNTAX, ...BOUNDED_IO, ...USERS_PATH_ONLY],
    },
  },
  {
    // The two places that define the tag are the only ones allowed to construct SafeMarkup.
    files: ['src/safeHtml.ts'],
    rules: {
      'no-restricted-syntax': 'off',
    },
  },
  {
    ignores: ['node_modules/', '.wrangler/', 'dist/', 'coverage/', 'worker-configuration.d.ts'],
  },
];
