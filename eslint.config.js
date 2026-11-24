import tseslint from "typescript-eslint";
import stylistic from "@stylistic/eslint-plugin";
import alignAssignments from "./eslint-rules/align-assignments.js";
import alignProperties from "./eslint-rules/align-properties.js";

/**
 * Layout rules only. Prettier wraps long lines; these add what Prettier does not do:
 * braces on every block, blank lines around blocks and before returns, and aligned values.
 * `npm run format` runs both in the right order.
 */

/** The code has a few `react-hooks` disable comments; this keeps them valid without the plugin. */
const reactHooks = {
  rules: { "exhaustive-deps": { meta: { schema: [] }, create: () => ({}) } },
};

const blocks = ["block-like", "if", "for", "while", "do", "switch", "try"];

export default [
  { ignores: ["dist/", "node_modules/", "coverage/", ".multifox/"] },
  {
    files: ["**/*.{ts,tsx,js}"],
    languageOptions: {
      parser:        tseslint.parser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    linterOptions: { reportUnusedDisableDirectives: "off" },
    plugins: {
      "@stylistic":  stylistic,
      "react-hooks": reactHooks,
      local:         { rules: { "align-assignments": alignAssignments, "align-properties": alignProperties } },
    },
    rules: {
      curly:                    ["error", "all"],
      "@stylistic/brace-style": ["error", "1tbs", { allowSingleLine: false }],
      "@stylistic/padding-line-between-statements": [
        "error",
        { blankLine: "always", prev: "*", next: blocks },
        { blankLine: "always", prev: blocks, next: "*" },
        { blankLine: "always", prev: ["const", "let"], next: "*" },
        { blankLine: "any", prev: ["const", "let"], next: ["const", "let"] },
        { blankLine: "always", prev: "*", next: "return" },
        { blankLine: "any", prev: ["case", "default"], next: ["case", "default"] },
        { blankLine: "always", prev: "directive", next: "*" },
      ],
      "@stylistic/lines-between-class-members": ["error", "always", { exceptAfterSingleLine: true }],
      "local/align-assignments":                "error",
      "local/align-properties":                 "error",
    },
  },
];
