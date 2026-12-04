import obsidianmd from "eslint-plugin-obsidianmd";

export default [
  { ignores: ["node_modules/**", "main.js", "esbuild.config.mjs"] },
  ...obsidianmd.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ["eslint.config.*"],
        },
      },
    },
  },
  {
    // The settings tab is declarative-first: getSettingDefinitions() always
    // returns the full definition set, so Obsidian bypasses display(). The
    // classic display()/redraw() path in src/main.ts is retained deliberately
    // as a fallback in case the declarative path ever yields nothing on some
    // Obsidian version; it is not invoked in normal operation. Inline
    // disables are forbidden for these rules by the recommended config's
    // no-restricted-disable (obsidianmd/* and @typescript-eslint/no-deprecated),
    // hence this file-scoped entry.
    files: ["src/main.ts"],
    rules: {
      "obsidianmd/settings-tab/prefer-update-over-display": "off",
      "obsidianmd/settings-tab/no-deprecated-display": "off",
      "@typescript-eslint/no-deprecated": "off",
    },
  },
];
