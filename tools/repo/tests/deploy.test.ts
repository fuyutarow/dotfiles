import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterEach, expect, test } from "bun:test";
import { doctorReport } from "#root/deploy-report.ts";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(REPO_ROOT, "tools/repo/deploy.ts");
const scratch: string[] = [];

afterEach(() => {
  for (const path of scratch.splice(0))
    rmSync(path, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "deploy-test-"));
  scratch.push(dir);
  const mise = join(dir, "mise");
  const ssh = join(dir, "ssh");
  writeFileSync(
    mise,
    `#!${process.execPath}\nconst args=process.argv.slice(2); const mark=process.env.DEPLOY_EVENTS+".checked"; if(args.includes("check:passed")){ if(process.env.DEPLOY_NOT_PASSED&&!(await Bun.file(mark).exists())){process.stderr.write("has not passed\\n");process.exit(1)} process.stdout.write("passed on fixture\\n");process.exit(0)} if(args.includes("check")){ if(process.env.DEPLOY_NOT_PASSED==="fails"){process.stderr.write("(fail) one test\\n");process.exit(1)} await Bun.write(mark,args.join(" "));process.exit(0)} process.stdout.write(process.env.DEPLOY_TIMER_OUTPUT ?? ""); if(args.at(-1)==="doctor") process.stdout.write(process.env.DEPLOY_DOCTOR_OUTPUT ?? "PASS healthy\\nRESULT: PASS · FAIL 0 · WARN 0 · PASS 1 · SKIP 0\\n");\n`,
  );
  writeFileSync(
    ssh,
    `#!${process.execPath}\nimport { appendFileSync } from "node:fs"; const args=process.argv.slice(2); process.stdout.write(process.env.DEPLOY_TIMER_OUTPUT ?? ""); const host=args[2]??"?"; const command=args.at(-1)??""; appendFileSync(process.env.DEPLOY_EVENTS,host+"\\t"+command+"\\n"); if(host===process.env.DEPLOY_FAIL_HOST){process.stderr.write("fixture remote failure\\n");process.exit(7)} if(host===process.env.DEPLOY_MISSING_HOST){process.stderr.write("ssh: Could not resolve hostname "+host+": Name or service not known\\n");process.exit(255)} const begin=command.match(/__DEPLOY_DOCTOR_BEGIN_[0-9]+__/u)?.[0]; const end=command.match(/__DEPLOY_DOCTOR_END_[0-9]+__/u)?.[0]; if(begin&&end)process.stdout.write("\\n"+begin+"_DOCTOR\\nPASS healthy\\nRESULT: PASS · FAIL 0 · WARN 0 · PASS 1 · SKIP 0\\n__LAND_DOCTOR_EXIT_0__\\n"+end+"_DOCTOR\\n");\n`,
  );
  chmodSync(mise, 0o755);
  chmodSync(ssh, 0o755);
  return { dir, mise, ssh };
}

test("deploy reports host failures independently and continues later hosts", () => {
  const f = fixture();
  const events = join(f.dir, "events");
  const result = Bun.spawnSync([process.execPath, script], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DEPLOY_MISE: f.mise,
      DEPLOY_SSH: f.ssh,
      DEPLOY_EVENTS: events,
      DEPLOY_FAIL_HOST: "sol",
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  const out = result.stdout.toString();
  expect(result.exitCode).toBe(1);
  expect(out).toContain("[deploy] sol: FAIL remote command exited 7");
  expect(out).toContain("[deploy] r99-u27: ok; doctor PASS 1 / FAIL 0");
  expect(out).toContain('"r99-u24":"skipped (damaged)"');
  const rows = readFileSync(events, "utf8").trim().split("\n");
  expect(rows.map((row) => row.split("\t")[0])).toStrictEqual([
    "sol",
    "r99-u27",
  ]);
  expect(rows[0]).toContain("DOTFILES_RENDER_REV=");
  // A host that pulled something newer than what passed stops before it installs.
  expect(rows[0]).toMatch(
    /mise run pull && \{ test .*commit_id\)" = [0-9a-f]{40} \|\| .*exit 1; \}; \} && mise run deps/u,
  );
});

test("unresolvable deploy host is skipped without hiding later host results", () => {
  const f = fixture();
  const result = Bun.spawnSync([process.execPath, script], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DEPLOY_MISE: f.mise,
      DEPLOY_SSH: f.ssh,
      DEPLOY_EVENTS: join(f.dir, "events"),
      DEPLOY_MISSING_HOST: "sol",
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain(
    "[deploy] sol: skipped: unresolvable",
  );
  expect(result.stdout.toString()).toContain(
    "[deploy] r99-u27: ok; doctor PASS 1 / FAIL 0",
  );
});

test("deploy uses the final doctor RESULT counts rather than earlier summaries", () => {
  const f = fixture();
  const result = Bun.spawnSync([process.execPath, script], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DEPLOY_MISE: f.mise,
      DEPLOY_SSH: f.ssh,
      DEPLOY_EVENTS: join(f.dir, "events"),
      DEPLOY_DOCTOR_OUTPUT:
        "RESULT: PASS · FAIL 0 · WARN 0 · PASS 1 · SKIP 0\n" +
        "RESULT: FAIL 7 · WARN 2 · PASS 14 · SKIP 3\n",
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain(
    "local: ok (doctor FAIL 7); doctor PASS 14 / FAIL 7",
  );
});

test("deploy relays started and preserved timer/path reports for local and remote hosts", () => {
  const f = fixture();
  const started = "started: herdr-projector.timer (first deploy start)";
  const startedPath = "started: herdr-projector.path (first deploy start)";
  const preserved =
    "left inactive: prompt-archive.timer (previously started; user stop preserved)";
  const preservedPath =
    "left inactive: herdr-projector.path (previously started; user stop preserved)";
  const result = Bun.spawnSync([process.execPath, script], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DEPLOY_MISE: f.mise,
      DEPLOY_SSH: f.ssh,
      DEPLOY_EVENTS: join(f.dir, "events"),
      DEPLOY_TIMER_OUTPUT: `${started}\n${startedPath}\n${preserved}\n${preservedPath}\n`,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  for (const host of ["local", "sol", "r99-u27"])
    for (const line of [started, startedPath, preserved, preservedPath])
      expect(result.stdout.toString()).toContain(`[deploy] ${host}: ${line}`);
});

test("a missing or timed-out doctor cannot report healthy counts", () => {
  expect(doctorReport(undefined)).toMatchObject({
    pass: 0,
    fail: 1,
    status: "ok (doctor FAIL 1)",
  });
  expect(doctorReport("__LAND_DOCTOR_EXIT_124__").lines).toContain(
    "FAIL doctor: timeout after 90s",
  );
  expect(
    doctorReport(
      "[doctor] FAIL fixture drift\n[doctor] RESULT: FAIL · FAIL 1 · WARN 0 · PASS 2 · SKIP 0\n__LAND_DOCTOR_EXIT_1__",
    ),
  ).toMatchObject({
    pass: 2,
    fail: 1,
    lines: ["FAIL fixture drift"],
  });
});

test("an alpha whose check fails reaches no host", async () => {
  const f = fixture();
  const events = join(f.dir, "events");
  const result = Bun.spawnSync([process.execPath, script], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DEPLOY_MISE: f.mise,
      DEPLOY_SSH: f.ssh,
      DEPLOY_EVENTS: events,
      DEPLOY_NOT_PASSED: "fails",
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  expect(result.exitCode).toBe(2);
  expect(result.stderr.toString()).toContain("(fail) one test");
  expect(await Bun.file(events).exists()).toBe(false);
  expect(result.stdout.toString()).toMatch(
    /^\[deploy\] alpha [0-9a-f]{12} has no recorded pass: checking it first\n$/u,
  );
});

test("an alpha without a record is checked, and then deployed", async () => {
  const f = fixture();
  const events = join(f.dir, "events");
  const result = Bun.spawnSync([process.execPath, script], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DEPLOY_MISE: f.mise,
      DEPLOY_SSH: f.ssh,
      DEPLOY_EVENTS: events,
      DEPLOY_NOT_PASSED: "yet",
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(await Bun.file(`${events}.checked`).text()).toMatch(
    /^run check -- [0-9a-f]{40}$/u,
  );
  expect(await Bun.file(events).text()).toContain("r99-u27\t");
});
