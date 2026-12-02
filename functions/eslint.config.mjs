// Flat config (ESLint 9+). The recommended (non-type-checked) TS rules, plus
// two type-aware promise rules via the project service: in trigger code a
// missed `await` silently drops a Firestore write or lets the function
// return before it lands, which no other check catches.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["lib/**", "node_modules/**", "*.config.ts", "*.config.js"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
    },
  },
  {
    files: ["src/**"],
    rules: {
      "no-console": "error",
    },
  },
  {
    // CLI tools under scripts/ legitimately log to the console. Listed after
    // the src/** block above so this more specific override wins.
    files: ["src/scripts/**"],
    rules: {
      "no-console": "off",
    },
  },
);
