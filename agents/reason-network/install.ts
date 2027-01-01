import { createHash } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const version = "v0.12.17";
const asset = `https://github.com/reason-machines/reason-network/releases/download/${version}/reason-network-x86_64-unknown-linux-musl.tar.gz`;
const assetSha256 =
  "2234527ff9330c78bff8581cc060bf1396e15d8091c27fb5acdb989010f5018f";
const binarySha256 =
  "b17efa53714f9991e77b592cb62bc09fdf7991e1f612a785ea22ed04ab653f0b";

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// `upgrade` is the task up:reason-network of `mise run up`: the installed binary updates itself. A machine
// without Reason Network has nothing to update, so that is a skip, not a failed step.
async function upgrade(): Promise<string | undefined> {
  const present = Bun.which("reason-network");
  if (present === null) {
    process.stdout.write(
      "reason-network is not installed here; nothing to upgrade\n",
    );
    return undefined;
  }
  const child = Bun.spawn([present, "upgrade"], {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  return (await child.exited) === 0
    ? undefined
    : "reason-network upgrade failed";
}

async function main(): Promise<string | undefined> {
  if (process.argv[2] === "upgrade") return upgrade();
  const existing = Bun.which("reason-network");
  if (process.argv[2] === "check") {
    if (existing === null) return "reason-network is not on PATH";
    const child = Bun.spawn([existing, "--version"], {
      stdout: "inherit",
      stderr: "inherit",
    });
    if ((await child.exited) !== 0) return "reason-network --version failed";
    return undefined;
  }
  if (process.argv[2] !== "install")
    return "expected install, check or upgrade";
  if (process.platform !== "linux" || process.arch !== "x64") {
    process.stdout.write(
      `reason-network has no build for ${process.platform} ${process.arch} (Linux x86_64 only); nothing was done\n`,
    );
    return undefined;
  }
  if (existing !== null) {
    process.stdout.write(`Already present: ${existing}\n`);
    return undefined;
  }
  const binDir = join(homedir(), ".local", "bin");
  if (!(process.env["PATH"] ?? "").split(":").includes(binDir)) {
    return `${binDir} is not on PATH`;
  }
  const response = await fetch(asset, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) return `asset download failed: HTTP ${response.status}`;
  const archive = new Uint8Array(await response.arrayBuffer());
  if (sha256(archive) !== assetSha256)
    return "asset sha256 mismatch; not extracting";
  process.stdout.write(`Verified asset sha256: ${assetSha256}\n`);
  // Bytes in and out, which `run` does not carry.
  const tar = Bun.spawn(["tar", "-xzOf", "-", "reason-network"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const input = Promise.try(async () => {
    await tar.stdin.write(archive);
    await tar.stdin.end();
  });
  const [buffer] = await Promise.all([
    new Response(tar.stdout).arrayBuffer(),
    input,
  ]);
  const bytes = new Uint8Array(buffer);
  if ((await tar.exited) !== 0) return "asset extraction failed";
  if (sha256(bytes) !== binarySha256)
    return "binary sha256 mismatch; not installing";
  process.stdout.write(`Verified binary sha256: ${binarySha256}\n`);
  await mkdir(binDir, { recursive: true });
  const target = join(binDir, "reason-network");
  await using file = await open(target, "wx", 0o755);
  await file.writeFile(bytes);
  await file.chmod(0o755);
  process.stdout.write(`Installed ${target}\n`);
  return undefined;
}

await Promise.try(main).then(
  (error) => {
    if (error !== undefined) {
      process.stderr.write(`reason-network: ${error}\n`);
      process.exitCode = 1;
    }
  },
  (error: unknown) => {
    process.stderr.write(
      `reason-network: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  },
);
