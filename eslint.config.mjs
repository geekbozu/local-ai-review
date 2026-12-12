// Dead code is what a review finds after a 25-minute run, and what a linter finds in a second: an import nothing uses, a variable
// assigned and never read, a branch that cannot be reached. Three of the last four review rounds were that class.
export default [
  {
    files: ["src/**/*.{js,mjs}", "test/**/*.mjs", "tools/**/*.mjs", "*.mjs"],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: "module",
    },
    rules: {
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-unreachable": "error",
      "no-constant-condition": ["error", { checkLoops: false }],
      "no-useless-return": "error",
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-self-assign": "error",
      "no-dupe-keys": "error",
      "no-dupe-args": "error",
      "no-unused-private-class-members": "error",
    },
  },
  {
    // The vendored browser script is inline in the HTML, and the fixtures are data.
    ignores: ["node_modules/**", "out/**", "test/fixtures/**", "src/service/ui.html"],
  },
];
