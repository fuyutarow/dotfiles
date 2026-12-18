import { expect, test } from "bun:test";
import { withoutAddedExcludes } from "#src/index-basis.ts";

const old =
  "exclude_patterns:\n- '**/.*'\n- 'views/state.md'\ninclude_patterns:\n- '**/*.md'\n";

test("an untracked settings.yml with appended excludes yields the old file as a candidate", () => {
  const now = old.replace(
    "- 'views/state.md'\n",
    "- 'views/state.md'\n- 'a/vocab.json'\n- 'b/stats.txt'\n",
  );
  expect(withoutAddedExcludes(now)).toContain(old);
});

test("include lines are never removed, so an include change is not mistaken for an exclude", () => {
  const now = old.replace("- '**/*.md'\n", "- '**/*.md'\n- '**/*.json'\n");
  expect(withoutAddedExcludes(now)).not.toContain(old);
});

test("no exclude list gives no candidates", () => {
  expect(withoutAddedExcludes("include_patterns:\n- '**/*.md'\n")).toEqual([]);
});
