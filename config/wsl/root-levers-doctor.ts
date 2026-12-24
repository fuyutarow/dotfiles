import { peek } from "@dotfiles/shared/src/peek.ts";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { isWslDistro } from "@dotfiles/shared/src/wsl.ts";

// "missing" for anything but the declared file: the repair, installing it again, is the same.
const hasMode = async (path: string, mode: number): Promise<boolean> =>
  ((await peek(stat(path), undefined))?.mode ?? 0) % 0o1000 === mode;

const main = async (): Promise<void> => {
  if (!isWslDistro()) {
    process.stdout.write("SKIP wsl-root-levers: WSL only\n");
    return;
  }
  const units = [
    "dotfiles-fstrim.service",
    "dotfiles-dropcache.service",
  ] as const;
  const installed = await Promise.all(
    units.map((unit) => hasMode(join("/etc/systemd/system", unit), 0o644)),
  );
  const sudoersPath = "/etc/sudoers.d/dotfiles-root-levers";
  const sudoersInstalled = await hasMode(sudoersPath, 0o440);
  const authorized: boolean[] = [];
  for (const unit of units) {
    const proc = Bun.spawn(
      ["sudo", "-n", "-l", "/usr/bin/systemctl", "start", unit],
      { stdout: "ignore", stderr: "ignore", timeout: 10_000 },
    );
    authorized.push((await proc.exited) === 0);
  }
  const checks = [
    ...units.map(
      (unit, index) =>
        `${unit}=${(installed.at(index) ?? false) ? "installed" : "missing"}`,
    ),
    `sudoers=${sudoersInstalled ? "installed" : "missing"}`,
    ...units.map(
      (unit, index) =>
        `${unit} authorization=${(authorized.at(index) ?? false) ? "allowed" : "denied"}`,
    ),
  ];
  const ok =
    installed.every(Boolean) && sudoersInstalled && authorized.every(Boolean);
  process.stdout.write(
    `${ok ? "PASS" : "FAIL"} wsl-root-levers: ${checks.join("; ")}\n`,
  );
  if (!ok) {
    process.stdout.write("fix: mise run wsl:install-root-levers\n");
    process.exitCode = 1;
  }
};

await main();
