import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { describe, expect, test } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { z } from "@dotfiles/hooks/zod.ts";

const FIXTURES = join(import.meta.dir, "fixtures");
const ShowConfig = z.looseObject({
  extends: z.string().optional(),
  compilerOptions: z.record(z.string(), z.unknown()).optional(),
});

async function showConfig(path: string): Promise<Record<string, unknown>> {
  const config = await Bun.file(path).text();
  const parsed = ShowConfig.safeParse(Bun.JSONC.parse(config));
  if (!parsed.success)
    return expect.unreachable(`tsconfig: ${parsed.error.message}`);
  const inherited =
    parsed.data.extends === undefined
      ? {}
      : await showConfig(resolve(dirname(path), parsed.data.extends));
  return { ...inherited, ...parsed.data.compilerOptions };
}

async function typecheck(path: string): Promise<number> {
  const result = Bun.spawn(["bun", "check", "--project", path], {
    cwd: REPO_ROOT,
    timeout: 60_000,
    stdout: "pipe",
    stderr: "pipe",
  });
  await Promise.all([
    new Response(result.stdout).text(),
    new Response(result.stderr).text(),
  ]);
  return result.exited;
}

describe("TypeScript preset", () => {
  test("dotfiles root config cannot weaken any strictness flag from the preset", async () => {
    const preset = await showConfig(
      join(REPO_ROOT, "standard-presets/typescript/tsconfig.json"),
    );
    const dotfiles = await showConfig(join(REPO_ROOT, "tsconfig.json"));
    const strictFlags = [
      "strict",
      "noImplicitAny",
      "strictNullChecks",
      "strictFunctionTypes",
      "strictBindCallApply",
      "strictPropertyInitialization",
      "noImplicitThis",
      "useUnknownInCatchVariables",
      "alwaysStrict",
      "exactOptionalPropertyTypes",
      "noUncheckedIndexedAccess",
      "noUnusedLocals",
      "noUnusedParameters",
      "noImplicitReturns",
      "noFallthroughCasesInSwitch",
      "noImplicitOverride",
      "noUncheckedSideEffectImports",
      "allowUnusedLabels",
      "allowUnreachableCode",
      "noPropertyAccessFromIndexSignature",
    ];
    for (const flag of strictFlags) {
      const presetValue = preset[flag];
      const rootValue = dotfiles[flag];
      expect(rootValue).toBe(presetValue);
    }
    expect(dotfiles).toMatchObject(preset);
  });

  test("good fixture passes bun check", async () => {
    expect(await typecheck(join(FIXTURES, "ts/good/tsconfig.json"))).toBe(0);
  });

  test("bad fixture rejects unchecked index access", async () => {
    expect(await typecheck(join(FIXTURES, "ts/bad/tsconfig.json"))).not.toBe(0);
  });
});
