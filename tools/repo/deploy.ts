// `mise run deploy`: put alpha on this machine and on each host of the registry, one after the other.
// Only a content that passed `check` is handed over: one without a record is checked first, so nobody has to remember to. Each
// host stops when alpha moved past it meanwhile. A pass is from one machine; what differs on a host is what its doctor looks at
// afterwards.
// Exit: 0 every host is done or skipped; 1 one failed; 2 usage, or this alpha has not passed.
// Ctrl-C reaches the whole process group of the terminal, so deploy handles no signal: it and what it started end by it.
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { cli } from "cleye";
import { commitId, jj } from "@dotfiles/standard-presets/publishing/publish.ts";
import { LAND_HOSTS } from "#root/config-registry.ts";
import { doctorReport, doctorStep, foreignWip } from "#root/deploy-report.ts";
import { shellQuote } from "@dotfiles/shared/src/shell-text.ts";

const emit = (line: string) => process.stdout.write(`[deploy] ${line}\n`);
const mise = process.env["DEPLOY_MISE"] ?? "mise";
const doctorBegin = `__DEPLOY_DOCTOR_BEGIN_${process.pid}__`;
const doctorEnd = `__DEPLOY_DOCTOR_END_${process.pid}__`;

type Execution = {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

type Options = {
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  /** Show each line as it comes under this name, up to where the doctor's report begins. */
  name?: string;
  /** Held open while this program lives, so that the far side can tell when it ends. */
  stdin?: "pipe";
};

async function execute(
  argv: string[],
  { timeoutMs = 600_000, env = process.env, name, stdin }: Options = {},
): Promise<Execution> {
  const child = Bun.spawn(argv, {
    env,
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const streams = [
    Readable.fromWeb(child.stdout),
    Readable.fromWeb(child.stderr),
  ] as const;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
    // Its own child may still hold the output open.
    for (const stream of streams) stream.destroy();
  }, timeoutMs);
  let shown = name !== undefined;
  const read = async (stream: Readable, to: NodeJS.WriteStream) => {
    let text = "";
    const lines = createInterface({ input: stream });
    stream.once("close", () => {
      lines.close();
    });
    lines.on("line", (line) => {
      text += `${line}\n`;
      if (line.startsWith(doctorBegin)) shown = false;
      if (shown && line !== "") to.write(`[deploy] ${name}: ${line}\n`);
    });
    await new Promise<void>((resolve) => {
      lines.once("close", () => {
        resolve();
      });
    });
    return text;
  };
  const printed = Promise.all([
    read(streams[0], process.stdout),
    read(streams[1], process.stderr),
  ]);
  const code = await child.exited;
  const [stdout, stderr] = await printed;
  clearTimeout(timer);
  return { code, stdout, stderr, timedOut };
}

/** Where the content of a revision passed `check`; one without a record is checked now, in a checkout of its own. */
async function passedAt(revision: string): Promise<string | undefined> {
  const ask = () =>
    execute([mise, "run", "--quiet", "check:passed", "--", revision]);
  const recorded = await ask();
  if (recorded.code === 0) return recorded.stdout.trim();
  emit(
    `alpha ${revision.slice(0, 12)} has no recorded pass: checking it first`,
  );
  // It writes to the terminal itself: minutes of silence look like a hang.
  const check = Bun.spawn([mise, "run", "check", "--", revision], {
    stdio: ["ignore", "inherit", "inherit"],
    timeout: 1_800_000,
  });
  const code = await check.exited;
  return code === 0 ? (await ask()).stdout.trim() : undefined;
}

/** Why a pull did not arrive at the content that passed; undefined when it did. */
function refused(result: Execution, what: string): string | undefined {
  if (result.timedOut) return `FAIL ${what} timed out`;
  if (result.code === 0) return undefined;
  const wip = foreignWip(`${result.stdout}\n${result.stderr}`);
  return wip === undefined
    ? `FAIL ${what} exited ${result.code}`
    : `blocked: foreign WIP (${wip.join(", ")})`;
}

function reportDoctor(name: string, output: string | undefined): string {
  const doctor = doctorReport(output);
  for (const line of doctor.lines) emit(`doctor: ${name} ${line}`);
  return `${doctor.status}; doctor PASS ${doctor.pass} / FAIL ${doctor.fail}`;
}

const movedPast = "alpha moved past the content that passed; deploy again";

async function deployLocal(revision: string): Promise<string> {
  const env = {
    ...process.env,
    DOTFILES_RENDER_REV: revision,
    DOTFILES_RENDER_FROM_WORKING_COPY: "0",
    DOCTOR_ONLY: "",
  };
  const pulled = refused(
    await execute([mise, "run", "pull"], { env, name: "local" }),
    "pull",
  );
  if (pulled !== undefined) return pulled;
  if ((await commitId(process.cwd(), "alpha@origin")) !== revision)
    return `FAIL ${movedPast}`;
  const proof = await execute([mise, "run", "doctor"], {
    env,
    timeoutMs: 90_000,
  });
  return reportDoctor(
    "local",
    proof.timedOut
      ? "__LAND_DOCTOR_EXIT_124__"
      : `${proof.stdout}\n__LAND_DOCTOR_EXIT_${proof.code}__`,
  );
}

async function deployHost(host: string, revision: string): Promise<string> {
  const remote = `cd ~/dotfiles && export DOTFILES_RENDER_REV=${shellQuote(revision)} DOTFILES_RENDER_FROM_WORKING_COPY=0 && mise run pull && { test "$(jj log --no-graph -r 'trunk()' -T commit_id)" = ${revision} || { echo "${movedPast}" >&2; exit 1; }; }${doctorStep(doctorBegin, doctorEnd)}`;
  const locked = `flock -w 600 ~/.cache/dotfiles-land.lock sh -c ${shellQuote(remote)}`;
  // ssh without a terminal passes no signal on. Its input ends when this side does, and that ends the group of the pull.
  const command = `mkdir -p ~/.cache; exec 3<&0; setsid sh -c ${shellQuote(locked)} </dev/null & _deploy_pid=$!; { cat <&3; kill -TERM -$_deploy_pid; } >/dev/null 2>&1 & _deploy_watch=$!; wait $_deploy_pid; _deploy_status=$?; kill $_deploy_watch 2>/dev/null; exit "$_deploy_status"`;
  emit(`${host}: waiting for host lock`);
  const result = await execute(
    [process.env["DEPLOY_SSH"] ?? "ssh", "-o", "BatchMode=yes", host, command],
    { name: host, stdin: "pipe" },
  );
  if (
    result.code === 255 &&
    /could not resolve hostname|name or service not known|temporary failure in name resolution|nodename nor servname provided/iu.test(
      result.stderr,
    )
  )
    return "skipped: unresolvable";
  return (
    refused(result, "remote command") ??
    reportDoctor(
      host,
      /__DEPLOY_DOCTOR_BEGIN_\d+___DOCTOR\n([\s\S]*?)\n__DEPLOY_DOCTOR_END_\d+___DOCTOR\n/u.exec(
        result.stdout,
      )?.[1],
    )
  );
}

async function main(): Promise<number> {
  const parsed = cli({ name: "deploy", strictFlags: true, parameters: [] });
  if (parsed._.length > 0) {
    process.stderr.write("FATAL: deploy takes no argument\n");
    return 2;
  }
  await jj(process.cwd(), ["git", "fetch", "--remote", "origin"]);
  const revision = await commitId(process.cwd(), "alpha@origin");

  const passed = await passedAt(revision);
  if (passed === undefined) {
    process.stderr.write(`FATAL: check refused ${revision.slice(0, 12)}\n`);
    return 2;
  }
  emit(`alpha ${revision.slice(0, 12)} ${passed}`);

  const state = new Map<string, string>();
  const record = (name: string, verdict: string) => {
    state.set(name, verdict);
    emit(`${name}: ${verdict}`);
  };
  record("local", await deployLocal(revision));
  for (const host of LAND_HOSTS)
    record(
      host.alias,
      host.deploy
        ? await deployHost(host.alias, revision)
        : `skipped (${host.reason ?? "disabled"})`,
    );

  const failed = [...state.values()].some((value) => value.startsWith("FAIL "));
  emit(`summary: ${JSON.stringify(Object.fromEntries(state))}`);
  return failed ? 1 : 0;
}

process.exitCode = await main();
