import js from "@eslint/js";
import { FlatCompat } from "@eslint/eslintrc";
import * as path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Create a compat instance using the equivalent of the repo's .eslintrc style.
const compat = new FlatCompat({
  baseDirectory: __dirname,
});

export default [
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "reports/**",
      "coverage/**",
      "src/main/typescript/generated/**",
    ],
  },

  js.configs.recommended,

  ...compat.config({
    parser: "@typescript-eslint/parser",
    parserOptions: {
      ecmaVersion: 2020,
      sourceType: "module",
    },
    extends: [
      "plugin:@typescript-eslint/recommended",
      "prettier",
      "plugin:prettier/recommended",
    ],
    rules: {
      "no-prototype-builtins": "error",
      // Ares protocol code must not use `any` at all.
      "@typescript-eslint/no-explicit-any": "error",
      "no-dupe-class-members": "off",
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { ignoreRestSiblings: true },
      ],
      indent: ["off"],
      semi: ["error", "always"],
      "new-cap": ["off"],
      "comma-dangle": ["warn", "always-multiline"],
      "no-constant-condition": "warn",
      "no-fallthrough": "warn",
      "no-empty": "warn",
      "no-case-declarations": "warn",
      "no-duplicate-case": "warn",
      "no-unreachable": "error",
      "no-unused-private-class-members": "warn",
      "@typescript-eslint/no-unused-expressions": [
        "warn",
        { allowShortCircuit: true, allowTernary: true },
      ],
    },
  }),

  // CommonJS jest config files use Node globals.
  {
    files: ["jest.config*.js"],
    languageOptions: {
      globals: {
        require: "readonly",
        module: "readonly",
        __dirname: "readonly",
        process: "readonly",
        console: "readonly",
      },
    },
    rules: {
      "@typescript-eslint/no-var-requires": "off",
    },
  },

  // Test files get the jest globals.
  {
    files: ["**/*.test.ts", "**/test/**/*.ts"],
    languageOptions: {
      globals: {
        describe: "readonly",
        beforeEach: "readonly",
        afterEach: "readonly",
        it: "readonly",
        expect: "readonly",
      },
    },
    rules: {
      "no-undef": "off",
    },
  },
];
