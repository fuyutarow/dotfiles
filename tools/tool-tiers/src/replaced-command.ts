#!/usr/bin/env bun
// Answers for a command that we replaced, whoever starts it: a shell, a script, Bun.$, a subprocess of Python. The root package.json
// links each such name here. The name that was used does not reach this program, so it prints the whole table of commands.
// Exit 127, as for a command that is not there: a program that has another way takes it.
import { readRoutes } from "#src/command-routes.ts";

const rows = [...(await readRoutes())]
  .filter(([name]) => !name.startsWith("python:"))
  .map(([name, route]) => `  ${name} → ${route}\n`);
process.stderr.write(
  `this command is not installed here; what to use instead:\n${rows.join("")}`,
);
process.exitCode = 127;
