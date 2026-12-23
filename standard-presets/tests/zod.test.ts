import { expect, test } from "bun:test";
import * as ours from "@dotfiles/hooks/zod.ts";
import * as theirs from "#typescript/zod.ts";

test("the template's jsonOf reads JSON as the hooks' own does", () => {
  for (const text of ['{"a":1}', "[1,2]", "{", "", "null"]) {
    const a = theirs.jsonOf(theirs.z.unknown()).safeParse(text);
    const b = ours.jsonOf(ours.z.unknown()).safeParse(text);
    expect([text, a.success, a.data]).toStrictEqual([text, b.success, b.data]);
  }
  const bad = theirs.jsonOf(theirs.z.number()).safeParse("{");
  expect(bad.error?.issues[0]?.code).toBe("invalid_format");
});
