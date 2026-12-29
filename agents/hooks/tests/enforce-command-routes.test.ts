import { expect, test } from "bun:test";
import { parseRoutes } from "@dotfiles/tool-tiers/src/command-routes.ts";
import { routedCommands } from "#root/enforce-command-routes.ts";
import { runHook } from "#tests/helpers.ts";

const ROUTES = parseRoutes(
  "# comment\npdftotext\tpdf-oxide text <file>\npdfinfo\tpdf-oxide info <file>\npython:pypdf\tpdf-oxide\n",
);

test("a segment that runs a routed command is named with its route", () => {
  for (const command of [
    "pdftotext a.pdf -",
    "cd /tmp && pdftotext a.pdf - | head",
    "env LANG=C pdftotext a.pdf -",
    "command pdftotext a.pdf",
    "command -p pdftotext a.pdf",
    "uv run --with numpy pdftotext a.pdf",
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
    "command -v pdftotext",
    "ls /usr/bin/pdftotext",
    "bun papers.ts",
    "uv run --with pdf_oxide python pypdf.py",
    "uv run python plot.py df",
    "uv add pypdf",
    "echo uvx pypdf",
    "pip show pypdf",
    "mise run tool:which pdftotext",
    "pdf-oxide text a.pdf",
    "echo pdftotext",
  ])
    expect({
      command,
      routed: routedCommands(command, "/tmp", ROUTES),
    }).toStrictEqual({ command, routed: [] });
});

test("a package fetched for one use is named with its route, however it is asked for", () => {
  for (const command of [
    "uv run --no-project --with pypdf python -I totext.py papers",
    "uv run --with=numpy,PyPDF python x.py",
    "uv run --with 'pypdf[crypto]>=4' python - <<'PY'\nimport pypdf\nPY",
    "uvx --from pypdf tool",
    "cd x && env A=1 uvx pypdf a.pdf",
    "pip install -q pypdf",
    "python3 -m pip install pypdf==5",
    "uv pip install pypdf",
  ])
    expect({
      command,
      routed: routedCommands(command, "/tmp", ROUTES),
    }).toStrictEqual({ command, routed: ["python:pypdf → pdf-oxide"] });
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

test("the installed hook refuses the four packages that are taken for a PDF", () => {
  for (const name of ["pypdf", "PyPDF2", "pdfplumber", "pymupdf"])
    expect(run(`uv run --with ${name} python -I totext.py`).stdout).toContain(
      "pdf-oxide text <file>",
    );
  expect(run("uv run --with pdf_oxide python x.py")).toMatchObject({
    code: 0,
    stdout: "",
  });
});
