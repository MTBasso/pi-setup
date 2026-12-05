import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/*.test.ts"],
    // `.foreman/` is the foreman scratch area, and during a run it holds linked
    // worktrees of this repo. Their test files are older copies of ours, so
    // without this they get collected too and `npm test` stops describing this
    // checkout. `.gitignore` does not apply: vitest's include is a plain glob.
    exclude: [
      ...configDefaults.exclude,
      "**/.foreman/**",
      "**/dist/**",
      "**/coverage/**",
    ],
    passWithNoTests: true,
  },
});
