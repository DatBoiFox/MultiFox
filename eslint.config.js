import tseslint from "typescript-eslint";
import stylistic from "@stylistic/eslint-plugin";
import alignAssignments from "./eslint-rules/align-assignments.js";
import alignProperties from "./eslint-rules/align-properties.js";

/**
 * typescript-eslint's recommended rules, plus layout rules. Prettier wraps long lines; the layout
 * rules add what Prettier does not do: braces on every block, blank lines around blocks,
 * declarations, multi-line statements and comments, blank lines before returns and throws (and
 * around awaits in src), and aligned values. `npm run format` runs both in the right order.
 */

const blocks    = ["block-like", "if", "for", "while", "do", "switch", "try"];
const multiline = ["multiline-expression", "multiline-const", "multiline-let"];
const topLevel  = ["interface", "multiline-type", "multiline-export", "function", "class", "enum"];
const awaits    = { selector: "ExpressionStatement[expression.type='AwaitExpression']" };

const padding = [
  { blankLine: "always", prev: "*", next: blocks },
  { blankLine: "always", prev: blocks, next: "*" },
  { blankLine: "always", prev: "*", next: ["const", "let"] },
  { blankLine: "always", prev: ["const", "let"], next: "*" },
  { blankLine: "any", prev: ["const", "let"], next: ["const", "let"] },
  { blankLine: "always", prev: "*", next: multiline },
  { blankLine: "always", prev: multiline, next: "*" },
  { blankLine: "always", prev: "*", next: topLevel },
  { blankLine: "always", prev: topLevel, next: "*" },
  { blankLine: "always", prev: "*", next: ["return", "throw", "continue"] },
  { blankLine: "any", prev: ["case", "default"], next: ["case", "default"] },
  { blankLine: "always", prev: "directive", next: "*" },
];

// In src an await is a step of its own; tests keep their step-by-step sequences together.
const awaitPadding = [
  { blankLine: "always", prev: "*", next: awaits },
  { blankLine: "always", prev: awaits, next: "*" },
  { blankLine: "any", prev: awaits, next: awaits },
];

export default [
  { ignores: ["dist/", "node_modules/", "coverage/", ".multifox/"] },
  ...tseslint.configs.recommended.map((c) => ({ ...c, files: ["**/*.{ts,tsx}"] })),
  {
    files: ["**/*.{ts,tsx}"],
    rules: {
      // `_name` marks a value that is left out on purpose (destructuring, unused arguments).
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern:              "^_",
          varsIgnorePattern:              "^_",
          destructuredArrayIgnorePattern: "^_",
          caughtErrors:                   "none",
          ignoreRestSiblings:             true,
        },
      ],

      // `const self = this` for getters in object literals that must read the instance.
      "@typescript-eslint/no-this-alias": ["error", { allowedNames: ["self", "mgr"] }],
    },
  },

  // Test doubles stand in for SDK objects whose full types do not matter there.
  { files: ["tests/**"], rules: { "@typescript-eslint/no-explicit-any": "off" } },
  {
    files: ["**/*.{ts,tsx,js}"],
    languageOptions: {
      parser:        tseslint.parser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    linterOptions: { reportUnusedDisableDirectives: "off" },
    plugins: {
      "@stylistic": stylistic,
      local:        { rules: { "align-assignments": alignAssignments, "align-properties": alignProperties } },
    },
    rules: {
      curly: ["error", "all"],
      "@stylistic/brace-style": ["error", "1tbs", { allowSingleLine: false }],
      "@stylistic/padding-line-between-statements": ["error", ...padding],
      "@stylistic/lines-around-comment": [
        "error",
        {
          beforeLineComment:   true,
          beforeBlockComment:  true,
          allowBlockStart:     true,
          allowObjectStart:    true,
          allowArrayStart:     true,
          allowClassStart:     true,
          allowInterfaceStart: true,
          allowTypeStart:      true,
          allowEnumStart:      true,
          allowModuleStart:    true,
          ignorePattern:       "^\\s*(eslint|@ts-|prettier)",
        },
      ],
      "@stylistic/lines-between-class-members": ["error", "always", { exceptAfterSingleLine: true }],
      "local/align-assignments":                "error",
      "local/align-properties":                 "error",
    },
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    rules: { "@stylistic/padding-line-between-statements": ["error", ...padding, ...awaitPadding] },
  },
];
