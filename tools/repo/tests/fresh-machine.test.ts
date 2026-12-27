import { expect, test } from "bun:test";
import { startOf } from "@dotfiles/fresh-machine/build.ts";
import { startRefusal } from "@dotfiles/standard-presets/publishing/publish.ts";

test("the block that the shared lint asks for is the one that the empty machine runs", () => {
  const block = startRefusal("", "origin https://github.com/example/one.git")
    .split("\n")
    .slice(1)
    .join("\n");
  expect(startOf(`# One\n\n\`\`\`bash\n${block}\n\`\`\`\n`)).toStrictEqual({
    block,
    url: "https://github.com/example/one.git",
    name: "one",
  });
  expect(
    startOf("# One\n\n```sh\ncargo install one\n```\n".replaceAll("\\", "")),
  ).toBeUndefined();
});
