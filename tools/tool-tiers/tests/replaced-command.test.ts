// Whoever starts a command that we replaced is told the route: here a program, which no shell and no hook sees.
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { ending } from "@dotfiles/shared/src/program.ts";
import { jsonOf, z } from "@dotfiles/shared/src/zod.ts";
import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { readRoutes } from "#src/command-routes.ts";

const PROGRAM = "tools/tool-tiers/src/replaced-command.ts";

test("a name that is linked has a route, and one that other programs need is not linked", async () => {
  const manifest = jsonOf(
    z.looseObject({ bin: z.record(z.string(), z.string()) }),
  ).safeParse(await Bun.file(join(REPO_ROOT, "package.json")).text());
  const linked = Object.entries(manifest.data?.bin ?? {}).flatMap(
    ([name, program]) => (program === PROGRAM ? [name] : []),
  );
  const routes = await readRoutes();
  expect(linked).toContain("pdftotext");
  expect(linked.filter((name) => !routes.has(name))).toStrictEqual([]);
  for (const needed of ["df", "du"]) expect(linked).not.toContain(needed);
});

test("a program that starts one gets the route and a failure", async () => {
  const folder = await mkdtemp(join(tmpdir(), "replaced-command-"));
  await using _cleanup = {
    [Symbol.asyncDispose]: () => rm(folder, { recursive: true, force: true }),
  };
  await symlink(join(REPO_ROOT, PROGRAM), join(folder, "pdftotext"));
  const program = join(folder, "papers.ts");
  await Bun.write(
    program,
    'import { $ } from "bun";\nconst x = await $`pdftotext a.pdf a.txt`.nothrow();\nprocess.exitCode = x.exitCode;\n',
  );
  const started = await ending([process.execPath, program], {
    env: {
      ...process.env,
      PATH: [folder, process.env["PATH"] ?? ""].join(delimiter),
    },
    timeoutMs: 20_000,
  });
  expect(started.code).toBe(127);
  expect(started.stderr).toContain("pdftotext → pdf-oxide text <file>");
  expect(started.stdout).toBe("");
});
