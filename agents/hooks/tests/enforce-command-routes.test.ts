import { expect, test } from "bun:test";
import { parseRoutes, routedCommands } from "#root/enforce-command-routes.ts";
import { runHook } from "#tests/helpers.ts";

const ROUTES = parseRoutes(
  "# comment\npdftotext\tpdf-oxide text <file>\npdfinfo\tpdf-oxide info <file>\n",
);

test("a segment that runs a routed command is named with its route", () => {
  for (const command of [
    "pdftotext a.pdf -",
    "cd /tmp && pdftotext a.pdf - | head",
    "env LANG=C pdftotext a.pdf -",
    "command pdftotext a.pdf",
  ])
    expect({
      command,
      routed: routedCommands(command, "/tmp", ROUTES),
    }).toStrictEqual({
      command,
      routed: ["pdftotext → pdf-oxide text <file>"],
    });
  expect(
    routedCommands("pdfinfo a.pdf; pdftotext a.pdf -", "/tmp", ROUTES),
  ).toStrictEqual([
    "pdfinfo → pdf-oxide info <file>",
    "pdftotext → pdf-oxide text <file>",
  ]);
});

test("naming a routed command as an argument passes", () => {
  for (const command of [
    "which pdftotext",
    "mise run tool:which pdftotext",
    "pdf-oxide text a.pdf",
    "echo pdftotext",
  ])
    expect({
      command,
      routed: routedCommands(command, "/tmp", ROUTES),
    }).toStrictEqual({ command, routed: [] });
});

const run = (command: string) =>
  runHook("enforce-command-routes.ts", {
    tool_name: "Bash",
    tool_input: { command },
    cwd: "/tmp",
  });

test("the installed hook denies pdftotext with the pdf-oxide route and passes pdf-oxide", () => {
  const denied = run("pdftotext paper.pdf -");
  expect(denied.code).toBe(0);
  expect(denied.stdout).toContain('"permissionDecision":"deny"');
  expect(denied.stdout).toContain("pdf-oxide text <file>");
  const allowed = run("pdf-oxide text paper.pdf");
  expect(allowed).toMatchObject({ code: 0, stdout: "" });
});

test("the installed hook denies df with the duf route and passes duf and dust", () => {
  const denied = run("df -h / /mnt/c");
  expect(denied.stdout).toContain('"permissionDecision":"deny"');
  expect(denied.stdout).toContain("duf --json");
  for (const command of ["duf /", "dust -d 1 /tmp"])
    expect(run(command)).toMatchObject({ code: 0, stdout: "" });
});

test("the installed hook denies du with the dust route", () => {
  const denied = run("du -sh ~/Workspace/*.ws");
  expect(denied.stdout).toContain('"permissionDecision":"deny"');
  expect(denied.stdout).toContain("dust -d 1");
});
