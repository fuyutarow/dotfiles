import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { $ } from "bun";
import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { standIn } from "@dotfiles/shared/src/stand-in.ts";
import { consumers } from "#tests/consumers.ts";
import {
  commit,
  push as publish,
  startRefusal,
  waitedFor,
} from "#root/publishing/publish.ts";

// Each case builds a remote and real jj checkouts, and all run at once: a loaded machine needs more than a minute.
setDefaultTimeout(180_000);
// Whoever runs the tests, the cases that name no writer are the owner's.
delete process.env["CLAUDE_CODE_SESSION_ID"];
delete process.env["CODEX_SESSION_ID"];
process.env["JJ_USER"] = "Fixture";
process.env["JJ_EMAIL"] = "fixture@example.test";
const scratch = await mkdtemp(join(tmpdir(), "push-test-"));
// The trees of the pushes of these cases stand in the state folder: it is kept out of the home of whoever runs the tests.
process.env["XDG_STATE_HOME"] = join(scratch, "state");
const { env, lock, settings, remove } = await consumers("push-shared");
afterAll(async () => {
  await remove();
  await rm(scratch, { recursive: true, force: true });
});
/** A repository that names the shared tasks by a commit, with these tasks of its own. */
const naming = (tasks: string) => ({
  "mise.toml": settings(tasks),
  "mise.lock": lock,
});
/** The environment in which mise finds the shared tasks, for a checkout of one of the cases. */
const inCase = {
  ...env,
  MISE_CEILING_PATHS: scratch,
  MISE_TRUSTED_CONFIG_PATHS: scratch,
};

async function remoteWith(files: Record<string, string>) {
  const home = await mkdtemp(join(scratch, "case-"));
  const seed = join(home, "seed");
  const origin = join(home, "origin.git");
  await $`jj git init --colocate ${seed}`.quiet();
  for (const [name, text] of Object.entries(files))
    await Bun.write(join(seed, name), text);
  await $`jj commit -m base`.cwd(seed).quiet();
  await $`jj bookmark create alpha -r @-`.cwd(seed).quiet();
  await $`git init --quiet --bare ${origin}`.quiet();
  await $`jj git remote add origin ${origin}`.cwd(seed).quiet();
  await $`jj git push --remote origin --bookmark alpha`.cwd(seed).quiet();
  const clone = async (name: string): Promise<string> => {
    const at = join(home, name);
    await $`jj git clone --colocate ${origin} ${at}`.quiet();
    await $`jj bookmark track alpha@origin`.cwd(at).nothrow().quiet();
    await $`jj new alpha@origin`.cwd(at).quiet();
    return at;
  };
  const published = async (name: string): Promise<string> =>
    $`git --git-dir ${origin} show alpha:${name}`.quiet().text();
  const log = async (): Promise<string[]> =>
    (await $`git --git-dir ${origin} log --format=%s alpha`.quiet().text())
      .trim()
      .split("\n");
  return { clone, published, log };
}
type Steps = Parameters<typeof publish>[1];
const passes = () => Promise.resolve(true);
const push = (
  at: string,
  check: Steps["check"],
  writer?: string,
  release: Steps["release"] = () => Promise.resolve({ ok: true, value: "" }),
) => publish(at, { check, release }, writer);
const tag = (result: Awaited<ReturnType<typeof push>>) =>
  result.ok ? undefined : result.tag;
const why = (result: { ok: boolean; message?: string }) => result.message ?? "";

/** What a repository's push:release does, without the task. */
const release: Steps["release"] = async (tree) => {
  await Bun.write(join(tree, "version.txt"), "2\n");
  return { ok: true, value: "Release 2" };
};

const started = (name: string) =>
  startRefusal("", `origin https://github.com/example/${name}.git`)
    .split("\n")
    .slice(1)
    .join("\n");
const page = (block: string) =>
  `# Repository\n\nWhat it is.\n\n\`\`\`bash\n${block}\n\`\`\`\n`;

test.each([
  ["the shared way", page(started("one")), true],
  [
    "another way first",
    page("cargo install one") + page(started("one")),
    false,
  ],
  ["the way of the repository it was copied from", page(started("two")), false],
  ["no way", "# Repository\n", false],
])("a README that begins with %s", (_kind, readme, passed) => {
  // The URL as jj prints it for a clone over SSH.
  const refusal = startRefusal(readme, "origin git@github.com:example/one.git");
  // A refusal names the repository of the remote, whatever the page says.
  expect(refusal.includes("example/one.git --from-dir")).toBe(!passed);
  expect(refusal === "").toBe(passed);
});

test.concurrent("a clone made with Git alone is made ready by the command that commit names", async () => {
  const origin = await remoteWith(naming(""));
  const at = join(dirname(await origin.clone("other")), "by-hand");
  await $`git clone --quiet --branch alpha ${join(dirname(at), "origin.git")} ${at}`.quiet();
  const run = async (...words: string[]) => {
    const child = await $`mise run ${words}`
      .cwd(at)
      .env(inCase)
      .nothrow()
      .quiet();
    return {
      exit: child.exitCode,
      text: child.stdout.toString() + child.stderr.toString(),
    };
  };
  for (const words of [["commit", "--", "-m", "x", "--", "a.txt"], ["pull"]]) {
    const refused = await run(...words);
    expect(refused.exit).toBe(1);
    expect(refused.text).toContain("mise run bootstrap");
  }
  for (const _time of [1, 2]) {
    const ready = await run("bootstrap");
    expect(ready.exit, ready.text).toBe(0);
  }
  await Bun.write(join(at, "a.txt"), "a\n");
  const recorded = await run("commit", "--", "-m", "x", "--", "a.txt");
  expect(recorded.exit, recorded.text).toBe(0);
  const pulled = await run("pull");
  expect(pulled.exit, pulled.text).toBe(0);
});

test("a push says how long its checks took, and what to do when that is long", () => {
  expect(waitedFor(14.4)).toBe("push:check took 14 s");
  expect(waitedFor(60)).toBe("push:check took 60 s");
  expect(waitedFor(300)).toStartWith(
    "push:check took 300 s, more than 60 s: take the tests out",
  );
});

test.concurrent("commit records the named files alone, both names of a rename, and moves no shared bookmark", async () => {
  const origin = await remoteWith({ "a.txt": "a\n", "b.txt": "b\n" });
  const at = await origin.clone("one");
  await rename(join(at, "a.txt"), join(at, "z.txt"));
  await Bun.write(join(at, "b.txt"), "mine, unfinished\n");
  expect((await commit(at, "move a", ["z.txt"])).ok).toBe(true);
  expect(await $`jj diff --name-only -r @`.cwd(at).text()).toBe("b.txt\n");
  expect(await $`jj file list -r @-`.cwd(at).text()).toBe("b.txt\nz.txt\n");
  const alpha = await $`jj log --no-graph -r alpha -T description`
    .cwd(at)
    .text();
  expect(alpha).toBe("base\n");
  const missing = await commit(at, "x", ["nope.txt"]);
  expect(why(missing)).toBe("no change at nope.txt");
  const all = await commit(at, "x", ["."]);
  expect(why(all)).toContain("name the files");
});

test.concurrent("push checks the tree that leaves, on the newest alpha, without the files left uncommitted", async () => {
  const origin = await remoteWith({ "a.txt": "a\n", "b.txt": "b\n" });
  const one = await origin.clone("one");
  const two = await origin.clone("two");
  await Bun.write(join(one, "a.txt"), "one\n");
  await commit(one, "one", ["a.txt"]);
  expect(tag(await push(one, passes))).toBeUndefined();
  await Bun.write(join(two, "b.txt"), "two\n");
  await commit(two, "two", ["b.txt"]);
  await Bun.write(join(two, "note.txt"), "unfinished\n");
  const seen: Record<string, string | boolean> = {};
  const result = await push(two, async (tree) => {
    seen["a"] = await Bun.file(join(tree, "a.txt")).text();
    seen["b"] = await Bun.file(join(tree, "b.txt")).text();
    seen["note"] = await Bun.file(join(tree, "note.txt")).exists();
    return true;
  });
  expect(tag(result)).toBeUndefined();
  expect(seen).toStrictEqual({ a: "one\n", b: "two\n", note: false });
  expect(await origin.log()).toStrictEqual(["two", "one", "base"]);
  expect(await Bun.file(join(two, "note.txt")).text()).toBe("unfinished\n");
  expect(await $`jj workspace list`.cwd(two).text()).not.toContain("push-");
});

/** A repository with two commits that nobody has published, and a remote that holds nothing. */
async function unpublished() {
  const home = await mkdtemp(join(scratch, "first-"));
  const at = join(home, "one");
  const origin = join(home, "origin.git");
  await $`jj git init --colocate ${at}`.quiet();
  for (const name of ["first", "second"]) {
    await Bun.write(join(at, `${name}.txt`), `${name}\n`);
    await commit(at, name, [`${name}.txt`]);
  }
  await $`git init --quiet --bare ${origin}`.quiet();
  const connect = () => $`jj git remote add origin ${origin}`.cwd(at).quiet();
  const branches = async () =>
    (
      await $`git --git-dir ${origin} for-each-ref --format=${"%(refname:short)"}`
        .quiet()
        .text()
    ).trim();
  const log = async () =>
    (await $`git --git-dir ${origin} log --format=%s alpha`.quiet().text())
      .trim()
      .split("\n");
  return { at, origin, connect, branches, log };
}

test.concurrent("the first push of a repository makes alpha, and the second one adds to it", async () => {
  const { at, connect, log } = await unpublished();
  await connect();
  let checked = "";
  const first = await push(at, async (tree) => {
    checked = await Bun.file(join(tree, "second.txt")).text();
    return true;
  });
  expect(why(first)).toBe("");
  expect(checked).toBe("second\n");
  expect(await log()).toStrictEqual(["second", "first"]);
  expect(await push(at, passes)).toStrictEqual({ ok: true, value: undefined });
  await Bun.write(join(at, "third.txt"), "third\n");
  await commit(at, "third", ["third.txt"]);
  expect(tag(await push(at, passes))).toBeUndefined();
  expect(await log()).toStrictEqual(["third", "second", "first"]);
});

test.concurrent("a first push whose tree is refused leaves the remote empty", async () => {
  const { at, connect, branches } = await unpublished();
  await connect();
  expect(tag(await push(at, () => Promise.resolve(false)))).toBe("TreeRefused");
  expect(await branches()).toBe("");
});

test.concurrent("a session makes the first push from a workspace of its own, never from the shared checkout", async () => {
  const { at, connect, log } = await unpublished();
  await connect();
  expect(tag(await push(at, passes, "claude:s1"))).toBe("SharedCheckout");
  await $`jj new ${"root()"}`.cwd(at).quiet();
  const own = join(`${at}.ws`, "ws_first");
  await mkdir(`${at}.ws`, { recursive: true });
  await $`jj workspace add --name ws_first -r ${"description(substring:second)"} ${own}`
    .cwd(at)
    .quiet();
  await Bun.write(join(own, "mine.txt"), "mine\n");
  await commit(own, "mine", ["mine.txt"], "claude:s1");
  expect(why(await push(own, passes, "claude:s1"))).toBe("");
  expect(await log()).toStrictEqual(["mine", "second", "first"]);
});

test.concurrent("of two repositories that make their first push at once, one is refused by name and nothing is mixed", async () => {
  const one = await unpublished();
  const two = await unpublished();
  await one.connect();
  await $`jj git remote add origin ${one.origin}`.cwd(two.at).quiet();
  await Bun.write(join(two.at, "two.txt"), "two\n");
  await commit(two.at, "two", ["two.txt"]);
  const winner: string[] = [];
  const late = await push(two.at, async () => {
    winner.push(why(await push(one.at, passes)));
    return true;
  });
  expect(winner).toStrictEqual([""]);
  expect(tag(late)).toBe("UnrelatedHistory");
  expect(await one.log()).toStrictEqual(["second", "first"]);
  expect(await $`jj file list -r @-`.cwd(two.at).text()).toBe(
    "first.txt\nsecond.txt\ntwo.txt\n",
  );
});

test.concurrent("a push without a remote says how to make one", async () => {
  const { at } = await unpublished();
  const result = await push(at, passes);
  expect(tag(result)).toBe("NoRemote");
  expect(why(result)).toContain("gh repo create <owner>/one --private");
});

test.concurrent("a remote that holds another branch and no alpha is left as it is", async () => {
  const { at, origin, connect, branches } = await unpublished();
  await $`git push --quiet ${origin} HEAD:refs/heads/main`.cwd(at).quiet();
  await connect();
  const result = await push(at, passes);
  expect(tag(result)).toBe("NoSharedBranch");
  expect(why(result)).toContain("holds main");
  expect(await branches()).toBe("main");
});

test.concurrent("a refused tree reaches nobody", async () => {
  const origin = await remoteWith({ "a.txt": "a\n" });
  const at = await origin.clone("one");
  await Bun.write(join(at, "a.txt"), "broken\n");
  await commit(at, "broken", ["a.txt"]);
  expect(tag(await push(at, () => Promise.resolve(false)))).toBe("TreeRefused");
  expect(await origin.log()).toStrictEqual(["base"]);
  expect(
    await $`jj log --no-graph -r alpha -T description`.cwd(at).text(),
  ).toBe("base\n");
});

test.concurrent("when someone pushes during the check, the new tree is checked again and pushed", async () => {
  const origin = await remoteWith({ "a.txt": "a\n", "b.txt": "b\n" });
  const one = await origin.clone("one");
  const two = await origin.clone("two");
  await Bun.write(join(two, "b.txt"), "two\n");
  await commit(two, "two", ["b.txt"]);
  await Bun.write(join(one, "a.txt"), "one\n");
  await commit(one, "one", ["a.txt"]);
  const checked: string[] = [];
  const result = await push(one, async (tree) => {
    checked.push(await Bun.file(join(tree, "b.txt")).text());
    if (checked.length === 1) await push(two, passes);
    return true;
  });
  expect(tag(result)).toBeUndefined();
  expect(checked).toStrictEqual(["b\n", "two\n"]);
  expect(await origin.log()).toStrictEqual(["one", "two", "base"]);
});

test.concurrent("two workspaces of one store that push at once both stay on alpha", async () => {
  const origin = await remoteWith({ "a.txt": "a\n", "b.txt": "b\n" });
  const one = await origin.clone("one");
  const two = join(dirname(one), "two");
  // They share what jj knows of the remote, so its own guard sees no difference after the other's push.
  await $`jj workspace add --name two -r alpha@origin ${two}`.cwd(one).quiet();
  await Bun.write(join(two, "b.txt"), "two\n");
  await commit(two, "two", ["b.txt"]);
  await Bun.write(join(one, "a.txt"), "one\n");
  await commit(one, "one", ["a.txt"]);
  const checked: string[] = [];
  let other: string | undefined = "not pushed";
  const result = await push(one, async (tree) => {
    checked.push(await Bun.file(join(tree, "b.txt")).text());
    if (checked.length === 1) other = tag(await push(two, passes));
    return true;
  });
  expect([tag(result), other]).toStrictEqual([undefined, undefined]);
  expect(checked).toStrictEqual(["b\n", "two\n"]);
  expect(await origin.log()).toStrictEqual(["one", "two", "base"]);
  expect(
    await $`jj log --no-graph -r alpha -T ${"description.first_line()"}`
      .cwd(one)
      .text(),
  ).toBe("one");
});

test.concurrent("workspaces of one store that push together at full speed lose nothing", async () => {
  const origin = await remoteWith({ "base.txt": "base\n" });
  const first = await origin.clone("w0");
  const names = ["ws_1", "ws_2", "ws_3"];
  const place = (name: string): string => join(`${first}.ws`, name);
  await mkdir(`${first}.ws`, { recursive: true });
  for (const name of names)
    await $`jj workspace add --name ${name} -r alpha@origin ${place(name)}`
      .cwd(first)
      .quiet();
  for (const name of names) {
    const at = place(name);
    await Bun.write(join(at, `${name}.txt`), name);
    await commit(at, name, [`${name}.txt`], `claude:${name}`);
  }
  // Nobody waits for anybody: whoever says it is done must be on alpha, whatever the others did meanwhile.
  const results = await Promise.all(
    names.map(async (name) => ({
      name,
      result: await push(place(name), passes, `claude:${name}`),
    })),
  );
  const said = results
    .filter(({ result }) => result.ok)
    .map(({ name }) => name);
  expect(said.length).toBeGreaterThan(0);
  const kept = new Set(await origin.log());
  expect(said.filter((name) => !kept.has(name))).toStrictEqual([]);
  expect(
    results.flatMap(({ result }) => (result.ok ? [] : [result.tag])),
  ).toStrictEqual(names.slice(said.length).map(() => "CameSecond"));
});

test.concurrent("a conflict with alpha leaves no conflict marker here and nothing on alpha", async () => {
  const origin = await remoteWith({ "a.txt": "a\n" });
  const one = await origin.clone("one");
  const two = await origin.clone("two");
  await Bun.write(join(one, "a.txt"), "one\n");
  await commit(one, "one", ["a.txt"]);
  await push(one, passes);
  await Bun.write(join(two, "a.txt"), "two\n");
  await commit(two, "two", ["a.txt"]);
  expect(tag(await push(two, passes))).toBe("DoesNotFit");
  expect(await Bun.file(join(two, "a.txt")).text()).toBe("two\n");
  expect(await origin.log()).toStrictEqual(["one", "base"]);
});

test.concurrent.each(["claude:s1", "codex:s1"])(
  "%s neither records nor publishes in a shared checkout, and nothing changes",
  async (session) => {
    const origin = await remoteWith({ "a.txt": "a\n" });
    const at = await origin.clone("shared");
    await Bun.write(join(at, "a.txt"), "by hand\n");
    await $`jj commit -m unsigned`.cwd(at).quiet();
    await Bun.write(join(at, "a.txt"), "unfinished\n");
    const state = () =>
      $`jj log --no-graph -r ${"all()"} -T ${'commit_id ++ bookmarks ++ "\n"'}`
        .cwd(at)
        .text();
    const before = await state();
    const recorded = await commit(at, "mine", ["a.txt"], session);
    expect(why(recorded)).toContain("agx ws add");
    expect(tag(await push(at, passes, session))).toBe("SharedCheckout");
    expect(await state()).toBe(before);
    expect(await Bun.file(join(at, "a.txt")).text()).toBe("unfinished\n");
    expect(await origin.log()).toStrictEqual(["base"]);
  },
);

test.concurrent("the owner publishes from a shared checkout whatever it holds, whoever wrote it", async () => {
  const origin = await remoteWith({ "a.txt": "a\n", "b.txt": "b\n" });
  const at = await origin.clone("shared");
  await Bun.write(join(at, "a.txt"), "by hand\n");
  await $`jj commit -m unsigned`.cwd(at).quiet();
  await Bun.write(join(at, "b.txt"), "theirs\n");
  await $`jj commit -m ${"theirs\n\nWritten-In: claude:s1\n"}`.cwd(at).quiet();
  expect(tag(await push(at, passes, "person:owner"))).toBeUndefined();
  expect(await origin.log()).toStrictEqual(["theirs", "unsigned", "base"]);
});

const changed = (at: string) => $`jj diff --name-only`.cwd(at).text();

test.concurrent("the commands that the refusal names move a session's files, and leave the others'", async () => {
  const origin = await remoteWith({ "a.txt": "a\n", "b.txt": "b\n" });
  const shared = await origin.clone("repo");
  await Bun.write(join(shared, "a.txt"), "mine\n");
  await Bun.write(join(shared, "new.txt"), "mine\n");
  await Bun.write(join(shared, "b.txt"), "theirs\n");
  const refused = await commit(shared, "x", ["a.txt"], "claude:s1");
  const squash =
    /jj (squash .*) -- <your files>/u.exec(why(refused))?.[1] ?? "";
  // As `agx ws add task` makes it.
  const own = join(`${shared}.ws`, "ws_task");
  await mkdir(`${shared}.ws`, { recursive: true });
  await $`jj workspace add --name ws_task -r alpha@origin ${own}`
    .cwd(shared)
    .quiet();
  await $`jj ${squash.replace("<slug>", "task").split(" ")} -- a.txt new.txt`
    .cwd(shared)
    .quiet();
  await $`jj workspace update-stale`.cwd(own).quiet();
  expect(await changed(shared)).toBe("b.txt\n");
  expect(await changed(own)).toBe("a.txt\nnew.txt\n");
  expect((await commit(own, "mine", ["."], "claude:s1")).ok).toBe(true);
  expect(tag(await push(own, passes, "claude:s1"))).toBeUndefined();
  expect(await origin.log()).toStrictEqual(["mine", "base"]);
  expect(await Bun.file(join(shared, "b.txt")).text()).toBe("theirs\n");
});

test.concurrent("in a workspace of its own a worker's commit leaves, but not one another checkout stands on", async () => {
  const origin = await remoteWith({ "a.txt": "a\n", "b.txt": "b\n" });
  const shared = await origin.clone("repo");
  const own = join(`${shared}.ws`, "ws_task");
  await mkdir(`${shared}.ws`, { recursive: true });
  await $`jj workspace add --name ws_task -r alpha@origin ${own}`
    .cwd(shared)
    .quiet();
  await Bun.write(join(own, "a.txt"), "worker\n");
  await commit(own, "worker", ["."], "claude:worker");
  expect(tag(await push(own, passes, "claude:coordinator"))).toBeUndefined();
  expect(await origin.log()).toStrictEqual(["worker", "base"]);

  await $`jj new alpha@origin`.cwd(shared).quiet();
  await Bun.write(join(shared, "b.txt"), "theirs\n");
  await commit(shared, "theirs", ["b.txt"]);
  await $`jj new ${"default@-"}`.cwd(own).quiet();
  await Bun.write(join(own, "a.txt"), "on top\n");
  await commit(own, "on top", ["."], "claude:worker");
  const result = await push(own, passes, "claude:worker");
  expect(why(result)).toContain("theirs");
  expect(await origin.log()).toStrictEqual(["worker", "base"]);
});

test.concurrent("a check that has the commit checked out does not keep it from leaving, a person's workspace does", async () => {
  const origin = await remoteWith({ "a.txt": "a\n" });
  const shared = await origin.clone("repo");
  const own = join(`${shared}.ws`, "ws_task");
  await mkdir(`${shared}.ws`, { recursive: true });
  const add = (name: string, revision: string, at: string) =>
    $`jj workspace add --name ${name} -r ${revision} ${at}`.cwd(shared).quiet();
  await add("ws_task", "alpha@origin", own);
  await Bun.write(join(own, "a.txt"), "mine\n");
  await commit(own, "mine", ["a.txt"], "claude:s1");
  await add("push-0a1b2c3d", "ws_task@-", `${shared}-checked`);
  await add("push-to-talk", "ws_task@-", `${shared}-person`);
  expect(tag(await push(own, passes, "claude:s1"))).toBe("OthersUnpushed");
  await $`jj workspace forget push-to-talk`.cwd(shared).quiet();
  expect(why(await push(own, passes, "claude:s1"))).toBe("");
  expect(await origin.log()).toStrictEqual(["mine", "base"]);
});

test.concurrent("a release is checked, leaves as a commit of its own, and is not left behind by a refused push", async () => {
  const origin = await remoteWith({ "version.txt": "1\n", "a.txt": "a\n" });
  const at = await origin.clone("one");
  await Bun.write(join(at, "a.txt"), "mine\n");
  await commit(at, "mine", ["a.txt"]);
  const refused = await push(
    at,
    () => Promise.resolve(false),
    undefined,
    release,
  );
  expect(tag(refused)).toBe("TreeRefused");
  expect(
    await $`jj log --no-graph -r ${'description(substring:"Release")'} -T commit_id`
      .cwd(at)
      .text(),
  ).toBe("");
  // What the check itself writes into its checkout does not leave.
  const result = await push(
    at,
    async (tree) => {
      expect(await Bun.file(join(tree, "version.txt")).text()).toBe("2\n");
      await Bun.write(join(tree, "a.txt"), "changed by the check\n");
      return true;
    },
    undefined,
    release,
  );
  expect(why(result)).toBe("");
  expect(await origin.log()).toStrictEqual(["Release 2", "mine", "base"]);
  expect(await origin.published("a.txt")).toBe("mine\n");
  // Here too it is released now.
  expect(await Bun.file(join(at, "version.txt")).text()).toBe("2\n");
});

test.concurrent("a repository moves the remote by its own task, and the remote says whether the commit left", async () => {
  const program = join(REPO_ROOT, "standard-presets/publishing/publish.ts");
  const origin = await remoteWith({
    "mise.toml": `[vars]
push_leaves_out = "documents"
[tasks]
"push:check" = "test -f code.txt && test -f nested/code.txt && test ! -e documents"
[tasks."push:publish"]
run = '''
echo tried >> "$TRIED"
if test -f "$FIRST"; then sh "$FIRST"; rm "$FIRST"; exit 1; fi
if test -f "$NEVER"; then exit 0; fi
jj bookmark set alpha -r {{arg(name="commit")}} && jj git push --remote origin --bookmark alpha
'''
`,
    "code.txt": "1\n",
    "nested/code.txt": "1\n",
    "documents/a.md": "a\n",
  });
  const one = await origin.clone("one");
  const two = await origin.clone("two");
  const [tried, first, never] = ["tried", "first", "never"].map((name) =>
    join(dirname(one), name),
  );
  const pushOne = async () => {
    const child = await $`${process.execPath} ${program} push`
      .cwd(one)
      .env({
        ...process.env,
        MISE_TRUSTED_CONFIG_PATHS: dirname(one),
        TRIED: tried,
        FIRST: first,
        NEVER: never,
      })
      .nothrow()
      .quiet();
    return {
      exit: child.exitCode,
      text: child.stdout.toString() + child.stderr.toString(),
    };
  };
  await Bun.write(join(one, "documents/a.md"), "mine\n");
  await commit(one, "one", ["documents/a.md"]);
  // The task says it is done and nothing has left: the remote is believed.
  await Bun.write(never ?? "", "");
  const unsent = await pushOne();
  expect(unsent.exit).toBe(1);
  expect(unsent.text).toContain("RemoteRefused");
  expect(await origin.log()).toStrictEqual(["base"]);
  await rm(never ?? "");
  // Someone comes first while the task runs: the push starts again on top of it.
  await Bun.write(join(two, "code.txt"), "2\n");
  await commit(two, "two", ["code.txt"]);
  await Bun.write(
    first ?? "",
    `cd ${two} && jj bookmark set alpha -r @- && jj git push --remote origin --bookmark alpha\n`,
  );
  const sent = await pushOne();
  expect(sent.exit, sent.text).toBe(0);
  expect(sent.text).toContain("no check sees documents");
  expect(await origin.log()).toStrictEqual(["one", "two", "base"]);
  expect(await origin.published("documents/a.md")).toBe("mine\n");
  expect((await Bun.file(tried ?? "").text()).trim().split("\n")).toHaveLength(
    3,
  );
});

test.concurrent("a repository that names the shared tasks commits, releases, is refused and pushes through them", async () => {
  // The task that releases is found in the tree that leaves, beside the shared ones: skipping it would be silent.
  const origin = await remoteWith({
    ...naming(`# replaces push:check -- a repository without formatter and linter
"push:check" = "! grep -q broken a.txt"
"push:release" = "bun ${join(REPO_ROOT, "tools/repo/release-tools.ts")}"
`),
    "a.txt": "a\n",
    "tools/demo/package.json":
      '{\n  "name": "demo",\n  "version": "1.0.0"\n}\n',
  });
  const at = await origin.clone("one");
  const run = async (...argv: string[]) => {
    const child = await $`${argv}`.cwd(at).env(inCase).nothrow().quiet();
    return {
      exit: child.exitCode,
      text: child.stdout.toString() + child.stderr.toString(),
    };
  };
  await Bun.write(
    join(at, "tools/demo/.changes/say-hello.md"),
    "---\nbump: minor\n---\n\nIt says hello.\n",
  );
  await Bun.write(join(at, "a.txt"), "broken\n");
  const record = (message: string, ...paths: string[]) =>
    run("mise", "run", "commit", "--", "-m", message, "--", ...paths);
  const recorded = await record("adopt", "tools", "a.txt");
  expect(recorded.exit, recorded.text).toBe(0);
  const refused = await run("mise", "run", "push");
  expect(refused.exit).not.toBe(0);
  expect(refused.text).toContain("TreeRefused");
  expect(await origin.log()).toStrictEqual(["base"]);
  await Bun.write(join(at, "a.txt"), "repaired\n");
  await record("repair", "a.txt");
  const pushed = await run("mise", "run", "push");
  expect(pushed.exit, pushed.text).toBe(0);
  expect(await origin.log()).toStrictEqual([
    "Release demo 1.1.0",
    "repair",
    "adopt",
    "base",
  ]);
  expect(await origin.published("tools/demo/CHANGELOG.md")).toContain(
    "It says hello.",
  );
});

test.concurrent("check records the content it passed: an edit loses the record, a new message keeps it", async () => {
  const origin = await remoteWith({
    "mise.toml": `[tasks]
"check:parts" = "! grep -q broken a.txt && if test -f touch.me; then echo late > late.txt; fi"
`,
    "a.txt": "a\n",
  });
  const at = await origin.clone("one");
  const file = join(REPO_ROOT, "standard-presets/publishing/publish.ts");
  const run = async (...argv: string[]) => {
    const child = await $`${process.execPath} ${file} ${argv}`
      .cwd(at)
      .env({
        ...process.env,
        MISE_TRUSTED_CONFIG_PATHS: at,
        XDG_STATE_HOME: `${at}-state`,
      })
      .nothrow()
      .quiet();
    return {
      exit: child.exitCode,
      text: child.stdout.toString() + child.stderr.toString(),
    };
  };
  expect((await run("require", "@")).text).toContain("has not passed");
  expect((await run("check")).exit).toBe(0);
  const where = await run("require", "alpha@origin");
  expect(where.exit).toBe(0);
  expect(where.text).toContain(`Bun ${Bun.version}`);
  await $`jj describe -m "another message"`.cwd(at).quiet();
  expect((await run("require", "@")).exit).toBe(0);
  await Bun.write(join(at, "a.txt"), "broken\n");
  expect((await run("require", "@")).exit).toBe(1);
  expect((await run("check")).exit).toBe(1);
  expect((await run("require", "@")).exit).toBe(1);
  // What changed while the checks ran was not checked.
  await Bun.write(join(at, "a.txt"), "repaired\n");
  await Bun.write(join(at, "touch.me"), "");
  const moved = await run("check");
  expect(moved.exit).toBe(1);
  expect(moved.text).toContain("files changed while it ran");
});

test.concurrent("check on a revision looks at that revision alone, not at the files here", async () => {
  const origin = await remoteWith({
    "mise.toml": '[tasks]\n"check:parts" = "! grep -q broken a.txt"\n',
    "a.txt": "a\n",
  });
  const at = await origin.clone("one");
  await Bun.write(join(at, "a.txt"), "broken\n");
  const file = join(REPO_ROOT, "standard-presets/publishing/publish.ts");
  const run = (...argv: string[]) =>
    $`${process.execPath} ${file} ${argv}`
      .cwd(at)
      .env({ ...process.env, XDG_STATE_HOME: `${at}-state` })
      .nothrow()
      .quiet();
  expect((await run("check", "alpha@origin")).exitCode).toBe(0);
  expect((await run("require", "alpha@origin")).exitCode).toBe(0);
  expect((await run("require", "@")).exitCode).toBe(1);
  expect(await $`jj workspace list`.cwd(at).text()).not.toContain("push-");
});

/** Runs `check` on a repository whose tests start through suite.ts. */
async function checkSuite(tests: Record<string, string>) {
  const suite = join(REPO_ROOT, "standard-presets/publishing/suite.ts");
  const origin = await remoteWith({
    "mise.toml": `[tasks]\n"check:parts" = '${process.execPath} ${suite}'\n`,
    ".gitignore": "ran*\n",
    ...tests,
  });
  const at = await origin.clone("one");
  const file = join(REPO_ROOT, "standard-presets/publishing/publish.ts");
  const own = {
    ...process.env,
    MISE_TRUSTED_CONFIG_PATHS: at,
    XDG_STATE_HOME: `${at}-state`,
  };
  const run = (...words: string[]) =>
    $`${process.execPath} ${file} ${words}`.cwd(at).env(own).nothrow().quiet();
  const checked = await run("check");
  return {
    exit: checked.exitCode,
    text: checked.stdout.toString() + checked.stderr.toString(),
    record: (await run("require", "@")).stdout.toString(),
  };
}

/** A test that counts its runs in `ran` and does `first` until the run with this number. */
const passesFrom = (
  run: number,
  first = "expect(1).toBe(2)",
): string => `import { expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
test("needs tries", () => {
  appendFileSync("ran", "x");
  if (readFileSync("ran", "utf8").length < ${run}) ${first};
});
`;
const steady = `import { test } from "bun:test";
test("steady", () => {});
`;

test.concurrent("a test that passes only alone, on its second try, is named in the record", async () => {
  const result = await checkSuite({
    "a.test.ts": passesFrom(2),
    "b.test.ts": steady,
  });
  expect(result.exit, result.text).toBe(0);
  expect(result.text).toContain("second try, alone: a.test.ts\n");
  expect(result.record).toContain(
    "only on a second try: a.test.ts: needs tries",
  );
  expect(result.record).not.toContain("steady");
});

test.concurrent.each([
  ["fails twice", passesFrom(3), true],
  [
    "is killed without a report",
    passesFrom(2, 'process.kill(process.ppid, "SIGKILL")'),
    false,
  ],
  [
    "crashes its worker",
    passesFrom(2, 'process.kill(process.pid, "SIGKILL")'),
    false,
  ],
  [
    "crashes its worker on the second try",
    passesFrom(
      3,
      '{ if (readFileSync("ran", "utf8").length < 2) expect(1).toBe(2); else process.kill(process.pid, "SIGKILL"); }',
    ),
    true,
  ],
])("a test that %s refuses the content", async (_kind, source, again) => {
  // Two files, so that Bun runs them in workers.
  const result = await checkSuite({ "a.test.ts": source, "b.test.ts": steady });
  expect(result.exit, result.text).toBe(1);
  expect(result.text.includes("second try, alone")).toBe(again);
  expect(result.record).toBe("");
});

/**
 * A test that fails on its first run. On its second try, the file that comes after the other one needs more than the 5 s
 * that Bun gives a test by itself.
 */
const slowWhenSecond = (
  name: string,
): string => `import { test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
test("needs tries", async () => {
  if (!existsSync("ran-${name}")) {
    writeFileSync("ran-${name}", "");
    throw new Error("first run");
  }
  if (existsSync("ran-second-try")) await Bun.sleep(6000);
  else writeFileSync("ran-second-try", "");
});
`;

test.concurrent("the limit of a preload holds for every file of the second try", async () => {
  const result = await checkSuite({
    "bunfig.toml": '[test]\npreload = ["./preload.ts"]\n',
    "preload.ts":
      'import { setDefaultTimeout } from "bun:test";\nsetDefaultTimeout(60_000);\n',
    "a.test.ts": slowWhenSecond("a"),
    "b.test.ts": slowWhenSecond("b"),
  });
  expect(result.exit, result.text).toBe(0);
  expect(result.record).toContain(
    "only on a second try: a.test.ts: needs tries",
  );
  expect(result.record).toContain(
    "only on a second try: b.test.ts: needs tries",
  );
});

test.concurrent("nothing to push is no failure", async () => {
  const origin = await remoteWith({ "a.txt": "a\n" });
  const result = await push(await origin.clone("one"), passes);
  expect(result.ok ? result.value : "refused").toBeUndefined();
});

test.concurrent("a push stops before any task when a gate was replaced without a reason, and goes out with one", async () => {
  const replaced = '"push:check" = "true"\n';
  const origin = await remoteWith({ ...naming(replaced), "a.txt": "a\n" });
  const at = await origin.clone("one");
  const run = async (...argv: string[]) => {
    const child = await $`${argv}`.cwd(at).env(inCase).nothrow().quiet();
    return child.stdout.toString() + child.stderr.toString();
  };
  const record = (message: string, path: string) =>
    run("mise", "run", "commit", "--", "-m", message, "--", path);
  await Bun.write(join(at, "a.txt"), "b\n");
  await record("change", "a.txt");
  const refused = await run("mise", "run", "push");
  expect(refused).toContain(
    "push:check: mise.toml replaces the task of the shared publishing/tasks.toml",
  );
  expect(refused).toContain("TreeRefused");
  expect(await origin.log()).toStrictEqual(["base"]);
  await Bun.write(
    join(at, "mise.toml"),
    settings(`# replaces push:check -- nothing to check here\n${replaced}`),
  );
  await record("reason", "mise.toml");
  await run("mise", "run", "push");
  expect(await origin.log()).toStrictEqual(["reason", "change", "base"]);
});

test.concurrent("with push_requires only a content leaves that the whole check has passed, and one that passed is not checked again", async () => {
  const program = join(REPO_ROOT, "standard-presets/publishing/publish.ts");
  const origin = await remoteWith({
    "mise.toml": `[vars]
push_requires = "check"
[tasks]
"push:check" = "true"
"check:parts" = "echo ran >> $RAN; test ! -e broken.txt"
`,
  });
  const clone = await origin.clone("one");
  const ran = join(dirname(clone), "ran");
  const act = (...words: string[]) =>
    $`${process.execPath} ${program} ${words}`
      .cwd(clone)
      .env({
        ...process.env,
        CLAUDE_CODE_SESSION_ID: "",
        CODEX_SESSION_ID: "",
        MISE_TRUSTED_CONFIG_PATHS: [dirname(clone), tmpdir()].join(":"),
        XDG_STATE_HOME: join(dirname(clone), "state"),
        RAN: ran,
      })
      .nothrow()
      .quiet();
  const runs = () => Bun.file(ran).text();
  const shared = () =>
    $`jj log --no-graph -r alpha@origin -T commit_id`.cwd(clone).text();
  const before = await shared();
  await Bun.write(join(clone, "broken.txt"), "x\n");
  expect(
    (await act("commit", "-m", "broken", "--", "broken.txt")).exitCode,
  ).toBe(0);
  const refused = await act("push");
  expect(refused.exitCode).toBe(1);
  expect(await shared()).toBe(before);
  expect(await runs()).toBe("ran\n");
  await rm(join(clone, "broken.txt"));
  await Bun.write(join(clone, "sound.txt"), "x\n");
  expect(
    (await act("commit", "-m", "sound", "--", "broken.txt", "sound.txt"))
      .exitCode,
  ).toBe(0);
  const checked = await act("check");
  expect(checked.exitCode, checked.stderr.toString()).toBe(0);
  expect(await runs()).toBe("ran\nran\n");
  const left = await act("push");
  expect(left.exitCode, left.stderr.toString()).toBe(0);
  expect(left.stdout.toString()).toContain("after the whole check");
  expect(await shared()).not.toBe(before);
  expect(await runs()).toBe("ran\nran\n");
});

test.concurrent("a push checks its tree in the state folder, and the tree is gone after a passed and after a refused push", async () => {
  const origin = await remoteWith({ "a.txt": "a\n" });
  const at = await origin.clone("one");
  const seen: string[] = [];
  await Bun.write(join(at, "a.txt"), "one\n");
  await commit(at, "one", ["a.txt"]);
  expect(
    tag(
      await push(at, (tree) => {
        seen.push(tree);
        return Promise.resolve(true);
      }),
    ),
  ).toBeUndefined();
  await Bun.write(join(at, "a.txt"), "two\n");
  await commit(at, "two", ["a.txt"]);
  expect(
    tag(
      await push(at, (tree) => {
        seen.push(tree);
        return Promise.resolve(false);
      }),
    ),
  ).toBe("TreeRefused");
  // Each tree is the folder push-<id> below publishing/trees, and that folder is not the temporary folder.
  const trees = await realpath(
    join(process.env["XDG_STATE_HOME"] ?? "", "publishing", "trees"),
  );
  expect(seen.map((tree) => dirname(dirname(tree)))).toStrictEqual([
    trees,
    trees,
  ]);
  expect(seen.map((tree) => existsSync(dirname(tree)))).toStrictEqual([
    false,
    false,
  ]);
  expect(await $`jj workspace list`.cwd(at).text()).not.toContain("push-");
});

test.concurrent("a tree that a killed push left a day ago is removed with its workspace when the next tree is made, and a recent one stays", async () => {
  const origin = await remoteWith({
    "mise.toml": '[tasks]\n"check:parts" = "true"\n',
    "a.txt": "a\n",
  });
  const at = await origin.clone("one");
  const state = `${at}-state`;
  const trees = join(state, "publishing", "trees");
  const made = async (name: string, ageInDays: number) => {
    const folder = join(trees, name);
    await mkdir(folder, { recursive: true });
    await $`jj workspace add --name ${name} -r alpha@origin ${join(folder, "tree")}`
      .cwd(at)
      .quiet();
    const past =
      (Temporal.Now.instant().epochMilliseconds - ageInDays * 86_400_000) /
      1000;
    await utimes(folder, past, past);
  };
  await made("push-0badf00d", 2);
  await made("push-11111111", 0.5);
  const file = join(REPO_ROOT, "standard-presets/publishing/publish.ts");
  const checked = await $`${process.execPath} ${file} check alpha@origin`
    .cwd(at)
    .env({ ...process.env, XDG_STATE_HOME: state })
    .nothrow()
    .quiet();
  expect(checked.exitCode, checked.stderr.toString()).toBe(0);
  expect(existsSync(join(trees, "push-0badf00d"))).toBe(false);
  expect(existsSync(join(trees, "push-11111111"))).toBe(true);
  const workspaces = await $`jj workspace list`.cwd(at).text();
  expect(workspaces).not.toContain("push-0badf00d");
  expect(workspaces).toContain("push-11111111");
});

/** A repository whose whole check writes its start and end to $LOG and ends only when $GATE exists. */
const gated = () =>
  remoteWith({
    "mise.toml": `[vars]
push_requires = "check"
[tasks]
"check:parts" = "echo start >> $LOG; while test ! -e $GATE; do sleep 0.05; done; echo end >> $LOG"
`,
  });

/** publish.ts as a program, with what it writes going to a file that can be read while it runs. */
function running(
  cwd: string,
  extra: Record<string, string>,
  ...words: string[]
) {
  const program = join(REPO_ROOT, "standard-presets/publishing/publish.ts");
  const output = join(scratch, `output-${crypto.randomUUID()}`);
  const child = Bun.spawn([process.execPath, program, ...words], {
    cwd,
    env: {
      ...process.env,
      CLAUDE_CODE_SESSION_ID: "",
      CODEX_SESSION_ID: "",
      MISE_TRUSTED_CONFIG_PATHS: [scratch, tmpdir()].join(":"),
      ...extra,
    },
    stdout: Bun.file(output),
    stderr: "inherit",
  });
  const text = async () =>
    (await Bun.file(output).exists()) ? Bun.file(output).text() : "";
  return { child, text };
}

async function until(file: () => Promise<string>, part: string): Promise<void> {
  while (!(await file()).includes(part)) await Bun.sleep(50);
}

const textOf = (path: string) => async () =>
  (await Bun.file(path).exists()) ? Bun.file(path).text() : "";

test.concurrent("of checks with one state folder one runs at a time, and a content that passed meanwhile is not run again", async () => {
  const origin = await gated();
  const one = await origin.clone("one");
  const two = await origin.clone("two");
  const home = dirname(one);
  const vars = {
    XDG_STATE_HOME: join(home, "state"),
    LOG: join(home, "log"),
    GATE: join(home, "gate"),
  };
  await Bun.write(join(one, "new.txt"), "one\n");
  await commit(one, "one", ["new.txt"]);
  await Bun.write(join(two, "new.txt"), "two\n");
  const first = running(one, vars, "check");
  await until(textOf(vars.LOG), "start");
  // A push of the content that is checked now, and a check of another one.
  const same = running(one, vars, "push");
  const other = running(two, vars, "check");
  for (const waiting of [same, other])
    await until(
      waiting.text,
      `waiting for the check of ${await realpath(one)}, running since 2`,
    );
  expect(await textOf(vars.LOG)()).toBe("start\n");
  await Bun.write(vars.GATE, "");
  for (const { child, text } of [first, same, other])
    expect(await child.exited, await text()).toBe(0);
  expect(await textOf(vars.LOG)()).toBe("start\nend\nstart\nend\n");
  expect(await same.text()).toContain("passed meanwhile");
  expect((await same.text()).split("waiting for")).toHaveLength(2);
  expect(await same.text()).toContain("the turn has come");
  expect(await other.text()).not.toContain("passed meanwhile");
  expect(await first.text()).not.toContain("waiting for");
  expect(await origin.log()).toStrictEqual(["one", "base"]);
});

test.concurrent("a check whose holder was killed with SIGKILL blocks nobody, although its check:parts still runs", async () => {
  const origin = await gated();
  const one = await origin.clone("one");
  const two = await origin.clone("two");
  const home = dirname(one);
  const vars = {
    XDG_STATE_HOME: join(home, "state"),
    LOG: join(home, "log"),
    GATE: join(home, "gate"),
  };
  const first = running(one, vars, "check");
  await until(textOf(vars.LOG), "start");
  first.child.kill("SIGKILL");
  await first.child.exited;
  const open = join(home, "open");
  await Bun.write(open, "");
  const next = running(two, { ...vars, GATE: open }, "check");
  expect(await next.child.exited, await next.text()).toBe(0);
  expect(await next.text()).not.toContain("waiting for");
  // The orphan is alive all along, so a handle that it had inherited would still hold the lock.
  expect(await textOf(vars.LOG)()).toBe("start\nstart\nend\n");
  await Bun.write(vars.GATE, "");
  await until(textOf(vars.LOG), "start\nstart\nend\nend\n");
});

test.concurrent("a check inside a check does not wait for the one that it is part of", async () => {
  const program = join(REPO_ROOT, "standard-presets/publishing/publish.ts");
  const origin = await remoteWith({
    "mise.toml": `[tasks]
"check:parts" = "if test -z \\"$INNER\\"; then INNER=1 ${process.execPath} ${program} check; fi"
`,
  });
  const at = await origin.clone("one");
  const outer = running(at, { XDG_STATE_HOME: `${at}-state` }, "check");
  expect(await outer.child.exited, await outer.text()).toBe(0);
  expect(await outer.text()).not.toContain("waiting for");
});

const RACE = `Error: Failed to import refs from underlying Git repo
Caused by:
1: Could not traverse reference directory
2: No such file or directory (os error 2)`;

/** A push in which the jj that is found first refuses the fetch with this number, once, with this text. */
async function pushWithRefusedFetch(number: number, refusal: string) {
  const origin = await remoteWith({
    "mise.toml": '[tasks]\n"push:check" = "true"\n',
  });
  const at = await origin.clone("one");
  await Bun.write(join(at, "a.txt"), "a\n");
  await commit(at, "a", ["a.txt"]);
  const bin = join(dirname(at), "bin");
  const fetches = join(dirname(at), "fetches");
  await standIn(
    join(bin, "jj"),
    `#!/bin/sh
if [ "$1 $2" = "git fetch" ]; then
  echo fetch >> '${fetches}'
  if [ "$(grep -c . '${fetches}')" = ${number} ]; then printf '%s\\n' '${refusal}' >&2; exit 1; fi
fi
exec '${Bun.which("jj")}' "$@"
`,
  );
  const { child, text } = running(
    at,
    { PATH: `${bin}:${process.env["PATH"]}` },
    "push",
  );
  const exit = await child.exited;
  return {
    exit,
    text: await text(),
    log: await origin.log(),
    fetched: (await textOf(fetches)()).match(/\n/gu)?.length ?? 0,
  };
}

test.concurrent.each([
  ["before the check", 1],
  ["after the push", 2],
])(
  "a fetch %s that meets the reference race is repeated, and the push publishes",
  async (_when, number) => {
    const result = await pushWithRefusedFetch(number, RACE);
    expect(result.exit, result.text).toBe(0);
    expect(result.log).toStrictEqual(["a", "base"]);
    expect(result.fetched).toBe(3);
  },
);

test.concurrent("a fetch that fails for another reason is not repeated, and nothing leaves", async () => {
  const result = await pushWithRefusedFetch(1, "Error: could not resolve host");
  expect(result.exit).not.toBe(0);
  expect(result.log).toStrictEqual(["base"]);
  expect(result.fetched).toBe(1);
});

/**
 * A jj that is found before the real one. It writes the start and the end of each of its runs to $JJ_LOG and takes a little longer;
 * a fetch waits for the file $HOLD when one is named, and says in $HOLD.held that it does.
 */
async function slowJj(home: string): Promise<string> {
  const bin = join(home, "slow-bin");
  await standIn(
    join(bin, "jj"),
    `#!/bin/sh
echo start >> "$JJ_LOG"
if test -n "$HOLD" && test "$1 $2" = "git fetch"; then
  : > "$HOLD.held"
  while test ! -e "$HOLD"; do sleep 0.05; done
fi
sleep 0.05
'${Bun.which("jj")}' "$@"
status=$?
echo end >> "$JJ_LOG"
exit $status
`,
  );
  return `${bin}:${process.env["PATH"]}`;
}

/** Two workspaces of one store, each with a commit of its own to publish. */
async function twoWorkspaces() {
  const origin = await remoteWith({
    "mise.toml": '[tasks]\n"push:check" = "true"\n',
  });
  const one = await origin.clone("one");
  const two = join(dirname(one), "two");
  await $`jj workspace add -r alpha@origin ${two}`.cwd(one).quiet();
  for (const [at, name] of [
    [one, "one"],
    [two, "two"],
  ] as const) {
    await Bun.write(join(at, `${name}.txt`), `${name}\n`);
    await commit(at, name, [`${name}.txt`]);
  }
  return { origin, one, two };
}

test.concurrent("no two jj commands of publications from two workspaces of one store overlap", async () => {
  const { origin, one, two } = await twoWorkspaces();
  const home = dirname(one);
  const log = join(home, "jj-log");
  const vars = { PATH: await slowJj(home), JJ_LOG: log, HOLD: "" };
  const pushes = [one, two].map((at) => running(at, vars, "push"));
  for (const { child, text } of pushes)
    expect(await child.exited, await text()).toBe(0);
  const lines = (await textOf(log)()).trim().split("\n");
  expect(lines.length).toBeGreaterThan(20);
  expect(lines).toStrictEqual(
    lines.map((_, index) => (index % 2 === 0 ? "start" : "end")),
  );
  expect((await origin.log()).toSorted()).toStrictEqual(["base", "one", "two"]);
});

test.concurrent("a jj command of one store does not wait for one of another store", async () => {
  const held = await twoWorkspaces();
  const free = await twoWorkspaces();
  const home = dirname(held.one);
  const path = await slowJj(home);
  const hold = join(home, "hold");
  const first = running(
    held.one,
    { PATH: path, JJ_LOG: join(home, "jj-log"), HOLD: hold },
    "push",
  );
  await until(
    () => Promise.resolve(String(existsSync(`${hold}.held`))),
    "true",
  );
  // The fetch of the first store holds its lock until the gate opens, which is after this push.
  const other = running(
    free.one,
    { PATH: path, JJ_LOG: join(home, "other-log"), HOLD: "" },
    "push",
  );
  expect(await other.child.exited, await other.text()).toBe(0);
  await Bun.write(hold, "");
  expect(await first.child.exited, await first.text()).toBe(0);
});

test.concurrent("the store is free while a check runs: another workspace publishes meanwhile", async () => {
  const { origin, one, two } = await twoWorkspaces();
  let meanwhile: string | undefined;
  const result = await push(one, async () => {
    // Only the first check: the push starts again, on top of the other one.
    meanwhile ??= why(await push(two, passes));
    return true;
  });
  expect(meanwhile).toBe("");
  expect(why(result)).toBe("");
  expect(await origin.log()).toStrictEqual(["one", "two", "base"]);
});
