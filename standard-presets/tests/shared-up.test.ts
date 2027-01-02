// The shared `up` raises what the repository declares and leaves the settings of the person who types it alone.
// Two tools of a plugin that lies in the scratch folder stand for the real ones, so nothing is fetched.
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { ending } from "@dotfiles/shared/src/program.ts";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";

const scratch = await mkdtemp(join(tmpdir(), "shared-up-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

for (const tool of ["personal", "declared"]) {
  const list = join(scratch, "data/plugins", tool, "bin/list-all");
  await standIn(list, "#!/bin/sh\necho 1.0.0 2.0.0\n");
}
const files = {
  "settings/config.toml": '[tools]\npersonal = "1.0.0"\n',
  "settings/conf.d/more.toml": '[tools]\npersonal = "1.0.0"\n',
  "repo/mise.toml": '[tools]\ndeclared = "1.0.0"\n',
};
for (const [name, content] of Object.entries(files))
  await Bun.write(join(scratch, name), content);

/** What the command would write, without writing it. */
const planned = async (command: string): Promise<string> => {
  const { code, stdout, stderr } = await ending(
    [...command.split(" "), "--dry-run"],
    {
      cwd: join(scratch, "repo"),
      env: {
        ...process.env,
        MISE_CONFIG_DIR: join(scratch, "settings"),
        MISE_DATA_DIR: join(scratch, "data"),
        MISE_CACHE_DIR: join(scratch, "cache"),
        MISE_STATE_DIR: join(scratch, "state"),
        MISE_TRUSTED_CONFIG_PATHS: scratch,
      },
      timeoutMs: 60_000,
    },
  );
  expect(code, stderr).toBe(0);
  return `${stdout}${stderr}`;
};

test("up raises the tools of the repository and none of the person's own settings", async () => {
  const tasks = await Bun.file(
    join(REPO_ROOT, "standard-presets/typescript/tasks.toml"),
  ).text();
  const commands = [...tasks.matchAll(/"(mise upgrade [^"]*)"/gu)].map(
    ([, command = ""]) => command,
  );
  expect(commands).toHaveLength(1);
  const [command = ""] = commands;
  // What the copy declares is raised in dotfiles: here the upgrade would edit the copy.
  const { tools }: { tools?: object } = Bun.TOML.parse(
    await Bun.file(
      join(REPO_ROOT, "standard-presets/publishing/tools.toml"),
    ).text(),
  );
  for (const tool of Object.keys(tools ?? {}))
    expect(command).toContain(`--exclude ${tool}`);
  const plan = await planned(command);
  expect(plan).toContain(join(scratch, "repo/mise.toml"));
  expect(plan).not.toContain(join(scratch, "settings"));

  // The same without the flag names the settings, so this test sees them.
  expect(await planned(command.replace(" --no-global", ""))).toContain(
    join(scratch, "settings"),
  );
}, 130_000);
