import { expect, test } from "bun:test";
import {
  mkdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createLivenessSnapshot } from "#src/liveness/facts.ts";
import {
  collectProcesses,
  procFs,
  processDecisionText,
} from "#src/lib/procs.ts";
import { protectedReason } from "#src/lib/protected.ts";
import { procFixture } from "#tests/fixtures/procs.ts";
import { tempRoot } from "#tests/fixtures/temp.ts";
import type { Candidate } from "#src/model.ts";

const deniedProcError = (path: string): Error =>
  Object.assign(new Error(`EACCES: ${path}`), { code: "EACCES" });
test("unknown unreadable process keeps comm and exe in the plan reason", () => {
  const root = tempRoot("reclaim-example-search-process-");
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    rmSync(root, { recursive: true, force: true });
  });
  for (const code of ["EACCES", "EPERM"]) {
    const proc = procFixture(
      join(root, code),
      "example-search-ws",
      ["cwd"],
      code,
    );
    const open = collectProcesses(proc).openPaths(root);
    const reason = processDecisionText(open.unknown.join("; "));
    expect(reason).toContain("pid 9999999");
    expect(reason).toContain("comm=example-search-ws");
    expect(reason).toContain("exe=/usr/bin/example-search-ws");
  }
});

const cases: [string, Candidate["verdict"]][] = [
  ["sshd", "RECLAIM"],
  ["python", "ASK"],
];
for (const via of ["cwd", "fd", "fd/3"]) {
  for (const [comm, expected] of cases) {
    test(`unreadable ${comm} ${via}: the shared snapshot and a direct probe give ${expected}`, () => {
      const root = tempRoot("reclaim-procs-");
      using cleanup = new DisposableStack();
      cleanup.defer(() => {
        rmSync(root, { recursive: true, force: true });
      });
      const proc = procFixture(root, comm, [via]);
      const config = {
        repo_roots: [],
        repos: [],
        regenerable_ignored: [],
        ignore_unreadable_procs: ["sshd"],
      };
      const snapshot = createLivenessSnapshot(config, { procs: proc });
      const open = collectProcesses({
        ...proc,
        ignoreUnreadableProcs: config.ignore_unreadable_procs,
      }).openPaths(root);
      expect(open.unknown.length > 0).toBe(expected === "ASK");
      expect(snapshot.openPaths(root).unknown).toStrictEqual(open.unknown);
      expect(snapshot.openPaths(root)).toStrictEqual(snapshot.openPaths(root));
      expect(proc.scans()).toBe(2); // one shared snapshot + one independent probe
    });
  }
}

test("same-uid EACCES requires a readable allowlisted comm; EPERM remains unknown", () => {
  for (const options of [
    { comm: "python", denied: ["cwd", "comm"], code: "EACCES", unknown: true },
    {
      comm: "python",
      denied: ["cwd", "comm", "exe"],
      code: "EACCES",
      unknown: true,
    },
    { comm: "python", denied: ["cwd"], code: "EPERM", unknown: true },
    { comm: "python-helper", denied: ["cwd"], code: "EACCES", unknown: true },
    {
      comm: "python",
      denied: ["cwd"],
      code: "EACCES",
      unknown: true,
      allow: [],
    },
  ]) {
    const root = tempRoot("reclaim-proc-identity-");
    using cleanup = new DisposableStack();
    cleanup.defer(() => {
      rmSync(root, { recursive: true, force: true });
    });
    const proc = procFixture(root, options.comm, options.denied, options.code);
    const snapshot = collectProcesses({
      ...proc,
      ignoreUnreadableProcs: options.allow ?? ["sshd"],
    });
    expect(snapshot.openPaths(root).unknown.length > 0).toBe(options.unknown);
  }
});

test("r99 privilege-boundary processes are expected while unrelated unreadable comm stays unknown", () => {
  const root = tempRoot("reclaim-proc-r99-boundaries-");
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const procRoot = join(root, "proc");
  const rows = [
    [161160, "sshd-session"],
    [2777902, "sshd-session"],
    [2778142, "sshd-session"],
    [417, "(sd-pam)"],
    [418, "ssh-agent"],
    [415, "systemd"],
    [111, "sshd"],
    [606, "sshd-session-helper"],
  ] as const;
  for (const [pid, comm] of rows) {
    const base = join(procRoot, String(pid));
    mkdirSync(join(base, "fd"), { recursive: true });
    writeFileSync(join(base, "comm"), `${comm}\n`);
    writeFileSync(
      join(base, "stat"),
      `${pid} (${comm}) S ${Array.from({ length: 18 }, () => "0").join(" ")} 123\n`,
    );
    writeFileSync(join(base, "status"), "Uid:\t1000\t1000\t1000\t1000\n");
    writeFileSync(join(base, "environ"), "");
    writeFileSync(join(base, "maps"), "");
    symlinkSync(`/usr/bin/${comm}`, join(base, "exe"));
    symlinkSync("/elsewhere", join(base, "cwd"));
  }
  const denied = (path: string): boolean =>
    rows.some(([pid]) => {
      const base = join(procRoot, String(pid));
      const relative = path.slice(base.length + 1);
      return (
        path.startsWith(`${base}/`) &&
        (["environ", "cwd", "fd"].includes(relative) ||
          (pid === 161160 && relative === "comm"))
      );
    });
  const fs = {
    ...procFs,
    readText: (path: string) =>
      denied(path) ? deniedProcError(path) : procFs.readText(path),
    readlink: (path: string) =>
      denied(path) ? deniedProcError(path) : procFs.readlink(path),
    readdir: (path: string) =>
      denied(path) ? deniedProcError(path) : procFs.readdir(path),
  };
  const summaries: string[] = [];
  const snapshot = collectProcesses({
    procRoot,
    uid: process.getuid?.() ?? 0,
    fs,
    diagnostics: (summary) => {
      summaries.push(summary);
    },
  });
  const paths = snapshot.openPaths(root);
  expect(paths.unknown).toHaveLength(2);
  expect(
    paths.unknown.every((detail) =>
      detail.includes("comm=sshd-session-helper"),
    ),
  ).toBe(true);
  expect(summaries).toContain(
    "live-process scan: 0 fds (14 probes) in 7 processes unreadable (EACCES; expected permission boundary (non-dumpable process)) — expected, not a probe problem; excluded from in-use evidence, no effect on targets",
  );
  expect(summaries).toContain(
    "live-process scan: 0 fds (2 probes) in 1 processes unreadable (EACCES) — treated as unknown; idle-dependent candidates remain ASK unless positive use proves KEEP",
  );
});

test("same-uid exe and mapped files resolve paths", async () => {
  const root = tempRoot("reclaim-proc-maps-");
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const proc = procFixture(root, "python", []);
  const cache = join(root, "cache with spaces");
  const mapped = join(cache, "lib", "module.so");
  const encoded = mapped.replaceAll(" ", "\\040");
  writeFileSync(
    join(proc.base, "maps"),
    `7f000000-7f001000 r-xp 00000000 08:01 12345 ${encoded} (deleted)\n`,
  );
  const snapshot = collectProcesses(proc);
  expect(snapshot.openPaths(cache)).toStrictEqual({
    open: [{ pid: 9999999, via: "maps", path: mapped }],
    unknown: [],
  });
  expect(
    await protectedReason(cache, {
      home: root,
      ownerTarget: "clean",
      procDir: proc.procRoot,
    }),
  ).toBe("contains a running process open or mapped file");
});

test("unreadable same-uid maps keep path protection uncertain", () => {
  const root = tempRoot("reclaim-proc-maps-denied-");
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const proc = procFixture(root, "python", ["maps"]);
  const snapshot = collectProcesses(proc);
  expect(
    snapshot
      .openPaths(root)
      .unknown.some((detail) => detail.includes("pid 9999999 maps")),
  ).toBe(true);
});

test("same-uid EACCES rechecks process state and starttime once", () => {
  for (const scenario of [
    "vanished",
    "reused",
    "zombie",
    "ignored",
    "live",
  ] as const) {
    const root = tempRoot("reclaim-proc-eacces-race-");
    using cleanup = new DisposableStack();
    cleanup.defer(() => {
      rmSync(root, { recursive: true, force: true });
    });
    const comm = "python";
    const proc = procFixture(root, comm, ["cwd", "fd"]);
    const statPath = join(proc.base, "stat");
    const readText = proc.fs.readText;
    let statReads = 0;
    const fs = {
      ...proc.fs,
      readText: (path: string) => {
        if (path === statPath) {
          statReads++;
          if (statReads === 2 && scenario === "vanished")
            return Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          if (statReads === 2 && scenario === "reused")
            return `9999999 (${comm}) S ${Array.from({ length: 18 }, () => "0").join(" ")} 456\n`;
          if (statReads === 2 && scenario === "zombie")
            return `9999999 (${comm}) Z ${Array.from({ length: 18 }, () => "0").join(" ")} 123\n`;
        }
        return readText(path);
      },
    };
    const snapshot = collectProcesses({
      ...proc,
      fs,
      ignoreUnreadableProcs: scenario === "ignored" ? ["python"] : [],
    });
    const expectedUnknown = scenario === "live";
    expect(snapshot.openPaths(root).unknown.length > 0).toBe(expectedUnknown);
    expect(statReads).toBe(expectedUnknown ? 4 : 2); // identity recheck plus stat reads when recording each EACCES fact
  }
});

test("allowlisted permission failures do not suppress readable live paths; deleted fd links respect boundaries", () => {
  const root = tempRoot("reclaim-proc-paths-");
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const proc = procFixture(root, "sshd", ["environ"]);
  unlinkSync(join(proc.base, "fd/3"));
  symlinkSync(`${root}/candidate/data (deleted)`, join(proc.base, "fd/3"));
  const snapshot = collectProcesses({
    ...proc,
    ignoreUnreadableProcs: ["sshd"],
  });
  expect(snapshot.openPaths(join(root, "candidate")).open).toStrictEqual([
    { pid: 9999999, via: "fd/3", path: `${root}/candidate/data` },
  ]);
  expect(
    snapshot.openPaths(join(root, "candidate-sibling")).open,
  ).toStrictEqual([]);
  expect(snapshot.openPaths(root).unknown).toStrictEqual([]);
});

test("foreign uid unreadable processes have no effect", () => {
  const root = tempRoot("reclaim-proc-foreign-");
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const proc = procFixture(root, "python", ["cwd", "fd"]);
  const snapshot = collectProcesses({
    ...proc,
    fs: {
      ...proc.fs,
      uid: () => (process.getuid?.() ?? 0) + 1,
    },
  });
  expect(snapshot.openPaths(root).unknown).toStrictEqual([]);
  expect(snapshot.openPaths(root).open).toStrictEqual([]);
});

test("foreign root process permission failures have no effect", () => {
  const root = tempRoot("reclaim-proc-root-");
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const proc = procFixture(root, "rootproc", ["cwd", "fd"]);
  const snapshot = collectProcesses({
    ...proc,
    uid: 1,
    fs: { ...proc.fs, uid: () => 0 },
  });
  expect(snapshot.openPaths(root).unknown).toStrictEqual([]);
});

test("same-uid cwd inside the candidate is KEEP evidence", () => {
  const root = tempRoot("reclaim-proc-cwd-");
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const proc = procFixture(root, "python");
  unlinkSync(join(proc.base, "cwd"));
  symlinkSync(join(root, "candidate", "nested"), join(proc.base, "cwd"));
  const snapshot = collectProcesses(proc);
  expect(snapshot.openPaths(join(root, "candidate")).open).toStrictEqual([
    {
      pid: 9999999,
      via: "cwd",
      path: join(root, "candidate", "nested"),
    },
  ]);
});
