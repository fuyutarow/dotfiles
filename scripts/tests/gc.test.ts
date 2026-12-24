import { expect, test } from "bun:test";
import { gc, type Parts } from "#root/gc.ts";

const GIB = 1024 ** 3;
function world(over: Partial<Parts> = {}) {
  const said: string[] = [];
  const done: string[] = [];
  let free = 10 * GIB;
  const parts: Parts = {
    free: () => Promise.resolve(free),
    collect: () => {
      done.push("collect");
      return Promise.resolve(undefined);
    },
    clean: () => {
      done.push("clean");
      free = 30 * GIB;
      return Promise.resolve(undefined);
    },
    workspaces: () =>
      Promise.resolve([
        { repository: "small", count: 1 },
        { repository: "large", count: 700 },
        { repository: "none", count: 0 },
      ]),
    say: (line) => {
      said.push(line);
    },
    ...over,
  };
  return { parts, said, done };
}

test("gc starts the collection, cleans at once, and says what is free and what stands", async () => {
  const { parts, said, done } = world();
  expect(await gc(parts)).toBe(0);
  expect(done).toStrictEqual(["collect", "clean"]);
  expect(said[0]).toStartWith("cleaning; this takes up to");
  expect(said[1]).toBe("free: 10.0 -> 30.0 GiB");
  expect(said[2]).toEndWith("standing now: large 700, small 1");
  expect(said).toHaveLength(3);
});

test("a collection that did not start is a failure with its reason, and the rest is still cleaned", async () => {
  const { parts, said, done } = world({
    collect: () => Promise.resolve("no such unit"),
  });
  expect(await gc(parts)).toBe(1);
  expect(done).toStrictEqual(["clean"]);
  expect(said[2]).toBe("finished workspaces: NOT collected: no such unit");
});

test("what was left is told and is no failure: the next run goes on", async () => {
  const { parts, said } = world({
    clean: () => Promise.resolve("budget exhausted"),
  });
  expect(await gc(parts)).toBe(0);
  expect(said.at(-1)).toBe("left for the next run: budget exhausted");
});
